#!/usr/bin/env node
/**
 * EHC LMS -> repository sync (server side, runs in GitHub Actions).
 *
 * This is the "whole system" update path. The browser can only keep a newly
 * found guideline in its own localStorage; this script writes it into the
 * repository data so every user gets it after the next Vercel deploy.
 *
 * What it does:
 *   1. Fetches the EHC course page and lists every mod/book guideline inside
 *      the course content (footer / nav / mod_page / mod_resource rejected).
 *   2. New book ids (not in data/ehc-inventory.json) are ingested: chapters
 *      fetched, recommendation phrases extracted verbatim, provenance records
 *      (chapter + SHA-256) written, tag words screened (1-2 words, real
 *      expressions in the text), and guidelines.json / inventory / snapshot
 *      updated.
 *   3. Existing books whose chapter list changed on the LMS are REPORTED only
 *      (curated phrases are never rewritten automatically).
 *
 * Usage:
 *   node scripts/lms-sync.js            # check + apply new books
 *   node scripts/lms-sync.js --dry-run  # check only, write nothing
 *
 * Env: EHC_APP_ROOT (data root), LMS_BASE (LMS origin + /lms), LMS_PROXY
 * (optional relay, called as LMS_PROXY?url=<lms url>), LMS_ATTEMPTS,
 * LMS_RETRY_DELAY_MS.
 * Exit codes: 0 ok, 1 error, 75 LMS unreachable (nothing changed).
 * Writes `changed`, `new_books`, `changed_books` to $GITHUB_OUTPUT when set.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const APP_ROOT = process.env.EHC_APP_ROOT || path.join(__dirname, '..');
const LMS_BASE = (process.env.LMS_BASE || 'https://lms.ehc.gov.eg/lms').replace(/\/$/, '');
const PUBLIC_LMS = 'https://lms.ehc.gov.eg/lms';
const COURSE_PATH = '/course/view.php?id=38';
const TIMEOUT_MS = 20000;
const DRY_RUN = process.argv.includes('--dry-run');

const F = {
  guidelines: path.join(APP_ROOT, 'guidelines.json'),
  inventory: path.join(APP_ROOT, 'data', 'ehc-inventory.json'),
  provenance: path.join(APP_ROOT, 'data', 'phrase-provenance.json'),
  snapshot: path.join(APP_ROOT, 'data', 'lms-snapshot.json')
};

const readJson = f => JSON.parse(fs.readFileSync(f, 'utf8'));
const writeJson = (f, d) => fs.writeFileSync(f, JSON.stringify(d, null, 2) + '\n');
const sha256 = s => crypto.createHash('sha256').update(s, 'utf8').digest('hex');
const publicUrl = u => u.replace(LMS_BASE, PUBLIC_LMS);

// The EHC LMS (all of ehc.gov.eg) only answers Egyptian networks: from GitHub's
// runners and Vercel's US region the TCP connection just times out
// ("fetch failed"). Try direct a few times, then the optional relay in
// LMS_PROXY (e.g. https://<app>/api/lms-proxy), and if every route is a
// network failure raise an `unreachable` error so the caller can exit with
// EXIT_UNREACHABLE (the workflow treats that as "skipped", not a failure).
const LMS_PROXY = (process.env.LMS_PROXY || '').trim();
const ATTEMPTS = Math.max(1, parseInt(process.env.LMS_ATTEMPTS || '3', 10));
const RETRY_DELAY_MS = Math.max(0, parseInt(process.env.LMS_RETRY_DELAY_MS || '3000', 10));
const EXIT_UNREACHABLE = 75; // EX_TEMPFAIL
const sleep = ms => new Promise(r => setTimeout(r, ms));

const describeErr = e => {
  const c = e && e.cause;
  return e.name === 'AbortError' ? `timed out after ${TIMEOUT_MS / 1000}s` : (c && (c.code || c.message)) ? `${e.message} (${c.code || c.message})` : e.message;
};

async function fetchOnce(url) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    let res;
    try {
      res = await fetch(url, { signal: ctrl.signal, headers: { 'User-Agent': 'EHC-OBGYN-Guidelines-Sync/2.0' } });
    } catch (e) {
      const err = new Error(describeErr(e));
      err.network = true;
      throw err;
    }
    if (!res.ok) {
      const err = new Error(`HTTP ${res.status} for ${url}`);
      // the relay answers 502/504 when it cannot reach the LMS either
      err.network = res.status === 502 || res.status === 503 || res.status === 504;
      throw err;
    }
    return await res.text();
  } finally {
    clearTimeout(timer);
  }
}

async function fetchText(url) {
  const errors = [];
  for (let i = 1; i <= ATTEMPTS; i++) {
    try {
      return await fetchOnce(url);
    } catch (e) {
      errors.push(`direct #${i}: ${e.message}`);
      if (!e.network) throw e;
      if (i < ATTEMPTS) await sleep(RETRY_DELAY_MS * i);
    }
  }
  if (LMS_PROXY) {
    const via = LMS_PROXY + (LMS_PROXY.includes('?') ? '&' : '?') + 'url=' + encodeURIComponent(publicUrl(url));
    try {
      return await fetchOnce(via);
    } catch (e) {
      errors.push(`relay: ${e.message}`);
      if (!e.network) throw e;
    }
  }
  const err = new Error(`EHC LMS unreachable (${errors.join('; ')})`);
  err.unreachable = true;
  throw err;
}

function decodeEntities(s) {
  return String(s)
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;|&#039;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(parseInt(n, 10)));
}
const stripTags = s => decodeEntities(String(s).replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();

// ---- 1. Course inventory -------------------------------------------------
function parseCourseBooks(html) {
  // Cut away page scaffolding before scanning: everything from <footer> on,
  // and <header>/<nav> blocks. Then prefer the course-content region.
  let body = html.replace(/<(header|nav)\b[\s\S]*?<\/\1>/gi, ' ');
  const footerAt = body.search(/<footer\b|class="[^"]*footer_company_widget/i);
  if (footerAt !== -1) body = body.slice(0, footerAt);
  const contentAt = body.search(/class="[^"]*\bcourse-content\b/i);
  if (contentAt !== -1) body = body.slice(contentAt);

  const books = [];
  const seen = new Set();
  const re = /<a\b[^>]*href="([^"]*mod\/book\/view\.php\?id=(\d+)[^"]*)"[^>]*>([\s\S]*?)<\/a>/gi;
  let m;
  while ((m = re.exec(body)) !== null) {
    const bookId = parseInt(m[2], 10);
    if (seen.has(bookId)) continue;
    const title = stripTags(m[3]).replace(/\s+(?:Book|File|Page)\s*$/i, '').trim();
    if (!title || /council activities|about council|board of|executive president|vision, mission/i.test(title)) continue;
    seen.add(bookId);
    books.push({ bookId, title });
  }
  return books;
}

// ---- 2. Book / chapter extraction ---------------------------------------
function chapterIdsFromBook(html, bookId) {
  const ids = [];
  const re = new RegExp('mod/book/view\\.php\\?id=' + bookId + '(?:&amp;|&)chapterid=(\\d+)', 'g');
  let m;
  while ((m = re.exec(html)) !== null) if (!ids.includes(m[1])) ids.push(m[1]);
  if (!ids.length) {
    const any = /chapterid=(\d+)/g;
    while ((m = any.exec(html)) !== null) if (!ids.includes(m[1])) ids.push(m[1]);
  }
  return ids;
}

function chapterContent(html) {
  let start = html.indexOf('id="mod_book-chapter"');
  if (start === -1) start = html.indexOf('class="book_content"');
  if (start === -1) return null;
  const ends = ['<div class="navbottom"', '<aside', '<footer'].map(t => html.indexOf(t, start)).filter(i => i !== -1);
  const body = html.slice(start, ends.length ? Math.min(...ends) : html.length);
  const t = body.match(/<h[34][^>]*>([\s\S]*?)<\/h[34]>/i);
  let title = t ? stripTags(t[1]).replace(/^-\s*/, '') : '';
  if (/login/i.test(title)) title = '';
  return { title, body };
}

