'use strict';
const S = window.SinkShared;
const $ = (id) => document.getElementById(id);
const t = (key, fallback) => chrome.i18n.getMessage(key) || fallback || key;

function localizePage() {
  const getMsg = (key) => chrome.i18n.getMessage(key) || '';
  document.querySelectorAll('body *').forEach((el) => {
    el.childNodes.forEach((node) => {
      if (node.nodeType === 3 && node.nodeValue.includes('__MSG_')) {
        node.nodeValue = node.nodeValue.replace(/__MSG_([A-Za-z0-9_-]+)__/g, (m, k) => getMsg(k) || m);
      }
    });
  });
}

function applyTheme(mode) {
  let dark = false;
  if (mode === 'dark') dark = true;
  else if (mode === 'light') dark = false;
  else { try { dark = window.matchMedia('(prefers-color-scheme: dark)').matches; } catch (_) {} }
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
}

function setStatus(text, kind) {
  const status = $('status');
  status.textContent = text;
  status.className = kind || 'muted';
}

async function fetchWithTimeout(url, options) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try { return await fetch(url, { ...options, signal: controller.signal }); }
  finally { clearTimeout(timer); }
}

async function requestHostAccess(host) {
  const pattern = S.hostOriginPattern(host);
  if (!pattern || !chrome.permissions?.request) return true;
  try {
    const has = await chrome.permissions.contains({ origins: [pattern] });
    if (has) return true;
    return await chrome.permissions.request({ origins: [pattern] });
  } catch (_) { return false; }
}

function readForm() {
  const rawHost = $('host').value.trim();
  return {
    rawHost,
    normalizedHost: rawHost ? S.normalizeHostUrl(rawHost) : '',
    token: $('token').value.trim(),
    autoDetectUrl: !!$('auto-detect').checked,
    showContextMenu: !!$('show-context').checked,
    themeMode: $('theme').value || 'auto',
  };
}

async function persist(form) {
  await chrome.storage.local.set({
    host: form.normalizedHost,
    token: form.token,
    autoDetectUrl: form.autoDetectUrl,
    showContextMenu: form.showContextMenu,
    themeMode: form.themeMode,
  });
  chrome.runtime.sendMessage({ type: 'updateContextMenu' }).catch(() => {});
}

async function load() {
  const { host, token, autoDetectUrl, showContextMenu, themeMode } = await chrome.storage.local.get({
    host: '', token: '', autoDetectUrl: true, showContextMenu: true, themeMode: 'auto',
  });
  $('host').value = host || '';
  $('token').value = token || '';
  $('auto-detect').checked = !!autoDetectUrl;
  $('show-context').checked = !!showContextMenu;
  $('theme').value = themeMode || 'auto';
  applyTheme(themeMode || 'auto');
}

async function save() {
  const form = readForm();
  if (!form.rawHost) { setStatus(t('enterHostFirst', 'Please enter a host first'), 'err'); return; }
  if (!form.normalizedHost || !S.validateHostUrl(form.normalizedHost)) {
    setStatus(t('invalidHost', 'Invalid host format'), 'err');
    return;
  }
  $('host').value = form.normalizedHost;
  $('save').disabled = true;
  try {
    await persist(form);
    const granted = await requestHostAccess(form.normalizedHost);
    setStatus(granted ? `${t('saved', 'Saved')}: ${form.normalizedHost}` : `${t('saved', 'Saved')} · ${t('accessNeeded', 'Access to your Sink host is needed.')}`, granted ? 'ok' : 'err');
  } finally {
    $('save').disabled = false;
  }
}

async function test() {
  const form = readForm();
  if (!form.rawHost) { setStatus(t('enterHostFirst', 'Please enter a host first'), 'err'); return; }
  if (!form.token) { setStatus(t('enterTokenFirst', 'Please enter a valid token first'), 'err'); return; }
  if (!form.normalizedHost || !S.validateHostUrl(form.normalizedHost)) {
    setStatus(t('invalidHost', 'Invalid host format'), 'err');
    return;
  }
  $('host').value = form.normalizedHost;
  setStatus(t('testing', 'Testing...'));
  $('test').disabled = true;
  try {
    await requestHostAccess(form.normalizedHost);
    const headers = { 'Authorization': `Bearer ${form.token}` };
    let response = await fetchWithTimeout(S.joinApiUrl(form.normalizedHost, 'api/link/list?limit=1'), {
      method: 'GET', headers, credentials: 'omit',
    });
    if (response.status === 404) {
      response = await fetchWithTimeout(S.joinApiUrl(form.normalizedHost, 'api/verify'), {
        method: 'GET', headers, credentials: 'omit',
      });
    }
    if (!response.ok) throw new Error(S.parseApiError(response.status, await response.text()));
    await persist(form);
    setStatus(t('testSaved', 'OK — settings saved'), 'ok');
  } catch (error) {
    setStatus(`${t('failed', 'Failed')}: ${error?.message || error}`, 'err');
  } finally {
    $('test').disabled = false;
  }
}

localizePage();
$('save').addEventListener('click', save);
$('test').addEventListener('click', test);
$('token-toggle').addEventListener('click', () => {
  const input = $('token');
  const showing = input.type === 'text';
  input.type = showing ? 'password' : 'text';
  $('token-toggle').textContent = showing ? t('showToken', 'Show') : t('hideToken', 'Hide');
});
$('theme').addEventListener('change', async () => {
  applyTheme($('theme').value);
  await chrome.storage.local.set({ themeMode: $('theme').value || 'auto' });
});
$('host').addEventListener('blur', () => {
  const rawHost = $('host').value.trim();
  if (!rawHost) return;
  const normalizedHost = S.normalizeHostUrl(rawHost);
  if (normalizedHost && S.validateHostUrl(normalizedHost)) $('host').value = normalizedHost;
});
try {
  window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => applyTheme($('theme').value));
} catch (_) {}
load();
