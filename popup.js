'use strict';
const S = window.SinkShared;
const FETCH_TIMEOUT_MS = 15000;
const LINKS_CACHE_TTL_MS = 30000;
const PAGE_SIZE = 50;
const MAX_PAGES = 12;

let settingsCache = null;
let themeMode = 'auto';
let slugIsAuto = true;
let skipAutofillOnce = false;
let lastSelectedSlug = null;
let linksCursor = null;
let isLoadingMore = false;
let loadedLinks = [];
let linksFetchedAt = 0;
let linksHost = '';
let renderLinksSeq = 0;
let analyticsSeq = 0;
let successTimer = null;
let creating = false;
let editingLink = null;
let linkVisits = new Map();
let countersSeq = 0;
let searchResults = null;
let searchSeq = 0;
let searchTimer = null;

const $ = (id) => document.getElementById(id);
const t = (key, fallback) => chrome.i18n.getMessage(key) || fallback || key;

/* ---------- theme ---------- */
function systemDark() {
  try { return window.matchMedia('(prefers-color-scheme: dark)').matches; } catch (_) { return false; }
}
function isDarkMode() {
  if (themeMode === 'dark') return true;
  if (themeMode === 'light') return false;
  return systemDark();
}
function themeColors() {
  return isDarkMode() ? {
    cardBg: '#1A1A1A', overlay: 'rgba(0,0,0,0.5)', border: '#252525', borderSoft: '#333333',
    text: '#f1f1f1', textMuted: '#a1a1aa', textSecondary: '#c1c1c1', primary: '#333333',
    secondary: '#2A2A2A', hover: '#252525', listItemHover: '#252525', separator: '#2F2F2F',
    chartStroke: '#e5e7eb', chartFillTop: 'rgba(229,231,235,0.2)',
  } : {
    cardBg: '#ffffff', overlay: 'rgba(0,0,0,0.5)', border: '#e5e7eb', borderSoft: '#d1d5db',
    text: '#111827', textMuted: '#6b7280', textSecondary: '#374151', primary: '#111827',
    secondary: '#ffffff', hover: '#f3f4f6', listItemHover: '#f8fafc', separator: '#e5e7eb',
    chartStroke: '#111827', chartFillTop: 'rgba(17,24,39,0.15)',
  };
}
function applyTheme() {
  document.documentElement.dataset.theme = isDarkMode() ? 'dark' : 'light';
  const prefix = $('host-prefix');
  if (prefix) prefix.style.color = themeColors().text;
}

/* ---------- i18n ---------- */
function localizePage() {
  const getMsg = (key) => chrome.i18n.getMessage(key) || '';
  document.querySelectorAll('body *').forEach((el) => {
    el.childNodes.forEach((node) => {
      if (node.nodeType === 3 && node.nodeValue.includes('__MSG_')) {
        node.nodeValue = node.nodeValue.replace(/__MSG_([A-Za-z0-9_-]+)__/g, (m, k) => getMsg(k) || m);
      }
    });
    ['placeholder', 'aria-label', 'title'].forEach((attr) => {
      const value = el.getAttribute && el.getAttribute(attr);
      if (value && value.includes('__MSG_')) {
        el.setAttribute(attr, value.replace(/__MSG_([A-Za-z0-9_-]+)__/g, (m, k) => getMsg(k) || m));
      }
    });
  });
  $('label-short-key').textContent = t('shortKey', 'Short Key');
  $('label-long-url').textContent = t('longUrl', 'Long URL');
  $('generate-slug').textContent = t('random', 'Random');
  $('btn-copy-result').textContent = t('copy', 'Copy');
  $('btn-qr-result').textContent = t('qrCode', 'QR Code');
  $('toggle-advanced').textContent = $('advanced-options').style.display === 'grid'
    ? t('simple', 'Simple') : t('advanced', 'Advanced');
  updateButtonText();
}

/* ---------- toast (popup-wide feedback) ---------- */
function showToast(message, type) {
  const wrap = $('toast-wrap');
  if (!wrap) return;
  const toast = document.createElement('div');
  toast.className = `toast${type ? ` ${type}` : ''}`;
  toast.textContent = message;
  wrap.appendChild(toast);
  setTimeout(() => toast.remove(), type === 'error' ? 5000 : 3000);
}

/* ---------- settings ---------- */
async function readSettings(force) {
  if (!force && settingsCache) return { ...settingsCache };
  const stored = await chrome.storage.local.get({
    host: '', token: '', autoDetectUrl: true, showContextMenu: true, themeMode: 'auto',
  });
  settingsCache = stored;
  themeMode = stored.themeMode || 'auto';
  return { ...stored };
}
async function writeSettings(next) {
  const current = await readSettings();
  const updated = { ...current, ...next };
  settingsCache = updated;
  await chrome.storage.local.set(updated);
  themeMode = updated.themeMode || 'auto';
  return updated;
}
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  if (changes.host || changes.token || changes.autoDetectUrl || changes.showContextMenu || changes.themeMode) {
    settingsCache = null;
    readSettings(true).then(() => { applyTheme(); updateHostPrefix(); refreshConfigBanners(); });
  }
});

async function migrateLegacySupportCounters() {
  try {
    const { createCount } = await chrome.storage.local.get({ createCount: undefined });
    if (typeof createCount !== 'undefined') return;
    const legacyCount = parseInt(localStorage.getItem('create-count') || '0', 10) || 0;
    const legacyShown = localStorage.getItem('support-hint-shown') === 'true';
    if (legacyCount > 0 || legacyShown) {
      await chrome.storage.local.set({ createCount: legacyCount, supportHintShown: legacyShown });
    }
  } catch (_) {}
}

async function bumpCreateCount() {
  const { createCount = 0, supportHintShown = false } = await chrome.storage.local.get({ createCount: 0, supportHintShown: false });
  const next = (Number(createCount) || 0) + 1;
  const showSupport = !supportHintShown || next % 3 === 0;
  await chrome.storage.local.set({ createCount: next, supportHintShown: true });
  return showSupport;
}

/* ---------- host permission (optional_host_permissions) ---------- */
async function hasHostAccess(host) {
  const pattern = S.hostOriginPattern(host);
  if (!pattern || !chrome.permissions?.contains) return true;
  try { return await chrome.permissions.contains({ origins: [pattern] }); } catch (_) { return true; }
}
async function requestHostAccess(host) {
  const pattern = S.hostOriginPattern(host);
  if (!pattern || !chrome.permissions?.request) return true;
  if (await hasHostAccess(host)) return true;
  try { return await chrome.permissions.request({ origins: [pattern] }); } catch (_) { return false; }
}
async function refreshConfigBanners() {
  const { host, token } = await readSettings();
  const configured = S.isConfigured(host, token);
  $('config-banner').classList.toggle('show', !configured);
  let accessOk = true;
  if (configured) accessOk = await hasHostAccess(host);
  $('access-banner').classList.toggle('show', configured && !accessOk);
}

/* ---------- API ---------- */
async function fetchWithTimeout(url, options) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try { return await fetch(url, { ...options, signal: controller.signal }); }
  finally { clearTimeout(timer); }
}

async function apiCall(endpoint, method = 'GET', body = null) {
  const { host, token } = await readSettings();
  if (!host || !String(host).trim()) throw new Error('Host not configured');
  if (!token || !String(token).trim()) throw new Error('Token not configured');
  try {
    const options = {
      method,
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
      credentials: 'omit',
    };
    if (body != null && method !== 'GET') options.body = JSON.stringify(body);
    const response = await fetchWithTimeout(S.joinApiUrl(host, endpoint), options);
    const responseText = await response.text();
    if (!response.ok) {
      const error = new Error(S.parseApiError(response.status, responseText));
      error.status = response.status;
      throw error;
    }
    try { return JSON.parse(responseText); } catch (_) { return responseText; }
  } catch (error) {
    // Network-level failures (TypeError / abort) may succeed via the service worker.
    if (error instanceof TypeError || error?.name === 'AbortError') {
      return apiCallViaBackground(endpoint, method, body);
    }
    throw error;
  }
}

function apiCallViaBackground(endpoint, method, body) {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('Request timed out')), 20000);
    chrome.runtime.sendMessage({ type: 'apiRequest', endpoint, method, body }, (response) => {
      clearTimeout(timeout);
      if (chrome.runtime.lastError) { reject(new Error(chrome.runtime.lastError.message)); return; }
      if (!response) { reject(new Error('No response from background')); return; }
      if (response.success) { resolve(response.data); return; }
      const error = new Error(response.error || 'Unknown API error');
      error.status = response.status;
      reject(error);
    });
  });
}

