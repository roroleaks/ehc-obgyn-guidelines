# EHC Obstetric & Gynecology Guidelines Search

A fast, mobile-friendly search app for the **Egyptian Health Council (EHC) Obstetric & Gynecology clinical guidelines**. Type a tag word (e.g., `preeclampsia`, `oxytocin`, `cesarean`) and instantly get the exact, complete recommendation phrases that contain it — with word highlighting, related-tag suggestions, and color-coded recommendation types (Strong / Conditional / GPS).

**Live site:** https://ehc-obgyn-guidelines.vercel.app/ \
**Source guidelines:** [EHC LMS — Obstetric & Gynecology Guidelines](https://lms.ehc.gov.eg/lms/course/view.php?id=38)

## Features

- **Instant keyword search** — results contain *every* word you type, using strict text matching so nothing irrelevant appears.
- **Spelling-aware matching** — British and American forms are interchangeable (`caesarean` ⇄ `cesarean`, `haemorrhage` ⇄ `hemorrhage`), so no phrase is ever missed due to spelling.
- **Word highlighting** — every searched word is highlighted in the results, in both spelling variants.
- **Related-tag suggestion chips** — each result shows up to 6 tags most relevant to that phrase, with the searched tag always first. Click any chip to jump to that tag's results.
- **Recommendation type badges** — the guideline strength/type (e.g., `(Conditional)`, `(Strong)`, `(GPS)`, `(Context-specific recommendation)`) is displayed as a color-coded badge.
- **A–Z tag word cards** — 254 curated tag words (101 single words, 153 two-word medical expressions) laid out as coloured letter cards with a large capital letter and an A–Z jump strip. Every two-word tag is verified to occur as a real expression in the guideline text (`tests/test-all-tags-thorough.js`).
- **Self-updating from the EHC LMS** — see [How guideline updates reach users](#how-guideline-updates-reach-users).
- **Mobile optimized** — safe-area insets, large tap targets, `viewport-fit=cover`, PWA metadata, and a layout that works from phones to desktops.
- **Dark mode** — automatically adapts to the system color scheme.

## How guideline updates reach users

There are two layers, both automatic, plus a manual button:

| Layer | Trigger | What happens | Who sees it |
| --- | --- | --- | --- |
| **Server sync** (`.github/workflows/lms-sync.yml` → `scripts/lms-sync.js`) | Daily at 04:17 UTC, or **Actions → EHC LMS sync → Run workflow** | Lists the books on the EHC course page; any new `mod/book` is ingested (verbatim recommendation phrases, chapter provenance + SHA-256, screened 1–2-word tags), `npm test` runs, and only if it passes the change is committed to `master`. Vercel redeploys. | **Everyone**, after the deploy |
| **In-browser check** (`app.js`) | Each page load, and the **Check for new guidelines** button | Fetches the LMS directly from the browser (works from Egyptian networks); if that request fails it retries through the same-origin Vercel proxy `/api/lms-proxy`. New books become searchable immediately. | Only that browser, until the server sync publishes them |

> The EHC LMS does not respond to Vercel's servers (tested Dec 2026), so the proxy is only a fallback; the direct browser route is the one that works for users in Egypt.

Changes to **existing** guidelines (chapters added/removed) and books removed from the LMS are never applied automatically. The workflow opens a GitHub issue for review instead, so curated phrases are never overwritten by a scrape.

## Clinical Reference Aid & Currency Policy

> [!IMPORTANT]
> **Clinical Disclaimer:** This application is a clinical reference aid designed to assist healthcare professionals in navigating official EHC guidelines. It does not replace independent clinical judgement, institutional protocols, or individual patient assessment.

### Provenance & Data Currency Architecture
The application maintains strict separation between verified local snapshot data and live LMS synchronization states:
- **Local Snapshot Date:** Every guideline phrase is bound to a verified local snapshot date (`Nov 2, 2026`) and mapped to its exact EHC book, chapter, and SHA-256 content hash in `data/phrase-provenance.json`.
- **Last Successful Validated Sync:** A live sync timestamp is only stored after full verification of the 11 guideline books. Failed, partial, or contaminated syncs never overwrite local verified data.
- **LMS Sync Unavailable (Cached Fallback):** If the EHC LMS is unreachable or returns an error, the UI displays: `Source: Egyptian Health Council (EHC) · Guideline data current as of Nov 2, 2026 · LMS sync unavailable — using cached data`.
- **Sync Pending:** While checking the LMS, status reads `LMS sync pending` without making false "up to date" claims.
- **Strict Module Filtering:** Only `mod/book/view.php?id=\d+` activities inside the course content region are accepted. Footer links (`mod/page` such as `Council activities`, `About council`, `Board of Trustees`, and `mod/resource` PDFs) are strictly rejected.

### Deterministic Data Validation
To verify 100% provenance integrity, inventory compliance, and zero login leaks:

```bash
npm run validate:data
```

## Getting Started

### Run locally

```bash
# install the static-file server (already listed as a dev dependency)
npm install

# serve the app
npm run dev
# or: npm start
```

Then open http://localhost:3000 in your browser.

### Data

The app is fully static — no build step and no backend. `guidelines.json` is the single source of truth:

| File | Purpose |
| --- | --- |
| `index.html` | App shell and layout |
| `styles.css` | Responsive styling, dark mode support |
| `app.js` | Search engine, highlighting, tag suggestions, auto-sync |
| `guidelines.json` | The curated dataset: 11 guidelines, 337 recommendation phrases, 254 tag words |
| `api/lms-proxy.js` | Vercel function: allow-listed, edge-cached proxy to the EHC course/book pages |
| `scripts/lms-sync.js` | Server-side LMS sync used by the daily workflow |
| `vercel.json` | Deployment & cache-control configuration |

`guidelines.json` structure:

```jsonc
{
  "source": "EHC OB/GYN Guidelines",
  "guidelines": [
    {
      "id": "non-clinical-cs",
      "title": "Non-Clinical Interventions to reduce overall cesarean sections",
      "bookId": 252,          // EHC LMS book id
      "tags": ["Cesarean Section", "..."],
      "phrases": [
        "Implementation of evidence-based clinical practice guidelines ... (Recommended, High-certainty evidence)."
      ]
    }
  ],
  "allTags": ["Cesarean Section", "..."]  // curated searchable tag words
}
```

The recommendation type shown in the badge is the trailing `(Type)` annotation embedded in each phrase (e.g., `(Conditional)`, `(Strong)`, `(GPS)`).

## Deployment

Deployment is handled automatically through **Vercel** on every push to the `master` branch (GitHub → Vercel integration). There is no build step.

```bash
npm run deploy   # optional: deploy with the Vercel CLI instead
```

`vercel.json` sets `no-cache, must-revalidate` headers for the HTML/CSS/JS/JSON assets so updates go live immediately for all users.

## Testing / QA

The repo ships a dependency-free QA suite (`tests/`) covering search logic, tag rendering, sync behavior, accessibility, viewport/responsive layout, provenance, and end-to-end app flows. All harnesses use only Node built-ins; the browser harnesses drive headless Chrome through the DevTools Protocol (CDP).

**Prerequisites:** Node.js 18+ (LTS recommended) and a Chrome/Chromium binary for the browser harnesses. Set `CHROME_BIN` if Chrome is not on the default path.

### Run the full suite locally

```bash
npm test            # syntax validation + every harness; fails on any failure
```

Individual commands:

```bash
npm run test:syntax       # node --check app.js (quick syntax validation)
npm run test:harnesses    # run all QA harnesses without the syntax step
```

The suite runs harnesses sequentially, prints each one's full output, and exits with a non-zero code if any harness fails or its expected pass marker is missing.

### What the CI workflow checks

`.github/workflows/qa.yml` runs on every **push** and **pull request** against an Ubuntu runner with Node.js LTS (22):

1. `node --check app.js` syntax validation.
2. `npm test` — runs `node --check app.js` then every harness via `tests/run-all.js`.
3. Verifies a Chrome/Chromium binary exists (set as `CHROME_BIN`; GitHub-hosted runners ship Google Chrome).
4. Fails the workflow (non-zero exit) on any harness failure; full logs are preserved in the step output.
5. No npm dependency install is required — the suite uses only Node built-ins.

### Which tests need Chrome/Chromium

The following harnesses start a local HTTP server (Node's built-in `http`) and headless Chrome through CDP — nothing else:

- `tests/qa-final.js` — consolidated end-to-end QA
- `tests/test-provenance.js` — provenance, copy search-link, print, strength pills
- `tests/a11y-test.js` — accessibility & color contrast
- `tests/search-state-test.js` — URL restore, back/forward, clear/reset
- `tests/viewport-cdp.js` — responsive layout checks
- `tests/viewport-shots-cdp.js` — writes responsive screenshots to the OS temp dir

All other harnesses are pure Node (no browser): `test-highlight.js`, `test-tags-click.js`, `test-search.js`, `test-prefix.js`, `test-render.js`, `test-all-phrases.js`, `test-search4.js`, `test-sync.js`.

### Which tests simulate LMS synchronization

All sync behavior is simulated and deterministic — no external network dependency:

- `tests/qa-final.js` stubs `window.fetch` (injected before navigation) and reads the LMS mode from `localStorage` (`success` / `fail` / `off`) to exercise sync success, sync failure fallback, and stale-messaging cases.
- The browser harnesses pass `--host-resolver-rules` that block `lms.ehc.gov.eg` and external font hosts, so real LMS/network calls can never occur during the run.
- `tests/test-sync.js` replicates the app's sync rules in-process against throwaway HTTP servers (success, 503 failure, never-responding).

### How to interpret failures

- Each harness prints `PASS ...` / `FAIL ...` lines and a final verdict (`ALL ... PASSED` or `... FAILED`).
- `tests/run-all.js` replays all output, then prints `FAILED harnesses: <names>` and exits non-zero if any harness failed, timed out, or missed its expected pass marker.
- `tests/test-all-phrases.js` reports `Issues: 0` when healthy; the runner requires exactly that.
- Harnesses exit `2` when Chrome cannot be found, `4` on harness-bootstrap errors — check the step log for the specific message when CI fails.

## Project Notes

- **Language:** English only (no RTL/Arabic content).
- **Author:** Created by Dr. Raouf Roshdy.
- **Content source:** Egyptian Health Council — this is a clinical reference aid and does not replace clinical judgement.

## License

Copyright © 2026 Dr. Raouf Roshdy. Licensed under the [MIT License](LICENSE).