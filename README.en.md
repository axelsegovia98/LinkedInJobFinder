[![CI](https://github.com/axelsegovia98/LinkedInJobFinder/actions/workflows/ci.yml/badge.svg)](https://github.com/axelsegovia98/LinkedInJobFinder/actions/workflows/ci.yml)
![Node.js 18+](https://img.shields.io/badge/Node.js-18%2B-339933?logo=node.js&logoColor=white)
![Zero Dependencies](https://img.shields.io/badge/dependencies-0-0d9488)
![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)

[🇪🇸 Español](./README.md) | **🇬🇧 English**

# LinkedIn Job Finder

A **100% configurable, zero-dependency** daily job radar for [Antigravity](https://antigravity.google). Works for **any role, country, seniority level, and language** by combining two complementary channels:

1. **LinkedIn Jobs (public Guest API):** deterministic, login-free search with data-driven filters for role, seniority, location, work modality, language policy, and persistent deduplication.
2. **Organic Recruiter Posts (optional, fail-open):** reads LinkedIn Content Search (`/search/results/content/`) via Antigravity's integrated `browser` subagent to capture feed postings (direct emails, ATS links, hidden-market roles). If the session expires or a checkpoint appears, it degrades gracefully and still delivers Jobs results.

By default (`delivery.mode: "chat"`), the radar prints a **rich, mail-style Markdown report directly in your Antigravity/IDE chat** (so personal runs never require emailing yourself) and saves copies to `data/latest_report.md` and `data/latest_report.html`. Optional **Gmail** delivery or file-only (**`local`**) mode can be chosen during the `/grill-me` onboarding interview.

Runs strictly on **Node.js 18+ standard library** (`0` npm dependencies).

![Sanitized report preview](./assets/report-preview.svg)

---

## Quick Start

**Prerequisite:** Node.js 18+ (`node -v`).

### Install as an Antigravity Plugin (recommended)

```bash
# macOS / Linux
git clone https://github.com/axelsegovia98/LinkedInJobFinder.git ~/.gemini/config/plugins/linkedin-job-finder
```

```powershell
# Windows (PowerShell)
git clone https://github.com/axelsegovia98/LinkedInJobFinder.git "$HOME\.gemini\config\plugins\linkedin-job-finder"
```

### 1. Create your profile (`/grill-me`)

Ask Antigravity:

> `Configure my LinkedIn Job Finder profile using the interactive /grill-me interview`

This generates `skills/linkedin-search-job/config/profile.json` (Schema v2, gitignored) including your preferred delivery mode (`chat` by default, optional `gmail` or `local`). Or copy `skills/linkedin-search-job/config/profile.example.json` to `profile.json` and edit it manually.

### 2. Optional: check LinkedIn browser session (for Posts)

> `Check if my LinkedIn session is active in the integrated browser`

### 3. Validate, test, and run

```bash
node skills/linkedin-search-job/scripts/job-radar.js --help
npm run validate
npm run dry-run
node skills/linkedin-search-job/scripts/job-radar.js --chat
```

For daily scheduled runs via `/automation`, see [skills/linkedin-search-job/references/automation-setup.md](./skills/linkedin-search-job/references/automation-setup.md).

---

## Key Features

- **Role/country/language agnostic:** configured via Schema v2 `profile.json` (zero hardcoded defaults).
- **High-signal Post filtering:** rejects Unicode-bold `#OpenToWork` self-promo posts, non-target scripts/mandatory foreign languages, out-of-region location headers, and unconfirmed foreign-language posts.
- **Resilient deduplication:** tracks Job IDs, Snowflake Activity IDs, ATS URLs, normalized title signatures, and `hash:<textHash>` keys when LinkedIn SDUI cards omit `activityId`.
- **Multi-vacancy title extraction:** extracts the matching numbered/bulleted role line instead of generic headers like `"LATAM Opportunities"`.
- **Privacy & safety by design:** zero credentials/cookies stored, read-only browsing, strict XSS escaping, and `.gitignore` protection for `config/profile.json` and `data/`. See [SECURITY.md](./SECURITY.md).

---

## CLI Flags

| Flag | Description |
| :--- | :--- |
| `-h`, `--help` | Print CLI help and exit `0` (no `profile.json` required). |
| `--validate-profile` (`--doctor`) | Validate Schema v2 profile, regex, `postQueries` limits, Node >= 18, and Gmail CLI. |
| `--print-post-queries [--json]` | Output compact LinkedIn Posts search URLs (text or JSON). |
| `--posts-file <path>` | Inject collected recruiter posts JSON (fail-open). |
| `--chat` | Force mail-style Markdown output for chat/stdout. |
| `--dry-run` | Run full pipeline without sending email or updating `seen_jobs.json`. |
| `--no-email` | Skip Gmail and save local HTML/Markdown reports. |
| `--days <N>` | Override lookback window in days. |
| `--output-html <path>` / `--output-md <path>` | Custom output paths for HTML or Markdown reports. |
| `--to <email>` / `--cc <email>` | Temporarily override recipient or CC. |
| `--config <path>` / `--state-file <path>` | Alternate profile or persistent state paths. |

## Verification & State Migration

```bash
npm test
npm run validate:example
```

To migrate your history to another machine without duplicates, privately copy `skills/linkedin-search-job/config/profile.json` and `skills/linkedin-search-job/data/seen_jobs.json` (or pass `--state-file`).

## License

MIT — see [LICENSE](./LICENSE).