function htmlToPhrases(body) {
  const text = decodeEntities(body
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|tr|div|li|h[1-6]|th|td|blockquote)>/gi, '\n\n')
    .replace(/<[^>]+>/g, ' '));
  const out = [];
  const seen = new Set();
  const push = s => {
    const c = s.replace(/\s+/g, ' ').trim();
    if (c.length < 40 || c.length > 550) return;
    if (/^(table of contents|references?|appendix|page \d+|login|find us on|all rights reserved)\b/i.test(c)) return;
    if (/login to your account/i.test(c)) return;
    if (!/[a-z]{3,}.*[a-z]{3,}/i.test(c) || !/[.)]$/.test(c)) return; // keep full sentences
    const key = c.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push(c);
  };
  text.split(/\n\s*\n+/).forEach(block => {
    const b = block.replace(/\s+/g, ' ').trim();
    if (b.length > 550) b.split(/(?<=[.!?])\s+(?=[A-Z0-9])/).forEach(push);
    else push(b);
  });
  return out;
}

const isReferenceChapter = t => /reference|bibliograph|appendix|abbreviation|acknowledg|panel|author|contributor|disclaimer/i.test(t || '');
const isRecommendationChapter = t => /recommend|summary|key points|statement/i.test(t || '');

// ---- 3. Tag screening ----------------------------------------------------
const STOP = new Set(('a an the and or of to in on for with by at from as is are was were be been being it its this that these those they them their there has have had do does did can could should may might must will would not no nor but if then than so such also per each all any both either every some more most less least other others only between among during after before within without through against about above below into onto over under up down out when where who whom which what why how women woman patient patients use used using often always never usually generally commonly guidance point points key note notes background introduction methods results conclusion summary table figure first second third however therefore moreover additionally furthermore evidence certainty conditional strong gps context specific moderate low high very weak good practice guideline guidelines recommendation recommendations recommended recommend versus vs via whether unless while until once because since weeks week hours hour minutes days months year years daily risk risks increase increased associated professionals implementation help appropriate available adequate following review prior factor factors section chapter page number total rate rates cases case group groups data studies study trial trials level levels type types time times part based new important clinical health care offer consider assess perform provide advise ensure avoid manage treat discuss monitor measure check identify reduce prevent require include includes including well need needs made make').split(' '));
const MED_SUFFIX = /(ectomy|otomy|ostomy|plasty|scopy|graphy|itis|osis|emia|aemia|pathy|algia|rrhea|rrhoea|uria|plasia|oma|cele|ine|ole|pril|olol|azole|mycin|cillin|parin|statin|mab|zepam|ide|one|ate)$/i;

