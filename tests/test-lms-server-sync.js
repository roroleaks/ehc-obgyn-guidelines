'use strict';
/**
 * Server-side (GitHub Actions) EHC LMS sync: scripts/lms-sync.js
 *
 * Runs the real sync script against a local fake LMS that lists the 11 known
 * books, footer/admin links, and ONE newly published book. Works on a temp
 * copy of the data, then checks that:
 *   - the new book is added to guidelines.json, inventory, provenance, snapshot
 *   - footer / mod_page / mod_resource links are ignored
 *   - screened tags are 1-2 words and each occurs in the new phrases
 *   - scripts/validate-data.js passes on the updated data
 *   - a second run is a no-op (idempotent)
 *   - an unreachable LMS fails the run and leaves data untouched
 */
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');
const DATA = JSON.parse(fs.readFileSync(path.join(ROOT, 'guidelines.json'), 'utf8'));
const NEW_ID = 999;
const NEW_TITLE = 'Induction of Labor and Post-Term Pregnancy';

let failures = 0;
const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) failures++; };

function coursePage() {
  const links = DATA.guidelines.map(g => `<li><a href="https://lms.ehc.gov.eg/lms/mod/book/view.php?id=${g.bookId}">${g.title} Book</a></li>`).join('');
  return `<html><body><header><a href="/lms/mod/book/view.php?id=4444">Header Book</a></header>
  <div class="course-content"><ul>${links}
  <li><a href="https://lms.ehc.gov.eg/lms/mod/book/view.php?id=${NEW_ID}">${NEW_TITLE} Book</a></li>
  <li><a href="https://lms.ehc.gov.eg/lms/mod/resource/view.php?id=9999">Course PDF File</a></li></ul></div>
  <footer><div class="footer_company_widget"><a href="https://lms.ehc.gov.eg/lms/mod/page/view.php?id=150">Council activities</a>
  <a href="https://lms.ehc.gov.eg/lms/mod/book/view.php?id=5555">Board of Trustees</a></div></footer></body></html>`;
}
function bookPage(id) {
  if (id === NEW_ID) {
    return `<html><body><div class="book_toc"><a href="view.php?id=${NEW_ID}&amp;chapterid=9001">Recommendations</a>
      <a href="view.php?id=${NEW_ID}&amp;chapterid=9002">References</a></div></body></html>`;
  }
  const snap = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'lms-snapshot.json'), 'utf8')).books.find(b => b.bookId === id);
  const toc = (snap ? snap.chapters : []).map(c => `<a href="view.php?id=${id}&amp;chapterid=${c.chapterId}">${c.title}</a>`).join('');
  return `<html><body>${toc}</body></html>`;
}
function chapterPage(cid) {
  if (cid === '9001') {
    return `<html><body><div id="mod_book-chapter"><h3>Recommendations</h3>
      <p>Offer membrane sweeping at 40 and 41 weeks to women with uncomplicated pregnancies before formal induction of labor. (Strong)</p>
      <p>Offer induction of labor at 41 weeks to women with uncomplicated pregnancies to reduce perinatal mortality. (Strong)</p>
      <p>Use vaginal misoprostol or a Foley catheter for cervical ripening when the Bishop score is unfavorable. (Conditional)</p>
      <p>Membrane sweeping should be performed by a trained healthcare provider after explaining the procedure. (GPS)</p>
      <p>Assess the Bishop score before induction of labor and document it in the partogram. (GPS)</p>
      <div class="navbottom">next</div></div><aside>Login to your account</aside></body></html>`;
  }
  if (cid === '9002') {
    return `<html><body><div id="mod_book-chapter"><h3>References</h3><p>1. Smith J. Induction of labour trial. Lancet. 2019;1:1-10.</p></div></body></html>`;
  }
  return '<html><body><div id="mod_book-chapter"><h3>Chapter</h3><p>Existing content.</p></div></body></html>';
}

function startServer() {
  return new Promise(resolve => {
    const srv = http.createServer((req, res) => {
      const u = new URL(req.url, 'http://x');
      let body = null;
      if (u.pathname === '/lms/course/view.php' && u.searchParams.get('id') === '38') body = coursePage();
      else if (u.pathname === '/lms/mod/book/view.php') {
        const id = parseInt(u.searchParams.get('id'), 10);
        const cid = u.searchParams.get('chapterid');
        body = cid ? chapterPage(cid) : bookPage(id);
      }
      if (body === null) { res.writeHead(404); return res.end(); }
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(body);
    });
    srv.listen(0, '127.0.0.1', () => resolve(srv));
  });
}

function tempCopy() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ehc-lms-sync-'));
  fs.mkdirSync(path.join(dir, 'data'));
  fs.copyFileSync(path.join(ROOT, 'guidelines.json'), path.join(dir, 'guidelines.json'));
  ['ehc-inventory.json', 'phrase-provenance.json', 'lms-snapshot.json', 'quarantined-enrichment.json']
    .forEach(f => fs.copyFileSync(path.join(ROOT, 'data', f), path.join(dir, 'data', f)));
  return dir;
}

// Never route the local fake LMS through an outbound proxy (CI sandboxes set one).
function noProxyEnv() {
  const add = v => ['127.0.0.1', 'localhost', v].filter(Boolean).join(',');
  return { NO_PROXY: add(process.env.NO_PROXY), no_proxy: add(process.env.no_proxy), GLOBAL_AGENT_NO_PROXY: add(process.env.GLOBAL_AGENT_NO_PROXY) };
}

