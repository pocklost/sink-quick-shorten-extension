importScripts('shared.js');

const S = self.SinkShared;
const MENU_ID = 'sink_quick_shorten_menu';
const FETCH_TIMEOUT_MS = 15000;
const MAX_SLUG_RETRIES = 5;

async function readSettings() {
  const { host, token, autoDetectUrl, showContextMenu } = await chrome.storage.local.get({
    host: '', token: '', autoDetectUrl: true, showContextMenu: true,
  });
  return { host: S.normalizeHostUrl(host) || host, token, autoDetectUrl, showContextMenu };
}

function msg(key, fallback) {
  return chrome.i18n.getMessage(key) || fallback;
}

async function ensureContextMenuCreated() {
  try {
    const { showContextMenu } = await readSettings();
    await chrome.contextMenus.removeAll();
    if (!showContextMenu) return;
    await chrome.contextMenus.create({
      id: MENU_ID,
      title: msg('contextMenuTitle', 'Quick Shorten with Sink'),
      contexts: ['page', 'selection', 'link'],
    });
  } catch (_) {
    // removeAll/create can race on rapid toggles; the next settings change retries.
  }
}

chrome.runtime.onInstalled.addListener(async () => {
  const cfg = await chrome.storage.local.get({ autoDetectUrl: undefined, showContextMenu: undefined, themeMode: undefined });
  const init = {};
  if (typeof cfg.autoDetectUrl === 'undefined') init.autoDetectUrl = true;
  if (typeof cfg.showContextMenu === 'undefined') init.showContextMenu = true;
  if (typeof cfg.themeMode === 'undefined') init.themeMode = 'auto';
  if (Object.keys(init).length) await chrome.storage.local.set(init);
  await ensureContextMenuCreated();
});

chrome.runtime.onStartup?.addListener?.(() => { ensureContextMenuCreated(); });

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.showContextMenu) ensureContextMenuCreated();
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || typeof message.type !== 'string') return false;
  if (message.type === 'updateContextMenu') {
    ensureContextMenuCreated().then(() => sendResponse({ ok: true }));
    return true;
  }
  if (message.type === 'apiRequest') {
    handleApiRequest(message).then(sendResponse);
    return true;
  }
  if (message.type === 'openPopup') {
    openPopupSafe().then((ok) => sendResponse({ ok }));
    return true;
  }
  sendResponse({ success: false, error: 'Unknown message type' });
  return false;
});

async function fetchWithTimeout(url, options) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

function friendlyFetchError(error) {
  if (error?.name === 'AbortError') return 'Request timed out';
  return error?.message || String(error);
}

async function handleApiRequest(message) {
  try {
    const { host, token } = await readSettings();
    if (!host || !String(host).trim()) return { success: false, error: 'Host not configured' };
    if (!token || !String(token).trim()) return { success: false, error: 'Token not configured' };

    const { endpoint, method = 'GET', body } = message;
    if (!endpoint || typeof endpoint !== 'string') return { success: false, error: 'No endpoint specified' };
    // Only relative API paths on the configured host; never send the token elsewhere.
    if (/^[a-z][a-z0-9+.-]*:/i.test(endpoint) || endpoint.startsWith('//')) {
      return { success: false, error: 'Invalid endpoint' };
    }
    const allowedMethods = ['GET', 'POST', 'PUT', 'DELETE'];
    const safeMethod = allowedMethods.includes(String(method).toUpperCase()) ? String(method).toUpperCase() : 'GET';

    const options = {
      method: safeMethod,
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
    };
    if (body != null && safeMethod !== 'GET') options.body = JSON.stringify(body);

    const response = await fetchWithTimeout(S.joinApiUrl(host, endpoint), options);
    const responseText = await response.text();
    if (!response.ok) {
      return { success: false, error: S.parseApiError(response.status, responseText), status: response.status };
    }
    try {
      return { success: true, data: JSON.parse(responseText) };
    } catch (_) {
      return { success: true, data: responseText };
    }
  } catch (error) {
    return { success: false, error: friendlyFetchError(error) };
  }
}