async function testConnection(host, token) {
  const headers = { 'Authorization': `Bearer ${token}` };
  // The list endpoint documents bearerAuth, so it definitively checks the token.
  let response = await fetchWithTimeout(S.joinApiUrl(host, 'api/link/list?limit=1'), {
    method: 'GET', headers, credentials: 'omit',
  });
  if (response.status === 404) {
    response = await fetchWithTimeout(S.joinApiUrl(host, 'api/verify'), {
      method: 'GET', headers, credentials: 'omit',
    });
  }
  if (!response.ok) {
    const error = new Error(S.parseApiError(response.status, await response.text()));
    error.status = response.status;
    throw error;
  }
}

/* ---------- dialogs ---------- */
function showInfoDialog(title, message, actions = [{ id: 'ok', label: 'OK', primary: true }]) {
  return new Promise((resolve) => {
    const c = themeColors();
    const dialog = document.createElement('div');
    dialog.style.cssText = `position:fixed;inset:0;background:${c.overlay};display:flex;align-items:center;justify-content:center;z-index:1000;`;
    const box = document.createElement('div');
    box.style.cssText = `background:${c.cardBg};border-radius:12px;padding:20px;max-width:320px;margin:20px;box-shadow:0 10px 25px rgba(0,0,0,0.2);border:1px solid ${c.border};color:${c.text};`;
    const titleEl = document.createElement('div');
    titleEl.style.cssText = 'font-weight:600;font-size:16px;margin-bottom:8px;';
    titleEl.textContent = title || '';
    const messageEl = document.createElement('div');
    messageEl.style.cssText = `color:${c.textMuted};font-size:14px;margin-bottom:20px;word-break:break-word;`;
    messageEl.textContent = message || '';
    const row = document.createElement('div');
    row.style.cssText = 'display:flex;gap:8px;justify-content:flex-end;';
    actions.forEach((action) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = action.label;
      btn.style.cssText = `padding:8px 16px;border:1px solid ${action.primary ? c.primary : c.borderSoft};border-radius:8px;background:${action.primary ? c.primary : c.secondary};color:${action.primary ? '#fff' : c.textSecondary};cursor:pointer;font-size:14px;`;
      btn.addEventListener('click', () => {
        dialog.remove();
        if (action.id === 'open-settings') switchTab('settings');
        resolve(action.id);
      });
      row.appendChild(btn);
    });
    box.append(titleEl, messageEl, row);
    dialog.appendChild(box);
    document.body.appendChild(dialog);
  });
}

function showQrDialog(shortUrl, slug) {
  document.getElementById('qr-overlay')?.remove();
  const c = themeColors();
  const overlay = document.createElement('div');
  overlay.id = 'qr-overlay';
  overlay.style.cssText = `position:fixed;inset:0;background:${c.overlay};z-index:1000;display:flex;align-items:center;justify-content:center;`;
  const modal = document.createElement('div');
  modal.style.cssText = `background:${c.cardBg};color:${c.text};padding:20px;border-radius:12px;box-shadow:0 4px 6px -1px rgba(0,0,0,0.1);text-align:center;width:280px;border:1px solid ${c.border};display:grid;gap:12px;justify-items:center;`;
  const canvas = document.createElement('canvas');
  canvas.width = 192; canvas.height = 192;
  canvas.style.cssText = `width:192px;height:192px;border:1px solid ${c.border};border-radius:8px;background:#fff;`;
  const urlText = document.createElement('div');
  urlText.style.cssText = `color:${c.textMuted};font-size:12px;word-break:break-all;line-height:1.4;`;
  urlText.textContent = shortUrl;
  const row = document.createElement('div');
  row.style.cssText = 'display:flex;gap:8px;justify-content:center;';
  const downloadBtn = document.createElement('button');
  downloadBtn.type = 'button';
  downloadBtn.textContent = t('download', 'Download');
  downloadBtn.className = 'btn';
  downloadBtn.addEventListener('click', () => {
    const a = document.createElement('a');
    a.download = `${String(slug || 'qr').replace(/[^\w.-]+/g, '_')}.png`;
    a.href = canvas.toDataURL('image/png');
    a.click();
  });
  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.textContent = t('close', 'Close');
  closeBtn.className = 'btn secondary';
  closeBtn.addEventListener('click', () => overlay.remove());
  row.append(downloadBtn, closeBtn);
  modal.append(canvas, urlText, row);
  overlay.appendChild(modal);
  overlay.addEventListener('click', (e) => { if (e.target === overlay) overlay.remove(); });
  document.body.appendChild(overlay);
  try {
    // QRious is bundled locally; no external QR service is contacted.
    new window.QRious({ element: canvas, size: 192, value: shortUrl });
  } catch (_) {
    showToast(t('failed', 'Failed'), 'error');
    overlay.remove();
  }
}

/* ---------- create / edit ---------- */
function setSlugAuto(value) {
  $('input-slug').value = value;
  slugIsAuto = true;
}
function updateButtonText() {
  const createBtn = $('create');
  const openBtn = $('open');
  if (!createBtn) return;
  const isEditing = createBtn.dataset.editing === 'true';
  createBtn.textContent = creating
    ? t('creating', 'Creating...')
    : (isEditing ? t('save', 'Save') : t('createCopy', 'Create & Copy'));
  if (openBtn) openBtn.textContent = isEditing ? t('cancel', 'Cancel') : t('dashboard', 'Dashboard');
}
function clearAdvancedFields() {
  $('input-comment').value = '';
  $('input-expiration').value = '';
  $('input-password').value = '';
  $('input-password-clear').checked = false;
  $('password-clear-row').style.display = 'none';
  $('input-tags').value = '';
  $('input-title').value = '';
  $('input-description').value = '';
  $('input-apple').value = '';
  $('input-google').value = '';
  $('input-redirect-query').checked = false;
  $('input-unsafe').checked = false;
  $('input-cloaking').checked = false;
}
function exitEditMode(clearForm) {
  const createBtn = $('create');
  createBtn.dataset.editing = 'false';
  delete createBtn.dataset.originalSlug;
  editingLink = null;
  const slugInput = $('input-slug');
  const randomBtn = $('generate-slug');
  slugInput.readOnly = false;
  slugInput.title = '';
  randomBtn.disabled = false;
  randomBtn.style.opacity = '';
  randomBtn.title = '';
  if (clearForm) {
    $('input-url').value = '';
    setSlugAuto(S.generateRandomSlug());
    clearAdvancedFields();
  }
  updateButtonText();
}
function showResult(shortLink) {
  const area = $('result-area');
  area.style.display = 'grid';
  area.dataset.shortUrl = shortLink;
  $('result').textContent = shortLink;
}
function showSuccessFeedback(text) {
  const feedback = $('success-feedback');
  $('success-text').textContent = text;
  feedback.style.display = 'block';
  feedback.style.opacity = '1';
  if (successTimer) clearTimeout(successTimer);
  successTimer = setTimeout(() => { feedback.style.display = 'none'; }, 3000);
}

function hideSlugHint() {
  const hint = $('slug-hint');
  if (hint) hint.style.display = 'none';
}
async function checkSlugAvailability() {
  const slug = $('input-slug').value.trim().toLowerCase();
  const hint = $('slug-hint');
  if (!hint) return;
  if ($('create').dataset.editing === 'true' || !slug || !S.isValidSlug(slug)) { hideSlugHint(); return; }
  const { host, token } = await readSettings();
  if (!S.isConfigured(host, token)) { hideSlugHint(); return; }
  try {
    const data = await apiCall(`api/link/query?slug=${encodeURIComponent(slug)}`);
    const exists = !!(data && (data.slug === slug || data.link?.slug === slug || data.url || data.link?.url));
    hint.textContent = exists ? t('slugTaken', 'That slug is already taken') : t('slugAvailable', 'Slug is available');
    hint.style.color = exists ? '#b91c1c' : '#059669';
    hint.style.display = 'block';
  } catch (error) {
    if (error?.status === 404) {
      hint.textContent = t('slugAvailable', 'Slug is available');
      hint.style.color = '#059669';
      hint.style.display = 'block';
    } else {
      hideSlugHint();
    }
  }
}