function screenTags(phrases, existingTags) {
  const have = new Set(existingTags.map(t => t.toLowerCase()));
  const uni = new Map();
  const bi = new Map();
  const label = new Map();
  phrases.forEach(p => {
    // Split on punctuation so bigrams never span a clause boundary.
    p.split(/[.,;:()\[\]]/).forEach(clause => {
      const toks = clause.match(/[A-Za-z][A-Za-z\-]*[A-Za-z0-9]|[A-Z]{2,}\d*/g) || [];
      for (let i = 0; i < toks.length; i++) {
        const a = toks[i];
        const al = a.toLowerCase();
        if (STOP.has(al) || al.length < 3) continue;
        const acronym = /^[A-Z]{2,6}\d*$/.test(a);
        if (acronym || (al.length >= 6 && MED_SUFFIX.test(al))) {
          uni.set(al, (uni.get(al) || 0) + 1);
          if (!label.has(al)) label.set(al, acronym ? a : al.charAt(0).toUpperCase() + al.slice(1));
        }
        const b = toks[i + 1];
        if (!b) continue;
        const bl = b.toLowerCase();
        if (STOP.has(bl) || bl.length < 3) continue;
        const key = al + ' ' + bl;
        if (key.length < 9) continue;
        bi.set(key, (bi.get(key) || 0) + 1);
        if (!label.has(key)) {
          label.set(key, [a, b].map(w => /^[A-Z]{2,}/.test(w) || /[A-Z]/.test(w.slice(1)) ? w : w.charAt(0).toUpperCase() + w.slice(1).toLowerCase()).join(' '));
        }
      }
    });
  });
  const cands = [];
  bi.forEach((n, k) => { if (n >= 2) cands.push({ k, score: n * 3 }); });
  uni.forEach((n, k) => { if (n >= 2) cands.push({ k, score: n * 2 }); });
  const out = [];
  cands.sort((x, y) => y.score - x.score || x.k.localeCompare(y.k)).forEach(({ k }) => {
    const l = label.get(k);
    if (have.has(k) || out.some(o => o.toLowerCase() === k)) return;
    // skip a unigram already contained in an accepted bigram (and vice versa)
    if (out.some(o => o.toLowerCase().split(' ').includes(k) || k.split(' ').includes(o.toLowerCase()))) return;
    out.push(l);
  });
  return out.slice(0, 15);
}

function slugify(title, bookId) {
  const s = String(title).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 48);
  return (s || 'guideline') + '-' + bookId;
}