async function openPopupSafe() {
  try {
    await chrome.action.openPopup();
    return true;
  } catch (_) {
    return false;
  }
}

async function setBadge(text, color) {
  try {
    await chrome.action.setBadgeText({ text });
    if (color) await chrome.action.setBadgeBackgroundColor({ color });
    if (text) setTimeout(() => { chrome.action.setBadgeText({ text: '' }).catch(() => {}); }, 3000);
  } catch (_) {}
}

async function notify(id, title, message, buttons) {
  try {
    await chrome.notifications.create(id, {
      type: 'basic',
      iconUrl: chrome.runtime.getURL('icons/icon128.png'),
      title,
      message,
      priority: 1,
      ...(buttons && buttons.length ? { buttons } : {}),
    });
    return true;
  } catch (_) {
    return false;
  }
}

chrome.notifications.onClicked.addListener(async (notificationId) => {
  const { lastShortLink } = await chrome.storage.session.get({ lastShortLink: '' }).catch(() => ({ lastShortLink: '' }));
  if (notificationId.startsWith('sink-created') && lastShortLink) {
    await chrome.tabs.create({ url: lastShortLink });
  } else if (notificationId.startsWith('sink-error')) {
    await openPopupSafe();
  }
  chrome.notifications.clear(notificationId).catch(() => {});
});

chrome.notifications.onButtonClicked.addListener(async (notificationId, buttonIndex) => {
  const { lastShortLink } = await chrome.storage.session.get({ lastShortLink: '' }).catch(() => ({ lastShortLink: '' }));
  if (notificationId.startsWith('sink-created') && buttonIndex === 0 && lastShortLink) {
    await chrome.tabs.create({ url: lastShortLink });
  }
  chrome.notifications.clear(notificationId).catch(() => {});
});

async function bumpCreateCount() {
  const { createCount = 0, supportHintShown = false } = await chrome.storage.local.get({ createCount: 0, supportHintShown: false });
  const next = (Number(createCount) || 0) + 1;
  const showSupport = !supportHintShown || next % 3 === 0;
  await chrome.storage.local.set({ createCount: next, supportHintShown: true });
  return showSupport;
}

function pickTargetUrl(info, tab) {
  const candidates = [info.linkUrl, info.selectionText, info.pageUrl, tab?.url];
  for (const candidate of candidates) {
    if (!candidate) continue;
    const normalized = S.normalizeDestinationUrl(String(candidate).trim());
    if (normalized) return normalized;
  }
  return '';
}

async function createShortLink(host, token, pageUrl) {
  let lastError = null;
  for (let attempt = 0; attempt < MAX_SLUG_RETRIES; attempt++) {
    const slug = S.generateRandomSlug();
    let response;
    try {
      response = await fetchWithTimeout(S.joinApiUrl(host, 'api/link/create'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
        body: JSON.stringify({ url: pageUrl, slug }),
      });
    } catch (error) {
      throw new Error(friendlyFetchError(error));
    }
    const responseText = await response.text();
    if (response.ok) {
      let data = null;
      try { data = JSON.parse(responseText); } catch (_) {}
      return S.extractShortLink(data, host, slug);
    }
    const message = S.parseApiError(response.status, responseText);
    lastError = new Error(message);
    lastError.status = response.status;
    if (!S.isSlugConflict(response.status, message)) throw lastError;
    // Slug collision: try a fresh slug.
  }
  throw lastError || new Error('Failed to create short link');
}