async function findExistingLinkForUrl(url) {
  try {
    const data = await apiCall('api/link/search', 'POST', { url });
    const links = Array.isArray(data) ? data : (Array.isArray(data?.links) ? data.links : []);
    return links.find((link) => link?.slug) || null;
  } catch (_) {
    return null; // Older backends without exact-URL search: proceed to create.
  }
}

async function createViaAPI() {
  if (creating) return;
  const { host, token } = await readSettings();
  if (!host || !String(host).trim()) {
    await showInfoDialog(t('titleSettings', 'Settings'), t('configureHostFirst', 'Please configure host in Settings.'), [{ id: 'open-settings', label: 'OK', primary: true }]);
    return;
  }
  if (!token || !String(token).trim()) {
    await showInfoDialog(t('titleSettings', 'Settings'), t('missingToken', 'Missing token. Please set it in Settings.'), [{ id: 'open-settings', label: 'OK', primary: true }]);
    return;
  }

  const inputUrl = $('input-url');
  const inputSlug = $('input-slug');
  const url = S.normalizeDestinationUrl(inputUrl.value);
  if (!url) {
    inputUrl.classList.add('error');
    inputUrl.focus();
    showToast(t('invalidUrl', 'Enter a valid http(s) URL'), 'error');
    return;
  }
  if (url.length > 16384) {
    inputUrl.classList.add('error');
    inputUrl.focus();
    showToast(t('urlTooLong', 'URL must be 16384 characters or less'), 'error');
    return;
  }
  inputUrl.classList.remove('error');
  inputUrl.value = url;

  let slug = inputSlug.value.trim().toLowerCase();
  inputSlug.value = slug;
  if (!slug) { slug = S.generateRandomSlug(); setSlugAuto(slug); }
  if (!S.isValidSlug(slug)) {
    $('slug-wrap').classList.add('error');
    inputSlug.focus();
    showToast(t('invalidSlug', 'Slug can only contain lowercase letters, numbers and hyphens'), 'error');
    return;
  }
  $('slug-wrap').classList.remove('error');

  const comment = $('input-comment').value.trim();
  const linkPassword = $('input-password').value;
  const clearPassword = $('input-password-clear').checked;
  const tags = [...new Set($('input-tags').value.split(',').map((tag) => tag.trim().toLowerCase()).filter(Boolean))];
  if (tags.length > 10 || tags.some((tag) => tag.length > 32)) {
    showToast(t('invalidTags', 'Up to 10 tags, each 32 characters or less'), 'error');
    return;
  }
  const linkTitle = $('input-title').value.trim();
  const linkDescription = $('input-description').value.trim();
  const appleRaw = $('input-apple').value.trim();
  const googleRaw = $('input-google').value.trim();
  const apple = appleRaw ? S.normalizeDestinationUrl(appleRaw) : '';
  const google = googleRaw ? S.normalizeDestinationUrl(googleRaw) : '';
  if ((appleRaw && !apple) || (googleRaw && !google)) {
    showToast(t('invalidUrl', 'Enter a valid http(s) URL'), 'error');
    return;
  }
  const expirationValue = $('input-expiration').value;
  let expiration;
  if (expirationValue) {
    const expirationMs = new Date(expirationValue).getTime();
    if (Number.isNaN(expirationMs) || expirationMs <= Date.now()) {
      $('input-expiration').classList.add('error');
      showToast(t('expirationPast', 'Expiration must be in the future'), 'error');
      return;
    }
    $('input-expiration').classList.remove('error');
    expiration = Math.floor(expirationMs / 1000);
  }

  const createBtn = $('create');
  const isEditing = createBtn.dataset.editing === 'true';
  const originalSlug = createBtn.dataset.originalSlug;

  if (!isEditing) {
    const existing = await findExistingLinkForUrl(url);
    if (existing) {
      const existingShort = S.joinApiUrl(host, existing.slug);
      const choice = await showInfoDialog(
        t('duplicateUrl', 'This URL already has a short link'),
        existingShort,
        [
          { id: 'cancel', label: t('cancel', 'Cancel') },
          { id: 'create-anyway', label: t('createAnyway', 'Create anyway') },
          { id: 'use-existing', label: t('useExisting', 'Use existing'), primary: true },
        ],
      );
      if (choice === 'cancel') return;
      if (choice === 'use-existing') {
        let copied = false;
        try { await navigator.clipboard.writeText(existingShort); copied = true; } catch (_) {}
        showResult(existingShort);
        showSuccessFeedback(copied ? t('createdAndCopied', 'Created and copied!') : t('createdOnly', 'Created!'));
        if (!copied) showToast(t('copyFailed', 'Copy failed — copy the link manually'), 'error');
        return;
      }
    }
  }
  const endpoint = isEditing ? 'api/link/edit' : 'api/link/create';
  const method = isEditing ? 'PUT' : 'POST';

  creating = true;
  createBtn.disabled = true;
  updateButtonText();
  try {
    let data = null;
    let usedSlug = slug;
    const maxAttempts = (!isEditing && slugIsAuto) ? 4 : 1;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      // On edit, start from the stored link's editable fields so dashboard-set
      // values (geo routing, OG image, domain...) survive the update.
      const EDITABLE_FIELDS = ['domain', 'title', 'description', 'image', 'favicon', 'apple', 'google', 'cloaking', 'redirectWithQuery', 'disableOg', 'proxy', 'unsafe', 'geo', 'tags'];
      const body = {};
      if (isEditing && editingLink) {
        EDITABLE_FIELDS.forEach((field) => { if (editingLink[field] !== undefined) body[field] = editingLink[field]; });
      }
      body.url = url;
      body.slug = usedSlug;
      body.comment = comment;
      if (expiration) body.expiration = expiration; else delete body.expiration;
      if (clearPassword) body.password = '';
      else if (linkPassword) body.password = linkPassword;
      else delete body.password; // omitting keeps the stored password on edit
      if (apple) body.apple = apple; else delete body.apple;
      if (google) body.google = google; else delete body.google;
      if (linkTitle) body.title = linkTitle; else delete body.title;
      if (linkDescription) body.description = linkDescription; else delete body.description;
      if (tags.length) body.tags = tags; else if (isEditing) body.tags = []; else delete body.tags;
      body.cloaking = !!$('input-cloaking').checked;
      if (isEditing) body.redirectWithQuery = !!$('input-redirect-query').checked;
      else if ($('input-redirect-query').checked) body.redirectWithQuery = true;
      else delete body.redirectWithQuery; // omit = follow the global setting
      body.unsafe = !!$('input-unsafe').checked;
      try {
        data = await apiCall(endpoint, method, body);
        break;
      } catch (error) {
        if (attempt < maxAttempts - 1 && S.isSlugConflict(error.status, error.message)) {
          usedSlug = S.generateRandomSlug();
          setSlugAuto(usedSlug);
          continue;
        }
        throw error;
      }
    }

    const shortLink = S.extractShortLink(data, host, usedSlug);
    let copied = false;
    try { await navigator.clipboard.writeText(shortLink); copied = true; } catch (_) {}
    showResult(shortLink);
    showSuccessFeedback(copied
      ? (isEditing ? t('updatedAndCopied', 'Updated and copied!') : t('createdAndCopied', 'Created and copied!'))
      : (isEditing ? t('updatedOnly', 'Updated!') : t('createdOnly', 'Created!')));
    if (!copied) showToast(t('copyFailed', 'Copy failed — copy the link manually'), 'error');

    linksFetchedAt = 0; // force a fresh list next time
    if (isEditing) {
      exitEditMode(false);
      $('input-url').value = '';
      setSlugAuto(S.generateRandomSlug());
      clearAdvancedFields();
    } else {
      $('input-url').value = '';
      setSlugAuto(S.generateRandomSlug());
      clearAdvancedFields();
      const showSupport = await bumpCreateCount();
      $('support-hint').style.display = showSupport ? 'block' : 'none';
    }
  } catch (error) {
    const message = error?.status === 423
      ? t('storageNotReady', 'Sink storage is not ready yet — try again shortly')
      : S.isSlugConflict(error.status, error.message)
        ? t('slugTaken', 'That slug is already taken')
        : `${t('failed', 'Failed')}: ${error?.message || error}`;
    showToast(message, 'error');
    if (S.isSlugConflict(error.status, error.message)) $('input-slug').focus();
  } finally {
    creating = false;
    createBtn.disabled = false;
    updateButtonText();
  }
}