// Async spawn: the fake LMS runs in this process, so the event loop must stay free.
function run(script, env, args = []) {
  return new Promise(resolve => {
    const child = spawn(process.execPath, [path.join(ROOT, 'scripts', script), ...args], {
      env: Object.assign({}, process.env, env, noProxyEnv())
    });
    let out = '';
    child.stdout.on('data', d => { out += d; });
    child.stderr.on('data', d => { out += d; });
    const timer = setTimeout(() => child.kill('SIGKILL'), 120000);
    child.on('close', code => { clearTimeout(timer); resolve({ code, out }); });
  });
}

(async () => {
  const srv = await startServer();
  const base = `http://127.0.0.1:${srv.address().port}/lms`;
  const dir = tempCopy();
  const outFile = path.join(dir, 'gh-output.txt');
  try {
    const r1 = await run('lms-sync.js', { EHC_APP_ROOT: dir, LMS_BASE: base, GITHUB_OUTPUT: outFile });
    ok(r1.code === 0, 'sync run exits 0' + (r1.code ? '\n' + r1.out : ''));
    const g = JSON.parse(fs.readFileSync(path.join(dir, 'guidelines.json'), 'utf8'));
    const inv = JSON.parse(fs.readFileSync(path.join(dir, 'data', 'ehc-inventory.json'), 'utf8'));
    const prov = JSON.parse(fs.readFileSync(path.join(dir, 'data', 'phrase-provenance.json'), 'utf8')).provenance;
    const snap = JSON.parse(fs.readFileSync(path.join(dir, 'data', 'lms-snapshot.json'), 'utf8'));
    const added = g.guidelines.find(x => x.bookId === NEW_ID);

    ok(!!added, 'new book 999 added to guidelines.json');
    ok(g.guidelines.length === DATA.guidelines.length + 1, 'exactly one guideline added (footer, header, mod_page, mod_resource ignored)');
    ok(!g.guidelines.some(x => [4444, 5555, 9999].includes(x.bookId)), 'no scaffolding/footer book ids imported');
    ok(added && added.title === NEW_TITLE, 'title cleaned (trailing "Book" removed)');
    ok(added && added.phrases.length === 5, 'recommendation chapter phrases extracted (5), references chapter skipped');
    ok(added && !added.phrases.some(p => /login|lancet/i.test(p)), 'no login text / reference entries in phrases');
    ok(inv.books.length === inv.expectedBookCount && inv.expectedBookCount === DATA.guidelines.length + 1, 'inventory updated and count consistent');
    ok(snap.books.some(b => b.bookId === NEW_ID), 'snapshot has new book');
    ok(added && added.phrases.every((p, i) => prov[`${added.id}-${i}`] && prov[`${added.id}-${i}`].chapterId === '9001'), 'provenance record per new phrase with chapter id');
    ok(g.totalPhrases === g.guidelines.reduce((n, x) => n + x.phrases.length, 0), 'totalPhrases updated');

    const tags = added ? added.tags : [];
    ok(tags.length > 0, 'screened tags produced: ' + tags.join(', '));
    ok(tags.every(t => t.split(/\s+/).length <= 2), 'all new tags are 1-2 words');
    ok(tags.every(t => added.phrases.some(p => p.toLowerCase().replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').includes(t.toLowerCase().replace(/[^a-z0-9 ]/g, ' ')))),
      'every new tag occurs as an expression in the new phrases');
    ok(!tags.some(t => /^(offer|assess|use|women|should)\b/i.test(t)), 'no action verbs / generic words in new tags');
    ok(tags.some(t => /membrane sweeping|bishop score|induction/i.test(t)), 'clinical expression tags found (e.g. Membrane Sweeping / Bishop Score)');
    ok(tags.every(t => g.allTags.includes(t)), 'new tags merged into allTags');

    const out = fs.readFileSync(outFile, 'utf8');
    ok(/changed=true/.test(out) && /new_books=999/.test(out), 'GITHUB_OUTPUT reports changed=true, new_books=999');

    const v = await run('validate-data.js', { EHC_APP_ROOT: dir });
    ok(v.code === 0, 'validate-data passes on auto-updated data' + (v.code ? '\n' + v.out : ''));

    const before = fs.readFileSync(path.join(dir, 'guidelines.json'), 'utf8');
    fs.writeFileSync(outFile, '');
    const r2 = await run('lms-sync.js', { EHC_APP_ROOT: dir, LMS_BASE: base, GITHUB_OUTPUT: outFile });
    ok(r2.code === 0 && /changed=false/.test(fs.readFileSync(outFile, 'utf8')), 'second run: no changes');
    ok(fs.readFileSync(path.join(dir, 'guidelines.json'), 'utf8') === before, 'second run leaves guidelines.json untouched (idempotent)');

    const dir2 = tempCopy();
    const orig = fs.readFileSync(path.join(dir2, 'guidelines.json'), 'utf8');
    const out3 = path.join(dir2, 'out3.txt');
    const r3 = await run('lms-sync.js', { EHC_APP_ROOT: dir2, LMS_BASE: 'http://127.0.0.1:1/lms', LMS_PROXY: 'http://127.0.0.1:1/api/lms-proxy', LMS_ATTEMPTS: '2', LMS_RETRY_DELAY_MS: '10', GITHUB_OUTPUT: out3 });
    ok(r3.code === 75, 'unreachable LMS (direct + relay) -> exit 75 (skipped)');
    ok(/unreachable=true/.test(fs.existsSync(out3) ? fs.readFileSync(out3, 'utf8') : ''), 'unreachable LMS -> unreachable=true output');
    ok(fs.readFileSync(path.join(dir2, 'guidelines.json'), 'utf8') === orig, 'unreachable LMS -> data untouched');
    fs.rmSync(dir2, { recursive: true, force: true });
  } finally {
    srv.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
  if (failures) { console.log(`\nLMS SERVER SYNC FAILED (${failures})`); process.exit(1); }
  console.log('\nALL LMS SERVER SYNC CHECKS PASSED');
})();