async function ingestBook(meta) {
  const bookUrl = `${LMS_BASE}/mod/book/view.php?id=${meta.bookId}`;
  const bookHtml = await fetchText(bookUrl);
  const ids = chapterIdsFromBook(bookHtml, meta.bookId).slice(0, 80);
  const chapters = [];
  for (const cid of ids) {
    const chUrl = `${bookUrl}&chapterid=${cid}`;
    try {
      const c = chapterContent(await fetchText(chUrl));
      if (!c) continue;
      chapters.push({ chapterId: String(cid), title: c.title || `Chapter ${cid}`, chapterUrl: publicUrl(chUrl), phrases: htmlToPhrases(c.body) });
    } catch (e) {
      console.warn(`  ! chapter ${cid}: ${e.message}`);
    }
  }
  const recChapters = chapters.filter(c => isRecommendationChapter(c.title) && c.phrases.length);
  const usable = (recChapters.length ? recChapters : chapters.filter(c => !isReferenceChapter(c.title)));
  const seen = new Set();
  const items = [];
  usable.forEach(ch => ch.phrases.forEach(p => {
    const k = p.toLowerCase();
    if (seen.has(k)) return;
    seen.add(k);
    items.push({ phrase: p, chapter: ch });
  }));
  return { meta, bookUrl: publicUrl(bookUrl), bookHtml, chapters, items };
}

function setOutput(k, v) {
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `${k}=${v}\n`);
}
function summary(md) {
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, md + '\n');
}

