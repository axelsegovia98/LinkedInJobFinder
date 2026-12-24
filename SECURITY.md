# Security & Privacy Policy

LinkedIn Job Finder is designed as a **local-first, read-only, zero-dependency** tool for personal job discovery.

## Core Security Principles

- **Read-only access:** Queries only public LinkedIn Guest job listings and visible search result cards in your own browser session. Never applies automatically, sends DMs, likes, comments, or modifies your account.
- **No stored credentials or cookies:** The repository never asks for, saves, logs, or exports passwords, 2FA codes, or LinkedIn cookies (`li_at`). When the optional Posts channel is used, authentication stays inside Antigravity's integrated browser.
- **No auth/CAPTCHA bypass:** If LinkedIn redirects to login, 2FA, checkpoint, or a CAPTCHA, collection pauses immediately (`paused_for_login`) and fails open to public Jobs results.
- **Privacy by default:** Personal config (`skills/linkedin-search-job/config/profile.json`) and local state/reports (`skills/linkedin-search-job/data/`) are strictly ignored via `.gitignore`.
- **Safe report rendering:** All HTML output escapes untrusted job/post content and restricts links to `http://`, `https://`, and validated `mailto:` URLs.
- **Zero external npm dependencies:** Runs solely on the Node.js 18+ standard library.

## Safe Email Delivery

- Default delivery is **`chat`** (mail-style Markdown printed directly in your Antigravity/IDE chat) so personal runs never require configuring email.
- When `delivery.mode` is set to `"gmail"`, sending to placeholder addresses (such as `example.com`) is blocked automatically.

## Reporting a Vulnerability

If you discover a security or privacy issue (for example, a potential XSS vector, unsafe URL handling, or unintended PII tracking), please report it privately via **GitHub Security Advisories** on the repository or open a minimal issue without sharing personal data, cookies, or tokens.