/* ---------- links list ---------- */
function linkSortTime(link) {
  return S.toEpochMs(link?.createdAt) || S.toEpochMs(link?.updatedAt);
}
function sortLinksNewestFirst(links) {
  return [...links].sort((a, b) => {
    const diff = linkSortTime(b) - linkSortTime(a);
    if (diff !== 0) return diff;
    return String(b.id || b.slug || '').localeCompare(String(a.id || a.slug || ''));
  });
}
function formatDateTime(ts) {
  const ms = S.toEpochMs(ts);
  if (!ms) return '';
  try { return new Date(ms).toLocaleDateString(); } catch (_) { return ''; }
}
function faviconUrl(pageUrl) {
  try {
    return chrome.runtime.getURL(`/_favicon/?pageUrl=${encodeURIComponent(pageUrl)}&size=32`);
  } catch (_) { return ''; }
}
function removeLinkMenus() {
  document.querySelectorAll('.link-context-menu').forEach((menu) => menu.remove());
}

async function fetchLinksPage(cursor, pageSize = PAGE_SIZE) {
  const query = cursor
    ? `api/link/list?limit=${pageSize}&sort=newest&status=all&cursor=${encodeURIComponent(cursor)}`
    : `api/link/list?limit=${pageSize}&sort=newest&status=all`;
  const data = await apiCall(query);
  return { links: (data?.links || []).filter(Boolean), cursor: data?.cursor || null };
}

function localFilterLinks(query) {
  return loadedLinks.filter((link) =>
    String(link.slug || '').toLowerCase().includes(query)
    || String(link.url || '').toLowerCase().includes(query)
    || String(link.comment || '').toLowerCase().includes(query)
    || (Array.isArray(link.tags) && link.tags.some((tag) => String(tag).toLowerCase().includes(query))));
}
function filteredLinks() {
  const query = $('links-search').value.trim().toLowerCase();
  if (!query) return loadedLinks;
  if (searchResults) return searchResults;
  return localFilterLinks(query);
}
async function runServerSearch() {
  const query = $('links-search').value.trim();
  const mySeq = ++searchSeq;
  if (!query) { searchResults = null; paintLinksList(); return; }
  try {
    const data = await apiCall(`api/link/search?q=${encodeURIComponent(query)}&limit=200&status=all`);
    if (mySeq !== searchSeq) return;
    const links = Array.isArray(data) ? data : (Array.isArray(data?.links) ? data.links : null);
    if (!links) throw new Error('Unexpected search response');
    searchResults = sortLinksNewestFirst(links.filter((link) => link?.slug));
    paintLinksList();
    refreshLinkCountersFor(searchResults);
  } catch (_) {
    if (mySeq !== searchSeq) return;
    searchResults = null; // fall back to filtering the loaded list
    paintLinksList();
  }
}

async function refreshLinkCounters() {
  return refreshLinkCountersFor(loadedLinks);
}
async function refreshLinkCountersFor(links) {
  const ids = links.map((link) => link.id).filter(Boolean);
  if (!ids.length) return;
  const mySeq = ++countersSeq;
  try {
    const data = await apiCall(`api/stats/counters?id=${encodeURIComponent(ids.join(','))}`);
    if (mySeq !== countersSeq) return;
    const rows = Array.isArray(data) ? data : (Array.isArray(data?.data) ? data.data : []);
    rows.forEach((row) => {
      if (row?.id != null) linkVisits.set(String(row.id), Number(row.visits || 0));
    });
    document.querySelectorAll('[data-visits-for]').forEach((el) => {
      const visits = linkVisits.get(el.dataset.visitsFor);
      if (visits != null) {
        el.textContent = `${t('visits', 'Visits')}: ${visits}`;
        el.style.display = '';
      }
    });
  } catch (_) {
    // Counters are decorative; the list stays usable without them.
  }
}

function paintLinksList() {
  const listEl = $('links');
  removeLinkMenus();
  const links = filteredLinks();
  $('links-status').textContent = links.length
    ? `${links.length} / ${loadedLinks.length}`
    : (loadedLinks.length ? t('noLinks', 'No links.') : '');
  listEl.innerHTML = '';
  if (!links.length) {
    const empty = document.createElement('span');
    empty.style.cssText = 'font-size:12px;color:#6b7280;';
    empty.textContent = t('noLinks', 'No links.');
    listEl.appendChild(empty);
    return;
  }
  const fragment = document.createDocumentFragment();
  links.forEach((link) => fragment.appendChild(buildLinkItem(linksHost, link)));
  listEl.appendChild(fragment);
}

async function renderLinks(forceRefresh) {
  const mySeq = ++renderLinksSeq;
  const listEl = $('links');
  const { host, token } = await readSettings();
  linksHost = host;

  if (!S.isConfigured(host, token)) {
    const c = themeColors();
    listEl.innerHTML = '';
    const box = document.createElement('div');
    box.style.cssText = `display:flex;flex-direction:column;align-items:center;justify-content:center;padding:40px 20px;text-align:center;gap:16px;border:1px solid ${c.border};border-radius:14px;background:${c.cardBg};`;
    const text = document.createElement('div');
    text.style.cssText = `font-size:15px;font-weight:600;color:${c.text};`;
    text.textContent = t('configureHostFirst', 'Please configure host in Settings');
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn';
    btn.textContent = t('goToSettings', 'Go to Settings');
    btn.addEventListener('click', () => switchTab('settings'));
    box.append(text, btn);
    listEl.appendChild(box);
    $('links-status').textContent = '';
    return;
  }

  const cacheFresh = !forceRefresh && loadedLinks.length && (Date.now() - linksFetchedAt < LINKS_CACHE_TTL_MS);
  if (cacheFresh) { paintLinksList(); refreshLinkCounters(); return; }

  const dark = isDarkMode();
  listEl.innerHTML = `<div style="display:grid;gap:8px;"><div style="height:80px;background:linear-gradient(90deg,${dark ? '#252525' : '#f0f0f0'} 25%,${dark ? '#2A2A2A' : '#e0e0e0'} 50%,${dark ? '#252525' : '#f0f0f0'} 75%);background-size:200% 100%;animation:shimmer 1.5s infinite;border-radius:12px;"></div><div style="height:80px;background:linear-gradient(90deg,${dark ? '#252525' : '#f0f0f0'} 25%,${dark ? '#2A2A2A' : '#e0e0e0'} 50%,${dark ? '#252525' : '#f0f0f0'} 75%);background-size:200% 100%;animation:shimmer 1.5s infinite;border-radius:12px;"></div></div>`;

  try {
    // Paint the first page immediately, then merge the remaining pages.
    const bySlug = new Map();
    let page = await fetchLinksPage(null);
    if (mySeq !== renderLinksSeq) return;
    page.links.forEach((link) => { if (link.slug) bySlug.set(link.slug, link); });
    loadedLinks = sortLinksNewestFirst([...bySlug.values()]);
    linksCursor = page.cursor;
    paintLinksList();
    attachInfiniteScroll(listEl);

    let pages = 1;
    while (linksCursor && pages < MAX_PAGES) {
      page = await fetchLinksPage(linksCursor, 200);
      if (mySeq !== renderLinksSeq) return;
      page.links.forEach((link) => { if (link.slug) bySlug.set(link.slug, link); });
      linksCursor = page.cursor;
      pages++;
      loadedLinks = sortLinksNewestFirst([...bySlug.values()]);
      const scrollTop = listEl.scrollTop;
      paintLinksList();
      listEl.scrollTop = scrollTop;
    }
    linksFetchedAt = Date.now();
    refreshLinkCounters();
  } catch (error) {
    if (mySeq !== renderLinksSeq) return;
    listEl.innerHTML = '';
    const errEl = document.createElement('span');
    errEl.style.cssText = 'font-size:12px;color:#b91c1c;word-break:break-word;';
    errEl.textContent = `${t('failedToLoad', 'Failed to load')}: ${error?.message || error}`;
    listEl.appendChild(errEl);
  }
}

