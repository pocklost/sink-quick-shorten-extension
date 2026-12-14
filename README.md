# Sink Short-Link Extension

Chrome Extension／A fast short-link tool for **[Sink](https://github.com/ccbikai/sink)**.  
⚠️ You must deploy the Sink backend yourself before using this extension.

---

## ✨ Features
- Create short links instantly, with custom slugs and expiration times
- One-click shortening via the right-click menu (page, link, or selected URL)
- Built-in link list with search, edit, delete, and local QR codes
- Analytics (visits, visitors, referrers — requires backend support)
- Light / dark / follow-browser theme

---

## 📦 Requirements
- A deployed Sink instance
- **Site token** (your Sink dashboard login password)
- Recommended: deploy on [Cloudflare](https://www.cloudflare.com/) (free tier works)

---

## 🖥 Installation

### Manual Install (Developer Mode)
1. Download this repository (`Code → Download ZIP`) and unzip.
2. Open your browser extensions page:
   - Chrome: `chrome://extensions/`
   - Edge: `edge://extensions/`
3. Enable **Developer mode** (top right).
4. Click **Load unpacked** and select the unzipped folder.

---

## 🚀 Deployment & Guides
- Source & docs: [github.com/ccbikai/sink](https://github.com/ccbikai/sink)
- Step-by-step (Cloudflare): [fossengineer.com guide](https://fossengineer.com/sink-url-shortener-setup/)
- Video tutorial: [YouTube](https://youtu.be/MkU23U2VE9E)

---

## 🔧 Usage
1. Open the extension → **Settings** tab.
2. Enter your Sink host and site token, then **Test** (a successful test also saves).
3. Approve the browser prompt granting access to your Sink host.
4. Switch to the **Create** tab, paste the target URL.
   - (Optional) set slug/expiration
   - Click **Create & Copy** → short link copied to clipboard
5. Or right-click any page or link → **Quick Shorten with Sink**.

---

## 🔒 Permissions
- **Host access (optional)** → requested only for the Sink host you configure
- **Active tab / scripting** → read the current page URL and show the result toast
- **Context menus** → quick shortening
- **Notifications** → report results when a page cannot show the toast
- **Favicon** → show destination site icons from the browser's local cache

---

## 🛡 Privacy
This extension **collects no personal data** and contacts no third-party services:
QR codes are generated locally and favicons come from the browser's local cache.
All links are stored and managed entirely by **your self-hosted Sink service**.