async function showPageToast(tabId, shortLink, showSupport, labels) {
  await chrome.scripting.executeScript({
    target: { tabId },
    args: [shortLink, showSupport, labels],
    func: async (text, withSupport, i18nText) => {
      const copyText = async (value) => {
        try {
          await navigator.clipboard.writeText(value);
          return true;
        } catch (_) {
          try {
            const ta = document.createElement('textarea');
            ta.value = value;
            ta.style.cssText = 'position:fixed;opacity:0;pointer-events:none;';
            document.body.appendChild(ta);
            ta.select();
            const ok = document.execCommand('copy');
            ta.remove();
            return ok;
          } catch (_) {
            return false;
          }
        }
      };

      document.getElementById('sink-toast')?.remove();
      document.getElementById('sink-support-toast')?.remove();

      const copied = await copyText(text);

      const toast = document.createElement('div');
      toast.id = 'sink-toast';
      toast.style.cssText = [
        'position:fixed', 'right:16px', 'bottom:16px', 'z-index:2147483647',
        'background:#1A1A1A', 'color:#f1f1f1', 'border:1px solid #333',
        'border-radius:12px', 'padding:12px 14px', 'min-width:220px', 'max-width:min(340px,calc(100vw - 32px))',
        'font-family:system-ui,-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif',
        'display:flex', 'flex-direction:column', 'gap:8px', 'box-sizing:border-box',
      ].join(';');

      const title = document.createElement('div');
      title.textContent = copied ? (i18nText.titleCopied || 'Created and copied!') : (i18nText.titleCreated || 'Created!');
      title.style.cssText = 'font-size:14px;font-weight:600;';

      const linkRow = document.createElement('div');
      linkRow.textContent = text;
      linkRow.style.cssText = 'font-size:12px;color:#cbd5e1;word-break:break-all;';

      const btnRow = document.createElement('div');
      btnRow.style.cssText = 'display:flex;gap:8px;justify-content:flex-end;';

      const btnCss = 'padding:8px 12px;border-radius:10px;border:1px solid #333;background:#2A2A2A;color:#fff;cursor:pointer;font-size:13px;';
      const copyBtn = document.createElement('button');
      copyBtn.textContent = i18nText.copy || 'Copy';
      copyBtn.style.cssText = btnCss;
      copyBtn.onclick = async () => {
        const ok = await copyText(text);
        copyBtn.textContent = ok ? (i18nText.copied || 'Copied') : (i18nText.copyFailed || 'Failed');
        setTimeout(() => { copyBtn.textContent = i18nText.copy || 'Copy'; }, 1200);
      };

      const openBtn = document.createElement('button');
      openBtn.textContent = i18nText.openLink || 'Open';
      openBtn.style.cssText = btnCss;
      openBtn.onclick = () => { window.open(text, '_blank', 'noopener'); };

      const closeBtn = document.createElement('button');
      closeBtn.textContent = i18nText.close || 'Close';
      closeBtn.style.cssText = btnCss;
      const dismiss = () => {
        document.getElementById('sink-support-toast')?.remove();
        toast.remove();
      };
      closeBtn.onclick = dismiss;

      btnRow.append(closeBtn, openBtn, copyBtn);
      toast.append(title, linkRow, btnRow);
      document.body.appendChild(toast);

      if (withSupport) {
        const support = document.createElement('div');
        support.id = 'sink-support-toast';
        support.style.cssText = [
          'position:fixed', 'right:16px', `bottom:${16 + toast.offsetHeight + 8}px`, 'z-index:2147483647',
          'background:#1A1A1A', 'color:#f1f1f1', 'border:1px solid #333', 'border-radius:12px',
          'padding:12px 14px', `width:${toast.offsetWidth || 220}px`, 'box-sizing:border-box',
          'font-family:system-ui,-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif',
          'display:flex', 'flex-direction:column', 'gap:10px',
        ].join(';');
        const supportText = document.createElement('div');
        supportText.textContent = i18nText.supportHint || 'If this tool helps you, consider supporting the developer!';
        supportText.style.cssText = 'font-size:12px;line-height:1.5;font-weight:600;';
        const supportBtn = document.createElement('a');
        supportBtn.href = 'https://ko-fi.com/pocket377';
        supportBtn.target = '_blank';
        supportBtn.rel = 'noopener';
        supportBtn.textContent = i18nText.supportDevAction || 'Donate';
        supportBtn.style.cssText = 'padding:8px 12px;border-radius:10px;border:1px solid #333;background:#2A2A2A;color:#fff;font-size:12px;text-decoration:none;text-align:center;font-weight:600;';
        support.append(supportText, supportBtn);
        document.body.appendChild(support);
      }

      setTimeout(dismiss, 12000);
      return copied;
    },
  });
}

