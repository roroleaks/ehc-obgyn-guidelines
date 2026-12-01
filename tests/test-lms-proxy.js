'use strict';
// Unit checks for the Vercel LMS proxy allow-list (api/lms-proxy.js).
const { allowedPath } = require('../api/lms-proxy.js');
let fail = 0;
const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) fail++; };
ok(allowedPath('https://lms.ehc.gov.eg/lms/course/view.php?id=38') === '/course/view.php?id=38', 'course page allowed');
ok(allowedPath('https://lms.ehc.gov.eg/lms/mod/book/view.php?id=744') === '/mod/book/view.php?id=744', 'book page allowed');
ok(allowedPath('https://lms.ehc.gov.eg/lms/mod/book/view.php?id=744&chapterid=5251') === '/mod/book/view.php?id=744&chapterid=5251', 'chapter page allowed');
ok(allowedPath('https://lms.ehc.gov.eg/lms/course/view.php?id=39') === null, 'other courses refused');
ok(allowedPath('https://lms.ehc.gov.eg/lms/mod/page/view.php?id=150') === null, 'mod/page refused');
ok(allowedPath('https://lms.ehc.gov.eg/lms/login/index.php') === null, 'login refused');
ok(allowedPath('https://evil.example.com/lms/course/view.php?id=38') === null, 'other hosts refused');
ok(allowedPath('http://lms.ehc.gov.eg/lms/course/view.php?id=38') === null, 'plain http refused');
ok(allowedPath('https://lms.ehc.gov.eg.evil.com/lms/course/view.php?id=38') === null, 'look-alike host refused');
ok(allowedPath('not a url') === null, 'garbage refused');
if (fail) { console.log('LMS PROXY TESTS FAILED'); process.exit(1); }
console.log('ALL LMS PROXY TESTS PASSED');