function attachInfiniteScroll(listEl) {
  if (listEl.dataset.scrollBound === 'true') return;
  listEl.dataset.scrollBound = 'true';
  let ticking = false;
  listEl.addEventListener('scroll', () => {
    if (ticking) return;
    ticking = true;
    setTimeout(async () => {
      ticking = false;
      if (isLoadingMore || !linksCursor) return;
      const nearBottom = listEl.scrollTop + listEl.clientHeight >= listEl.scrollHeight - 40;
      if (!nearBottom) return;
      isLoadingMore = true;
      $('links-status').textContent = t('loading', 'Loading...');
      try {
        const page = await fetchLinksPage(linksCursor, 200);
        linksCursor = page.cursor;
        const bySlug = new Map(loadedLinks.map((link) => [link.slug, link]));
        page.links.forEach((link) => { if (link.slug) bySlug.set(link.slug, link); });
        loadedLinks = sortLinksNewestFirst([...bySlug.values()]);
        const scrollTop = listEl.scrollTop;
        paintLinksList();
        listEl.scrollTop = scrollTop;
      } catch (error) {
        showToast(`${t('failed', 'Failed')}: ${error?.message || error}`, 'error');
      } finally {
        isLoadingMore = false;
      }
    }, 150);
  }, { passive: true });
}

function iconButton(svg, title, c) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.innerHTML = svg;
  btn.title = title;
  btn.style.cssText = `border:none;background:transparent;color:${c.textMuted};cursor:pointer;padding:4px;border-radius:4px;display:inline-flex;`;
  btn.addEventListener('mouseenter', () => { btn.style.background = c.hover; btn.style.color = c.textSecondary; });
  btn.addEventListener('mouseleave', () => { btn.style.background = 'transparent'; btn.style.color = c.textMuted; });
  return btn;
}

function buildLinkItem(host, link) {
  const c = themeColors();
  const item = document.createElement('div');
  item.className = 'card';
  item.style.cssText = `display:flex;flex-direction:column;padding:12px;gap:8px;cursor:pointer;max-width:100%;min-width:0;background:${c.cardBg};border:1px solid ${c.border};color:${c.text};`;
  item.addEventListener('mouseenter', () => { item.style.background = c.listItemHover; });
  item.addEventListener('mouseleave', () => { item.style.background = c.cardBg; });

  const topSection = document.createElement('div');
  topSection.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:8px;';
  const leftContent = document.createElement('div');
  leftContent.style.cssText = 'display:flex;align-items:center;gap:8px;flex:1;min-width:0;';

  const faviconContainer = document.createElement('div');
  faviconContainer.style.cssText = `display:inline-flex;align-items:center;justify-content:center;flex-shrink:0;overflow:hidden;height:32px;width:32px;border-radius:50%;background:${isDarkMode() ? '#2A2A2A' : '#f3f4f6'};color:${c.textMuted};`;
  const favicon = document.createElement('img');
  favicon.alt = '';
  favicon.style.cssText = 'height:100%;width:100%;object-fit:cover;';
  favicon.addEventListener('error', () => {
    faviconContainer.innerHTML = '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"></path><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"></path></svg>';
  });
  favicon.src = faviconUrl(link.url || '');
  faviconContainer.appendChild(favicon);

  const content = document.createElement('div');
  content.style.cssText = 'flex:1;overflow:hidden;min-width:0;';
  const shortUrlRow = document.createElement('div');
  shortUrlRow.style.cssText = 'display:flex;align-items:center;';
  const shortUrl = document.createElement('div');
  shortUrl.style.cssText = `font-weight:bold;line-height:1.25;color:${c.text};font-size:14px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;`;
  shortUrl.textContent = link.slug;
  shortUrl.title = `${host}${link.slug}`;

  const copyBtn = iconButton('<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect width="14" height="14" x="8" y="8" rx="2" ry="2"></rect><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"></path></svg>', t('copy', 'Copy'), c);
  copyBtn.addEventListener('click', async (e) => {
    e.stopPropagation();
    try {
      await navigator.clipboard.writeText(`${host}${link.slug}`);
      showToast(`${t('copied', 'Copied')}: ${host}${link.slug}`, 'success');
    } catch (_) {
      showToast(t('copyFailed', 'Copy failed — copy the link manually'), 'error');
    }
  });
  shortUrlRow.append(shortUrl, copyBtn);

  const description = document.createElement('p');
  description.style.cssText = `color:${c.textMuted};margin:0;font-size:13px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;`;
  description.textContent = link.comment || '';
  content.append(shortUrlRow, description);
  leftContent.append(faviconContainer, content);

  const actionButtons = document.createElement('div');
  actionButtons.style.cssText = 'display:flex;align-items:center;gap:4px;position:relative;';
  const qrBtn = iconButton('<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="5" height="5" x="3" y="3" rx="1"></rect><rect width="5" height="5" x="16" y="3" rx="1"></rect><rect width="5" height="5" x="3" y="16" rx="1"></rect><path d="M21 16h-3a2 2 0 0 0-2 2v3"></path><path d="M21 21v.01"></path><path d="M12 7v3a2 2 0 0 1-2 2H7"></path><path d="M3 12h.01"></path><path d="M12 3h.01"></path><path d="M12 16v.01"></path><path d="M16 12h1"></path><path d="M21 12v.01"></path><path d="M12 21v-1"></path></svg>', t('qrCode', 'QR Code'), c);
  qrBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    showQrDialog(`${host}${link.slug}`, link.slug);
  });

  const menuBtn = iconButton('<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="18" height="18" x="3" y="3" rx="2"></rect><path d="m16 10-4 4-4-4"></path></svg>', t('more', 'More'), c);

  const menu = document.createElement('div');
  menu.className = 'link-context-menu';
  menu.style.cssText = `position:fixed;background:${c.cardBg};color:${c.text};border:1px solid ${c.border};border-radius:6px;box-shadow:0 4px 12px rgba(0,0,0,0.15);z-index:9999;display:none;min-width:120px;overflow:hidden;`;
  const editBtn = document.createElement('button');
  editBtn.type = 'button';
  editBtn.textContent = t('edit', 'Edit');
  editBtn.style.cssText = `width:100%;padding:8px 12px;border:none;background:transparent;color:${c.text};text-align:left;cursor:pointer;font-size:12px;`;
  editBtn.addEventListener('mouseenter', () => { editBtn.style.background = c.hover; });
  editBtn.addEventListener('mouseleave', () => { editBtn.style.background = 'transparent'; });
  editBtn.addEventListener('click', (e) => { e.stopPropagation(); menu.style.display = 'none'; editLink(link); });
  const deleteBtn = document.createElement('button');
  deleteBtn.type = 'button';
  deleteBtn.textContent = t('delete', 'Delete');
  deleteBtn.style.cssText = `width:100%;padding:8px 12px;border:none;background:transparent;text-align:left;cursor:pointer;font-size:12px;color:#dc2626;`;
  deleteBtn.addEventListener('mouseenter', () => { deleteBtn.style.background = c.hover; });
  deleteBtn.addEventListener('mouseleave', () => { deleteBtn.style.background = 'transparent'; });
  deleteBtn.addEventListener('click', (e) => { e.stopPropagation(); menu.style.display = 'none'; deleteLink(link.slug); });
  menu.append(editBtn, deleteBtn);
  document.body.appendChild(menu);
  menu._menuBtn = menuBtn;

  menuBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    const isOpen = menu.style.display === 'block';
    document.querySelectorAll('.link-context-menu').forEach((m) => { m.style.display = 'none'; });
    if (isOpen) return;
    const rect = menuBtn.getBoundingClientRect();
    menu.style.display = 'block';
    const menuRect = menu.getBoundingClientRect();
    let top = rect.bottom + 4;
    let left = rect.right - menuRect.width;
    if (top + menuRect.height > window.innerHeight) top = Math.max(4, rect.top - menuRect.height - 4);
    if (left < 4) left = 4;
    if (left + menuRect.width > window.innerWidth - 4) left = window.innerWidth - menuRect.width - 4;
    menu.style.top = `${top}px`;
    menu.style.left = `${left}px`;
  });

  if (!document._menuClickHandler) {
    document._menuClickHandler = (e) => {
      document.querySelectorAll('.link-context-menu').forEach((m) => {
        if (m.style.display === 'block' && !m.contains(e.target) && !m._menuBtn?.contains(e.target)) m.style.display = 'none';
      });
    };
    document.addEventListener('click', document._menuClickHandler, true);
  }

  actionButtons.append(qrBtn, menuBtn);
  topSection.append(leftContent, actionButtons);

  const bottomSection = document.createElement('div');
  bottomSection.style.cssText = 'display:flex;width:100%;min-width:0;gap:6px;align-items:flex-start;';
  const makeDate = (svg, value) => {
    const span = document.createElement('span');
    span.style.cssText = 'display:inline-flex;align-items:center;line-height:1.25;white-space:nowrap;font-size:12px;';
    span.innerHTML = svg;
    const text = document.createElement('span');
    text.textContent = value;
    span.appendChild(text);
    return span;
  };
  const createdDate = makeDate('<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="margin-right:4px;color:#6b7280;"><path d="M8 2v4"></path><path d="M16 2v4"></path><rect width="18" height="18" x="3" y="4" rx="2"></rect><path d="M3 10h18"></path></svg>', formatDateTime(link.createdAt));
  bottomSection.appendChild(createdDate);
  if (link.expiration) {
    const separator = document.createElement('div');
    separator.style.cssText = `flex-shrink:0;background:${c.separator};width:1px;align-self:stretch;`;
    const expiresDate = makeDate('<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="margin-right:4px;color:#6b7280;"><path d="M5 22h14"></path><path d="M5 2h14"></path><path d="M17 22v-4.172a2 2 0 0 0-.586-1.414L12 12l-4.414 4.414A2 2 0 0 0 7 17.828V22"></path><path d="M7 2v4.172a2 2 0 0 0 .586 1.414L12 12l4.414-4.414A2 2 0 0 0 17 6.172V2"></path></svg>', formatDateTime(link.expiration));
    bottomSection.append(separator, expiresDate);
  }
  const separator2 = document.createElement('div');
  separator2.style.cssText = `flex-shrink:0;background:${c.separator};width:1px;align-self:stretch;`;
  const visitsEl = document.createElement('span');
  visitsEl.style.cssText = `color:${c.textMuted};font-size:12px;white-space:nowrap;display:none;`;
  if (link.id != null) {
    visitsEl.dataset.visitsFor = String(link.id);
    const known = linkVisits.get(String(link.id));
    if (known != null) {
      visitsEl.textContent = `${t('visits', 'Visits')}: ${known}`;
      visitsEl.style.display = '';
    }
  }
  const longUrl = document.createElement('span');
  longUrl.className = 'link-long-url';
  longUrl.style.cssText = `color:${c.textMuted};font-size:12px;line-height:1.2;flex:1 1 auto;min-width:0;word-break:break-all;overflow:hidden;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;`;
  longUrl.textContent = link.url || '';
  longUrl.title = link.url || '';
  bottomSection.append(separator2, visitsEl, longUrl);

  item.append(topSection, bottomSection);
  item.addEventListener('click', (e) => {
    if (e.target.closest('button') || e.target.closest('.link-context-menu')) return;
    if (window.getSelection()?.toString()) return;
    showAnalytics(link.slug);
  });
  return item;
}