async function showErrorToast(tabId, message, labels) {
  await chrome.scripting.executeScript({
    target: { tabId },
    args: [message, labels],
    func: (text, i18nText) => {
      document.getElementById('sink-toast')?.remove();
      const toast = document.createElement('div');
      toast.id = 'sink-toast';
      toast.style.cssText = [
        'position:fixed', 'right:16px', 'bottom:16px', 'z-index:2147483647',
        'background:#1A1A1A', 'color:#f1f1f1', 'border:1px solid #7f1d1d',
        'border-radius:12px', 'padding:12px 14px', 'min-width:220px', 'max-width:min(340px,calc(100vw - 32px))',
        'font-family:system-ui,-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif',
        'display:flex', 'flex-direction:column', 'gap:8px', 'box-sizing:border-box',
      ].join(';');
      const title = document.createElement('div');
      title.textContent = i18nText.failed || 'Quick shorten failed';
      title.style.cssText = 'font-size:14px;font-weight:600;color:#fca5a5;';
      const detail = document.createElement('div');
      detail.textContent = text;
      detail.style.cssText = 'font-size:12px;color:#e4e4e7;word-break:break-word;';
      const closeBtn = document.createElement('button');
      closeBtn.textContent = i18nText.close || 'Close';
      closeBtn.style.cssText = 'align-self:flex-end;padding:8px 12px;border-radius:10px;border:1px solid #333;background:#2A2A2A;color:#fff;cursor:pointer;font-size:13px;';
      closeBtn.onclick = () => toast.remove();
      toast.append(title, detail, closeBtn);
      document.body.appendChild(toast);
      setTimeout(() => toast.remove(), 8000);
    },
  });
}

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (info.menuItemId !== MENU_ID) return;
  const labels = {
    titleCopied: msg('createdAndCopied', 'Created and copied!'),
    titleCreated: msg('createdOnly', 'Created!'),
    copy: msg('copy', 'Copy'),
    copied: msg('copied', 'Copied'),
    copyFailed: msg('copyFailed', 'Copy failed'),
    close: msg('close', 'Close'),
    openLink: msg('openLink', 'Open'),
    supportHint: msg('supportHint', 'If this tool helps you, consider supporting the developer!'),
    supportDevAction: msg('supportDevAction', 'Donate'),
    failed: msg('quickShortenFailed', 'Quick shorten failed'),
  };

  try {
    const { host, token } = await readSettings();
    if (!S.isConfigured(host, token)) {
      await setBadge('!', '#dc2626');
      const opened = await openPopupSafe();
      if (!opened) {
        await notify('sink-error-config', labels.failed, msg('notConfigured', 'Set your Sink host and token to start shortening.'));
      }
      return;
    }

    const pageUrl = pickTargetUrl(info, tab);
    if (!pageUrl) return;

    const shortLink = await createShortLink(host, token, pageUrl);
    await chrome.storage.session.set({ lastShortLink: shortLink }).catch(() => {});
    const showSupport = await bumpCreateCount();
    await setBadge('✓', '#059669');

    let toasted = false;
    if (tab?.id) {
      try {
        await showPageToast(tab.id, shortLink, showSupport, labels);
        toasted = true;
      } catch (_) {
        toasted = false; // Restricted page (chrome://, Web Store, PDF viewer...).
      }
    }
    if (!toasted) {
      await notify(`sink-created-${Date.now()}`, labels.titleCreated, shortLink, [{ title: labels.openLink }]);
    }
  } catch (error) {
    const message = error?.status === 423
      ? msg('storageNotReady', 'Sink storage is not ready yet — try again shortly')
      : friendlyFetchError(error);
    await setBadge('!', '#dc2626');
    let toasted = false;
    if (tab?.id) {
      try {
        await showErrorToast(tab.id, message, labels);
        toasted = true;
      } catch (_) {}
    }
    if (!toasted) {
      await notify('sink-error', labels.failed, message);
    }
  }
});
