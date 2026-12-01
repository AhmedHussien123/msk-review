/* MSK Review static site — jsdom smoke test.
 * Self-contained: starts a local static server for the site directory,
 * loads the page in jsdom, and checks the behaviours the audit required,
 * plus the Firebase sync plumbing in OFFLINE mode (no network):
 * the Firebase module is disabled in tests via window.MSK_DISABLE_SYNC,
 * so the site must fall back to its localStorage cache and say so.
 * Run: npm install && npm test   (from the repository root) */
const http = require('http');
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const ROOT = path.resolve(__dirname, '..');
const MIME = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.json': 'application/json' };

function serve() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const urlPath = decodeURIComponent(req.url.split('?')[0]);
      const file = path.join(ROOT, urlPath === '/' ? 'index.html' : urlPath);
      if (!file.startsWith(ROOT) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
        res.writeHead(404); res.end('not found'); return;
      }
      res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
      fs.createReadStream(file).pipe(res);
    });
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function loadPage(port, seedStorage) {
  const dom = await JSDOM.fromURL('http://127.0.0.1:' + port + '/', {
    runScripts: 'dangerously',
    resources: 'usable',
    pretendToBeVisual: true,
    beforeParse(window) {
      // Tests run OFFLINE: never let the page touch the real Firebase
      // project (no network in the test, and no test may write to /bank).
      window.MSK_DISABLE_SYNC = true;
      // Make the local-only fallback banner appear fast in tests.
      window.MSK_SYNC_TIMEOUT_MS = 150;
      if (seedStorage) {
        Object.keys(seedStorage).forEach((k) => window.localStorage.setItem(k, seedStorage[k]));
      }
    },
  });
  const { window } = dom;
  window.addEventListener('error', (e) => dom._errors.push('window error: ' + (e.message || e)));
  dom._errors = dom._errors || [];
  await new Promise((r) => window.addEventListener('load', r, { once: true }));
  await sleep(900); // let deferred scripts run
  return dom;
}