async function editLink(link) {
  switchTab('create');
  editingLink = { ...link };
  $('input-url').value = link.url || '';
  $('input-slug').value = link.slug || '';
  slugIsAuto = false;
  $('input-comment').value = link.comment || '';
  $('input-password').value = '';
  $('input-password-clear').checked = false;
  $('password-clear-row').style.display = 'flex';
  $('input-tags').value = Array.isArray(link.tags) ? link.tags.join(', ') : '';
  $('input-title').value = link.title || '';
  $('input-description').value = link.description || '';
  $('input-apple').value = link.apple || '';
  $('input-google').value = link.google || '';
  $('input-redirect-query').checked = !!link.redirectWithQuery;
  $('input-unsafe').checked = !!link.unsafe;
  $('input-cloaking').checked = !!link.cloaking;
  const expirationMs = S.toEpochMs(link.expiration);
  $('input-expiration').value = expirationMs ? S.toLocalDateTimeValue(expirationMs) : '';
  if (link.comment || expirationMs || link.apple || link.google || link.redirectWithQuery || link.unsafe || link.cloaking || link.title || link.description || (Array.isArray(link.tags) && link.tags.length)) {
    $('advanced-options').style.display = 'grid';
    $('toggle-advanced').textContent = t('simple', 'Simple');
  }
  const slugInput = $('input-slug');
  const randomBtn = $('generate-slug');
  slugInput.readOnly = true;
  slugInput.title = t('slugCannotChange', 'This option cannot be changed');
  randomBtn.disabled = true;
  randomBtn.style.opacity = '0.5';
  randomBtn.title = t('randomDisabled', 'This option cannot be changed');
  const createBtn = $('create');
  createBtn.dataset.editing = 'true';
  createBtn.dataset.originalSlug = link.slug;
  updateButtonText();
  showToast(`${t('editing', 'Editing')}: ${link.slug}`);
}

async function deleteLink(slug) {
  const confirmed = await showInfoDialog(
    t('deleteLink', 'Delete Link'),
    `${t('confirmDelete', 'Are you sure you want to delete')} "${slug}"${t('confirmDeleteSuffix', '? This action cannot be undone.')}`,
    [
      { id: 'cancel', label: t('cancel', 'Cancel') },
      { id: 'confirm', label: t('delete', 'Delete'), primary: true },
    ],
  );
  if (confirmed !== 'confirm') return;
  try {
    await apiCall('api/link/delete', 'POST', { slug });
    loadedLinks = loadedLinks.filter((link) => link.slug !== slug);
    paintLinksList();
    showToast(`${t('linkDeleted', 'Deleted')}: ${slug}`, 'success');
    renderLinks(true);
  } catch (error) {
    showToast(`${t('failed', 'Failed')}: ${error?.message || error}`, 'error');
  }
}

/* ---------- analytics ---------- */
async function showAnalytics(slug) {
  const mySeq = ++analyticsSeq;
  switchTab('analytics');
  const err = $('analytics-error');
  err.style.display = 'none';
  err.textContent = '';
  if (slug) lastSelectedSlug = slug;
  $('analytics-title').textContent = slug
    ? `${t('titleAnalytics', 'Analytics')}: ${slug}`
    : t('analyticsAllLinks', 'Analytics: All links');
  $('metric-visits').textContent = '...';
  $('metric-visitors').textContent = '...';
  $('metric-referers').textContent = '...';
  drawSparkline($('chart'), [], []);

  try {
    const { host, token } = await readSettings();
    if (!S.isConfigured(host, token)) {
      if (mySeq !== analyticsSeq) return;
      err.style.display = 'block';
      err.textContent = t('configureHostFirst', 'Please configure host in Settings.');
      $('metric-visits').textContent = '-';
      $('metric-visitors').textContent = '-';
      $('metric-referers').textContent = '-';
      return;
    }
    const params = new URLSearchParams();
    if (slug) params.set('slug', slug);
    const viewsParams = new URLSearchParams({
      unit: 'day',
      clientTimezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'Etc/UTC',
      ...(slug ? { slug } : {}),
    });
    const [countersData, viewsData] = await Promise.all([
      apiCall(`api/stats/counters?${params.toString()}`).catch(() => null),
      apiCall(`api/stats/views?${viewsParams.toString()}`).catch(() => null),
    ]);
    if (mySeq !== analyticsSeq) return;

    if (countersData) {
      let row = null;
      if (Array.isArray(countersData)) row = countersData[0] || null;
      else if (Array.isArray(countersData.data)) row = countersData.data[0] || null;
      else if (typeof countersData === 'object') row = countersData;
      $('metric-visits').textContent = row?.visits ?? '0';
      $('metric-visitors').textContent = row?.visitors ?? '0';
      $('metric-referers').textContent = row?.referers ?? '0';
    } else {
      $('metric-visits').textContent = '-';
      $('metric-visitors').textContent = '-';
      $('metric-referers').textContent = '-';
      err.style.display = 'block';
      err.textContent = t('failedToLoad', 'Failed to load');
    }

    if (viewsData) {
      const points = Array.isArray(viewsData) ? viewsData : (Array.isArray(viewsData.data) ? viewsData.data : []);
      const values = points.map((p) => Number(p.visits || 0));
      const labels = points.map((p, i) => {
        const ms = S.toEpochMs(p.time ?? p.date ?? p.timestamp ?? p.createdAt);
        if (ms) return new Date(ms).toLocaleDateString();
        const d = new Date(Date.now() - (values.length - 1 - i) * 24 * 3600 * 1000);
        return d.toLocaleDateString();
      });
      drawSparkline($('chart'), values, labels);
    } else if (!err.textContent) {
      err.style.display = 'block';
      err.textContent = t('failedToLoad', 'Failed to load');
    }
  } catch (error) {
    if (mySeq !== analyticsSeq) return;
    err.style.display = 'block';
    err.textContent = `${t('failed', 'Failed')}: ${error?.message || error}`;
    $('metric-visits').textContent = '-';
    $('metric-visitors').textContent = '-';
    $('metric-referers').textContent = '-';
  }
}

