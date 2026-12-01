// Vercel serverless function: same-origin proxy for the EHC LMS.
//
// Fallback route only: the app fetches lms.ehc.gov.eg directly first (works
// from Egyptian networks) and uses this function when that request fails. It only
// forwards the OB/GYN course page and mod/book pages/chapters; anything else
// is refused. Responses are edge-cached for an hour so the LMS is not hit on
// every page view.
'use strict';

const LMS = 'https://lms.ehc.gov.eg/lms';
const ALLOWED = [
  /^\/course\/view\.php\?id=38$/,
  /^\/mod\/book\/view\.php\?id=\d{1,7}$/,
  /^\/mod\/book\/view\.php\?id=\d{1,7}&chapterid=\d{1,9}$/
];

function allowedPath(target) {
  let u;
  try { u = new URL(target); } catch (e) { return null; }
  if (u.protocol !== 'https:' || u.hostname !== 'lms.ehc.gov.eg' || !u.pathname.startsWith('/lms/')) return null;
  const id = u.searchParams.get('id');
  const cid = u.searchParams.get('chapterid');
  const rel = u.pathname.slice(4) + '?id=' + id + (cid ? '&chapterid=' + cid : '');
  return ALLOWED.some(re => re.test(rel)) ? rel : null;
}

module.exports = async function handler(req, res) {
  const target = (req.query && req.query.url) || new URL(req.url, 'http://x').searchParams.get('url') || '';
  const rel = allowedPath(String(target));
  if (!rel) {
    res.statusCode = 400;
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    return res.end('Only EHC OB/GYN course and guideline book pages can be fetched.');
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 15000);
  try {
    const upstream = await fetch(LMS + rel, {
      signal: ctrl.signal,
      headers: { 'User-Agent': 'EHC-OBGYN-Guidelines-App/2.0 (+https://ehc-obgyn-guidelines.vercel.app)' }
    });
    const body = await upstream.text();
    res.statusCode = upstream.ok ? 200 : 502;
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', upstream.ok ? 'public, s-maxage=3600, stale-while-revalidate=86400' : 'no-store');
    res.setHeader('X-Upstream-Status', String(upstream.status));
    return res.end(body);
  } catch (err) {
    res.statusCode = 504;
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    return res.end('EHC LMS did not respond.');
  } finally {
    clearTimeout(timer);
  }
};

module.exports.allowedPath = allowedPath;