(async () => {
  const { server, port } = await serve();
  const results = [];
  const check = (name, ok, extra) =>
    results.push((ok ? 'PASS' : 'FAIL') + ' — ' + name + (extra ? ' (' + extra + ')' : ''));
  let errors = [];

  try {
    const dom = await loadPage(port);
    const { window } = dom;
    const { document } = window;
    errors = dom._errors;
    const $ = (id) => document.getElementById(id);
    const cs = (el) => window.getComputedStyle(el);
    const click = (el) => el.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true }));
    const key = (k, opts) => document.dispatchEvent(new window.KeyboardEvent('keydown', Object.assign({ key: k, bubbles: true, cancelable: true }, opts || {})));
    const setSearch = (v) => {
      const inp = $('searchInput'); inp.value = v;
      inp.dispatchEvent(new window.Event('input', { bubbles: true }));
    };

    // --- 1. Page renders, dark is the default ---
    check('page renders first question ARM-001', $('qidLabel').textContent === 'ARM-001', $('qidLabel').textContent);
    check('total is 85', document.querySelector('#counts .count b').textContent === '85');
    check('default theme is dark', document.documentElement.getAttribute('data-theme') === 'dark');
    // jsdom does not resolve CSS var() in computed styles, so theme colours
    // are verified from the stylesheet rules instead of computed colours.
    const themeVar = (selector, name) => {
      for (const sheet of document.styleSheets) {
        let rules; try { rules = sheet.cssRules; } catch (e) { continue; }
        for (const r of rules) {
          if (r.selectorText === selector) {
            const v = r.style.getPropertyValue(name).trim();
            if (v) return v;
          }
        }
      }
      return '';
    };
    check('dark theme defines a dark card colour', themeVar('[data-theme="dark"]', '--card') === '#1a212a', themeVar('[data-theme="dark"]', '--card'));
    check('dark theme defines light text', themeVar('[data-theme="dark"]', '--text') === '#e9eef3');
    check('light theme header is light (not dark)', themeVar(':root', '--topbar-bg') === '#dbe9f3', themeVar(':root', '--topbar-bg'));
    check('dark theme header is dark', themeVar('[data-theme="dark"]', '--topbar-bg') === '#0b1a26');

    // --- 2. Dashboard: no contradiction (11/85 done = 13%, open issues listed) ---
    check('progress is 13% (11/85 done), not 100%', $('progressText').textContent.indexOf('13') !== -1 && $('progressText').textContent.indexOf('11 من 85') !== -1, $('progressText').textContent);
    check('open issues list ARM-003 and ARM-011', $('openIssues').textContent.indexOf('ARM-003') !== -1 && $('openIssues').textContent.indexOf('ARM-011') !== -1, $('openIssues').textContent.trim().slice(0, 120));
    check('open issues list DG-BICEPS-ORIGIN undecided', $('openIssues').textContent.indexOf('DG-BICEPS-ORIGIN') !== -1);
    check('needs-decision count is 4 (2 review + 2 undecided dup)', document.querySelectorAll('#counts .count')[2].textContent.indexOf('4') !== -1, document.querySelectorAll('#counts .count')[2].textContent);

    // --- 3. Chapter filter has no empty chapters ---
    const chapterOpts = Array.from($('chapterFilter').options).map((o) => o.value);
    check('chapter filter shows Bones now, still hides empty Joints', chapterOpts.indexOf('Bones') !== -1 && chapterOpts.indexOf('Joints') === -1, chapterOpts.join(','));
    check('chapter filter shows only chapters with questions', chapterOpts.indexOf('Muscles') !== -1 && chapterOpts.indexOf('Specials') !== -1);

    // --- 4. Confirm modal: Escape / backdrop / cancel ---
    click($('previewWordBtn'));
    check('word preview opens', !$('wordModal').hidden);
    click($('filesToggleBtn'));
    click(document.querySelector('[data-delete]'));
    check('confirm opens over word modal', !$('confirmModal').hidden);
    key('Escape');
    check('Escape closes confirm first', $('confirmModal').hidden);
    check('word modal still open after Escape on confirm', !$('wordModal').hidden);
    click(document.querySelector('[data-delete]'));
    $('confirmModal').dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true }));
    check('backdrop click cancels confirm', $('confirmModal').hidden);
    click(document.querySelector('[data-delete]'));
    click($('confirmNoBtn'));
    check('cancel button closes confirm, no delete', $('confirmModal').hidden && document.querySelector('#counts .count b').textContent === '85');
    click($('wordCloseBtn'));

    // --- 5. Approve -> undo (Ctrl+Z) ---
    click($('approveBtn')); // unapprove ARM-001
    check('unapproving drops approved count to 14', document.querySelectorAll('#counts .count')[1].textContent.indexOf('14') !== -1);
    key('z', { ctrlKey: true });
    await sleep(50);
    check('Ctrl+Z restores approval (15 again)', document.querySelectorAll('#counts .count')[1].textContent.indexOf('15') !== -1);

    // --- 6. Edit rejects < 4 options ---
    click($('editBtn'));
    check('edit modal opens', !$('editModal').hidden);
    document.querySelector('#editOptions input[data-opt="D"]').value = '';
    document.querySelector('#editOptions input[data-opt="E"]').value = '';
    $('editForm').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
    check('edit rejects save with <4 options', !$('editError').hidden && $('editModal').hidden === false, $('editError').textContent.slice(0, 60));
    click($('editCancelBtn'));
    check('edit cancel closes modal without saving', $('editModal').hidden);

    // --- 7. Keep/Remove excludes from Word preview ---
    setSearch('ARM-001');
    check('search finds ARM-001', $('qidLabel').textContent === 'ARM-001');
    click($('dupBtn'));
    const dropBtns = document.querySelectorAll('#dupPanel [data-drop]');
    click(dropBtns[0]); // Remove ARM-001
    await sleep(50);
    click($('previewWordBtn'));
    const previewHtml = $('wordPreview').innerHTML;
    check('Word preview excludes Removed ARM-001 stem', previewHtml.indexOf('The long head of the biceps brachii muscle arises') === -1);
    check('Word preview lists excluded ARM-001', previewHtml.indexOf('ARM-001') !== -1 && previewHtml.indexOf('استبعاد') !== -1, previewHtml.slice(0, 200));
    check('Word preview names UL Questions file', previewHtml.indexOf('MSK_UL_Questions.docx') !== -1);
    click($('tabAnswers'));
    check('Word preview names UL Answers file on Answers tab', $('wordPreview').innerHTML.indexOf('MSK_UL_Answers.docx') !== -1);
    check('Answers preview still excludes Removed ARM-001', $('wordPreview').innerHTML.indexOf('The long head of the biceps brachii muscle arises') === -1);
    click($('tabQuestions'));
    click($('wordCloseBtn'));
    // reset the decision back to Undecided
    setSearch('ARM-001');
    click($('dupBtn'));
    click(document.querySelectorAll('#dupPanel [data-undecided]')[0]);
    setSearch('');
    await sleep(50);

    // --- 7b. Lowercase options a) b) c) d) in card, Word preview, .docx ---
    check('optLabel renders lowercase a)', window.MSK_APP.optLabel('A') === 'a)' && window.MSK_APP.optLabel('D') === 'd)');
    check('question card shows lowercase options', $('questionCard').innerHTML.indexOf('opt-letter">a)</span>') !== -1, $('questionCard').innerHTML.slice(0, 200));
    click($('previewWordBtn'));
    const previewHtml2 = $('wordPreview').innerHTML;
    check('Word preview uses lowercase options', previewHtml2.indexOf('>a) ') !== -1 && previewHtml2.indexOf('>A) ') === -1, previewHtml2.slice(0, 200));
    click($('wordCloseBtn'));
    // Fake the docx library: capture every Paragraph/TextRun text that
    // would go into the .docx, without ever triggering a download.
    const docxTexts = [];
    window.docx = {
      HeadingLevel: { HEADING_2: 'h2' },
      Paragraph: function (opts) {
        (opts.children || []).forEach(function (c) { if (c && c._text != null) docxTexts.push(c._text); });
        if (opts.text) docxTexts.push(opts.text);
        return {};
      },
      TextRun: function (opts) { this._text = opts.text; },
      Document: function (opts) { this.sections = opts.sections; },
      Packer: { toBlob: function () { return new Promise(function () {}); } }
    };
    click($('downloadWordBtn'));
    await sleep(50);
    check('.docx content uses lowercase options', docxTexts.some(function (t) { return t.indexOf('a) ') === 0; }) && !docxTexts.some(function (t) { return /^[A-F]\) /.test(t); }), docxTexts.slice(0, 6).join(' | '));
    window.docx = undefined;

    // --- 7c. مرور flag: toggle, badge, filter, dashboard count, edit checkbox ---
    check('dashboard shows مرور count 0 initially', document.querySelectorAll('#counts .count')[8].textContent.indexOf('مرور') !== -1, document.querySelectorAll('#counts .count')[8].textContent);
    setSearch('ARM-003');
    click($('mururBtn'));
    check('مرور toggle adds badge to card', $('questionCard').textContent.indexOf('مرور') !== -1);
    check('dashboard مرور count is 1', document.querySelectorAll('#counts .count')[8].textContent.indexOf('1') !== -1, document.querySelectorAll('#counts .count')[8].textContent);
    $('filterSelect').value = 'hardForReview';
    $('filterSelect').dispatchEvent(new window.Event('change', { bubbles: true }));
    check('مرور filter lists only the flagged question', $('qidLabel').textContent === 'ARM-003' && $('positionLabel').textContent.indexOf('1 من 1') !== -1, $('positionLabel').textContent);
    $('filterSelect').value = 'all';
    $('filterSelect').dispatchEvent(new window.Event('change', { bubbles: true }));
    setSearch('ARM-003');
    click($('mururBtn')); // unflag again
    check('مرور toggle off removes badge and count', $('questionCard').textContent.indexOf('مرور') === -1 && document.querySelectorAll('#counts .count')[8].textContent.indexOf('0') !== -1);
    click($('editBtn'));
    check('edit modal has مرور checkbox', !!$('editHard'));
    $('editHard').checked = true;
    $('editForm').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
    check('edit modal checkbox flags مرور', $('questionCard').textContent.indexOf('مرور') !== -1);
    click($('editBtn'));
    $('editHard').checked = false;
    $('editForm').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
    check('edit modal checkbox unflags مرور', $('questionCard').textContent.indexOf('مرور') === -1);
    setSearch('');

    // --- 7d. Edit tracking for Dr Omar's report ---
    setSearch('ARM-003');
    click($('editBtn'));
    $('editWordingEdited').checked = true;
    $('editWordingNote').value = 'تصحيح إملائي';
    $('editOptionCompleted').checked = true;
    $('editCompletedOption').value = 'D';
    $('editOldCurriculum').checked = true;
    $('editOldCurrReason').value = 'منهج قديم 2019';
    $('editForm').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
    check('card shows tracking badges', $('questionCard').textContent.indexOf('صياغة معدّلة') !== -1 && $('questionCard').textContent.indexOf('منهج قديم') !== -1, $('questionCard').textContent.slice(0, 200));
    click($('editReportBtn'));
    check('edit report lists the tracked question with reasons', $('editReport').textContent.indexOf('ARM-003') !== -1 && $('editReport').textContent.indexOf('تصحيح إملائي') !== -1 && $('editReport').textContent.indexOf('منهج قديم 2019') !== -1 && $('editReport').textContent.indexOf('d)') !== -1, $('editReport').textContent.slice(0, 300));
    check('edit report counts are 1/1/1', $('editReport').textContent.indexOf('صياغة معدّلة: 1') !== -1 && $('editReport').textContent.indexOf('اختيار مكمَّل: 1') !== -1 && $('editReport').textContent.indexOf('مستبعدة (منهج قديم): 1') !== -1, $('editReport').textContent.slice(0, 200));
    // reset the tracking flags so the bank stays pristine for later sections
    click($('editBtn'));
    $('editWordingEdited').checked = false;
    $('editWordingNote').value = '';
    $('editOptionCompleted').checked = false;
    $('editCompletedOption').value = '';
    $('editOldCurriculum').checked = false;
    $('editOldCurrReason').value = '';
    $('editForm').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
    check('edit report back to 0/0/0 after reset', $('editReport').textContent.indexOf('صياغة معدّلة: 0') !== -1 && $('editReport').textContent.indexOf('اختيار مكمَّل: 0') !== -1 && $('editReport').textContent.indexOf('مستبعدة (منهج قديم): 0') !== -1);
    click($('editReportBtn')); // hide the report again
    setSearch('');

    // --- 7f. Edit report download (.docx + .doc fallback) ---
    check('edit report download button exists', !!$('downloadEditReportBtn'));
    // Re-apply the same tracking flags as 7d on ARM-003.
    setSearch('ARM-003');
    click($('editBtn'));
    $('editWordingEdited').checked = true;
    $('editWordingNote').value = 'تصحيح إملائي';
    $('editOptionCompleted').checked = true;
    $('editCompletedOption').value = 'D';
    $('editOldCurriculum').checked = true;
    $('editOldCurrReason').value = 'منهج قديم 2019';
    $('editForm').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
    // Fake the docx library (same stub shape as 7b, plus HEADING_1): capture
    // every Paragraph text that would go into the .docx, without a download.
    const reportTexts = [];
    window.docx = {
      HeadingLevel: { HEADING_1: 'h1', HEADING_2: 'h2' },
      Paragraph: function (opts) {
        (opts.children || []).forEach(function (c) { if (c && c._text != null) reportTexts.push(c._text); });
        if (opts.text) reportTexts.push(opts.text);
        return {};
      },
      TextRun: function (opts) { this._text = opts.text; },
      Document: function (opts) { this.sections = opts.sections; },
      Packer: { toBlob: function () { return new Promise(function () {}); } }
    };
    click($('downloadEditReportBtn'));
    await sleep(50);
    check('downloaded .docx report has title + date', reportTexts.indexOf('تقرير التعديلات — بنك أسئلة MSK') !== -1 && reportTexts.some(function (t) { return /^التاريخ: \d{4}-\d{2}-\d{2}$/.test(t); }), reportTexts.slice(0, 4).join(' | '));
    check('downloaded report lists tracked question with reasons', reportTexts.some(function (t) { return t.indexOf('ARM-003') !== -1 && t.indexOf('تصحيح إملائي') !== -1; }) && reportTexts.some(function (t) { return t.indexOf('ARM-003') !== -1 && t.indexOf('منهج قديم 2019') !== -1; }) && reportTexts.some(function (t) { return t.indexOf('d)') !== -1; }), reportTexts.join(' | '));
    check('downloaded report counts are 1/1/1', reportTexts.indexOf('صياغة معدّلة: 1') !== -1 && reportTexts.indexOf('اختيار مكمَّل: 1') !== -1 && reportTexts.indexOf('مستبعدة (منهج قديم): 1') !== -1, reportTexts.join(' | '));
    // Empty case: reset the flags and download again.
    click($('editBtn'));
    $('editWordingEdited').checked = false;
    $('editWordingNote').value = '';
    $('editOptionCompleted').checked = false;
    $('editCompletedOption').value = '';
    $('editOldCurriculum').checked = false;
    $('editOldCurrReason').value = '';
    $('editForm').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
    reportTexts.length = 0;
    click($('downloadEditReportBtn'));
    await sleep(50);
    check('downloaded report shows 0/0/0 and لا يوجد when nothing is tracked', reportTexts.indexOf('صياغة معدّلة: 0') !== -1 && reportTexts.indexOf('اختيار مكمَّل: 0') !== -1 && reportTexts.indexOf('مستبعدة (منهج قديم): 0') !== -1 && reportTexts.filter(function (t) { return t === 'لا يوجد.'; }).length === 3, reportTexts.join(' | '));
    // .doc fallback: no docx library -> a .doc download via an anchor click.
    // Patch the anchor click so jsdom never attempts a real navigation.
    window.docx = undefined;
    const anchorClicks = [];
    const origAnchorClick = window.HTMLAnchorElement.prototype.click;
    window.HTMLAnchorElement.prototype.click = function () { anchorClicks.push(this.download + '|' + String(this.href).slice(0, 24)); };
    click($('downloadEditReportBtn'));
    await sleep(250);
    check('.doc fallback downloads MSK_Edit_Report.doc', anchorClicks.some(function (c) { return c.indexOf('MSK_Edit_Report.doc') === 0; }), anchorClicks.join(' | '));
    window.HTMLAnchorElement.prototype.click = origAnchorClick;
    setSearch('');

    // --- 7e. PDF import: parser + chapter suggestion + missing-library message + import as drafts ---
    const samplePdfText = [
      '1. Which muscle flexes the elbow?',
      'a) Biceps brachii',
      'b) Triceps brachii',
      'c) Deltoid',
      'd) Brachialis',
      'Answer: a',
      '',
      '2. The axillary artery is a continuation of which artery?',
      'A) Subclavian artery',
      'B) Brachial artery',
      'C) Aorta',
      'D) Carotid artery',
      '',
      '3. A block with no options at all',
      'Some text here',
      '',
      'Q4. Which nerve supplies the thenar muscles?',
      'a) Median nerve',
      'b) Ulnar nerve',
      'c) Radial nerve',
      'd) Axillary nerve',
      'Answer: a'
    ].join('\n');
    const parsed = window.MSK_APP.parseQuestionsFromText(samplePdfText, 'Test Source', 'test.pdf');
    check('PDF parser finds 3 questions, skips 1 option-less block', parsed.questions.length === 3 && parsed.skipped === 1, parsed.questions.length + '/' + parsed.skipped);
    check('PDF parser detects the stated answer', parsed.questions[0].correctOption === 'A' && parsed.questions[0].sourceAnswer === 'A');
    check('PDF parser leaves unanswered questions unanswered', parsed.questions[1].correctOption === '' && parsed.questions[1].sourceAnswer === '');
    check('PDF parser suggests chapters by keyword', parsed.questions[0].chapter === 'Muscles' && parsed.questions[1].chapter === 'Blood Supply' && parsed.questions[2].chapter === 'Nerves & Dermatomes', parsed.questions.map(function (q) { return q.chapter; }).join(','));
    check('suggestChapter returns empty when nothing matches', window.MSK_APP.suggestChapter('hello world') === '');
    check('upload section exists', !!$('pdfFileInput') && !!$('pdfImportBtn') && !!$('pdfSourceInput'));
    $('pdfSourceInput').value = 'Test Source';
    window.pdfjsLib = undefined; // force the missing-library path deterministically
    await window.MSK_APP.importPdfFile({ name: 'test.pdf' });
    check('upload shows a clear message when pdf.js fails to load', $('pdfStatus').textContent.indexOf('pdf.js') !== -1, $('pdfStatus').textContent.slice(0, 100));
    window.MSK_APP.importPdfQuestions(parsed.questions);
    check('PDF import adds 3 drafts, approved stays 15', document.querySelector('#counts .count b').textContent === '88' && document.querySelectorAll('#counts .count')[1].textContent.indexOf('15') !== -1, document.querySelector('#counts .count b').textContent);
    setSearch('Which muscle flexes');
    check('imported draft is findable by its stem', $('qidLabel').textContent === 'PDF-TEST-1', $('qidLabel').textContent);
    setSearch('');
    key('z', { ctrlKey: true }); // undo the import so later sections see the clean 85-question bank
    await sleep(50);
    check('undo removes the imported drafts', document.querySelector('#counts .count b').textContent === '85');

    // --- 8. Delete -> reload -> restore from trash ---
    click($('filesToggleBtn'));
    click(document.querySelector('[data-delete]'));
    click($('confirmYesBtn'));
    await sleep(150);
    check('delete removes the file\u2019s questions (total 70)', document.querySelector('#counts .count b').textContent === '70');
    const trashRaw = window.localStorage.getItem('msk-review-trash-v1');
    check('deleted file persisted in trash key', !!trashRaw && trashRaw.indexOf('Anatomy_Quiz__Arm.pdf') !== -1);
    click($('trashToggleBtn'));
    check('trash section lists the file with a restore button', !!document.querySelector('[data-restore]'));

    // Simulate a reload: new page, same localStorage contents.
    const seed = {};
    ['msk-review-v1', 'msk-review-trash-v1', 'msk-review-theme'].forEach((k) => {
      const v = window.localStorage.getItem(k); if (v) seed[k] = v;
    });
    const dom2 = await loadPage(port, seed);
    const w2 = dom2.window; const d2 = w2.document;
    errors = errors.concat(dom2._errors);
    const $2 = (id) => d2.getElementById(id);
    const click2 = (el) => el.dispatchEvent(new w2.MouseEvent('click', { bubbles: true, cancelable: true }));
    check('after reload total is still 70', d2.querySelector('#counts .count b').textContent === '70');
    click2($2('trashToggleBtn'));
    check('trash survives reload with restore button', !!d2.querySelector('[data-restore]'));
    click2(d2.querySelector('[data-restore]'));
    await sleep(100);
    check('restore brings back 15 questions with approvals (total 85)', d2.querySelector('#counts .count b').textContent === '85' && d2.querySelectorAll('#counts .count')[1].textContent.indexOf('15') !== -1);

    // --- 9. Source-answer editing + wrong-source filter (in reloaded page) ---
    const inp2 = $2('searchInput'); inp2.value = 'ARM-003';
    inp2.dispatchEvent(new w2.Event('input', { bubbles: true }));
    check('search finds ARM-003 after restore', $2('qidLabel').textContent === 'ARM-003');
    click2($2('editBtn'));
    $2('editSourceAnswer').value = 'B';
    $2('editSourceStatus').value = 'Wrong';
    $2('editForm').dispatchEvent(new w2.Event('submit', { bubbles: true, cancelable: true }));
    await sleep(50);
    check('card shows edited source answer B / Wrong', $2('questionCard').textContent.indexOf('B') !== -1 && $2('questionCard').textContent.indexOf('Wrong') !== -1);
    inp2.value = ''; inp2.dispatchEvent(new w2.Event('input', { bubbles: true }));
    $2('filterSelect').value = 'wrongSource';
    $2('filterSelect').dispatchEvent(new w2.Event('change', { bubbles: true }));
    check('wrong-source filter matches the edited question', $2('qidLabel').textContent === 'ARM-003' && $2('positionLabel').textContent.indexOf('1 من 1') !== -1, $2('positionLabel').textContent);

    // --- 10. Toast never blocks clicks; theme toggle applies the theme ---
    check('toast has pointer-events none (never blocks buttons)', window.getComputedStyle($('toast')).pointerEvents === 'none' && window.getComputedStyle($('toast')).top === '12px');
    click($('themeBtn')); // to light
    check('theme toggle switches to light', document.documentElement.getAttribute('data-theme') === 'light' && window.localStorage.getItem('msk-review-theme') === 'light');
    click($('themeBtn')); // back to dark
    check('theme toggle switches back to dark', document.documentElement.getAttribute('data-theme') === 'dark');

    // --- 11. Firebase sync plumbing, OFFLINE (no network in this test) ---
    // NOTE: sections 9+ run on the RELOADED page (dom2/w2), because the
    // original page (dom) still has the file deleted (total 0) from
    // section 8. Use $2/w2 here, not $/window.
    const setSearch2 = (v) => {
      const inp = $2('searchInput'); inp.value = v;
      inp.dispatchEvent(new w2.Event('input', { bubbles: true }));
    };
    await sleep(600); // let the 150ms local-only fallback timer fire
    check('Firebase config is present (public client config)', !!w2.MSK_FIREBASE_CONFIG && w2.MSK_FIREBASE_CONFIG.projectId === 'msk-review-52ea4' && w2.MSK_FIREBASE_CONFIG.databaseURL === 'https://msk-review-52ea4-default-rtdb.firebaseio.com', w2.MSK_FIREBASE_CONFIG && w2.MSK_FIREBASE_CONFIG.projectId);
    check('MSK_APP sync API is exposed', typeof w2.MSK_APP === 'object' && typeof w2.MSK_APP.decideSeed === 'function' && typeof w2.MSK_APP.applyRemote === 'function' && typeof w2.MSK_APP.setSyncStatus === 'function' && typeof w2.MSK_APP.getBank === 'function');
    check('offline fallback banner says local-only', $2('syncStatusText').textContent.indexOf('تعمل محليًا فقط') !== -1, $2('syncStatusText').textContent.slice(0, 80));
    check('no last-sync timestamp before any online contact', $2('syncStatusText').textContent.indexOf('آخر مزامنة') === -1, $2('syncStatusText').textContent.slice(0, 80));
    check('seed decision: empty bank seeds', w2.MSK_APP.decideSeed(null).seed === true && w2.MSK_APP.decideSeed({ questions: [] }).seed === true);
    check('seed decision: existing bank never overwritten', w2.MSK_APP.decideSeed({ questions: [{ qid: 'X' }] }).seed === false);
    check('seed bank has the 85 questions', w2.MSK_APP.decideSeed(null).bank.questions.length === 85);
    // setSyncStatus renders the online state with the online count.
    w2.MSK_APP.setSyncStatus({ mode: 'online', onlineCount: 2, message: 'متصل — اختبار.' });
    check('setSyncStatus renders online + count', $2('syncNotice').classList.contains('sync-online') && $2('syncStatusText').textContent.indexOf('2') !== -1, $2('syncStatusText').textContent.slice(0, 80));
    // An online status (e.g. a presence/heartbeat update) also refreshes
    // the last-sync timestamp, even with no data change.
    check('online status refreshes the last-sync timestamp', $2('syncStatusText').textContent.indexOf('آخر مزامنة') !== -1, $2('syncStatusText').textContent.slice(0, 120));
    // applyRemote: a remote edit replaces the bank but keeps the user
    // on the same question (position by qid) and updates the cache.
    // First reset the filters (section 9 left them on wrongSource/ARM-003).
    $2('filterSelect').value = 'all';
    $2('filterSelect').dispatchEvent(new w2.Event('change', { bubbles: true }));
    setSearch2('');
    await sleep(50);
    check('reset to all questions shows MSK-IBW1-001', $2('qidLabel').textContent === 'MSK-IBW1-001', $2('qidLabel').textContent);
    const beforeBank = w2.MSK_APP.getBank();
    const remoteBank = JSON.parse(JSON.stringify(beforeBank));
    remoteBank.questions[0].question = 'REMOTE EDIT — سؤال معدل من متصفح آخر';
    w2.MSK_APP.applyRemote(remoteBank);
    await sleep(50);
    check('applyRemote keeps current question MSK-IBW1-001', $2('qidLabel').textContent === 'MSK-IBW1-001', $2('qidLabel').textContent);
    check('applyRemote shows the remote edit', $2('questionCard').textContent.indexOf('REMOTE EDIT') !== -1);
    check('applyRemote updates the localStorage cache', (w2.localStorage.getItem('msk-review-v1') || '').indexOf('REMOTE EDIT') !== -1);
    check('applyRemote restores original bank without moving position', (function () {
      w2.MSK_APP.applyRemote(beforeBank);
      return $2('qidLabel').textContent === 'MSK-IBW1-001';
    })());
  } catch (e) {
    results.push('FAIL — test crashed: ' + (e && e.stack || e));
  } finally {
    server.close();
  }

  console.log(results.join('\n'));
  console.log('JS errors: ' + (errors.length ? errors.join(' | ') : 'none'));
  const fails = results.filter((r) => r.startsWith('FAIL')).length;
  console.log('TOTAL: ' + results.length + ' checks, ' + fails + ' failed');
  process.exit(fails || errors.length ? 1 : 0);
})().catch((e) => { console.error('TEST CRASH: ' + (e && e.stack || e)); process.exit(2); });