const chartState = new WeakMap();
function setupCanvas(canvas) {
  const rect = canvas.getBoundingClientRect();
  const dpr = window.devicePixelRatio || 1;
  const cssWidth = rect.width || 280;
  const cssHeight = rect.height || 80;
  canvas.width = Math.round(cssWidth * dpr);
  canvas.height = Math.round(cssHeight * dpr);
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return { ctx, w: cssWidth, h: cssHeight };
}
function drawSparklineBase(canvas, values) {
  if (!canvas?.getContext) return;
  const { ctx, w, h } = setupCanvas(canvas);
  ctx.clearRect(0, 0, w, h);
  if (!values?.length) {
    ctx.fillStyle = isDarkMode() ? '#9aa1ac' : '#94a3b8';
    ctx.fillText('No data', 8, h / 2);
    return;
  }
  const max = Math.max(...values) || 1;
  const step = values.length > 1 ? w / (values.length - 1) : 0;
  const point = (i) => ({
    x: values.length > 1 ? i * step : w / 2,
    y: h - (values[i] / max) * (h - 8) - 4,
  });
  const gradient = ctx.createLinearGradient(0, 0, 0, h);
  gradient.addColorStop(0, themeColors().chartFillTop);
  gradient.addColorStop(1, 'rgba(17,24,39,0)');
  ctx.beginPath();
  values.forEach((_, i) => {
    const { x, y } = point(i);
    if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
  });
  if (values.length > 1) {
    ctx.lineTo(w, h);
    ctx.lineTo(0, h);
    ctx.closePath();
    ctx.fillStyle = gradient;
    ctx.fill();
    ctx.beginPath();
    values.forEach((_, i) => {
      const { x, y } = point(i);
      if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    });
  }
  ctx.strokeStyle = themeColors().chartStroke;
  ctx.lineWidth = 2;
  ctx.stroke();
  if (values.length === 1) {
    const { x, y } = point(0);
    ctx.fillStyle = themeColors().chartStroke;
    ctx.beginPath();
    ctx.arc(x, y, 3.5, 0, Math.PI * 2);
    ctx.fill();
  }
}
function drawSparkline(canvas, values, labels = []) {
  drawSparklineBase(canvas, values);
  if (!canvas) return;
  chartState.set(canvas, { values, labels });
  if (canvas.dataset.interactive) return;
  canvas.dataset.interactive = 'true';
  if (canvas.parentElement && getComputedStyle(canvas.parentElement).position === 'static') {
    canvas.parentElement.style.position = 'relative';
  }
  const tooltip = document.createElement('div');
  tooltip.style.cssText = 'position:absolute;pointer-events:none;background:#0F0F0F;color:#fff;font-size:11px;padding:4px 6px;border-radius:6px;box-shadow:0 4px 10px rgba(0,0,0,0.15);transform:translate(-50%,-140%);display:none;white-space:nowrap;';
  canvas.parentElement?.appendChild(tooltip);
  canvas.addEventListener('mousemove', (ev) => {
    const state = chartState.get(canvas);
    if (!state?.values?.length) return;
    const rect = canvas.getBoundingClientRect();
    const ratio = (ev.clientX - rect.left) / (rect.width || 1);
    let idx = Math.round(ratio * (state.values.length - 1));
    idx = Math.max(0, Math.min(state.values.length - 1, idx));
    tooltip.style.left = `${state.values.length > 1 ? (idx / (state.values.length - 1)) * rect.width : rect.width / 2}px`;
    tooltip.style.top = '0px';
    tooltip.textContent = state.labels[idx] ? `${state.labels[idx]} · ${state.values[idx]}` : `${state.values[idx]}`;
    tooltip.style.display = 'block';
    drawSparklineBase(canvas, state.values);
    const { ctx, w, h } = setupCanvas(canvas);
    const max = Math.max(...state.values) || 1;
    const x = state.values.length > 1 ? (idx / (state.values.length - 1)) * w : w / 2;
    const y = h - (state.values[idx] / max) * (h - 8) - 4;
    ctx.strokeStyle = isDarkMode() ? 'rgba(229,231,235,0.25)' : 'rgba(17,24,39,0.25)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(x, 0); ctx.lineTo(x, h);
    ctx.moveTo(0, y); ctx.lineTo(w, y);
    ctx.stroke();
    ctx.fillStyle = themeColors().chartStroke;
    ctx.beginPath();
    ctx.arc(x, y, 3, 0, Math.PI * 2);
    ctx.fill();
  });
  canvas.addEventListener('mouseleave', () => {
    tooltip.style.display = 'none';
    const state = chartState.get(canvas);
    if (state) drawSparklineBase(canvas, state.values);
  });
}

/* ---------- tabs ---------- */
const TABS = ['create', 'links', 'analytics', 'settings'];
function switchTab(name) {
  TABS.forEach((tabName) => {
    const btn = document.querySelector(`[data-tab="${tabName}"]`);
    const panel = $(`panel-${tabName}`);
    if (!btn || !panel) return;
    const active = tabName === name;
    panel.style.display = active ? 'block' : 'none';
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', active ? 'true' : 'false');
  });
  if (name !== 'create') $('support-hint').style.display = 'none';
}

async function updateHostPrefix() {
  const { host } = await readSettings();
  const prefix = $('host-prefix');
  const full = host || 'https://example.com/';
  prefix.textContent = full.replace(/^https?:\/\//i, '');
  prefix.title = full;
}
async function getActiveTabUrl() {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    return tab?.url || '';
  } catch (_) { return ''; }
}
async function autofillFromActiveTab() {
  const { autoDetectUrl } = await readSettings();
  const inputUrl = $('input-url');
  if (skipAutofillOnce || !autoDetectUrl || inputUrl.value.trim()) return;
  const activeUrl = await getActiveTabUrl();
  if (activeUrl && /^https?:\/\//i.test(activeUrl)) {
    inputUrl.value = activeUrl;
    inputUrl.classList.remove('error');
  }
}

/* ---------- settings UI ---------- */
async function loadSettingsIntoForm() {
  const { host, token, autoDetectUrl, showContextMenu, themeMode: mode } = await readSettings(true);
  $('setting-host').value = host || '';
  $('setting-token').value = token || '';
  $('setting-auto-detect').checked = !!autoDetectUrl;
  $('setting-show-context').checked = !!showContextMenu;
  $('setting-theme').value = mode || 'auto';
  $('setting-status').textContent = '';
}
function readSettingsForm() {
  const rawHost = $('setting-host').value.trim();
  const normalizedHost = rawHost ? S.normalizeHostUrl(rawHost) : '';
  return {
    rawHost,
    normalizedHost,
    token: $('setting-token').value.trim(),
    autoDetectUrl: !!$('setting-auto-detect').checked,
    showContextMenu: !!$('setting-show-context').checked,
    themeMode: $('setting-theme').value || 'auto',
  };
}
async function saveSettingsForm() {
  const status = $('setting-status');
  const form = readSettingsForm();
  if (form.rawHost && (!form.normalizedHost || !S.validateHostUrl(form.normalizedHost))) {
    status.textContent = t('invalidHost', 'Invalid host format');
    return false;
  }
  if (form.normalizedHost) $('setting-host').value = form.normalizedHost;
  await writeSettings({
    host: form.normalizedHost, token: form.token,
    autoDetectUrl: form.autoDetectUrl, showContextMenu: form.showContextMenu, themeMode: form.themeMode,
  });
  applyTheme();
  await updateHostPrefix();
  linksFetchedAt = 0;
  let granted = true;
  if (form.normalizedHost) granted = await requestHostAccess(form.normalizedHost);
  await refreshConfigBanners();
  status.textContent = granted ? t('saved', 'Saved') : `${t('saved', 'Saved')} · ${t('accessNeeded', 'Access to your Sink host is needed.')}`;
  chrome.runtime.sendMessage({ type: 'updateContextMenu' }).catch(() => {});
  return true;
}