async function main() {
  const guidelines = readJson(F.guidelines);
  const inventory = readJson(F.inventory);
  const provenance = readJson(F.provenance);
  const snapshot = readJson(F.snapshot);
  const now = new Date();
  const today = now.toISOString().slice(0, 10);

  console.log(`[lms-sync] Fetching course page ${LMS_BASE}${COURSE_PATH}`);
  const courseHtml = await fetchText(LMS_BASE + COURSE_PATH);
  const lmsBooks = parseCourseBooks(courseHtml);
  if (!lmsBooks.length) throw new Error('Course page parsed but no guideline books found — refusing to continue.');
  console.log(`[lms-sync] LMS lists ${lmsBooks.length} guideline book(s).`);

  const known = new Set(inventory.books.map(b => b.bookId));
  const newBooks = lmsBooks.filter(b => !known.has(b.bookId));
  const missing = inventory.books.filter(b => !lmsBooks.some(l => l.bookId === b.bookId));

  // Existing books: detect chapter-list changes (report only)
  const changedBooks = [];
  for (const b of inventory.books) {
    if (!lmsBooks.some(l => l.bookId === b.bookId)) continue;
    const snap = snapshot.books.find(s => s.bookId === b.bookId);
    if (!snap || !snap.chapters) continue;
    try {
      const html = await fetchText(`${LMS_BASE}/mod/book/view.php?id=${b.bookId}`);
      const current = chapterIdsFromBook(html, b.bookId).sort().join(',');
      const before = snap.chapters.map(c => String(c.chapterId)).sort().join(',');
      if (current && current !== before) changedBooks.push({ bookId: b.bookId, title: b.title, before, now: current });
    } catch (e) {
      console.warn(`  ! could not check book ${b.bookId}: ${e.message}`);
    }
  }

  const added = [];
  for (const meta of newBooks) {
    console.log(`[lms-sync] New guideline: ${meta.bookId} "${meta.title}"`);
    const r = await ingestBook(meta);
    if (r.items.length < 3) {
      console.warn(`  ! only ${r.items.length} phrase(s) extracted — skipped (needs manual review).`);
      continue;
    }
    const id = slugify(meta.title, meta.bookId);
    const phrases = r.items.map(i => i.phrase);
    const tags = screenTags(phrases, guidelines.allTags);

    guidelines.guidelines.push({
      id, title: meta.title, bookId: meta.bookId, tags, phrases,
      sourceUrl: r.bookUrl, autoImported: true, importedAt: today
    });
    tags.forEach(t => { if (!guidelines.allTags.some(x => x.toLowerCase() === t.toLowerCase())) guidelines.allTags.push(t); });

    r.items.forEach((it, idx) => {
      const pid = `${id}-${idx}`;
      provenance.provenance[pid] = {
        phraseId: pid, source: 'EHC', bookId: meta.bookId, bookTitle: meta.title, bookUrl: r.bookUrl,
        chapterId: it.chapter.chapterId, chapterTitle: it.chapter.title, chapterUrl: it.chapter.chapterUrl,
        sourceText: it.phrase, displayText: it.phrase, sourceTextHash: sha256(it.phrase),
        sourceLastUpdated: today, extractionMethod: 'verbatim', verifiedAt: now.toISOString()
      };
    });

    const rec = r.chapters.find(c => isRecommendationChapter(c.title)) || r.chapters[0];
    inventory.books.push({
      bookId: meta.bookId, id, title: meta.title, bookUrl: r.bookUrl, sourceLastUpdated: today,
      chapterCount: r.chapters.length, recommendationChapterId: rec ? parseInt(rec.chapterId, 10) : null, autoImported: true
    });
    snapshot.books.push({
      bookId: meta.bookId, id, title: meta.title, url: r.bookUrl, sourceLastUpdated: today,
      contentHash: sha256(r.chapters.map(c => c.phrases.join('\n')).join('\n\n')), parseStatus: 'auto-imported',
      timestamp: now.toISOString(), chaptersCount: r.chapters.length, phrasesCount: phrases.length,
      chapters: r.chapters.map(c => ({
        chapterId: c.chapterId, title: c.title, chapterUrl: c.chapterUrl,
        isRecommendationChapter: isRecommendationChapter(c.title), isReferenceChapter: isReferenceChapter(c.title),
        phrasesCount: c.phrases.length
      })),
      phrases, tags
    });
    added.push({ bookId: meta.bookId, title: meta.title, phrases: phrases.length, tags });
  }

  if (added.length && !DRY_RUN) {
    guidelines.allTags.sort((a, b) => a.localeCompare(b));
    const total = guidelines.guidelines.reduce((n, g) => n + g.phrases.length, 0);
    guidelines.totalPhrases = total;
    if (guidelines.metadata) guidelines.metadata.totalPhrases = total;
    guidelines.lastUpdated = today;
    inventory.expectedBookCount = inventory.books.length;
    inventory.auditDate = today;
    provenance.totalPhrases = total;
    snapshot.totalBooks = snapshot.books.length;
    snapshot.snapshotDate = now.toISOString();
    writeJson(F.guidelines, guidelines);
    writeJson(F.inventory, inventory);
    writeJson(F.provenance, provenance);
    writeJson(F.snapshot, snapshot);
  }

  // ---- report ----
  const lines = [`## EHC LMS sync — ${now.toISOString()}`, '', `LMS lists **${lmsBooks.length}** guideline books; repository has **${inventory.books.length - added.length}**.`];
  if (added.length) {
    lines.push('', `### ${DRY_RUN ? 'Would add' : 'Added'} ${added.length} new guideline(s)`);
    added.forEach(a => lines.push(`- **${a.title}** (book ${a.bookId}) — ${a.phrases} phrases; tags: ${a.tags.join(', ') || '—'}`));
  } else {
    lines.push('', 'No new guidelines.');
  }
  if (changedBooks.length) {
    lines.push('', '### Existing guidelines changed on the LMS (manual review needed)');
    changedBooks.forEach(c => lines.push(`- **${c.title}** (book ${c.bookId}): chapters ${c.before} → ${c.now}`));
  }
  if (missing.length) {
    lines.push('', '### Guidelines no longer listed on the LMS (manual review needed)');
    missing.forEach(m => lines.push(`- **${m.title}** (book ${m.bookId})`));
  }
  const report = lines.join('\n');
  console.log(report);
  summary(report);
  if (!DRY_RUN) fs.writeFileSync(path.join(APP_ROOT, '.lms-sync-report.md'), report + '\n');

  setOutput('changed', added.length && !DRY_RUN ? 'true' : 'false');
  setOutput('new_books', added.map(a => a.bookId).join(','));
  setOutput('needs_review', changedBooks.length || missing.length ? 'true' : 'false');
}

if (require.main === module) {
  main().catch(err => {
    if (err.unreachable) {
      console.warn('[lms-sync] SKIPPED:', err.message);
      summary(`## EHC LMS sync skipped\n\nThe EHC LMS could not be reached from this runner (it only answers Egyptian networks). Nothing was changed.\n\n${err.message}`);
      setOutput('unreachable', 'true');
      process.exit(EXIT_UNREACHABLE);
    }
    console.error('[lms-sync] FAILED:', err.message);
    summary(`## EHC LMS sync failed\n\n${err.message}`);
    process.exit(1);
  });
}

module.exports = { parseCourseBooks, chapterIdsFromBook, chapterContent, htmlToPhrases, screenTags };
