// Shared helpers for Sink Quick Shorten (popup, options, background).
// Pure functions only: no chrome.* or DOM access, so this file is unit-testable.
(function (root) {
  'use strict';

  const SLUG_CHARS = '23456789abcdefghjkmnpqrstuvwxyz';
  const SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

  function generateRandomSlug(length) {
    const len = length || 6;
    let slug = '';
    const cryptoObj = root.crypto || (typeof crypto !== 'undefined' ? crypto : null);
    if (cryptoObj && cryptoObj.getRandomValues) {
      // Rejection sampling keeps every character equally likely.
      const limit = 256 - (256 % SLUG_CHARS.length);
      const buf = new Uint8Array(len * 2);
      while (slug.length < len) {
        cryptoObj.getRandomValues(buf);
        for (let i = 0; i < buf.length && slug.length < len; i++) {
          if (buf[i] < limit) slug += SLUG_CHARS[buf[i] % SLUG_CHARS.length];
        }
      }
      return slug;
    }
    for (let i = 0; i < len; i++) {
      slug += SLUG_CHARS.charAt(Math.floor(Math.random() * SLUG_CHARS.length));
    }
    return slug;
  }

  function joinApiUrl(host, endpoint) {
    const base = String(host || '').endsWith('/') ? String(host) : `${host}/`;
    const path = String(endpoint || '').startsWith('/') ? String(endpoint).slice(1) : String(endpoint || '');
    return `${base}${path}`;
  }

  // Normalizes user input to "protocol://host[:port]/" (Sink serves from the root).
  function normalizeHostUrl(url) {
    if (!url || typeof url !== 'string') return '';
    let normalized = url.trim();
    if (!normalized) return '';
    if (!/^https?:\/\//i.test(normalized)) normalized = `https://${normalized}`;
    try {
      const urlObj = new URL(normalized);
      if (!['http:', 'https:'].includes(urlObj.protocol)) return '';
      if (!urlObj.hostname) return '';
      normalized = `${urlObj.protocol}//${urlObj.hostname}`;
      if (urlObj.port && urlObj.port !== '80' && urlObj.port !== '443') {
        normalized += `:${urlObj.port}`;
      }
      return `${normalized}/`;
    } catch (_) {
      return '';
    }
  }

  function validateHostUrl(url) {
    if (!url || typeof url !== 'string') return false;
    try {
      const urlObj = new URL(url);
      if (!['http:', 'https:'].includes(urlObj.protocol)) return false;
      const host = urlObj.hostname;
      if (!host) return false;
      if (host === 'localhost') return true;
      if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return true; // IPv4
      if (host.includes(':')) return true; // IPv6 literal (hostname strips brackets)
      return host.includes('.') && host.length >= 3;
    } catch (_) {
      return false;
    }
  }

  function hostOriginPattern(host) {
    try {
      const urlObj = new URL(host);
      return `${urlObj.protocol}//${urlObj.host}/*`;
    } catch (_) {
      return '';
    }
  }

  // Accepts a pasted URL, adds https:// when the scheme is missing.
  // Returns '' when it is not a usable http(s) URL.
  function normalizeDestinationUrl(raw) {
    if (!raw || typeof raw !== 'string') return '';
    let value = raw.trim();
    if (!value) return '';
    if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) value = `https://${value}`;
    try {
      const urlObj = new URL(value);
      if (!['http:', 'https:'].includes(urlObj.protocol)) return '';
      if (!urlObj.hostname) return '';
      return urlObj.toString();
    } catch (_) {
      return '';
    }
  }

  function isValidSlug(slug) {
    return typeof slug === 'string' && slug.length >= 1 && slug.length <= 2048 && SLUG_PATTERN.test(slug);
  }

  function isConfigured(host, token) {
    return !!(host && String(host).trim() && token && String(token).trim());
  }

  // Pulls a human-readable message out of a Sink/Nuxt error body.
  function parseApiError(status, bodyText) {
    const fallback = `HTTP ${status}`;
    if (!bodyText) return fallback;
    const text = String(bodyText).trim();
    try {
      const json = JSON.parse(text);
      const msg = json.statusMessage || json.message || json.error || json.data?.message;
      if (msg) return String(msg);
      return fallback;
    } catch (_) {
      const plain = text.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
      return plain ? plain.slice(0, 200) : fallback;
    }
  }

  function isSlugConflict(status, message) {
    if (status === 409) return true;
    const text = String(message || '').toLowerCase();
    return text.includes('slug') && (text.includes('exist') || text.includes('taken') || text.includes('already') || text.includes('conflict') || text.includes('duplicate'));
  }

  function extractShortLink(data, host, slug) {
    const candidate = data?.shortLink || data?.link?.shortLink || data?.data?.shortLink;
    if (candidate && typeof candidate === 'string') return candidate;
    // The server may lowercase the slug (caseSensitive=false); prefer its slug.
    const serverSlug = data?.link?.slug || data?.slug || slug;
    return joinApiUrl(host, serverSlug);
  }

  function escapeHtml(value) {
    return String(value ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  // Parses seconds, milliseconds, or ISO strings into epoch ms (0 when unknown).
  function toEpochMs(ts) {
    if (ts == null || ts === '') return 0;
    const num = Number(ts);
    if (!Number.isNaN(num) && num > 0) return num < 1e12 ? num * 1000 : num;
    const parsed = Date.parse(String(ts));
    return Number.isNaN(parsed) ? 0 : parsed;
  }

  // Converts epoch ms to a datetime-local value in local time (not UTC).
  function toLocalDateTimeValue(ms) {
    const d = new Date(ms);
    if (Number.isNaN(d.getTime())) return '';
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  const api = {
    SLUG_CHARS,
    SLUG_PATTERN,
    generateRandomSlug,
    joinApiUrl,
    normalizeHostUrl,
    validateHostUrl,
    hostOriginPattern,
    normalizeDestinationUrl,
    isValidSlug,
    isConfigured,
    parseApiError,
    isSlugConflict,
    extractShortLink,
    escapeHtml,
    toEpochMs,
    toLocalDateTimeValue,
  };

  root.SinkShared = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof self !== 'undefined' ? self : globalThis);