/* ---------- events ---------- */
function bindEvents() {
  $('create').addEventListener('click', (e) => { e.preventDefault(); createViaAPI(); });
  $('generate-slug').addEventListener('click', () => { setSlugAuto(S.generateRandomSlug()); hideSlugHint(); });
  $('input-slug').addEventListener('blur', () => checkSlugAvailability());
  $('ai-preview').addEventListener('click', async () => {
    const url = S.normalizeDestinationUrl($('input-url').value);
    if (!url) {
      $('input-url').classList.add('error');
      $('input-url').focus();
      showToast(t('invalidUrl', 'Enter a valid http(s) URL'), 'error');
      return;
    }
    const btn = $('ai-preview');
    btn.disabled = true;
    try {
      const locale = chrome.i18n.getUILanguage ? chrome.i18n.getUILanguage() : '';
      const data = await apiCall(`api/link/og-ai?url=${encodeURIComponent(url)}${locale ? `&locale=${encodeURIComponent(locale)}` : ''}`);
      const title = data?.title || data?.data?.title || '';
      const description = data?.description || data?.data?.description || '';
      if (title) $('input-title').value = String(title).slice(0, 256);
      if (description) $('input-description').value = String(description).slice(0, 2048);
      if (!title && !description) showToast(t('failed', 'Failed'), 'error');
    } catch (error) {
      showToast(`${t('failed', 'Failed')}: ${error?.message || error}`, 'error');
    } finally {
      btn.disabled = false;
    }
  });
  $('input-slug').addEventListener('dblclick', () => {
    if (!$('input-slug').readOnly) setSlugAuto(S.generateRandomSlug());
  });
  $('input-slug').addEventListener('input', () => {
    slugIsAuto = false;
    $('slug-wrap').classList.remove('error');
  });
  ['input-url', 'input-slug', 'input-comment', 'input-password', 'input-apple', 'input-google'].forEach((id) => {
    $(id).addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); createViaAPI(); }
    });
  });
  $('input-url').addEventListener('focus', () => {
    $('input-url').select();
  });
  $('input-url').addEventListener('input', () => $('input-url').classList.remove('error'));
  $('input-expiration').addEventListener('input', () => $('input-expiration').classList.remove('error'));

  $('toggle-advanced').addEventListener('click', async () => {
    const advanced = $('advanced-options');
    const show = advanced.style.display === 'none';
    advanced.style.display = show ? 'grid' : 'none';
    $('toggle-advanced').textContent = show ? t('simple', 'Simple') : t('advanced', 'Advanced');
    if (show) $('input-expiration').min = S.toLocalDateTimeValue(Date.now());
    await chrome.storage.local.set({ showAdvanced: show });
  });

  $('btn-copy-result').addEventListener('click', async () => {
    const shortUrl = $('result-area').dataset.shortUrl;
    if (!shortUrl) return;
    try {
      await navigator.clipboard.writeText(shortUrl);
      showToast(`${t('copied', 'Copied')}: ${shortUrl}`, 'success');
    } catch (_) {
      showToast(t('copyFailed', 'Copy failed — copy the link manually'), 'error');
    }
  });
  $('btn-qr-result').addEventListener('click', () => {
    const shortUrl = $('result-area').dataset.shortUrl;
    if (shortUrl) showQrDialog(shortUrl, shortUrl.split('/').pop());
  });
  $('btn-open-result').addEventListener('click', () => {
    const shortUrl = $('result-area').dataset.shortUrl;
    if (shortUrl) chrome.tabs.create({ url: shortUrl });
  });

  $('open').addEventListener('click', async () => {
    if ($('create').dataset.editing === 'true') {
      exitEditMode(true);
      $('result-area').style.display = 'none';
      skipAutofillOnce = true;
      switchTab('create');
      return;
    }
    const { host } = await readSettings();
    if (!host || !String(host).trim()) {
      await showInfoDialog(t('titleSettings', 'Settings'), t('configureHostFirst', 'Please configure host in Settings.'), [{ id: 'open-settings', label: 'OK', primary: true }]);
      return;
    }
    await chrome.tabs.create({ url: S.joinApiUrl(host, 'dashboard/links') });
  });

  $('config-banner-btn').addEventListener('click', () => { loadSettingsIntoForm(); switchTab('settings'); });
  $('access-banner-btn').addEventListener('click', async () => {
    const { host } = await readSettings();
    const granted = await requestHostAccess(host);
    await refreshConfigBanners();
    if (granted) showToast(t('saved', 'Saved'), 'success');
  });

  $('tab-create').addEventListener('click', async () => {
    if ($('create').dataset.editing !== 'true') {
      if (!$('input-slug').value.trim()) setSlugAuto(S.generateRandomSlug());
      await autofillFromActiveTab();
    }
    skipAutofillOnce = false;
    lastSelectedSlug = null;
    switchTab('create');
  });
  $('tab-links').addEventListener('click', () => {
    lastSelectedSlug = null;
    switchTab('links');
    renderLinks(false);
  });
  $('tab-analytics').addEventListener('click', () => showAnalytics(lastSelectedSlug));
  $('tab-settings').addEventListener('click', async () => {
    lastSelectedSlug = null;
    await loadSettingsIntoForm();
    switchTab('settings');
  });

  $('links-search').addEventListener('input', () => {
    searchResults = null;
    paintLinksList();
    if (searchTimer) clearTimeout(searchTimer);
    searchTimer = setTimeout(runServerSearch, 300);
  });
  $('refresh').addEventListener('click', () => renderLinks(true));

  $('setting-host').addEventListener('blur', () => {
    const rawHost = $('setting-host').value.trim();
    if (!rawHost) return;
    const normalizedHost = S.normalizeHostUrl(rawHost);
    if (normalizedHost && S.validateHostUrl(normalizedHost)) {
      $('setting-host').value = normalizedHost;
      $('setting-status').textContent = `Normalized: ${normalizedHost}`;
      setTimeout(() => { if ($('setting-status').textContent.startsWith('Normalized:')) $('setting-status').textContent = ''; }, 2000);
    }
  });
  $('setting-token-toggle').addEventListener('click', () => {
    const input = $('setting-token');
    const showing = input.type === 'text';
    input.type = showing ? 'password' : 'text';
    $('setting-token-toggle').textContent = showing ? t('showToken', 'Show') : t('hideToken', 'Hide');
  });
  $('setting-theme').addEventListener('change', async () => {
    themeMode = $('setting-theme').value || 'auto';
    applyTheme();
    await writeSettings({ themeMode });
  });
  $('setting-save').addEventListener('click', async () => {
    $('setting-save').disabled = true;
    try { await saveSettingsForm(); } finally { $('setting-save').disabled = false; }
  });
  $('setting-test').addEventListener('click', async () => {
    const status = $('setting-status');
    const form = readSettingsForm();
    if (!form.rawHost) { status.textContent = t('enterHostFirst', 'Please enter a host first'); return; }
    if (!form.token) { status.textContent = t('enterTokenFirst', 'Please enter a valid token first'); return; }
    if (!form.normalizedHost || !S.validateHostUrl(form.normalizedHost)) { status.textContent = t('invalidHost', 'Invalid host format'); return; }
    $('setting-host').value = form.normalizedHost;
    status.textContent = t('testing', 'Testing...');
    $('setting-test').disabled = true;
    try {
      await requestHostAccess(form.normalizedHost);
      await testConnection(form.normalizedHost, form.token);
      await writeSettings({
        host: form.normalizedHost, token: form.token,
        autoDetectUrl: form.autoDetectUrl, showContextMenu: form.showContextMenu, themeMode: form.themeMode,
      });
      applyTheme();
      await updateHostPrefix();
      linksFetchedAt = 0;
      await refreshConfigBanners();
      status.textContent = t('testSaved', 'OK — settings saved');
    } catch (error) {
      status.textContent = `${t('failed', 'Failed')}: ${error?.message || error}`;
    } finally {
      $('setting-test').disabled = false;
    }
  });

  try {
    window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
      if (themeMode === 'auto') applyTheme();
    });
  } catch (_) {}
}

/* ---------- init ---------- */
localizePage();
bindEvents();
(async () => {
  await migrateLegacySupportCounters();
  await readSettings(true);
  applyTheme();
  await updateHostPrefix();
  await refreshConfigBanners();
  setSlugAuto(S.generateRandomSlug());
  await autofillFromActiveTab();
  const { showAdvanced } = await chrome.storage.local.get({ showAdvanced: false });
  if (showAdvanced) {
    $('advanced-options').style.display = 'grid';
    $('toggle-advanced').textContent = t('simple', 'Simple');
    $('input-expiration').min = S.toLocalDateTimeValue(Date.now());
  }
  switchTab('create');
})();
