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

async function loadPage(port, seedStorage, opts) {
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
      // Identity gate: skipped by default so sections 1–14 run without
      // logging in. Pass { skipGate: false } to load WITH the gate
      // (section 15). Test-only hook — the page UI offers no way to
      // skip the gate.
      if (!opts || opts.skipGate !== false) window.MSK_SKIP_LOGIN_GATE = true;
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

    // --- 2. Dashboard: no contradiction (0/85 source-backed = 0%; the
    //     11 form-ready questions are all Missing a source answer) ---
    check('progress is 0% (0/85 source-backed), not 100%', $('progressText').textContent.indexOf('0 من 85') !== -1 && $('progressText').textContent.indexOf('جاهز للتصدير (بمصدر)') !== -1, $('progressText').textContent);
    check('open issues list ARM-003 and ARM-011', $('openIssues').textContent.indexOf('ARM-003') !== -1 && $('openIssues').textContent.indexOf('ARM-011') !== -1, $('openIssues').textContent.trim().slice(0, 120));
    check('open issues list DG-BICEPS-ORIGIN undecided', $('openIssues').textContent.indexOf('DG-BICEPS-ORIGIN') !== -1);
    check('needs-decision count is 4 (2 review + 2 undecided dup)', document.querySelectorAll('#counts .count')[2].textContent.indexOf('4') !== -1, document.querySelectorAll('#counts .count')[2].textContent);

    // --- 3. Chapter filter has no empty chapters ---
    const chapterOpts = Array.from($('chapterFilter').options).map((o) => o.value);
    check('chapter filter shows Bones now, still hides empty Joints', chapterOpts.indexOf('Bones') !== -1 && chapterOpts.indexOf('Joints') === -1, chapterOpts.join(','));
    check('chapter filter shows only chapters with questions', chapterOpts.indexOf('Scapular Ms') !== -1 && chapterOpts.indexOf('Specials') !== -1 && chapterOpts.indexOf('Muscles') === -1 && chapterOpts.indexOf('Blood Supply') === -1);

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
    check('Word preview says nothing is source-backed yet', previewHtml.indexOf('لا توجد أسئلة جاهزة للتصدير بمصدر بعد') !== -1, previewHtml.slice(0, 200));
    click($('tabAnswers'));
    check('Answers preview also lists excluded ARM-001', $('wordPreview').innerHTML.indexOf('ARM-001') !== -1);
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
    check('Word preview has no questions to render lowercase options in yet', previewHtml2.indexOf('لا توجد أسئلة جاهزة للتصدير بمصدر بعد') !== -1, previewHtml2.slice(0, 200));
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
    check('.docx export is empty while nothing is source-backed', docxTexts.length === 0 && $('wordStatus').textContent.indexOf('جاهزة بمصدر') !== -1, $('wordStatus').textContent.slice(0, 120));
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
    check('downloaded report shows 0/0/0/0 and لا يوجد when nothing is tracked', reportTexts.indexOf('صياغة معدّلة: 0') !== -1 && reportTexts.indexOf('اختيار مكمَّل: 0') !== -1 && reportTexts.indexOf('مستبعدة (منهج قديم): 0') !== -1 && reportTexts.indexOf('قرارات مجموعات التكرار: 0') !== -1 && reportTexts.filter(function (t) { return t === 'لا يوجد.'; }).length === 4, reportTexts.join(' | '));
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
    check('PDF parser suggests chapters by keyword', parsed.questions[0].chapter === 'Serratus & Arm Ms' && parsed.questions[1].chapter === 'Arteries' && parsed.questions[2].chapter === 'Nerves & Dermatomes', parsed.questions.map(function (q) { return q.chapter; }).join(','));
    check('suggestChapter returns empty when nothing matches', window.MSK_APP.suggestChapter('hello world') === '');
    check('upload section exists', !!$('pdfFileInput') && !!$('pdfImportBtn') && !!$('pdfSourceInput'));
    $('pdfSourceInput').value = 'Test Source';
    window.pdfjsLib = undefined; // force the missing-library path deterministically
    await window.MSK_APP.importPdfFile({ name: 'test.pdf' });
    check('upload shows a clear message when pdf.js fails to load', $('pdfStatus').textContent.indexOf('pdf.js') !== -1, $('pdfStatus').textContent.slice(0, 100));
    // importPdfQuestions is async (it matches curriculum excerpts
    // before appending) — await it so the checks below see the import.
    await window.MSK_APP.importPdfQuestions(parsed.questions);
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

    // --- 12. Instinct-review fixes: ready counts, approval blocking,
    //     Word export excludes not-ready, empty-search Edit, RTL,
    //     theme label, loading gate, typed confirm + auto snapshots ---
    // Note: sections 9+ run on the RELOADED page (dom2/w2). State here:
    // 85 questions, 15 approved, 0 source-backed ready, 11 form-ready
    // (all Missing a source answer), 4 approved-but-not-ready
    // (ARM-001/009 dup-undecided + ARM-003/011 Needs Review); ARM-003's
    // source answer was edited to B/Wrong in section 9.
    const keyNew = (k, opts) => d2.dispatchEvent(new w2.KeyboardEvent('keydown', Object.assign({ key: k, bubbles: true, cancelable: true }, opts || {})));
    const tiles2 = d2.querySelectorAll('#counts .count');
    check('headline is جاهز للتصدير (بمصدر) 0/85, with the form-ready split', $2('progressText').textContent.indexOf('جاهز للتصدير (بمصدر): 0 من 85') !== -1 && $2('progressText').textContent.indexOf('(منها 0 جاهزة بمصدر، و 11 جاهزة شكلاً لكن ناقصها مصدر إجابة، و 4 فيها مشاكل مفتوحة)') !== -1, $2('progressText').textContent);
    check('dashboard has a جاهز للتصدير tile with 0 and a form-ready tile with 11', tiles2.length === 11 && tiles2[9].textContent.indexOf('جاهز للتصدير') !== -1 && tiles2[10].textContent.indexOf('جاهز شكلاً') !== -1 && tiles2[10].textContent.indexOf('11') !== -1, tiles2.length + ' tiles');
    check('open issues surface approved-but-not-ready', $2('openIssues').textContent.indexOf('معتمدة لكن فيها مشاكل مفتوحة') !== -1 && $2('openIssues').textContent.indexOf('ARM-003') !== -1, $2('openIssues').textContent.slice(0, 200));
    // Card: not-ready badge + dir="ltr" on stem and options.
    setSearch2('ARM-003');
    check('card shows معتمدة لكن فيها مشاكل badge', $2('questionCard').textContent.indexOf('معتمدة لكن فيها مشاكل مفتوحة') !== -1);
    check('question stem is dir=ltr', $2('questionCard').querySelector('.q-stem').getAttribute('dir') === 'ltr');
    check('options list is dir=ltr', $2('questionCard').querySelector('.options').getAttribute('dir') === 'ltr');
    setSearch2('');
    // Approval is blocked while open issues exist (MSK-IBW1-034 has two:
    // Needs Review + undecided duplicate decision).
    setSearch2('MSK-IBW1-034');
    click2($2('approveBtn'));
    check('approve blocked for a question with open issues', $2('questionCard').textContent.indexOf('غير معتمدة') !== -1 && $2('toast').textContent.indexOf('محتاجة مراجعة') !== -1, $2('toast').textContent);
    check('approved count stays 15 after blocked approve', d2.querySelectorAll('#counts .count')[1].textContent.indexOf('15') !== -1);
    // Resolve both blockers in the edit modal, then approval works.
    click2($2('editBtn'));
    $2('editReview').value = 'Verified';
    $2('editKeep').value = 'Keep';
    $2('editForm').dispatchEvent(new w2.Event('submit', { bubbles: true, cancelable: true }));
    await sleep(50);
    click2($2('approveBtn'));
    check('approve works once blockers are resolved', d2.querySelectorAll('#counts .count')[1].textContent.indexOf('16') !== -1);
    keyNew('z', { ctrlKey: true }); await sleep(50); // undo approve
    keyNew('z', { ctrlKey: true }); await sleep(50); // undo edit
    check('undo restores approval (15 again)', d2.querySelectorAll('#counts .count')[1].textContent.indexOf('15') !== -1);
    setSearch2('MSK-IBW1-034');
    check('undo restores Needs Review badge', $2('questionCard').textContent.indexOf('محتاجة مراجعة') !== -1);
    setSearch2('');
    // First-unapproved button + auto-advance after approving.
    click2($2('firstUnapprovedBtn'));
    check('first-unapproved button lands on MSK-IBW1-001', $2('qidLabel').textContent === 'MSK-IBW1-001', $2('qidLabel').textContent);
    click2($2('approveBtn'));
    check('approving auto-advances to MSK-IBW1-002', $2('qidLabel').textContent === 'MSK-IBW1-002', $2('qidLabel').textContent);
    check('approved count is 16 after approve', d2.querySelectorAll('#counts .count')[1].textContent.indexOf('16') !== -1);
    keyNew('z', { ctrlKey: true }); await sleep(50);
    check('undo restores approval (15 again)', d2.querySelectorAll('#counts .count')[1].textContent.indexOf('15') !== -1);
    // Empty search disables Edit (and Approve) too.
    setSearch2('zzz-no-such-question');
    check('empty search disables Edit and Approve', $2('editBtn').disabled === true && $2('approveBtn').disabled === true);
    setSearch2('');
    check('clearing search re-enables Edit', $2('editBtn').disabled === false);
    // Word preview: ready-only meta + not-ready warning, stem excluded.
    click2($2('previewWordBtn'));
    check('Word preview meta says ready-only', $2('wordPreviewMeta').textContent.indexOf('جاهزة للتصدير') !== -1, $2('wordPreviewMeta').textContent.slice(0, 120));
    check('Word preview warns about not-ready approved questions', $2('wordPreview').innerHTML.indexOf('معتمدة لكن فيها مشاكل مفتوحة') !== -1 && $2('wordPreview').innerHTML.indexOf('ARM-003') !== -1);
    check('Word preview warns the form-ready group is excluded for missing source', $2('wordPreview').innerHTML.indexOf('ناقصها مصدر إجابة') !== -1, $2('wordPreview').innerHTML.slice(0, 200));
    check('Word preview excludes the ARM-003 stem', $2('wordPreview').innerHTML.indexOf('Which of the following regarding cubital fossa is INCORRECT') === -1);
    click2($2('wordCloseBtn'));
    // Same at the .docx generation level (fake docx library).
    const docxTexts2 = [];
    w2.docx = {
      HeadingLevel: { HEADING_2: 'h2' },
      Paragraph: function (opts) {
        (opts.children || []).forEach(function (c) { if (c && c._text != null) docxTexts2.push(c._text); });
        if (opts.text) docxTexts2.push(opts.text);
        return {};
      },
      TextRun: function (opts) { this._text = opts.text; },
      Document: function (opts) { this.sections = opts.sections; },
      Packer: { toBlob: function () { return new Promise(function () {}); } }
    };
    click2($2('downloadWordBtn'));
    await sleep(50);
    check('.docx export excludes not-ready ARM-003 stem', !docxTexts2.some(function (t) { return t.indexOf('cubital fossa is INCORRECT') !== -1; }), docxTexts2.slice(0, 4).join(' | '));
    check('.docx export includes NO question while every source answer is Missing', !docxTexts2.some(function (t) { return t.indexOf('One of the following is correct regarding the brachial artery:') !== -1; }), docxTexts2.slice(0, 4).join(' | '));
    w2.docx = undefined;
    // Theme button names the CURRENT mode.
    check('theme button names the current mode (dark)', $2('themeBtn').textContent.indexOf('غامق') !== -1, $2('themeBtn').textContent);
    click2($2('themeBtn'));
    check('theme button names light mode after switch', $2('themeBtn').textContent.indexOf('فاتح') !== -1 && d2.documentElement.getAttribute('data-theme') === 'light', $2('themeBtn').textContent);
    click2($2('themeBtn'));
    check('theme button back to dark', $2('themeBtn').textContent.indexOf('غامق') !== -1 && d2.documentElement.getAttribute('data-theme') === 'dark');
    // Loading gate: starts pending in the static HTML, settled after load.
    const indexHtml = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
    check('static HTML starts with the loading gate on', indexHtml.indexOf('class="sync-pending"') !== -1 && indexHtml.indexOf('id="loadingVeil"') !== -1);
    check('sync settled after load, veil hidden', w2.MSK_APP.isSyncSettled() === true && $2('loadingVeil').hidden === true && !d2.body.classList.contains('sync-pending'));
    w2.MSK_APP._testResetSyncGate();
    check('gate can be re-armed (pending again)', w2.MSK_APP.isSyncSettled() === false && d2.body.classList.contains('sync-pending') && $2('loadingVeil').hidden === false);
    w2.MSK_APP.setSyncStatus({ mode: 'connecting', message: 'جارٍ الاتصال…' });
    check('connecting does not settle the gate', w2.MSK_APP.isSyncSettled() === false);
    w2.MSK_APP.setSyncStatus({ mode: 'local-only', message: 'تعمل محليًا فقط — اختبار.' });
    check('local-only settles the gate', w2.MSK_APP.isSyncSettled() === true && $2('loadingVeil').hidden === true);
    // Auto snapshots: section 11's applyRemote saves already snapshotted.
    const snaps0 = JSON.parse(w2.localStorage.getItem('msk-review-autosnap-v1') || '[]');
    check('auto snapshot exists after saves', snaps0.length >= 1 && snaps0[0].questions.length === 85, 'snaps: ' + snaps0.length);
    // Throttle: a plain save inside the minute adds no snapshot.
    setSearch2('MSK-IBW1-002');
    click2($2('approveBtn')); // approve IBW1-002 (no blockers)
    const snaps1 = JSON.parse(w2.localStorage.getItem('msk-review-autosnap-v1') || '[]');
    check('plain save inside the throttle window adds no snapshot', snaps1.length === snaps0.length, snaps0.length + ' -> ' + snaps1.length);
    keyNew('z', { ctrlKey: true }); await sleep(50); // undo the approval
    check('undo restores approval (15 again)', d2.querySelectorAll('#counts .count')[1].textContent.indexOf('15') !== -1);
    // Backup import needs the typed word "استبدل" (FileReader path).
    const backupJson = JSON.stringify({ exportedAt: new Date().toISOString(), questions: w2.MSK_APP.getBank().questions, trash: [] });
    const bfile = new w2.File([backupJson], 'backup.json', { type: 'application/json' });
    const bfi = $2('backupFileInput');
    try {
      const dt = new w2.DataTransfer(); dt.items.add(bfile); bfi.files = dt.files;
    } catch (e) {
      Object.defineProperty(bfi, 'files', { value: [bfile] });
    }
    bfi.dispatchEvent(new w2.Event('change', { bubbles: true }));
    await sleep(150); // FileReader is async
    check('import opens typed confirm (استبدل)', !$2('confirmModal').hidden && $2('confirmYesBtn').disabled === true && $2('confirmWordHint').textContent.indexOf('استبدل') !== -1, $2('confirmWordHint').textContent);
    $2('confirmWordInput').value = 'استبدل';
    $2('confirmWordInput').dispatchEvent(new w2.Event('input', { bubbles: true }));
    check('typing استبدل enables the import confirm', $2('confirmYesBtn').disabled === false);
    click2($2('confirmNoBtn'));
    check('import cancel closes the modal, bank unchanged', $2('confirmModal').hidden && d2.querySelector('#counts .count b').textContent === '85');
    // Reset needs the typed word "امسح"; a pre-reset snapshot is forced.
    click2($2('resetBtn'));
    check('reset opens typed confirm (امسح)', !$2('confirmModal').hidden && $2('confirmYesBtn').disabled === true && $2('confirmWordHint').textContent.indexOf('امسح') !== -1, $2('confirmWordHint').textContent);
    $2('confirmWordInput').value = 'غلط';
    $2('confirmWordInput').dispatchEvent(new w2.Event('input', { bubbles: true }));
    check('wrong word keeps reset confirm disabled', $2('confirmYesBtn').disabled === true);
    $2('confirmWordInput').value = 'امسح';
    $2('confirmWordInput').dispatchEvent(new w2.Event('input', { bubbles: true }));
    check('typing امسح enables the reset confirm', $2('confirmYesBtn').disabled === false);
    click2($2('confirmYesBtn'));
    await sleep(100);
    check('reset restores the seed (ARM-003 source answer reverts)', (function () {
      setSearch2('ARM-003');
      return $2('questionCard').textContent.indexOf('Missing') !== -1 && $2('questionCard').textContent.indexOf('Wrong') === -1;
    })(), $2('questionCard').textContent.slice(0, 150));
    const snaps2 = JSON.parse(w2.localStorage.getItem('msk-review-autosnap-v1') || '[]');
    check('forced pre-reset snapshot is newest', snaps2.length >= 2 && snaps2[0].label.indexOf('قبل إعادة التعيين') !== -1, snaps2.map(function (s) { return s.label; }).join(' | '));
    check('pre-reset snapshot kept the edited ARM-003', (snaps2[0].questions.find(function (q) { return q.qid === 'ARM-003'; }) || {}).sourceAnswer === 'B');
    // Restore it from the UI list.
    setSearch2('');
    check('auto-snapshot list shows a restore button', !!d2.querySelector('[data-autosnap]'));
    click2(d2.querySelector('[data-autosnap]'));
    check('restore asks a plain confirm', !$2('confirmModal').hidden && $2('confirmYesBtn').disabled === false);
    click2($2('confirmYesBtn'));
    await sleep(100);
    check('snapshot restore brings back the edited ARM-003', (function () {
      setSearch2('ARM-003');
      return $2('questionCard').textContent.indexOf('Wrong') !== -1;
    })(), $2('questionCard').textContent.slice(0, 150));
    setSearch2('');

    // --- 13. New UI (piece 1): shell, dashboard, review list, answer
    //     reveal, question delete, keyboard shortcuts ---
    // Reset the filters first (section 12 left them on wrongSource).
    $2('filterSelect').value = 'all';
    $2('filterSelect').dispatchEvent(new w2.Event('change', { bubbles: true }));
    setSearch2('');
    const tileNum = (i) => parseInt(d2.querySelectorAll('#counts .count')[i].querySelector('b').textContent, 10);
    const key2 = (k, opts) => d2.dispatchEvent(new w2.KeyboardEvent('keydown', Object.assign({ key: k, bubbles: true, cancelable: true }, opts || {})));
    // Dashboard hero numbers match the hidden compat tiles.
    check('new UI: hero ready/total match the tiles', $2('readyNum').textContent === String(tileNum(9)) && $2('totalNum').textContent === String(tileNum(0)), $2('readyNum').textContent + '/' + $2('totalNum').textContent);
    check('new UI: dashboard review count is needsDecision (74), not total-ready (85)', $2('reviewNum').textContent === String(w2.MSK_APP._testCounts().needsDecision) && $2('reviewNum').textContent === '74', $2('reviewNum').textContent);
    check('new UI: chapter bars render', d2.querySelectorAll('#chapterBars .bar-row').length >= 5, String(d2.querySelectorAll('#chapterBars .bar-row').length));
    check('new UI: decision queue lists open issues', d2.querySelectorAll('#queueList .queue-item').length > 0 && $2('queueList').textContent.indexOf('محتاجة مراجعة') !== -1, $2('queueList').textContent.slice(0, 120));
    // Sidebar nav switches views.
    click2(d2.querySelector('[data-view="review"]'));
    check('new UI: nav switches to review view', $2('view-review').classList.contains('active') && $2('viewTitle').textContent.indexOf('مراجعة') !== -1, $2('viewTitle').textContent);
    check('new UI: review list renders every question', d2.querySelectorAll('#qList .qitem').length === tileNum(0), String(d2.querySelectorAll('#qList .qitem').length));
    check('new UI: list rows show chapter chips', !!d2.querySelector('#qList .qitem .qchap .chip') && d2.querySelector('#qList .qitem .qchap').textContent.trim().length > 0);
    // Status seg counts match the tiles; clicking filters the list.
    check('new UI: ready seg lists the source-backed ready questions (0 here)', (function () {
      click2(d2.querySelector('#statusSeg button[data-s="ready"]'));
      return d2.querySelectorAll('#qList .qitem').length === tileNum(9) && tileNum(9) === 0;
    })(), String(d2.querySelectorAll('#qList .qitem').length));
    check('new UI: review seg lists the Needs Review questions', (function () {
      click2(d2.querySelector('#statusSeg button[data-s="review"]'));
      return d2.querySelectorAll('#qList .qitem').length === tileNum(3);
    })(), String(d2.querySelectorAll('#qList .qitem').length));
    click2(d2.querySelector('#statusSeg button[data-s="all"]'));
    // Answer reveal: hidden until shown.
    setSearch2('ARM-001');
    check('new UI: correct option hidden before reveal', $2('questionCard').textContent.indexOf('إجابة صحيحة') === -1);
    click2($2('answerBtn'));
    check('new UI: answer reveal marks the correct option', $2('questionCard').textContent.indexOf('إجابة صحيحة') !== -1);
    click2($2('answerBtn'));
    check('new UI: answer hides again', $2('questionCard').textContent.indexOf('إجابة صحيحة') === -1);
    // Keyboard: S reveals, arrows move, A toggles approval (undone after).
    keyNew('s', { code: 'KeyS' });
    check('new UI: S reveals the answer', $2('questionCard').textContent.indexOf('إجابة صحيحة') !== -1);
    keyNew('s', { code: 'KeyS' });
    setSearch2('');
    const qidBefore = $2('qidLabel').textContent;
    keyNew('ArrowLeft', {});
    check('new UI: ArrowLeft moves to the next question', $2('qidLabel').textContent !== qidBefore, $2('qidLabel').textContent);
    keyNew('ArrowRight', {});
    check('new UI: ArrowRight moves back', $2('qidLabel').textContent === qidBefore, $2('qidLabel').textContent);
    const approvedBefore = tileNum(1);
    const firstQid = $2('qidLabel').textContent;
    keyNew('a', { code: 'KeyA' });
    check('new UI: A approves the first question and auto-advances', tileNum(1) === approvedBefore + 1 && $2('qidLabel').textContent !== firstQid, $2('qidLabel').textContent);
    keyNew('z', { code: 'KeyZ', ctrlKey: true });
    check('new UI: Ctrl+Z undoes the approve', tileNum(1) === approvedBefore && $2('qidLabel').textContent === firstQid && $2('questionCard').textContent.indexOf('غير معتمدة') !== -1);
    // Question delete: overlay, mandatory reason, trash + restore.
    const totalBefore = tileNum(0);
    setSearch2('MSK-IBW1-070');
    check('new UI: delete target is MSK-IBW1-070', $2('qidLabel').textContent === 'MSK-IBW1-070', $2('qidLabel').textContent);
    click2($2('delBtn'));
    check('new UI: delete opens the overlay, confirm disabled', !$2('delOverlay').hidden && $2('confirmDel').disabled === true);
    $2('delReason').value = 'test reason';
    $2('delReason').dispatchEvent(new w2.Event('input', { bubbles: true }));
    check('new UI: typing a reason enables delete confirm', $2('confirmDel').disabled === false);
    click2($2('confirmDel'));
    check('new UI: deleted question leaves the bank', tileNum(0) === totalBefore - 1, String(tileNum(0)));
    check('new UI: deleted question is in the trash with its reason', (w2.localStorage.getItem('msk-review-trash-v1') || '').indexOf('MSK-IBW1-070') !== -1 && (w2.localStorage.getItem('msk-review-trash-v1') || '').indexOf('test reason') !== -1);
    setSearch2('');
    click2(d2.querySelector('[data-view="trash"]'));
    check('new UI: trash view shows the deleted question', $2('trashList').textContent.indexOf('MSK-IBW1-070') !== -1);
    click2($2('trashToggleBtn'));
    click2(d2.querySelector('[data-restore-q]'));
    check('new UI: restoring the question brings it back', tileNum(0) === totalBefore, String(tileNum(0)));
    // Shell: every nav view switches, and the more sheet opens/closes.
    click2(d2.querySelector('[data-view="duplicates"]'));
    check('new UI: duplicates view switches', $2('view-duplicates').classList.contains('active') && d2.querySelectorAll('#dupList .dup-group').length === 6, String(d2.querySelectorAll('#dupList .dup-group').length));
    click2(d2.querySelector('[data-view="guide"]'));
    check('new UI: guide view switches', $2('view-guide').classList.contains('active') && $2('viewTitle').textContent.indexOf('ابدأ') !== -1);
    click2(d2.querySelector('[data-view="more"]'));
    check('new UI: more sheet opens', !$2('moreSheet').hidden);
    click2($2('closeMore'));
    check('new UI: more sheet closes', $2('moreSheet').hidden);
    click2(d2.querySelector('[data-view="dashboard"]'));
    check('new UI: back to dashboard', $2('view-dashboard').classList.contains('active'));

    // --- 14. Duplicates view (piece 2): generic over all 6 groups,
    //     type picker, Keep/Remove confirm, dissolve, report rows ---
    // Bank is back to seed (section 13's approve was undone, its deleted
    // question restored). Reset the filters first.
    $2('filterSelect').value = 'all';
    $2('filterSelect').dispatchEvent(new w2.Event('change', { bubbles: true }));
    setSearch2('');
    click2(d2.querySelector('[data-view="duplicates"]'));
    check('dup view: lists all 6 active groups', d2.querySelectorAll('#dupList .dup-group').length === 6, String(d2.querySelectorAll('#dupList .dup-group').length));
    check('dup view: BICEPS + AXILLARY groups present', $2('dupList').textContent.indexOf('DG-BICEPS-ORIGIN') !== -1 && $2('dupList').textContent.indexOf('DG-IBW1-AXILLARY-ARTERY') !== -1);
    check('dup view: nav badge shows 6', $2('navDup').textContent === '6', $2('navDup').textContent);
    check('dup view: 3 type buttons per group (18 total)', d2.querySelectorAll('#dupList [data-dtype]').length === 18, String(d2.querySelectorAll('#dupList [data-dtype]').length));
    check('dup view: no same-answer type button', $2('dupList').textContent.indexOf('نفس الإجابة') === -1);
    check('dup view: BICEPS defaults to نفس الفكرة بزاوية مختلفة', !!d2.querySelector('#dup-group-DG-BICEPS-ORIGIN [data-dtype="angle"].primary'));
    // Type change flows to the review-screen chip, then back to angle.
    click2(d2.querySelector('#dup-group-DG-BICEPS-ORIGIN [data-dtype="stem"]'));
    setSearch2('ARM-001');
    check('dup type: review chip shows the new type', $2('questionCard').textContent.indexOf('نفس نص السؤال') !== -1, $2('questionCard').textContent.slice(0, 200));
    click2(d2.querySelector('[data-view="duplicates"]'));
    click2(d2.querySelector('#dup-group-DG-BICEPS-ORIGIN [data-dtype="angle"]'));
    check('dup type: set back to angle', !!d2.querySelector('#dup-group-DG-BICEPS-ORIGIN [data-dtype="angle"].primary'));
    // Keep/Remove flow on DG-BICEPS-ORIGIN.
    const readyBeforeDup = tileNum(9);
    const formReadyBeforeDup = tileNum(10);
    click2(d2.querySelector('#dup-group-DG-BICEPS-ORIGIN [data-keep="ARM-001"]'));
    check('dup decision: summary turns green after Keep', d2.querySelector('#dup-group-DG-BICEPS-ORIGIN .dup-summary').classList.contains('green') && d2.querySelector('#dup-group-DG-BICEPS-ORIGIN .dup-summary').textContent.indexOf('ARM-001 يفضل') !== -1, d2.querySelector('#dup-group-DG-BICEPS-ORIGIN .dup-summary').textContent);
    check('dup decision: confirm enabled after Keep', d2.querySelector('#dup-group-DG-BICEPS-ORIGIN [data-confirm-gid]').disabled === false);
    click2(d2.querySelector('#dup-group-DG-BICEPS-ORIGIN [data-confirm-gid]'));
    check('dup decision: BICEPS leaves the view (5 groups left)', d2.querySelectorAll('#dupList .dup-group').length === 5, String(d2.querySelectorAll('#dupList .dup-group').length));
    check('dup decision: nav badge drops to 5', $2('navDup').textContent === '5', $2('navDup').textContent);
    check('dup decision: form-ready count rises by 2 (both members unblocked), source-backed ready stays 0', tileNum(10) === formReadyBeforeDup + 2 && tileNum(9) === readyBeforeDup && tileNum(9) === 0, String(tileNum(10)) + ' vs ' + formReadyBeforeDup);
    // Report panel lists the decision.
    click2(d2.querySelector('[data-view="report"]'));
    click2($2('editReportBtn'));
    check('dup report: panel lists the BICEPS decision row', $2('editReport').textContent.indexOf('قرارات مجموعات التكرار') !== -1 && $2('editReport').textContent.indexOf('DG-BICEPS-ORIGIN') !== -1 && $2('editReport').textContent.indexOf('ARM-001') !== -1 && $2('editReport').textContent.indexOf('Keep') !== -1 && $2('editReport').textContent.indexOf('نفس الفكرة بزاوية مختلفة') !== -1, $2('editReport').textContent.slice(0, 300));
    // Word export: kept question in, removed question out.
    click2($2('previewWordBtn'));
    check('dup decision: Word preview still excludes ARM-001 (form-ready but no source answer)', $2('wordPreview').innerHTML.indexOf('The long head of the biceps brachii muscle arises') === -1 && $2('wordPreview').innerHTML.indexOf('The supraglenoid tubercle serves as an attachment') === -1);
    click2($2('wordCloseBtn'));
    // «دول مش تكرار» on DG-IBW1-AXILLARY-ARTERY.
    click2(d2.querySelector('[data-view="duplicates"]'));
    click2(d2.querySelector('#dup-group-DG-IBW1-AXILLARY-ARTERY [data-notdup-gid]'));
    check('dissolve: AXILLARY group leaves the view (4 groups left)', d2.querySelectorAll('#dupList .dup-group').length === 4, String(d2.querySelectorAll('#dupList .dup-group').length));
    check('dissolve: nav badge drops to 4', $2('navDup').textContent === '4', $2('navDup').textContent);
    setSearch2('MSK-IBW1-034');
    check('dissolve: member loses the dup chip in review', $2('questionCard').textContent.indexOf('مجموعة تكرار') === -1, $2('questionCard').textContent.slice(0, 200));
    click2(d2.querySelector('[data-view="report"]'));
    check('dissolve: report gains a دول مش تكرار row', $2('editReport').textContent.indexOf('DG-IBW1-AXILLARY-ARTERY') !== -1 && $2('editReport').textContent.indexOf('دول مش تكرار') !== -1, $2('editReport').textContent.slice(0, 300));
    // Report download (.docx stub) includes both dup rows.
    const dupReportTexts = [];
    w2.docx = {
      HeadingLevel: { HEADING_1: 'h1', HEADING_2: 'h2' },
      Paragraph: function (opts) {
        (opts.children || []).forEach(function (c) { if (c && c._text != null) dupReportTexts.push(c._text); });
        if (opts.text) dupReportTexts.push(opts.text);
        return {};
      },
      TextRun: function (opts) { this._text = opts.text; },
      Document: function (opts) { this.sections = opts.sections; },
      Packer: { toBlob: function () { return new Promise(function () {}); } }
    };
    click2($2('downloadEditReportBtn'));
    await sleep(50);
    check('dup download: report has 2 dup decisions', dupReportTexts.indexOf('قرارات مجموعات التكرار: 2') !== -1, dupReportTexts.join(' | '));
    check('dup download: BICEPS row has Keep + type', dupReportTexts.some(function (t) { return t.indexOf('DG-BICEPS-ORIGIN') !== -1 && t.indexOf('Keep') !== -1 && t.indexOf('نوع التكرار') !== -1; }), dupReportTexts.join(' | '));
    check('dup download: AXILLARY row says دول مش تكرار', dupReportTexts.some(function (t) { return t.indexOf('DG-IBW1-AXILLARY-ARTERY') !== -1 && t.indexOf('دول مش تكرار') !== -1; }), dupReportTexts.join(' | '));
    // Undo twice: dissolve, then the Keep/Remove decision.
    click2(d2.querySelector('[data-view="duplicates"]'));
    keyNew('z', { code: 'KeyZ', ctrlKey: true }); await sleep(50);
    check('undo: dissolve undone (5 groups back)', d2.querySelectorAll('#dupList .dup-group').length === 5, String(d2.querySelectorAll('#dupList .dup-group').length));
    keyNew('z', { code: 'KeyZ', ctrlKey: true }); await sleep(50);
    check('undo: decision undone (all 6 groups back)', d2.querySelectorAll('#dupList .dup-group').length === 6, String(d2.querySelectorAll('#dupList .dup-group').length));
    check('undo: report dup section back to 0', (function () {
      click2(d2.querySelector('[data-view="report"]'));
      return $2('editReport').textContent.indexOf('قرارات مجموعات التكرار: 0') !== -1;
    })(), $2('editReport').textContent.slice(0, 200));
    // Jump-to-question from the duplicates view.
    click2(d2.querySelector('[data-view="duplicates"]'));
    click2(d2.querySelector('#dup-group-DG-BICEPS-ORIGIN [data-jump-qid="ARM-001"]'));
    check('dup jump: opens the review view on ARM-001', $2('view-review').classList.contains('active') && $2('qidLabel').textContent === 'ARM-001', $2('qidLabel').textContent);

    // --- 15. Reviewer identity + log (piece 3): PIN gate, profile,
    //     admin section, forgot-PIN requests, reviewers log ---
    // Fresh page WITH the login gate (no skip hook), empty localStorage.
    const dom3 = await loadPage(port, null, { skipGate: false });
    const w3 = dom3.window; const d3 = w3.document;
    errors = errors.concat(dom3._errors);
    const $3 = (id) => d3.getElementById(id);
    const click3 = (el) => el.dispatchEvent(new w3.MouseEvent('click', { bubbles: true, cancelable: true }));
    const key3 = (k, opts) => d3.dispatchEvent(new w3.KeyboardEvent('keydown', Object.assign({ key: k, bubbles: true, cancelable: true }, opts || {})));
    const setInput3 = (el, v) => { el.value = v; el.dispatchEvent(new w3.Event('input', { bubbles: true })); };
    const setSearch3 = (v) => setInput3($3('searchInput'), v);
    const pick3 = async (name, pin) => {
      click3(d3.querySelector('[data-rev="' + name + '"]'));
      setInput3($3('pinInput'), pin);
      click3($3('nameGo'));
      await sleep(120);
    };
    // 1. Gate visible on load; Go disabled; Escape/backdrop can't close it.
    check('gate: login dialog visible on load', !$3('nameOverlay').hidden);
    check('gate: Go disabled with empty name/PIN', $3('nameGo').disabled === true);
    key3('Escape');
    check('gate: Escape does NOT close the login dialog', !$3('nameOverlay').hidden);
    click3($3('nameOverlay')); // backdrop click
    check('gate: backdrop click does NOT close the login dialog', !$3('nameOverlay').hidden);
    // 2. No PIN hints anywhere.
    check('gate: no PIN hints in the login dialog', ['1111', '2222', '3333', '4444'].every(function (p) { return $3('nameOverlay').textContent.indexOf(p) === -1; }), $3('nameOverlay').textContent.slice(0, 200));
    check('gate: no 1111 anywhere on the page', d3.body.textContent.indexOf('1111') === -1);
    // 3. Quick-pick is عبد الرحمن + أحمد only; a free name works.
    check('gate: quick-pick shows عبد الرحمن + أحمد only', d3.querySelectorAll('[data-rev]').length === 2 && !!d3.querySelector('[data-rev="عبد الرحمن"]') && !!d3.querySelector('[data-rev="أحمد"]'), String(d3.querySelectorAll('[data-rev]').length));
    setInput3($3('nameInput'), 'ملك');
    setInput3($3('pinInput'), '2468');
    check('gate: typing a free name + PIN enables Go', $3('nameGo').disabled === false);
    setInput3($3('nameInput'), '');
    setInput3($3('pinInput'), '');
    check('gate: clearing name/PIN disables Go again', $3('nameGo').disabled === true);
    // 4. New name sets its PIN (hashed, never plaintext).
    await pick3('أحمد', '1234');
    check('login: أحمد logs in with a new PIN', $3('meName').textContent === 'أحمد' && $3('nameOverlay').hidden === true, $3('meName').textContent);
    const reviewersRaw = w3.localStorage.getItem('msk-review-reviewers-v1') || '';
    const reviewersObj = JSON.parse(reviewersRaw);
    const ahmedHash = reviewersObj['أحمد'] && reviewersObj['أحمد'].pinHash;
    check('login: PIN stored as a hash, not plaintext', typeof ahmedHash === 'string' && /^[0-9a-f]+$/.test(ahmedHash) && ahmedHash.length >= 16 && reviewersRaw.indexOf('1234') === -1, reviewersRaw);
    check('login: stored hash matches hashPin(1234)', ahmedHash === await w3.MSK_APP.hashPin('1234'));
    check('login: first login is logged (أحمد · 1 نشاط)', $3('revSummary').textContent.indexOf('أحمد · 1 نشاط') !== -1, $3('revSummary').textContent);
    // 5. Wrong PIN rejected; 6. correct PIN logs back in, hash unchanged.
    w3.MSK_APP._testResetIdentity();
    await sleep(50);
    check('logout hook: gate re-opens after reset', !$3('nameOverlay').hidden && $3('meName').textContent === 'سجّل اسمك');
    // Regression: the gate's Cancel button is a .btn (display:inline-flex),
    // which used to override the browser's built-in [hidden] rule, so it
    // stayed visible while logged out and the gate could be dismissed
    // without logging in. The generic [hidden] rule in styles.css must
    // make its computed display none — checking the hidden property alone
    // would NOT have caught this (it was already true).
    check('gate: cancel button is really hidden while logged out', $3('nameCancel').hidden === true && w3.getComputedStyle($3('nameCancel')).display === 'none', w3.getComputedStyle($3('nameCancel')).display);
    check('logout hook: remembered session is cleared', w3.localStorage.getItem('msk-review-session-v1') === null);
    await pick3('أحمد', '9999');
    check('login: wrong PIN rejected with a clear message', $3('pinErr').classList.contains('show') && $3('pinErr').textContent.indexOf('مش بتاع') !== -1 && !$3('nameOverlay').hidden && $3('meName').textContent === 'سجّل اسمك', $3('pinErr').textContent);
    await pick3('أحمد', '1234');
    check('login: correct PIN logs back in', $3('meName').textContent === 'أحمد' && $3('nameOverlay').hidden === true);
    check('login: no new hash written on re-login', (JSON.parse(w3.localStorage.getItem('msk-review-reviewers-v1') || '{}')['أحمد'] || {}).pinHash === ahmedHash);
    // 7. Approving logs the action; the count grows; the log survives reload.
    setSearch3('MSK-IBW1-001');
    click3($3('approveBtn'));
    await sleep(50);
    check('log: approving logs the action with reviewer + qid', $3('activityLog').textContent.indexOf('اعتمد') !== -1 && $3('activityLog').textContent.indexOf('MSK-IBW1-001') !== -1 && $3('activityLog').textContent.indexOf('أحمد') !== -1, $3('activityLog').textContent.slice(0, 200));
    check('log: revSummary grows to أحمد · 2 نشاط', $3('revSummary').textContent.indexOf('أحمد · 2 نشاط') !== -1, $3('revSummary').textContent);
    const seed3 = {};
    for (let i = 0; i < w3.localStorage.length; i++) { const k = w3.localStorage.key(i); seed3[k] = w3.localStorage.getItem(k); }
    const dom4 = await loadPage(port, seed3, { skipGate: false });
    const w4 = dom4.window; const d4 = w4.document;
    errors = errors.concat(dom4._errors);
    const $4 = (id) => d4.getElementById(id);
    check('log: entries survive a reload', $4('activityLog').textContent.indexOf('اعتمد') !== -1 && $4('activityLog').textContent.indexOf('MSK-IBW1-001') !== -1 && $4('activityLog').textContent.indexOf('أحمد') !== -1, $4('activityLog').textContent.slice(0, 200));
    // 7b. Remember-me: the seeded session (written at login) restores the
    // reviewer across the reload — the gate stays closed, no PIN asked.
    check('session: remembered login survives a reload (no gate, still أحمد)', $4('nameOverlay').hidden === true && $4('meName').textContent === 'أحمد', $4('meName').textContent);
    // 7c. A stale session (hash no longer matches the binding — e.g. the
    // PIN was reset) is dropped and the gate re-opens.
    const staleSeed = {
      'msk-review-reviewers-v1': JSON.stringify({ 'أحمد': { pinHash: ahmedHash, updatedAt: Date.now() } }),
      'msk-review-session-v1': JSON.stringify({ name: 'أحمد', pinHash: '0000000000000000' }),
    };
    const dom5 = await loadPage(port, staleSeed, { skipGate: false });
    const w5 = dom5.window; const d5 = w5.document;
    errors = errors.concat(dom5._errors);
    const $5 = (id) => d5.getElementById(id);
    check('session: stale session is dropped, gate re-opens', !$5('nameOverlay').hidden && $5('meName').textContent === 'سجّل اسمك' && w5.localStorage.getItem('msk-review-session-v1') === null, $5('meName').textContent);
    // 8. Profile: counts per action type; question row links back to review.
    click3($3('meBtn'));
    check('profile: opens the profile view', $3('view-profile').classList.contains('active'));
    check('profile: shows the approve count + the touched question', $3('profileBody').textContent.indexOf('اعتمدت: 1') !== -1 && $3('profileBody').textContent.indexOf('MSK-IBW1-001') !== -1, $3('profileBody').textContent.slice(0, 300));
    click3(d3.querySelector('[data-popen="MSK-IBW1-001"]'));
    check('profile: question row jumps back to the review screen', $3('view-review').classList.contains('active') && $3('qidLabel').textContent === 'MSK-IBW1-001', $3('qidLabel').textContent);
    // 9. Admin section hidden for أحمد; visible for عبد الرحمن, and its
    //    reset labels/buttons never carry the admin's personal name.
    click3($3('meBtn'));
    check('profile: admin section hidden for أحمد', $3('profileBody').textContent.indexOf('قسم الأدمن') === -1);
    click3($3('profChange'));
    await pick3('عبد الرحمن', '4321');
    check('login: عبد الرحمن logs in with a new PIN', $3('meName').textContent === 'عبد الرحمن' && $3('nameOverlay').hidden === true, $3('meName').textContent);
    click3($3('meBtn'));
    const adminCard = Array.from($3('profileBody').querySelectorAll('.card')).find(function (c) { return c.textContent.indexOf('قسم الأدمن') !== -1; });
    check('profile: admin section visible for عبد الرحمن', !!adminCard);
    check('profile: admin section says الأدمن, reset labels carry no personal name', !!adminCard && adminCard.textContent.indexOf('الأدمن') !== -1 && $3('adminResetGo').textContent.indexOf('عبد الرحمن') === -1 && d3.querySelector('label[for="adminNewPin"]').textContent.indexOf('عبد الرحمن') === -1 && d3.querySelector('label[for="adminNameInput"]').textContent.indexOf('عبد الرحمن') === -1, adminCard ? adminCard.textContent.slice(0, 200) : 'no admin card');
    // 10. Forgot-PIN as أحمد: request sent, then a duplicate is blocked.
    click3($3('profChange'));
    click3($3('forgotPin'));
    click3(d3.querySelector('[data-frev="أحمد"]'));
    click3($3('forgotGo'));
    await sleep(50);
    check('forgot: request sent, confirmation shown', !$3('forgotDone').hidden && $3('forgotDone').textContent.indexOf('تم إرسال طلب إعادة تعيين الـ PIN للأدمن') !== -1, $3('forgotDone').textContent.slice(0, 200));
    click3($3('forgotDoneBtn'));
    click3($3('forgotPin'));
    click3($3('forgotGo'));
    await sleep(50);
    check('forgot: duplicate pending request blocked', $3('forgotErr').classList.contains('show') && $3('forgotErr').textContent.indexOf('معلّق') !== -1, $3('forgotErr').textContent);
    // 11. Admin resolves the request: new PIN shown with copy buttons,
    //     no Telegram share link, reset logged, request no longer pending.
    click3($3('forgotCancel'));
    click3($3('nameCancel'));
    click3($3('meBtn'));
    check('admin: pending request shows name + time', $3('profileBody').textContent.indexOf('أحمد') !== -1 && !!d3.querySelector('[data-pending-pin]'), $3('profileBody').textContent.slice(0, 300));
    setInput3(d3.querySelector('[data-pending-pin]'), '5678');
    click3(d3.querySelector('[data-pending-go]'));
    await sleep(120);
    check('admin: reset-confirm block shows the new PIN + copy buttons', $3('profileBody').textContent.indexOf('5678') !== -1 && !!$3('copyPinBtn') && !!$3('copyPinMsgBtn'), $3('profileBody').textContent.slice(0, 300));
    check('admin: no Telegram share-link button', $3('profileBody').textContent.indexOf('t.me') === -1);
    check('admin: reset is logged as an admin action', $3('activityLog').textContent.indexOf('أعيد تعيين PIN أحمد بواسطة الأدمن') !== -1, $3('activityLog').textContent.slice(0, 300));
    check('admin: request no longer pending after resolve', !d3.querySelector('[data-pending-go]'));
    // 12. New PIN works, old PIN rejected, PIN never in the log.
    click3($3('profChange'));
    await pick3('أحمد', '5678');
    check('login: new PIN 5678 works for أحمد', $3('meName').textContent === 'أحمد' && $3('nameOverlay').hidden === true);
    click3($3('profChange'));
    await pick3('أحمد', '1234');
    check('login: old PIN 1234 is rejected after the reset', $3('pinErr').classList.contains('show') && $3('pinErr').textContent.indexOf('مش بتاع') !== -1 && !$3('nameOverlay').hidden);
    check('login: the PIN value never appears in the reviewers log', $3('activityLog').textContent.indexOf('5678') === -1);
    click3($3('nameCancel')); // close the gate (still logged in as أحمد)
    // 13. Report "بواسطة": edit a wording as أحمد, download the report.
    setSearch3('MSK-IBW1-001');
    click3($3('editBtn'));
    $3('editWordingEdited').checked = true;
    $3('editWordingNote').value = 'تصحيح إملائي';
    $3('editForm').dispatchEvent(new w3.Event('submit', { bubbles: true, cancelable: true }));
    await sleep(50);
    const reportTexts3 = [];
    w3.docx = {
      HeadingLevel: { HEADING_1: 'h1', HEADING_2: 'h2' },
      Paragraph: function (opts) {
        (opts.children || []).forEach(function (c) { if (c && c._text != null) reportTexts3.push(c._text); });
        if (opts.text) reportTexts3.push(opts.text);
        return {};
      },
      TextRun: function (opts) { this._text = opts.text; },
      Document: function (opts) { this.sections = opts.sections; },
      Packer: { toBlob: function () { return new Promise(function () {}); } }
    };
    click3($3('downloadEditReportBtn'));
    await sleep(50);
    check('report: edited row carries بواسطة أحمد', reportTexts3.some(function (t) { return t.indexOf('MSK-IBW1-001') !== -1 && t.indexOf('بواسطة أحمد') !== -1; }), reportTexts3.join(' | '));
    check('report: the PIN value never appears in the report', reportTexts3.join(' | ').indexOf('5678') === -1);
    // 14. Duplicate decision attribution: decide a group as أحمد.
    click3(d3.querySelector('[data-view="duplicates"]'));
    check('dup: 6 groups listed for the attribution check', d3.querySelectorAll('#dupList .dup-group').length === 6, String(d3.querySelectorAll('#dupList .dup-group').length));
    click3(d3.querySelector('#dup-group-DG-BICEPS-ORIGIN [data-keep="ARM-001"]'));
    click3(d3.querySelector('#dup-group-DG-BICEPS-ORIGIN [data-confirm-gid]'));
    check('dup: BICEPS decided (5 groups left)', d3.querySelectorAll('#dupList .dup-group').length === 5, String(d3.querySelectorAll('#dupList .dup-group').length));
    reportTexts3.length = 0;
    click3($3('downloadEditReportBtn'));
    await sleep(50);
    check('report: dup decision row carries بواسطة أحمد', reportTexts3.some(function (t) { return t.indexOf('DG-BICEPS-ORIGIN') !== -1 && t.indexOf('بواسطة أحمد') !== -1; }), reportTexts3.join(' | '));
    // 16. Dr Omar's 15 chapters: effective chapter = subtopic when it
    //     names one of the 15, else the stored chapter, else unclassified.
    // (Clear any leftover search from earlier section-15 steps first.)
    setSearch3('');
    await sleep(50);
    const chOpts16 = Array.from($3('chapterFilter').options).map((o) => o.value);
    check('ch15: filter lists Dr Omar chapters, no legacy names, empty ones hidden', chOpts16.indexOf('Bones') !== -1 && chOpts16.indexOf('Pectoral Ms') !== -1 && chOpts16.indexOf('Surface anatomy & clinical & N injuries') !== -1 && chOpts16.indexOf('Muscles') === -1 && chOpts16.indexOf('Blood Supply') === -1 && chOpts16.indexOf('Flexors of FA') === -1, chOpts16.join(','));
    $3('chapterFilter').value = 'Pectoral Ms';
    $3('chapterFilter').dispatchEvent(new w3.Event('change', { bubbles: true }));
    await sleep(50);
    check('ch15: filter by Pectoral Ms shows MSK-IBW1-052', $3('qidLabel').textContent === 'MSK-IBW1-052', $3('qidLabel').textContent);
    $3('chapterFilter').value = 'all';
    $3('chapterFilter').dispatchEvent(new w3.Event('change', { bubbles: true }));
    setSearch3('MSK-IBW1-070');
    await sleep(50);
    check('ch15: MSK-IBW1-070 (Muscles, no subtopic) is unclassified', $3('qidLabel').textContent === 'MSK-IBW1-070' && d3.querySelector('.qchap .chip') && d3.querySelector('.qchap .chip').textContent === 'غير مصنف', $3('qidLabel').textContent);
    const barLabels = Array.from(d3.querySelectorAll('#chapterBars .bar-row span:first-child')).map((el) => el.textContent);
    check('ch15: dashboard bars use the 15 chapters, no Muscles bar', barLabels.indexOf('Scapular Ms') !== -1 && barLabels.indexOf('Muscles') === -1 && barLabels.indexOf('غير مصنف') !== -1, barLabels.join(','));
    setSearch3('');
    await sleep(50);
    // 17. Logout: the profile button drops the reviewer AND the session.
    click3($3('meBtn'));
    check('logout: profile shows a logout button', !!$3('profLogout'));
    click3($3('profLogout'));
    await sleep(50);
    check('logout: gate re-opens and the reviewer is cleared', !$3('nameOverlay').hidden && $3('meName').textContent === 'سجّل اسمك' && w3.localStorage.getItem('msk-review-session-v1') === null, $3('meName').textContent);
    check('login: PIN hint warns it is light protection, own device only', $3('pinHint').textContent.indexOf('حماية خفيفة') !== -1 && $3('pinHint').textContent.indexOf('جهازك الخاص') !== -1, $3('pinHint').textContent);
    // A reload after logout must NOT restore the session.
    const seedLogout = {};
    for (let i = 0; i < w3.localStorage.length; i++) { const k = w3.localStorage.key(i); seedLogout[k] = w3.localStorage.getItem(k); }
    const dom6 = await loadPage(port, seedLogout, { skipGate: false });
    const w6 = dom6.window; const d6 = w6.document;
    errors = errors.concat(dom6._errors);
    const $6 = (id) => d6.getElementById(id);
    check('logout: no session restore after a reload', !$6('nameOverlay').hidden && $6('meName').textContent === 'سجّل اسمك', $6('meName').textContent);
    // 18. Activity sync backfill: local-only entries upload once sync is
    //     ready, exactly once, and a failed push stays pending for retry.
    const localBefore = w3.MSK_APP.getReviewer().activity.filter(function (a) { return a.id && a.id.charAt(0) === 'a'; });
    check('act: there are local-only activities to backfill', localBefore.length > 0, String(localBefore.length));
    const pushed3 = [];
    w3.MSK_SYNC = { pushActivity: function (entry) { pushed3.push(entry); return Promise.resolve('-remote' + pushed3.length); } };
    w3.MSK_APP._testBackfillActivity();
    await sleep(50);
    check('act: backfill pushes every local-only entry once', pushed3.length === localBefore.length, pushed3.length + '/' + localBefore.length);
    const afterBackfill = w3.MSK_APP.getReviewer().activity;
    check('act: backfilled entries now carry remote keys', afterBackfill.every(function (a) { return !a.id || a.id.charAt(0) === '-'; }), afterBackfill.map(function (a) { return a.id; }).join(','));
    w3.MSK_APP._testBackfillActivity();
    await sleep(50);
    check('act: second backfill pushes nothing (idempotent)', pushed3.length === localBefore.length, String(pushed3.length));
    // Failure path: the mock rejects BEFORE the entry is merged in, so the
    // trailing backfill inside mergeActivity attempts the push and fails.
    w3.MSK_SYNC = { pushActivity: function () { return Promise.reject(new Error('boom')); } };
    w3.MSK_APP._testMergeActivity([{ id: 'a-fail-1', by: 'أحمد', what: 'اختبار فاشل', detail: '', time: '', ts: 9999999999999, type: '', qid: '' }]);
    await sleep(50);
    const failedEntry = w3.MSK_APP.getReviewer().activity.find(function (a) { return a.what === 'اختبار فاشل'; });
    check('act: failed push keeps the entry pending with its local id', !!failedEntry && failedEntry.id === 'a-fail-1', failedEntry && failedEntry.id);
    // Adopt: a remote copy of a local entry links it instead of duplicating.
    const seed7 = {};
    seed7['msk-review-activity-v1'] = JSON.stringify([{ id: 'a-local-7', by: 'أحمد', what: 'نشاط قديم', detail: 'تفصيل', time: '04:00 ص', ts: 1796170000000, type: '', qid: '' }]);
    const dom7 = await loadPage(port, seed7, { skipGate: true });
    const w7 = dom7.window; const d7 = w7.document;
    errors = errors.concat(dom7._errors);
    const pushed7 = [];
    w7.MSK_SYNC = { pushActivity: function (entry) { pushed7.push(entry); return Promise.resolve('-rk7'); } };
    w7.MSK_APP._testMergeActivity([{ id: '-remote7', by: 'أحمد', what: 'نشاط قديم', detail: 'تفصيل', time: '04:00 ص', ts: 1796170000000, type: '', qid: '' }]);
    await sleep(50);
    const adopted = w7.MSK_APP.getReviewer().activity.find(function (a) { return a.what === 'نشاط قديم'; });
    check('act: remote copy links the local entry instead of duplicating', !!adopted && adopted.id === '-remote7' && w7.MSK_APP.getReviewer().activity.filter(function (a) { return a.what === 'نشاط قديم'; }).length === 1, adopted && adopted.id);
    check('act: linked entry is not pushed again by the backfill', pushed7.length === 0, String(pushed7.length));
    // 19. Word-preview × button no longer overlaps the title; dashboard
    //     headline states the approved split explicitly (ready +
    //     with-issues = approved), so the tiles can't be mis-added.
    const dom8 = await loadPage(port, {}, { skipGate: true });
    const w8 = dom8.window; const d8 = w8.document;
    errors = errors.concat(dom8._errors);
    // The rule that matters is the computed one: an earlier `.modal h3`
    // rule (margin/font-size) also exists, so matching by selector text
    // alone finds the wrong rule.
    var wordH3 = d8.querySelector('#wordModal h3');
    check('modal titles clear the × button (56px inline-start padding)', !!wordH3 && w8.getComputedStyle(wordH3).getPropertyValue('padding-inline-start') === '56px', wordH3 && w8.getComputedStyle(wordH3).getPropertyValue('padding-inline-start'));
    check('word modal title exists for the rule to protect', !!wordH3, wordH3 && wordH3.textContent);
    var head8 = d8.getElementById('progressText').textContent;
    check('headline states the approved split (0 source-backed + 11 form-ready + 4 with issues)', head8.indexOf('(منها 0 جاهزة بمصدر، و 11 جاهزة شكلاً لكن ناقصها مصدر إجابة، و 4 فيها مشاكل مفتوحة)') !== -1, head8);
    var split8 = head8.match(/منها (\d+) جاهزة بمصدر، و (\d+) جاهزة شكلاً لكن ناقصها مصدر إجابة، و (\d+) فيها مشاكل مفتوحة/);
    var appr8 = head8.match(/المعتمدة: (\d+) من/);
    check('headline split adds up to the approved count', !!split8 && !!appr8 && (+split8[1] + +split8[2] + +split8[3]) === +appr8[1], head8);
    // 20. Focus mode (mobile review): toggle, filters sheet, progress,
    //     review-only scope, remembered preference.
    var cssText = fs.readFileSync(path.join(ROOT, 'styles.css'), 'utf8');
    check('focus CSS hides the question list', cssText.indexOf('body.focus-mode .qlist') !== -1, 'missing focus .qlist rule');
    check('focus CSS enlarges the approve button', cssText.indexOf('body.focus-mode #approveBtn') !== -1, 'missing focus #approveBtn rule');
    check('focus CSS turns filters into a bottom sheet', cssText.indexOf('body.focus-mode.focus-filters-open #view-review .filters') !== -1, 'missing focus filters-sheet rule');
    var navReview8 = d8.querySelector('[data-view="review"]');
    navReview8.click();
    await sleep(150);
    check('focus off by default on a wide screen (jsdom)', !d8.body.classList.contains('focus-mode'), d8.body.className);
    check('focus toggle button exists', !!d8.getElementById('focusToggleBtn'), 'no focusToggleBtn');
    d8.getElementById('focusToggleBtn').click();
    await sleep(50);
    check('focus toggle turns focus mode on', d8.body.classList.contains('focus-mode'), d8.body.className);
    check('focus shows the filters button', !d8.getElementById('focusFilterBtn').hidden, 'focusFilterBtn still hidden');
    check('focus shows position سؤال 1 من 85', d8.getElementById('focusProgress').textContent === 'سؤال 1 من 85', d8.getElementById('focusProgress').textContent);
    check('focus choice is remembered', w8.localStorage.getItem('msk-review-focus-v1') === '1', w8.localStorage.getItem('msk-review-focus-v1'));
    d8.getElementById('focusFilterBtn').click();
    check('filters button opens the filters sheet', d8.body.classList.contains('focus-filters-open') && d8.getElementById('focusFilterBtn').textContent.indexOf('إغلاق') !== -1, d8.getElementById('focusFilterBtn').textContent);
    d8.getElementById('focusFilterBtn').click();
    check('filters button closes the sheet again', !d8.body.classList.contains('focus-filters-open'), d8.body.className);
    d8.querySelector('[data-view="dashboard"]').click();
    await sleep(150);
    check('focus applies only on the review view', !d8.body.classList.contains('focus-mode'), d8.body.className);
    navReview8.click();
    await sleep(150);
    check('focus comes back on the review view (preference kept)', d8.body.classList.contains('focus-mode'), d8.body.className);
    // Persistence across reloads, both ways.
    const dom9 = await loadPage(port, { 'msk-review-focus-v1': '1' }, { skipGate: true });
    const w9 = dom9.window; const d9 = w9.document;
    errors = errors.concat(dom9._errors);
    d9.querySelector('[data-view="review"]').click();
    await sleep(150);
    check('remembered focus=1 restores focus mode', d9.body.classList.contains('focus-mode'), d9.body.className);
    const dom10 = await loadPage(port, { 'msk-review-focus-v1': '0' }, { skipGate: true });
    const w10 = dom10.window; const d10 = w10.document;
    errors = errors.concat(dom10._errors);
    d10.querySelector('[data-view="review"]').click();
    await sleep(150);
    check('remembered focus=0 keeps focus mode off', !d10.body.classList.contains('focus-mode'), d10.body.className);
    // 21. Delete button text must stay readable: the legacy filled
    //     `button.danger` rule paints the background red while the new-UI
    //     `.btn.danger` rule paints the text red — without an explicit
    //     transparent background the word "حذف" vanished into a pink box.
    var css21 = fs.readFileSync(path.join(ROOT, 'styles.css'), 'utf8');
    check('delete button rule sets a transparent background', css21.indexOf('.btn.danger{ color:var(--red); border-color:var(--line2); background:transparent; }') !== -1, 'missing background:transparent on .btn.danger');
    var delBtn = d8.getElementById('delBtn');
    check('delete button exists on the review card', !!delBtn, 'no delBtn');
    if (delBtn) {
      var delStyle = w8.getComputedStyle(delBtn);
      check('delete button text color differs from its background', delStyle.color !== delStyle.backgroundColor, 'color=' + delStyle.color + ' bg=' + delStyle.backgroundColor);
      check('delete button background is transparent', delStyle.backgroundColor === 'rgba(0, 0, 0, 0)' || delStyle.backgroundColor === 'transparent', delStyle.backgroundColor);
      check('delete button shows the word حذف', delBtn.textContent.indexOf('حذف') !== -1, delBtn.textContent);
    }
    // 22. Modular-SDK guard: in sync.js, writes must be fbDb.set(ref, …),
    //     never ref.set(…). The v8-style r.set() threw "r.set is not a
    //     function" on every push, so /activity stayed empty for weeks
    //     while the bank (fbDb.set) kept working. jsdom cannot run the
    //     real Firebase SDK, so this guards the source itself.
    var syncSrc = fs.readFileSync(path.join(ROOT, 'sync.js'), 'utf8');
    check('activity push uses the modular call', syncSrc.indexOf('fbDb.set(r, entry)') !== -1, 'missing fbDb.set(r, entry)');
    check('PIN-request push uses the modular call', syncSrc.indexOf('fbDb.set(r, req)') !== -1, 'missing fbDb.set(r, req)');
    var refMethodRe = /(\w+)\.(set|update|remove)\(/g, badRecv = null, m;
    while ((m = refMethodRe.exec(syncSrc)) !== null) {
      // fbDb.* is the modular namespace call (correct). onDisconnect's
      // .remove() is on an OnDisconnect object, not a ref, and the regex
      // does not match it (preceded by ")").
      if (m[1] !== 'fbDb') { badRecv = m[0]; break; }
    }
    check('no ref object method .set/.update/.remove in sync.js', badRecv === null, 'found ' + badRecv);
    // 23. Smart review queue + dedicated مرور list (brainstorm phase 1).
    //     Runs on a FRESH page: section 8 deleted the Arm file on the
    //     original page (70 questions left), so ARM-001 is only visible
    //     after a reload, like sections 9+ do.
    const dom11 = await loadPage(port, {}, { skipGate: true });
    const w11 = dom11.window; const d11 = w11.document;
    errors = errors.concat(dom11._errors);
    const $11 = (id) => d11.getElementById(id);
    const click11 = (el) => el.dispatchEvent(new w11.MouseEvent('click', { bubbles: true, cancelable: true }));
    const setSearch11 = (v) => {
      const inp = $11('searchInput'); inp.value = v;
      inp.dispatchEvent(new w11.Event('input', { bubbles: true }));
    };
    check('smart queue toggle exists', !!$11('smartQueueBtn'), 'no smartQueueBtn');
    check('smart queue is off by default', w11.MSK_APP.isSmartQueueOn() === false);
    check('first question is still ARM-001 with smart queue off', $11('qidLabel').textContent === 'ARM-001', $11('qidLabel').textContent);
    click11($11('smartQueueBtn'));
    check('smart queue on puts the disputed question first', $11('qidLabel').textContent === 'MSK-IBW1-033', $11('qidLabel').textContent);
    check('smart queue toggle shows its on state', $11('smartQueueBtn').classList.contains('on'));
    click11($11('smartQueueBtn'));
    check('smart queue off restores bank order (ARM-001 first)', $11('qidLabel').textContent === 'ARM-001', $11('qidLabel').textContent);
    check('murur list exists on the dashboard', !!$11('mururList'), 'no mururList');
    check('murur list is empty at first', $11('mururList').textContent.indexOf('لسه مفيش') !== -1, $11('mururList').textContent.slice(0, 60));
    setSearch11('ARM-003');
    click11($11('mururBtn'));
    check('murur list shows the flagged question', $11('mururList').textContent.indexOf('ARM-003') !== -1, $11('mururList').textContent.slice(0, 80));
    click11($11('mururBtn')); // unflag again
    check('murur list is empty again after unflagging', $11('mururList').textContent.indexOf('ARM-003') === -1, $11('mururList').textContent.slice(0, 60));
    setSearch11('');

    // 24. In-question comments + per-reviewer progress (brainstorm phase 2).
    const dom12 = await loadPage(port, {}, { skipGate: true });
    const w12 = dom12.window; const d12 = w12.document;
    errors = errors.concat(dom12._errors);
    const $12 = (id) => d12.getElementById(id);
    const click12 = (el) => el.dispatchEvent(new w12.MouseEvent('click', { bubbles: true, cancelable: true }));
    const setSearch12 = (v) => {
      const inp = $12('searchInput'); inp.value = v;
      inp.dispatchEvent(new w12.Event('input', { bubbles: true }));
    };
    check('comments panel exists on the review screen', !!$12('commentsList') && !!$12('commentInput') && !!$12('commentAddBtn'));
    check('comments start empty on ARM-001', $12('commentsList').textContent.indexOf('لسه مفيش تعليقات') !== -1, $12('commentsList').textContent.slice(0, 60));
    $12('commentInput').value = 'الصياغة دي ملتبسة — الخيار ب و ج شبه بعض.';
    click12($12('commentAddBtn'));
    check('added comment shows in the thread', $12('commentsList').textContent.indexOf('الصياغة دي ملتبسة') !== -1, $12('commentsList').textContent.slice(0, 80));
    check('comment is persisted locally', (w12.localStorage.getItem('msk-review-comments-v1') || '').indexOf('الصياغة دي ملتبسة') !== -1);
    $12('commentDecisionInput').value = 'نعدّل الصياغة قبل الاعتماد';
    click12($12('commentResolveBtn'));
    check('closing the thread shows the decision', !$12('commentClosedRow').hidden && $12('commentDecisionText').textContent.indexOf('نعدّل الصياغة') !== -1, $12('commentDecisionText').textContent);
    check('comment form hides while the thread is closed', $12('commentForm').hidden === true);
    click12($12('commentReopenBtn'));
    check('reopening brings the form back', $12('commentForm').hidden === false && $12('commentClosedRow').hidden === true);
    // Per-reviewer progress: empty at first, then one approval shows up.
    click12(d12.querySelector('[data-view="dashboard"]'));
    check('reviewer progress starts empty', $12('reviewerProgress').textContent.indexOf('لسه مفيش اعتمادات') !== -1, $12('reviewerProgress').textContent.slice(0, 60));
    click12(d12.querySelector('[data-view="review"]'));
    setSearch12('MSK-IBW1-001');
    click12($12('approveBtn'));
    check('approving logs an approve entry', $12('qidLabel').textContent === 'MSK-IBW1-001');
    click12(d12.querySelector('[data-view="dashboard"]'));
    check('reviewer progress shows the approver + count + chapter', $12('reviewerProgress').textContent.indexOf('1 اعتماد') !== -1 && $12('reviewerProgress').textContent.indexOf('مراجع') !== -1, $12('reviewerProgress').textContent.slice(0, 120));
    // 25. Manual add-question form + duplicate check on add (brainstorm phase 3).
    const dom13 = await loadPage(port, {}, { skipGate: true });
    const w13 = dom13.window; const d13 = w13.document;
    errors = errors.concat(dom13._errors);
    const $13 = (id) => d13.getElementById(id);
    const click13 = (el) => el.dispatchEvent(new w13.MouseEvent('click', { bubbles: true, cancelable: true }));
    const total13 = () => d13.querySelector('#counts .count b').textContent;
    const fillManual = (q, opts, correct, source, chapter) => {
      $13('manualQ').value = q;
      ['A', 'B', 'C', 'D', 'E'].forEach(function (L, i) { $13('manualOpt' + L).value = (opts && opts[i]) || ''; });
      $13('manualCorrect').value = correct || '';
      $13('manualSource').value = source || '';
      $13('manualChapter').value = chapter || '';
    };
    check('manual form exists with all 15 chapters', !!$13('manualQ') && !!$13('manualAddBtn') && $13('manualChapter').options.length === 16, $13('manualChapter') ? String($13('manualChapter').options.length) : 'no select');
    click13($13('manualAddBtn'));
    check('incomplete question is blocked with the missing fields listed', $13('manualStatus').textContent.indexOf('ناقص') !== -1 && $13('manualStatus').textContent.indexOf('المصدر') !== -1 && total13() === '85', $13('manualStatus').textContent.slice(0, 80));
    fillManual('Which structure passes through the carpal tunnel?', ['Median nerve', 'Ulnar nerve', 'Radial nerve', 'Flexor digitorum', ''], 'A', 'Mock 2024', 'Hand Ms');
    click13($13('manualAddBtn'));
    check('complete question is added as a draft', $13('manualStatus').textContent.indexOf('تمت الإضافة') !== -1 && total13() === '86', $13('manualStatus').textContent + ' total=' + total13());
    const arm1Text = w13.MSK_APP.getBank().questions[0].question;
    check('first bank question is ARM-001', w13.MSK_APP.getBank().questions[0].qid === 'ARM-001');
    fillManual(arm1Text, ['One', 'Two', 'Three', 'Four', ''], 'A', 'Mock 2024', 'Bones');
    click13($13('manualAddBtn'));
    check('exact duplicate is blocked outright', $13('manualStatus').textContent.indexOf('موجود أصلًا') !== -1 && $13('manualStatus').textContent.indexOf('ARM-001') !== -1 && total13() === '86', $13('manualStatus').textContent.slice(0, 80));
    fillManual(arm1Text + ' please', ['One', 'Two', 'Three', 'Four', ''], 'A', 'Mock 2024', 'Bones');
    click13($13('manualAddBtn'));
    check('near-duplicate warns and asks for confirmation', $13('manualStatus').textContent.indexOf('شبه سؤال موجود') !== -1 && $13('manualDupConfirmRow').hidden === false && total13() === '86', $13('manualStatus').textContent.slice(0, 80));
    $13('manualDupConfirm').checked = true;
    click13($13('manualAddBtn'));
    check('confirmed near-duplicate is added after the human says it is not a dup', $13('manualStatus').textContent.indexOf('تمت الإضافة') !== -1 && total13() === '87', $13('manualStatus').textContent + ' total=' + total13());
    // 26. Team roles + invite-by-link (brainstorm phase 4).
    const dom14 = await loadPage(port, {}, { skipGate: true });
    const w14 = dom14.window; const d14 = w14.document;
    errors = errors.concat(dom14._errors);
    const $14 = (id) => d14.getElementById(id);
    const click14 = (el) => el.dispatchEvent(new w14.MouseEvent('click', { bubbles: true, cancelable: true }));
    w14.MSK_APP._testSetReviewer('عبد الرحمن', 'admin');
    click14($14('meBtn')); // profile opens from the me button (no profile nav item)
    check('roles table exists on the profile, Dr Omar is approver', $14('profileBody').textContent.indexOf('الفريق والأدوار') !== -1 && $14('profileBody').textContent.indexOf('د. عمر') !== -1 && $14('profileBody').textContent.indexOf('معتمِد') !== -1, $14('profileBody').textContent.slice(0, 120));
    check('default roles: admin is admin, Ahmed is reviewer', w14.MSK_APP._testRoleOf('عبد الرحمن') === 'admin' && w14.MSK_APP._testRoleOf('أحمد') === 'reviewer' && w14.MSK_APP._testRoleOf('د. عمر') === 'approver');
    $14('inviteRole').value = 'reviewer';
    click14($14('inviteCreateBtn'));
    const inviteText = $14('inviteOut').textContent;
    const inviteCode = (inviteText.match(/#invite=([A-Z0-9]+)/) || [])[1];
    check('admin can create an invite link with a code', !!inviteCode && inviteText.indexOf('https://ahmedhussien123.github.io/msk-review/#invite=') !== -1, inviteText);
    const joinRes = await w14.MSK_APP._testJoinInvite(inviteCode, 'عضو جديد', '5678');
    check('joining with the invite works and assigns the invite role', joinRes.ok === true && joinRes.role === 'reviewer' && w14.MSK_APP._testRoleOf('عضو جديد') === 'reviewer', JSON.stringify(joinRes));
    const joinAgain = await w14.MSK_APP._testJoinInvite(inviteCode, 'عضو تاني', '1234');
    check('an invite code works only once', joinAgain.ok === false, JSON.stringify(joinAgain));
    // Role enforcement on the review screen.
    w14.MSK_APP._testSetReviewer('مختبِر', 'uploader');
    click14(d14.querySelector('[data-view="review"]'));
    check('uploader cannot approve or delete (buttons disabled)', $14('approveBtn').disabled === true && $14('delBtn').disabled === true);
    w14.MSK_APP._testSetReviewer('أحمد', 'reviewer');
    check('reviewer can approve (button enabled)', $14('approveBtn').disabled === false);
    // 27. Agent company UI: agents view, emergency stop, audit log, pipeline board (brainstorm phase 6).
    // Admin-only view (Phase 1): the agents nav is hidden until an
    // admin logs in — the checks below run as the admin.
    const dom15 = await loadPage(port, {}, { skipGate: true });
    const w15 = dom15.window; const d15 = w15.document;
    errors = errors.concat(dom15._errors);
    const $15 = (id) => d15.getElementById(id);
    const click15 = (el) => el.dispatchEvent(new w15.MouseEvent('click', { bubbles: true, cancelable: true }));
    w15.MSK_APP._testSetReviewer('عبد الرحمن', 'admin');
    check('agents nav is visible for the admin', d15.querySelector('[data-view="agents"]').hidden === false && d15.querySelector('[data-goto="agents"]').hidden === false);
    click15(d15.querySelector('[data-view="agents"]'));
    check('agents view opens and lists all 7 agents', $15('view-agents').classList.contains('active') && $15('agentsList').textContent.indexOf('المشكك') !== -1 && $15('agentsList').textContent.indexOf('المراجع العام') !== -1, $15('agentsList').textContent.slice(0, 100));
    check('agents view shows the skeptic after the solver', $15('agentsList').textContent.indexOf('المشكك') > $15('agentsList').textContent.indexOf('الحلّال'));
    check('audit log starts empty', $15('auditLog').textContent.indexOf('لسه مفيش قرارات وكلاء') !== -1);
    check('audit entry without a reason is refused', w15.MSK_APP._testLogAudit({ qid: 'ARM-001', agent: 'solver', decision: 'accept', reason: '', confidence: 92 }) === false);
    check('valid audit entry is recorded with reason + confidence', w15.MSK_APP._testLogAudit({ qid: 'ARM-001', agent: 'solver', decision: 'accept', reason: 'الإجابة مطابقة للمنهج', confidence: 92 }) === true && $15('auditLog').textContent.indexOf('ARM-001') !== -1 && $15('auditLog').textContent.indexOf('الإجابة مطابقة للمنهج') !== -1 && $15('auditLog').textContent.indexOf('92%') !== -1, $15('auditLog').textContent.slice(0, 120));
    // Emergency stop: admin only, one agent at a time.
    w15.MSK_APP._testSetReviewer('عبد الرحمن', 'admin');
    click15(d15.querySelector('[data-view="agents"]'));
    const skToggle = () => d15.querySelector('[data-agent-toggle="skeptic"]');
    check('admin sees an enabled stop button for the skeptic', skToggle() && skToggle().disabled === false && skToggle().textContent.indexOf('إيقاف') !== -1);
    click15(skToggle());
    check('emergency stop disables the skeptic only', w15.MSK_APP._testIsAgentEnabled('skeptic') === false && w15.MSK_APP._testIsAgentEnabled('solver') === true && skToggle().textContent.indexOf('تشغيل') !== -1);
    check('stop is persisted locally', (w15.localStorage.getItem('msk-review-agents-v1') || '').indexOf('"skeptic":false') !== -1);
    click15(skToggle());
    check('admin can restart the stopped agent', w15.MSK_APP._testIsAgentEnabled('skeptic') === true);
    // Phase 2 site: provider picker, cross-check toggle, guard section.
    check('provider picker exists with Auto default', !!$15('runProviderSelect') && $15('runProviderSelect').value === 'auto' && $15('runProviderSelect').querySelectorAll('option').length === 4, $15('runProviderSelect') ? $15('runProviderSelect').value : 'missing');
    $15('runProviderSelect').value = 'groq';
    $15('runProviderSelect').dispatchEvent(new w15.Event('change', { bubbles: true }));
    check('provider choice is remembered per device', w15.localStorage.getItem('msk-review-run-provider-v1') === 'groq' && w15.MSK_APP._testGetRunProvider() === 'groq');
    $15('runProviderSelect').value = 'auto';
    $15('runProviderSelect').dispatchEvent(new w15.Event('change', { bubbles: true }));
    check('cross-check toggle exists, off by default', !!$15('runCrosscheck') && $15('runCrosscheck').checked === false);
    $15('runCrosscheck').checked = true;
    $15('runCrosscheck').dispatchEvent(new w15.Event('change', { bubbles: true }));
    check('cross-check choice is remembered per device', w15.localStorage.getItem('msk-review-run-crosscheck-v1') === '1' && w15.MSK_APP._testCrosscheckOn() === true);
    $15('runCrosscheck').checked = false;
    $15('runCrosscheck').dispatchEvent(new w15.Event('change', { bubbles: true }));
    check('guard section shows the three providers with their daily caps', $15('agentsHealth').textContent.indexOf('حارس التكلفة') !== -1 && $15('agentsHealth').textContent.indexOf('20 طلب اليوم') !== -1 && $15('agentsHealth').textContent.indexOf('1000 طلب اليوم') !== -1 && $15('agentsHealth').textContent.indexOf('50 طلب اليوم') !== -1, $15('agentsHealth').textContent.slice(0, 200));
    // Review fixes: the groq fixture is the real /guard/status shape
    // (cap 3000 = the TOTAL across models, per-model breakdown, the
    // total token cap) — the old fixture used the pre-S3 single cap.
    w15.MSK_APP._testSetGuardStatus({ day: '2026-12-04', providers: { gemini: { stopped: false, todayCount: 3, cap: 20 }, groq: { stopped: true, todayCount: 3, cap: 3000, todayTokens: 4606, tokenCap: 600000, models: { '120b': { todayCount: 2, cap: 1000, todayTokens: 2347 }, '20b': { todayCount: 0, cap: 1000, todayTokens: 0 }, qwen: { todayCount: 1, cap: 1000, todayTokens: 2259 } } }, openrouter: { stopped: false, todayCount: 50, cap: 50 } } });
    check('guard section shows live usage, a stopped provider and a capped provider', $15('agentsHealth').textContent.indexOf('3 / 20 طلب اليوم') !== -1 && $15('agentsHealth').textContent.indexOf('متوقف') !== -1 && $15('agentsHealth').textContent.indexOf('وصل للحد') !== -1, $15('agentsHealth').textContent.slice(0, 300));
    check('guard section labels the groq cap per model with the implied total', $15('agentsHealth').textContent.indexOf('الحد اليومي لكل موديل') !== -1 && $15('agentsHealth').textContent.indexOf('3000 طلب في اليوم') !== -1 && $15('agentsHealth').textContent.indexOf('3 / 3000 طلب اليوم') !== -1, $15('agentsHealth').textContent.slice(0, 500));
    check('guard section shows the per-model breakdown and the total token cap', $15('agentsHealth').textContent.indexOf('120b: 2 / 1000') !== -1 && $15('agentsHealth').textContent.indexOf('qwen: 1 / 1000') !== -1 && $15('agentsHealth').textContent.indexOf('4606 / 600000') !== -1, $15('agentsHealth').textContent.slice(0, 500));
    check('guard stop button is enabled for the admin once status is loaded', d15.querySelector('[data-guard-toggle="groq"]') && d15.querySelector('[data-guard-toggle="groq"]').disabled === false);
    // Cross-check display: both legs + agreement + the honesty line.
    w15.MSK_APP._testLogAgentRun('classifier', 'ARM-001', { ok: true, decision: 'ok', confidence: 98, reason: 'Supraspinatus initiates abduction.', provider: 'crosscheck', model: null, serverMs: 1200, usage: null, crosscheck: { agree: true, providers: ['gemini', 'groq'], runs: [{ provider: 'gemini', model: 'gemini-3.6-flash', ok: true, decision: 'ok', confidence: 98, reason: 'Supraspinatus.' }, { provider: 'groq', model: 'openai/gpt-oss-120b', ok: true, decision: 'ok', confidence: 95, reason: 'Supraspinatus.' }], agreementNote: 'Agreement between two models is agreement only — it is NOT proof of correctness. Ground truth is the human-written answer sources.' } });
    check('cross-check run shows both legs, agreement and the honesty line', $15('agentRunsLog').textContent.indexOf('gemini-3.6-flash') !== -1 && $15('agentRunsLog').textContent.indexOf('openai/gpt-oss-120b') !== -1 && $15('agentRunsLog').textContent.indexOf('متفقان') !== -1 && $15('agentRunsLog').textContent.indexOf('NOT proof of correctness') !== -1, $15('agentRunsLog').textContent.slice(0, 300));
    // Run-log reason: the expanded row shows the agent's decision text.
    // The Reporter returns no `reason` — its text is result.report.
    check('cross-check leg reasons are shown', $15('agentRunsLog').textContent.indexOf('Supraspinatus.') !== -1, $15('agentRunsLog').textContent.slice(0, 300));
    check('run reason helper prefers reason, then report, then break proofs', w15.MSK_APP._testRunReasonFromResponse({ reason: 'أ', result: { report: 'ب' } }) === 'أ' && w15.MSK_APP._testRunReasonFromResponse({ reason: '', result: { report: 'ب' } }) === 'ب' && w15.MSK_APP._testRunReasonFromResponse({ reason: '', result: { breaks: [{ proof: 'ج' }] } }) === 'ج' && w15.MSK_APP._testRunReasonFromResponse({ reason: '', result: {} }) === '' && w15.MSK_APP._testRunReasonFromResponse(null) === '');
    w15.MSK_APP._testLogAgentRun('reporter', 'ARM-001', { ok: true, decision: 'ok', confidence: 100, reason: '', provider: 'gemini', model: 'gemini-3.6-flash', serverMs: 900, usage: null, result: { report: 'تقرير الدفعة: سؤال واحد، مقبول.', confidence: 100 } });
    check('reporter run row shows the report text as its reason', $15('agentRunsLog').textContent.indexOf('تقرير الدفعة: سؤال واحد، مقبول.') !== -1, $15('agentRunsLog').textContent.slice(0, 300));
    w15.MSK_APP._testLogAgentRun('skeptic', 'ARM-001', { ok: true, decision: 'ok', confidence: 80, reason: '', provider: 'groq', model: 'openai/gpt-oss-120b', serverMs: 1500, usage: null, result: { verdict: 'break', breaks: [{ type: 'two-correct-answers', proof: 'الخياران أ و ب صحيحان.' }], confidence: 80 } });
    check('skeptic run row shows the break proof as its reason', $15('agentRunsLog').textContent.indexOf('الخياران أ و ب صحيحان.') !== -1, $15('agentRunsLog').textContent.slice(0, 300));
    w15.MSK_APP._testLogAgentRun('reporter', 'ARM-001', { ok: true, decision: 'ok', confidence: 100, reason: '', provider: 'crosscheck', model: null, serverMs: 2000, usage: null, result: { report: 'تقرير المقارنة: متطابق.', confidence: 100 }, crosscheck: { agree: null, providers: ['gemini', 'groq'], runs: [{ provider: 'gemini', model: 'gemini-3.6-flash', ok: true, decision: 'ok', confidence: 100, reason: '', result: { report: 'تقرير المقارنة: متطابق.', confidence: 100 } }, { provider: 'groq', model: 'openai/gpt-oss-120b', ok: false, error: 'MODEL_ERROR', detail: 'boom' }], agreementNote: '' } });
    check('cross-check reporter leg shows its report text', ($15('agentRunsLog').textContent.match(/تقرير المقارنة: متطابق\./g) || []).length >= 2, $15('agentRunsLog').textContent.slice(0, 300));
    w15.MSK_APP._testLogAgentRun('extractor', 'ARM-001', { ok: true, decision: 'ok', confidence: 90, reason: '', provider: 'gemini', model: 'gemini-3.6-flash', serverMs: 800, usage: null, result: { questions: [{ stem: 'س؟' }], confidence: 90 } });
    check('run with no reason text still shows the old note', $15('agentRunsLog').textContent.indexOf('من غير سبب مكتوب') !== -1, $15('agentRunsLog').textContent.slice(0, 300));
    w15.MSK_APP._testLogAgentRun('classifier', 'ARM-002', { ok: true, decision: 'ok', confidence: 98, reason: '<b>نص</b> <script>alert(1)</script>', provider: 'gemini', model: 'gemini-3.6-flash', serverMs: 1000, usage: null });
    check('run reason is escaped, never rendered as HTML', $15('agentRunsLog').textContent.indexOf('<b>نص</b>') !== -1 && $15('agentRunsLog').innerHTML.indexOf('<b>نص</b>') === -1 && $15('agentRunsLog').innerHTML.indexOf('<script>alert(1)</script>') === -1, $15('agentRunsLog').innerHTML.slice(0, 300));
    // Approved prompts (section 39): the expanded run row shows the
    // new fields, the review gate blocks reported/done without review
    // + human approval, and the per-question summary shows in the
    // review screen's details panel.
    w15.MSK_APP._testLogAgentRun('classifier', 'ARM-001', { ok: true, decision: 'ok', confidence: 98, reason: 'التصنيف مؤكد.', provider: 'gemini', model: 'gemini-3.6-flash', serverMs: 1200, usage: null, result: { limb: 'UL', chapter: 'Scapular Ms', identified: { topic: 'axillary artery branches', structures: ['axillary artery'] }, candidateChapters: [], status: 'verified', needsHuman: false, confidence: 98, reason: 'التصنيف مؤكد.' } });
    check('expanded run row shows the classifier status, chapter and identified topic', $15('agentRunsLog').textContent.indexOf('تم التحقق') !== -1 && $15('agentRunsLog').textContent.indexOf('Scapular Ms') !== -1 && $15('agentRunsLog').textContent.indexOf('axillary artery branches') !== -1, $15('agentRunsLog').textContent.slice(0, 400));
    w15.MSK_APP._testLogAgentRun('solver', 'ARM-001', { ok: true, decision: 'human', confidence: 90, reason: 'الحل غير موثّق.', provider: 'groq', model: 'openai/gpt-oss-120b', serverMs: 1400, usage: null, result: { answer: 'B', reason: 'الحل غير موثّق.', verified: false, verification: 'none', changes: [{ what: 'صلّحت صياغة السؤال', why: 'كانت غامضة' }], confidence: 90 } });
    check('expanded run row shows the solver verification and its changes', $15('agentRunsLog').textContent.indexOf('موثّق: لأ') !== -1 && $15('agentRunsLog').textContent.indexOf('طريقة التوثيق: غير موثّق') !== -1 && $15('agentRunsLog').textContent.indexOf('الإجابة المقترحة: B') !== -1 && $15('agentRunsLog').textContent.indexOf('صلّحت صياغة السؤال') !== -1, $15('agentRunsLog').textContent.slice(0, 400));
    w15.MSK_APP._testLogAgentRun('skeptic', 'ARM-001', { ok: true, decision: 'human', confidence: 90, reason: 'كسر.', provider: 'gemini', model: 'gemini-3.6-flash', serverMs: 1100, usage: null, result: { verdict: 'break', breaks: [{ type: 'two-correct-answers', proof: 'الخياران أ و ب صحيحان.' }], solutionVerified: false, confidence: 90, reason: 'كسر.' } });
    check('expanded run row shows the skeptic solution is not confirmed', $15('agentRunsLog').textContent.indexOf('الحل مؤكد: لأ') !== -1 && $15('agentRunsLog').textContent.indexOf('two-correct-answers') !== -1, $15('agentRunsLog').textContent.slice(0, 400));
    // Review gate (decision 10): ARM-001 is approved but not yet
    // reviewed, so 'reported' is blocked; after the general-reviewer's
    // 'review' stage it passes; MSK-IBW1-001 is not approved, so it
    // stays blocked; 'done' needs 'reported' first.
    check('review gate blocks reported before the general review', w15.MSK_APP._testSetPipeline('ARM-001', 'reported', 'reporter', 100) === false);
    check('review gate allows reported after the general review', w15.MSK_APP._testSetPipeline('ARM-001', 'review', 'general-reviewer', 100) === true && w15.MSK_APP._testSetPipeline('ARM-001', 'reported', 'reporter', 100) === true);
    check('review gate blocks reported for an unapproved question', w15.MSK_APP._testSetPipeline('MSK-IBW1-001', 'reported', 'reporter', 100) === false);
    check('review gate blocks done before reported', w15.MSK_APP._testSetPipeline('MSK-IBW1-001', 'done', 'reporter', 100) === false);
    check('review gate allows done after reported', w15.MSK_APP._testSetPipeline('ARM-001', 'done', 'reporter', 100) === true);
    // Restore the stages the pipeline-board check below expects.
    w15.MSK_APP._testSetPipeline('ARM-001', 'solved', 'solver', 88);
    w15.MSK_APP._testSetPipeline('ARM-002', 'classified', 'classifier', 75);
    // Per-question summary (decision 11): stored on the question
    // record and shown in the review screen's details panel.
    check('per-question summary is stored on the question record', w15.MSK_APP._testSetPerQuestion('ARM-001', { qid: 'ARM-001', status: 'verified', classification: 'Scapular Ms', source: 'Dr. Ibrahim Amr — final', verified: { source: true, duplicate: true, curriculum: true, wording: true, options: true }, solutionConfirmed: true, changes: [{ what: 'صلّحت صياغة السؤال', why: 'كانت غامضة' }], finalStatus: 'verified' }) === true);
    w15.MSK_APP._testJumpToQid('ARM-001');
    click15(d15.querySelector('#detailsBtn'));
    check('review screen details panel shows the per-question summary', $15('detailsPanel').textContent.indexOf('ملخص الوكلاء للسؤال') !== -1 && $15('detailsPanel').textContent.indexOf('الحل مؤكد: أيوه') !== -1 && $15('detailsPanel').textContent.indexOf('صلّحت صياغة السؤال') !== -1, $15('detailsPanel').textContent.slice(0, 300));
    click15(d15.querySelector('[data-view="agents"]'));
    w15.MSK_APP._testSetReviewer('أحمد', 'reviewer');
    check('agents nav is hidden for non-admins and the view redirects to the dashboard', d15.querySelector('[data-view="agents"]').hidden === true && d15.querySelector('[data-goto="agents"]').hidden === true && !$15('view-agents').classList.contains('active') && $15('view-dashboard').classList.contains('active'), 'hidden=' + d15.querySelector('[data-view="agents"]').hidden);
    click15(d15.querySelector('[data-view="agents"]'));
    check('non-admin clicking the hidden agents nav still lands on the dashboard', !$15('view-agents').classList.contains('active') && $15('view-dashboard').classList.contains('active'));
    // Pipeline board: per-stage counts on the dashboard.
    w15.MSK_APP._testSetPipeline('ARM-001', 'solved', 'solver', 88);
    w15.MSK_APP._testSetPipeline('ARM-002', 'classified', 'classifier', 75);
    click15(d15.querySelector('[data-view="dashboard"]'));
    check('pipeline board shows per-stage counts', $15('pipelineBoard').textContent.indexOf('حل · 1') !== -1 && $15('pipelineBoard').textContent.indexOf('تصنيف · 1') !== -1 && $15('pipelineBoard').textContent.indexOf('لسه ما دخلتش الخط · 83') !== -1, $15('pipelineBoard').textContent.slice(0, 120));
    // 28. Module template + EGU launch (brainstorm phase 7).
    const dom16 = await loadPage(port, {}, { skipGate: true });
    const w16 = dom16.window; const d16 = w16.document;
    errors = errors.concat(dom16._errors);
    const $16 = (id) => d16.getElementById(id);
    const click16 = (el) => el.dispatchEvent(new w16.MouseEvent('click', { bubbles: true, cancelable: true }));
    const total16 = () => d16.querySelector('#counts .count b').textContent;
    check('module filter exists, default is MSK with 85 questions', !!$16('moduleFilter') && $16('moduleFilter').value === 'MSK' && w16.MSK_APP._testCurrentModule() === 'MSK' && total16() === '85');
    check('modules card lists MSK active and EGU planned', $16('modulesList').textContent.indexOf('MSK') !== -1 && $16('modulesList').textContent.indexOf('EGU') !== -1 && $16('modulesList').textContent.indexOf('قريبًا') !== -1, $16('modulesList').textContent.slice(0, 120));
    $16('moduleFilter').value = 'EGU';
    $16('moduleFilter').dispatchEvent(new w16.Event('change', { bubbles: true }));
    check('switching to EGU shows an empty bank', w16.MSK_APP._testCurrentModule() === 'EGU' && total16() === '0' && $16('questionCard').textContent.indexOf('لا توجد أسئلة مطابقة') !== -1, total16());
    // Add one question while on EGU — it belongs to EGU only.
    click16(d16.querySelector('[data-view="import"]'));
    $16('manualQ').value = 'Which artery supplies the testis?';
    $16('manualOptA').value = 'Testicular artery';
    $16('manualOptB').value = 'Renal artery';
    $16('manualOptC').value = 'Inferior epigastric artery';
    $16('manualOptD').value = 'Internal iliac artery';
    $16('manualCorrect').value = 'A';
    $16('manualSource').value = 'Mock EGU 2025';
    $16('manualChapter').value = 'Arteries';
    click16($16('manualAddBtn'));
    check('manual add on EGU creates an EGU question', total16() === '1' && w16.MSK_APP.getBank().questions.find(function (q) { return q.question.indexOf('testis') !== -1; }).module === 'EGU', total16());
    $16('moduleFilter').value = 'MSK';
    $16('moduleFilter').dispatchEvent(new w16.Event('change', { bubbles: true }));
    check('switching back to MSK restores the 85 MSK questions', total16() === '85' && w16.MSK_APP._testCurrentModule() === 'MSK', total16());

    // 29. Source-gated ready + distinct count labels (fixes 2026-12-04).
    //     Live bank: 85 questions, all sourceAnswerStatus 'Missing', yet
    //     84 approved / 63 form-ready. Seed bank here: 85, 15 approved,
    //     11 form-ready, 0 source-backed.
    const dom17 = await loadPage(port, {}, { skipGate: true });
    const w17 = dom17.window; const d17 = w17.document;
    errors = errors.concat(dom17._errors);
    const $17 = (id) => d17.getElementById(id);
    const click17 = (el) => el.dispatchEvent(new w17.MouseEvent('click', { bubbles: true, cancelable: true }));
    const setSearch17 = (v) => {
      const inp = $17('searchInput'); inp.value = v;
      inp.dispatchEvent(new w17.Event('input', { bubbles: true }));
    };
    const c17 = () => w17.MSK_APP._testCounts();
    check('source gating: ready is 0, form-ready is 11, missing-source is 11', c17().ready === 0 && c17().formReady === 11 && c17().readyMissingSource === 11, JSON.stringify(c17()));
    check('source gating: every seed question lacks a source answer', c17().sourceMissing === 85, String(c17().sourceMissing));
    check('source gating: approval is separate from ready (15 approved, 0 ready)', c17().approved === 15 && c17().ready === 0, String(c17().approved) + '/' + String(c17().ready));
    check('count labels: dashboard says محتاجة قرار, review seg says محتاج مراجعة', $17('reviewNum').closest('.stat').textContent.indexOf('محتاجة قرار') !== -1 && d17.querySelector('#statusSeg button[data-s="review"]').textContent.indexOf('محتاج مراجعة') !== -1, $17('reviewNum').closest('.stat').textContent.slice(0, 60));
    check('count labels: dashboard number is needsDecision (74), review seg is Needs Review (8)', $17('reviewNum').textContent === '74' && c17().needsDecision === 74 && c17().needsReview === 8, $17('reviewNum').textContent + ' / ' + c17().needsReview);
    check('count labels: dashboard breakdown adds up to needsDecision', (function () {
      var b = w17.MSK_APP._testNeedsDecisionBreakdown();
      return (b.unapproved + b.disputed + b.needsReview + b.dupOnly) === c17().needsDecision && $17('reviewSub').textContent.indexOf('محتاجة مراجعة') !== -1;
    })(), $17('reviewSub').textContent);
    check('card chip names the missing source, not ready', (function () {
      setSearch17('ARM-002');
      return $17('questionCard').textContent.indexOf('جاهز شكلاً') !== -1 && $17('questionCard').textContent.indexOf('ناقص مصدر الإجابة') !== -1;
    })(), $17('questionCard').textContent.slice(0, 120));
    // Recording a source answer makes that one question ready + exportable.
    click17($17('editBtn'));
    $17('editSourceAnswer').value = 'A';
    $17('editSourceStatus').value = 'Correct';
    $17('editForm').dispatchEvent(new w17.Event('submit', { bubbles: true, cancelable: true }));
    await sleep(50);
    check('recording a Correct source answer makes the question ready', c17().ready === 1 && c17().readyMissingSource === 10 && c17().formReady === 11, JSON.stringify(c17()));
    click17($17('previewWordBtn'));
    check('Word preview now includes the source-backed question', $17('wordPreview').innerHTML.indexOf('One of the following is correct regarding the brachial artery:') !== -1, $17('wordPreview').innerHTML.slice(0, 120));
    check('Word preview meta counts the source-backed export', $17('wordPreviewMeta').textContent.indexOf('بمصدر') !== -1 && $17('wordPreviewMeta').textContent.indexOf('ناقصها مصدر إجابة') !== -1, $17('wordPreviewMeta').textContent.slice(0, 160));
    check('Word preview names the UL Questions file for the source-backed export', $17('wordPreview').innerHTML.indexOf('MSK_UL_Questions.docx') !== -1, $17('wordPreview').innerHTML.slice(0, 120));
    check('Word preview uses lowercase options', $17('wordPreview').innerHTML.indexOf('>a) ') !== -1 && $17('wordPreview').innerHTML.indexOf('>A) ') === -1, $17('wordPreview').innerHTML.slice(0, 200));
    const docxTexts17 = [];
    w17.docx = {
      HeadingLevel: { HEADING_2: 'h2' },
      Paragraph: function (opts) {
        (opts.children || []).forEach(function (c) { if (c && c._text != null) docxTexts17.push(c._text); });
        if (opts.text) docxTexts17.push(opts.text);
        return {};
      },
      TextRun: function (opts) { this._text = opts.text; },
      Document: function (opts) { this.sections = opts.sections; },
      Packer: { toBlob: function () { return new Promise(function () {}); } }
    };
    click17($17('downloadWordBtn'));
    await sleep(50);
    check('.docx content uses lowercase options for the source-backed export', docxTexts17.some(function (t) { return t.indexOf('a) ') === 0; }) && !docxTexts17.some(function (t) { return /^[A-F]\) /.test(t); }), docxTexts17.slice(0, 6).join(' | '));
    w17.docx = undefined;
    click17($17('wordCloseBtn'));
    // 'Wrong' is recorded but wrong: it must NOT make the question ready.
    setSearch17('ARM-002');
    click17($17('editBtn'));
    $17('editSourceAnswer').value = 'A';
    $17('editSourceStatus').value = 'Wrong';
    $17('editForm').dispatchEvent(new w17.Event('submit', { bubbles: true, cancelable: true }));
    await sleep(50);
    check('a Wrong source answer does not make the question ready', c17().ready === 0 && c17().formReady === 11, JSON.stringify(c17()));
    // 'Correct' with an empty source answer is still not a recorded source.
    click17($17('editBtn'));
    $17('editSourceAnswer').value = '';
    $17('editSourceStatus').value = 'Correct';
    $17('editForm').dispatchEvent(new w17.Event('submit', { bubbles: true, cancelable: true }));
    await sleep(50);
    check('Correct status with an empty source answer is still not ready', c17().ready === 0, JSON.stringify(c17()));
    w3.docx = undefined;

    // 30. One counting source (fix 2026-12-04): Dashboard and Review must
    //     never disagree again. Root cause: the dashboard breakdown used
    //     to partition by priority (unapproved first), so a question that
    //     was BOTH unapproved AND Needs Review was bucketed under
    //     "unapproved" — live the dashboard showed 7 needs-review while
    //     the Review filter showed 8. The seed bank reproduces it: 6 of
    //     its 8 Needs Review questions are unapproved, so the old
    //     partition gave breakdown.needsReview = 2, not 8.
    const dom18 = await loadPage(port, {}, { skipGate: true });
    const w18 = dom18.window; const d18 = w18.document;
    errors = errors.concat(dom18._errors);
    const $18 = (id) => d18.getElementById(id);
    const c18 = () => w18.MSK_APP._testCounts();
    const b18 = () => w18.MSK_APP._testNeedsDecisionBreakdown();
    check('single source: breakdown needs-review equals the raw Needs Review count (8, not 2)', b18().needsReview === c18().needsReview && c18().needsReview === 8, JSON.stringify(b18()) + ' / ' + JSON.stringify(c18()));
    check('single source: breakdown buckets sum exactly to needsDecision (74)', (b18().unapproved + b18().disputed + b18().needsReview + b18().dupOnly) === c18().needsDecision && c18().needsDecision === 74, JSON.stringify(b18()));
    check('single source: dashboard sub-line shows the same 8 needs-review as the Review filter', $18('reviewSub').textContent.indexOf('8 محتاجة مراجعة') !== -1 && $18('reviewNum').textContent === '74', $18('reviewSub').textContent);
    check('single source: Review seg count equals the dashboard breakdown needs-review', d18.querySelector('#statusSeg [data-cnt="review"]').textContent === String(b18().needsReview) && d18.querySelector('#statusSeg [data-cnt="review"]').textContent === '8', d18.querySelector('#statusSeg [data-cnt="review"]').textContent);
    check('single source: Review seg lists exactly the 8 Needs Review questions', (function () {
      d18.querySelector('#statusSeg button[data-s="review"]').dispatchEvent(new w18.MouseEvent('click', { bubbles: true, cancelable: true }));
      return d18.querySelectorAll('#qList .qitem').length === 8;
    })(), String(d18.querySelectorAll('#qList .qitem').length));
    check('single source: countsForModule(MSK) matches counts(), EGU is empty', (function () {
      var m = w18.MSK_APP._testCountsForModule('MSK');
      var e = w18.MSK_APP._testCountsForModule('EGU');
      return m.total === c18().total && m.needsDecision === c18().needsDecision && m.breakdown.needsReview === b18().needsReview && e.total === 0 && e.needsDecision === 0 && e.breakdown.needsReview === 0;
    })(), JSON.stringify(w18.MSK_APP._testCountsForModule('EGU')));
    // 31. Worker wiring (fix 2026-12-04): app.js calls the deployed
    //     Worker, and every failure is visible — never silent. The live
    //     Worker is still the pre-CORS build, so this wires the URL in
    //     code only; it must not be merged until the CORS build is
    //     deployed and preflight is confirmed live.
    const dom19 = await loadPage(port, {}, { skipGate: true });
    const w19 = dom19.window; const d19 = w19.document;
    errors = errors.concat(dom19._errors);
    const $19 = (id) => d19.getElementById(id);
    const click19 = (el) => el.dispatchEvent(new w19.MouseEvent('click', { bubbles: true, cancelable: true }));
    check('worker URL constant is the deployed Worker', w19.MSK_APP._testWorkerUrl() === 'https://msk-review-agents.jbdh2164.workers.dev', w19.MSK_APP._testWorkerUrl());
    // Stub fetch before opening the agents view, so the one-time status
    // check uses the stub, not the real network. Stubs return plain
    // objects (ok/status/json) — all the app code reads from a response.
    w19.fetch = async (url) => {
      if (String(url).endsWith('/')) return { ok: true, status: 200, json: async () => ({ service: 'msk-review agent company', version: 1, agents: [{ id: 'extractor' }, { id: 'classifier' }, { id: 'source-reviewer' }, { id: 'solver' }, { id: 'skeptic' }, { id: 'general-reviewer' }, { id: 'reporter' }] }) };
      return { ok: false, status: 404, json: async () => ({ error: 'NOT_FOUND' }) };
    };
    w19.MSK_APP._testSetReviewer('عبد الرحمن', 'admin');
    click19(d19.querySelector('[data-view="agents"]'));
    await sleep(200);
    check('worker status check reports the Worker as live', $19('workerStatus').textContent.indexOf('شغال') !== -1 && $19('workerStatus').textContent.indexOf('7 وكلاء') !== -1, $19('workerStatus').textContent);
    check('agents view has a run button per agent (admin)', !!d19.querySelector('[data-agent-run="solver"]') && d19.querySelector('[data-agent-run="solver"]').disabled === false);
    // Run token is required now: without a stored token the run fails
    // visibly asking for it, before any fetch.
    const ranNoToken = await w19.MSK_APP._testRunAgent('solver');
    check('run without a stored worker token fails visibly asking for the token', ranNoToken === false && $19('workerStatus').textContent.indexOf('رمز تشغيل الوكلاء') !== -1, $19('workerStatus').textContent);
    // Store a dummy token so the run flows below reach the stubbed fetch
    // (the token itself is verified in tests/worker.test.mjs, not here).
    w19.localStorage.setItem('msk-review-worker-token-v1', 'test-token');
    // Run with NO_API_KEY: visible error, no pipeline change.
    w19.fetch = async () => ({ ok: false, status: 503, json: async () => ({ error: 'NO_API_KEY', agent: 'solver', detail: 'No Gemini API key was supplied.' }) });
    const ranNoKey = await w19.MSK_APP._testRunAgent('solver');
    check('run without a key fails visibly with NO_API_KEY', ranNoKey === false && $19('workerStatus').textContent.indexOf('NO_API_KEY') !== -1 && $19('workerStatus').textContent.indexOf('GEMINI_API_KEY') !== -1, $19('workerStatus').textContent);
    check('failed run changes no pipeline stage', !w19.MSK_APP.getBank().questions.find((q) => q.qid === 'ARM-001').pipeline);
    // Network/CORS failure: visible error, not silent.
    w19.fetch = async () => { throw new TypeError('Failed to fetch'); };
    const ranNet = await w19.MSK_APP._testRunAgent('solver');
    check('network/CORS failure fails visibly', ranNet === false && $19('workerStatus').textContent.indexOf('تعذر الوصول') !== -1, $19('workerStatus').textContent);
    // Success: pipeline stage updates and the result is shown.
    w19.fetch = async () => ({ ok: true, status: 200, json: async () => ({ agent: 'solver', stage: 4, decision: 'ok', reason: 'الإجابة مطابقة للمنهج', confidence: 90, result: {} }) });
    const ranOk = await w19.MSK_APP._testRunAgent('solver');
    check('successful run updates the pipeline and shows the result', ranOk === true && $19('workerStatus').textContent.indexOf('90%') !== -1 && w19.MSK_APP.getBank().questions.find((q) => q.qid === 'ARM-001').pipeline.stage === 'solved', $19('workerStatus').textContent);
    check('a run is not recorded as an audit accept', $19('auditLog').textContent.indexOf('لسه مفيش قرارات وكلاء') !== -1, $19('auditLog').textContent.slice(0, 80));
    // 32. Phase 1 part 2: admin gating, agent run log, admin Auth UI.
    const dom20 = await loadPage(port, {}, { skipGate: true });
    const w20 = dom20.window; const d20 = w20.document;
    errors = errors.concat(dom20._errors);
    const $20 = (id) => d20.getElementById(id);
    const click20 = (el) => el.dispatchEvent(new w20.MouseEvent('click', { bubbles: true, cancelable: true }));
    // Gating: hidden for the logged-out visitor, visible for the admin.
    check('agents nav hidden when logged out', d20.querySelector('[data-view="agents"]').hidden === true && d20.querySelector('[data-goto="agents"]').hidden === true);
    w20.MSK_APP._testSetReviewer('عبد الرحمن', 'admin');
    check('agents nav visible for the admin', d20.querySelector('[data-view="agents"]').hidden === false && d20.querySelector('[data-goto="agents"]').hidden === false);
    click20(d20.querySelector('[data-view="agents"]'));
    check('agents view opens for the admin', $20('view-agents').classList.contains('active'));
    check('admin sign-in card exists (email + password, no stored secret)', !!$20('adminEmailInput') && !!$20('adminPassInput') && !!$20('adminSignInBtn'));
    check('run history starts empty', $20('agentRunsLog').textContent.indexOf('لسه مفيش تشغيلات') !== -1);
    check('run history says agreement is not proof of correctness', d20.querySelector('#view-agents').textContent.indexOf('مش دليل صحة') !== -1);
    // Stub a successful run WITH the full trace (PR #33 + #34 shape).
    w20.localStorage.setItem('msk-review-worker-token-v1', 'test-token');
    w20.fetch = async () => ({ ok: true, status: 200, json: async () => ({ agent: 'solver', stage: 4, decision: 'ok', reason: 'الإجابة مطابقة للمنهج', confidence: 90, provider: 'gemini', model: 'gemini-3.5-flash', serverMs: 2012, usage: { prompt: 147, completion: 77, total: 520, thoughts: 296, cached: null }, result: {} }) });
    const ranOk20 = await w20.MSK_APP._testRunAgent('solver');
    const runs20 = w20.MSK_APP._testAgentRuns();
    check('successful run is logged to the run log', ranOk20 === true && runs20.length === 1 && runs20[0].decision === 'ok' && runs20[0].qid === 'ARM-001' && runs20[0].provider === 'gemini' && runs20[0].model === 'gemini-3.5-flash' && runs20[0].serverMs === 2012, JSON.stringify(runs20[0]));
    check('run log records thoughts tokens separately', runs20[0].usage && runs20[0].usage.thoughts === 296 && runs20[0].usage.total === 520 && runs20[0].usage.prompt === 147 && runs20[0].usage.completion === 77, JSON.stringify(runs20[0].usage));
    check('run log never contains the worker token', (w20.localStorage.getItem('msk-review-agent-runs-v1') || '').indexOf('test-token') === -1);
    check('run history renders the entry with expandable details', $20('agentRunsLog').textContent.indexOf('ARM-001') !== -1 && $20('agentRunsLog').textContent.indexOf('520') !== -1 && !!d20.querySelector('#agentRunsLog details'));
    // A failed run is logged too.
    w20.fetch = async () => ({ ok: false, status: 503, json: async () => ({ error: 'NO_API_KEY', agent: 'solver', detail: 'No Gemini API key was supplied.' }) });
    const ranFail20 = await w20.MSK_APP._testRunAgent('solver');
    const runs20b = w20.MSK_APP._testAgentRuns();
    check('failed run is logged too (decision error)', ranFail20 === false && runs20b.length === 2 && runs20b[0].decision === 'error' && runs20b[1].decision === 'ok', JSON.stringify(runs20b.map((r) => r.decision)));
    // Mirror cap: 100 entries max.
    for (let i = 0; i < 105; i++) w20.MSK_APP._testLogAgentRun('solver', 'ARM-001', { ok: true, decision: 'ok', confidence: 90, reason: 'x' });
    check('local run mirror caps at 100 entries', w20.MSK_APP._testAgentRuns().length === 100 && JSON.parse(w20.localStorage.getItem('msk-review-agent-runs-v1') || '[]').length === 100, String(w20.MSK_APP._testAgentRuns().length));
    // PERMISSION_DENIED: the shared log shows as unavailable, the site keeps working.
    w20.MSK_APP._testSetAgentRunsUnavailable(true);
    check('denied shared log shows an unavailable state, never breaks the page', $20('agentRunsLog').textContent.indexOf('غير متاح') !== -1 && $20('view-agents').classList.contains('active'));
    w20.MSK_APP._testSetAgentRunsUnavailable(false);
    // Admin sign-in without sync: a clear message, no crash.
    $20('adminEmailInput').value = 'admin@example.com';
    $20('adminPassInput').value = 'secret';
    click20($20('adminSignInBtn'));
    check('admin sign-in without sync fails visibly', $20('adminAuthStatus').textContent.indexOf('المزامنة مش متاحة') !== -1, $20('adminAuthStatus').textContent);

    // 33. Agents redesign (charcoal + teal): live stat band, token panel,
    //     cost/provider/model columns, Worker cost guard, spend cap, shortcuts.
    //     (Seed bank here: 85 questions, 15 approved, 0 source-backed.)
    const dom21 = await loadPage(port, {}, { skipGate: true });
    const w21 = dom21.window; const d21 = w21.document;
    errors = errors.concat(dom21._errors);
    const $21 = (id) => d21.getElementById(id);
    const click21 = (el) => el.dispatchEvent(new w21.MouseEvent('click', { bubbles: true, cancelable: true }));
    const key21 = (k, opts) => d21.dispatchEvent(new w21.KeyboardEvent('keydown', Object.assign({ key: k, bubbles: true, cancelable: true }, opts || {})));
    w21.MSK_APP._testSetReviewer('عبد الرحمن', 'admin');
    click21(d21.querySelector('[data-view="agents"]'));
    check('agents stat band shows live counts with the honest 0-source line', $21('agentsStats').textContent.indexOf('15 / 85') !== -1 && $21('agentsStats').textContent.indexOf('0 من 85 ليهم مصدر إجابة مسجل') !== -1, $21('agentsStats').textContent.slice(0, 160));
    check('token panel reports the token as unset (401) before any token is stored', $21('tokenState').textContent.indexOf('مش متظبط') !== -1 && $21('tokenState').textContent.indexOf('401') !== -1, $21('tokenState').textContent);
    check('error-states panel names the Worker failure modes', $21('view-agents').textContent.indexOf('WORKER_TOKEN_NOT_SET') !== -1 && $21('view-agents').textContent.indexOf('NO_API_KEY') !== -1 && $21('view-agents').textContent.indexOf('401') !== -1);
    check('pipeline run button exists for the admin', !!d21.querySelector('[data-pipeline-run]') && d21.querySelector('[data-pipeline-run]').disabled === false);
    // Store a token: the token panel flips to "set".
    w21.localStorage.setItem('msk-review-worker-token-v1', 'test-token');
    click21(d21.querySelector('[data-view="dashboard"]'));
    click21(d21.querySelector('[data-view="agents"]'));
    check('token panel reports the token as set after storing one', $21('tokenState').textContent.indexOf('متظبط') !== -1, $21('tokenState').textContent);
    // Stub a successful run with a full trace, then check the columns.
    w21.fetch = async () => ({ ok: true, status: 200, json: async () => ({ agent: 'solver', stage: 4, decision: 'ok', reason: 'الإجابة مطابقة للمنهج', confidence: 90, provider: 'gemini', model: 'gemini-3.5-flash', serverMs: 2012, usage: { prompt: 147, completion: 77, total: 520, thoughts: 296, cached: null }, result: {} }) });
    const ranOk21 = await w21.MSK_APP._testRunAgent('solver');
    check('run log shows provider, model and the $0.0000 free-plan cost', ranOk21 === true && $21('agentRunsLog').textContent.indexOf('gemini') !== -1 && $21('agentRunsLog').textContent.indexOf('gemini-3.5-flash') !== -1 && $21('agentRunsLog').textContent.indexOf('$0.0000') !== -1, $21('agentRunsLog').textContent.slice(0, 200));
    // Worker guard stop blocks a FORCED provider; restarting unblocks.
    // (The old site-side stop is gone — the Worker guard is the
    // enforcement now; Auto lets the Worker fail over instead.)
    w21.MSK_APP._testSetRunProvider('gemini');
    w21.MSK_APP._testSetGuardStatus({ day: '2026-12-04', providers: { gemini: { stopped: true, todayCount: 20, cap: 20 }, groq: { stopped: false, todayCount: 0, cap: 1000 }, openrouter: { stopped: false, todayCount: 0, cap: 50 } } });
    const ranStopped = await w21.MSK_APP._testRunAgent('solver');
    check('stopped forced provider blocks new runs', ranStopped === false && $21('toast').textContent.indexOf('موقوف') !== -1, $21('toast').textContent);
    w21.MSK_APP._testSetGuardStatus({ day: '2026-12-04', providers: { gemini: { stopped: false, todayCount: 20, cap: 20 }, groq: { stopped: false, todayCount: 0, cap: 1000 }, openrouter: { stopped: false, todayCount: 0, cap: 50 } } });
    w21.MSK_APP._testSetRunProvider('auto');
    // Spend cap: a recorded $0.50 run plus a $0.10 cap blocks new runs.
    w21.MSK_APP._testLogAgentRun('solver', 'ARM-001', { ok: true, decision: 'ok', confidence: 90, reason: 'x', costUsd: 0.5 });
    check('today spend sums run costs ($0.5000)', Math.abs(w21.MSK_APP._testTodaySpendUsd() - 0.5) < 1e-9, String(w21.MSK_APP._testTodaySpendUsd()));
    w21.MSK_APP._testSetSpendCap(0.1);
    check('spend cap blocks new runs once today spend passes it', w21.MSK_APP._testSpendCapBlocks() === true && (await w21.MSK_APP._testRunAgent('solver')) === false);
    w21.MSK_APP._testSetSpendCap(0);
    // Log search: '/' focuses it, typing filters, Esc clears.
    key21('/');
    check("'/' focuses the run-log search on the agents view", d21.activeElement === $21('logSearch'));
    const ls21 = $21('logSearch');
    ls21.value = 'zzz-no-match';
    ls21.dispatchEvent(new w21.Event('input', { bubbles: true }));
    check('log search filters out non-matching runs', $21('agentRunsLog').textContent.indexOf('مفيش تشغيلات مطابقة') !== -1, $21('agentRunsLog').textContent.slice(0, 80));
    key21('Escape');
    check('Esc clears the log search and shows the runs again', $21('agentRunsLog').textContent.indexOf('ARM-001') !== -1 && $21('logSearch').value === '', $21('agentRunsLog').textContent.slice(0, 80));
    // T deletes in review (opens the delete overlay asking for a reason).
    click21(d21.querySelector('[data-view="review"]'));
    key21('t');
    check("T opens delete for the current question (same as Del)", $21('delOverlay').hidden === false);
    click21($21('cancelDel'));
    // 34. Collapsed mobile menu (≤900px): the sidebar must be visible so
    //     the menu button is reachable. The earlier responsive block hides
    //     it (.sidebar{ display:none; }) and the old bottom tab bar stays
    //     dead — the collapsed menu replaces it.
    var css34 = fs.readFileSync(path.join(ROOT, 'styles.css'), 'utf8');
    var collapsedIdx = css34.indexOf('Collapsed mobile menu');
    var collapsedCss = collapsedIdx === -1 ? '' : css34.slice(collapsedIdx);
    check('collapsed mobile menu re-declares .sidebar display so it is visible at ≤900px', collapsedCss.indexOf('.sidebar{ display:flex;') !== -1, collapsedCss.slice(0, 140));
    check('collapsed mobile menu comes after the earlier .sidebar display:none, so its display wins the cascade', collapsedIdx > css34.indexOf('.sidebar{ display:none; }'));
    check('collapsed mobile menu keeps the old bottom tab bar off', collapsedCss.indexOf('.mobile-nav{ display:none !important; }') !== -1);
    check('collapsed mobile menu hides the nav until opened, not the sidebar itself', collapsedCss.indexOf('.sidebar:not(.open) .nav') !== -1 && css34.indexOf('.sidebar{ display:none; }') !== -1);
    var sb34 = d21.querySelector('.sidebar');
    click21($21('menuToggle'));
    check('menu button opens the sidebar nav', sb34.classList.contains('open') === true && $21('menuToggle').getAttribute('aria-expanded') === 'true');
    var navViews = Array.prototype.map.call(d21.querySelectorAll('#sideNav [data-view]'), function (b) { return b.getAttribute('data-view'); });
    check('opened menu lists every screen (8 nav destinations)', ['dashboard', 'review', 'duplicates', 'agents', 'report', 'import', 'trash', 'guide'].every(function (v) { return navViews.indexOf(v) !== -1; }), navViews.join(','));
    click21($21('menuToggle'));
    check('menu button closes the sidebar nav again', sb34.classList.contains('open') === false && $21('menuToggle').getAttribute('aria-expanded') === 'false');
    // 35. Admin sign-in failure: the specific error must survive the
    //     render that follows it. It used to be wiped at once by the
    //     generic "anonymous sign-in" line in renderAgents().
    const dom22 = await loadPage(port, {}, { skipGate: true });
    const w22 = dom22.window; const d22 = w22.document;
    errors = errors.concat(dom22._errors);
    const $22 = (id) => d22.getElementById(id);
    const click22 = (el) => el.dispatchEvent(new w22.MouseEvent('click', { bubbles: true, cancelable: true }));
    w22.MSK_APP._testSetReviewer('عبد الرحمن', 'admin');
    click22(d22.querySelector('[data-view="agents"]'));
    w22.MSK_SYNC = { ready: true, adminAuth: false, adminEmail: '', signInAdmin: function () { return Promise.reject({ code: 'auth/invalid-credential' }); } };
    $22('adminEmailInput').value = 'admin@example.com';
    $22('adminPassInput').value = 'wrong-password';
    click22($22('adminSignInBtn'));
    await sleep(100);
    check('failed admin sign-in shows the specific reason, not the generic anonymous line', $22('adminAuthStatus').textContent.indexOf('الإيميل أو كلمة السر غلط') !== -1, $22('adminAuthStatus').textContent);
    // The error must survive another full render cycle too.
    w22.MSK_APP.onAdminAuthChanged();
    check('admin sign-in error survives a later renderAgents()', $22('adminAuthStatus').textContent.indexOf('الإيميل أو كلمة السر غلط') !== -1, $22('adminAuthStatus').textContent);
    // A successful sign-in clears it and shows the signed-in line.
    w22.MSK_SYNC.signInAdmin = function () { w22.MSK_SYNC.adminAuth = true; w22.MSK_SYNC.adminEmail = 'admin@example.com'; return Promise.resolve(); };
    $22('adminPassInput').value = 'correct-password';
    click22($22('adminSignInBtn'));
    await sleep(100);
    check('successful admin sign-in clears the error and shows the signed-in line', $22('adminAuthStatus').textContent.indexOf('مسجّل دخول أدمن') !== -1 && $22('adminAuthStatus').textContent.indexOf('الإيميل أو كلمة السر غلط') === -1, $22('adminAuthStatus').textContent);
    // 36. Agents page cleanup (simplify + widen): cards render collapsed
    //     with a "تفاصيل" expander, the grid is 2 columns wide, the run
    //     log keeps all 10 columns, and run/stop still work.
    const dom23 = await loadPage(port, {}, { skipGate: true });
    const w23 = dom23.window; const d23 = w23.document;
    errors = errors.concat(dom23._errors);
    const $23 = (id) => d23.getElementById(id);
    const click23 = (el) => el.dispatchEvent(new w23.MouseEvent('click', { bubbles: true, cancelable: true }));
    const key23 = (el, k) => el.dispatchEvent(new w23.KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }));
    w23.MSK_APP._testSetReviewer('عبد الرحمن', 'admin');
    click23(d23.querySelector('[data-view="agents"]'));
    const card23 = (id) => d23.querySelector('.agent[data-agent="' + id + '"]');
    const detDisplays = (card) => Array.prototype.map.call(card.querySelectorAll('.a-details'), function (el) { return w23.getComputedStyle(el).display; });
    var solverCard = card23('solver');
    check('agent cards render collapsed by default (details hidden)', !!solverCard && !solverCard.classList.contains('details-open') && detDisplays(solverCard).every(function (d) { return d === 'none'; }) && solverCard.querySelector('[data-agent-details="solver"]').getAttribute('aria-expanded') === 'false', detDisplays(solverCard).join(','));
    check('collapsed card still shows title, confidence and run/stop buttons', !!solverCard && solverCard.querySelector('.a-title').textContent.indexOf('الحلّال') !== -1 && solverCard.querySelector('.conf-row').textContent.indexOf('ثقة آخر تشغيل') !== -1 && !!solverCard.querySelector('[data-agent-run="solver"]') && !!solverCard.querySelector('[data-agent-toggle="solver"]'));
    click23(solverCard.querySelector('[data-agent-details="solver"]'));
    solverCard = card23('solver');
    check('تفاصيل expander opens the card details', !!solverCard && solverCard.classList.contains('details-open') && detDisplays(solverCard).every(function (d) { return d !== 'none'; }) && solverCard.querySelector('[data-agent-details="solver"]').getAttribute('aria-expanded') === 'true', detDisplays(solverCard).join(','));
    check('clicking تفاصيل does not filter the log like a card click does', !d23.querySelector('.agent.selected'));
    click23(solverCard.querySelector('.a-title'));
    check('clicking the card body still filters the log', !!d23.querySelector('.agent[data-agent="solver"].selected'));
    click23(card23('solver').querySelector('.a-title'));
    check('clicking the card body again clears the log filter', !d23.querySelector('.agent.selected'));
    key23(card23('solver').querySelector('[data-agent-details="solver"]'), 'Enter');
    check('Enter on the تفاصيل toggle does not filter the log', !d23.querySelector('.agent.selected'));
    click23(card23('solver').querySelector('[data-agent-details="solver"]'));
    solverCard = card23('solver');
    check('تفاصيل expander closes the card details again', !!solverCard && !solverCard.classList.contains('details-open') && detDisplays(solverCard).every(function (d) { return d === 'none'; }) && solverCard.querySelector('[data-agent-details="solver"]').getAttribute('aria-expanded') === 'false');
    var css36 = fs.readFileSync(path.join(ROOT, 'styles.css'), 'utf8');
    check('agents grid is 2 columns on wide screens', css36.indexOf('#view-agents .agents{ display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:20px; padding:20px;') !== -1);
    check('agents grid keeps 1 column on mobile', css36.indexOf("@media (max-width:640px){ #view-agents .agents{ grid-template-columns:1fr; } }") !== -1);
    check('run log keeps all 10 columns', d23.querySelectorAll('.run-head > span').length === 10, d23.querySelectorAll('.run-head > span').length + ' header cells');
    // Run button: in jsdom fetch is unavailable, so the run attempt
    // stops at the fetch check; with fetch it would stop at the missing
    // token. Either way the button must fire runAgentOnCurrent — and the
    // open details must survive the re-render.
    click23(card23('solver').querySelector('[data-agent-details="solver"]'));
    click23(card23('solver').querySelector('[data-agent-run="solver"]'));
    check('run button still fires (run attempt starts and reports why it cannot proceed)', $23('workerStatus').textContent.indexOf('رمز تشغيل') !== -1 || $23('workerStatus').textContent.indexOf('مش بيدعم fetch') !== -1, $23('workerStatus').textContent);
    check('open details survive a full re-render after a run attempt', card23('solver').classList.contains('details-open'));
    var skToggle23 = card23('skeptic').querySelector('[data-agent-toggle="skeptic"]');
    click23(skToggle23);
    check('emergency stop still works after the card restructure', w23.MSK_APP._testIsAgentEnabled('skeptic') === false);
    click23(card23('skeptic').querySelector('[data-agent-toggle="skeptic"]'));
    check('stopped agent can be restarted again', w23.MSK_APP._testIsAgentEnabled('skeptic') === true);

    // 40. Retrieval wiring: curriculum excerpts at import + limb filter
    //     + agent reference. A fresh page (w24); fetch is stubbed to
    //     serve the published index from disk and the Worker from a
    //     canned success, so nothing leaves the process. (In this
    //     browser-less env fetch does not exist until stubbed — the
    //     loader returns null without it, so an import never blocks
    //     on a missing loader.)
    const dom24 = await loadPage(port, {}, { skipGate: true });
    const w24 = dom24.window; const d24 = w24.document;
    errors = errors.concat(dom24._errors);
    const $24 = (id) => d24.getElementById(id);
    const click24 = (el) => el.dispatchEvent(new w24.MouseEvent('click', { bubbles: true, cancelable: true }));
    w24.fetch = async (url) => {
      const s = String(url);
      const m = s.match(/curriculum-index\/(.+)$/);
      if (m) {
        const fp = path.join(ROOT, 'curriculum-index', m[1]);
        if (fs.existsSync(fp)) return { ok: true, status: 200, json: async () => JSON.parse(fs.readFileSync(fp, 'utf8')) };
        return { ok: false, status: 404, json: async () => ({}) };
      }
      if (s.indexOf('/run/') !== -1) {
        return { ok: true, status: 200, json: async () => ({ agent: 'solver', stage: 4, decision: 'ok', reason: 'الإجابة مطابقة للمنهج', confidence: 90, result: {}, provider: 'gemini', model: 'gemini-3.6-flash', serverMs: 1200, usage: { prompt: 147, completion: 77, total: 520, thoughts: 296, cached: null } }) };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    };
    w24.MSK_APP._testSetReviewer('عبد الرحمن', 'admin');
    const idx24 = await w24.MSK_APP._testLoadCurriculumIndex();
    check('curriculum index loads: 16 files, 1603 chunks, 4591 terms, version 2026-12-03', !!idx24 && idx24.meta.totals.files === 16 && idx24.meta.totals.chunks === 1603 && idx24.meta.version === '2026-12-03' && Object.keys(idx24.terms).length === 4591, idx24 ? JSON.stringify(idx24.meta.totals) + ' terms=' + Object.keys(idx24.terms).length : 'null');
    const q1 = await w24.MSK_APP._testMatchExcerpt('Which muscle initiates shoulder abduction? Supraspinatus initiates abduction from 0 to 15 degrees', 'UL');
    check('Q1 (supraspinatus abduction 0-18°) top hit is تجميعات p3', !!q1 && q1.file === 'Upper limb تجميعات.pdf' && q1.page === 3, q1 ? q1.file + ' p' + q1.page : 'null');
    const q2 = await w24.MSK_APP._testMatchExcerpt('The long head of biceps brachii arises from the supraglenoid tubercle', 'UL');
    check('Q2 (biceps long head → supraglenoid) top hit is مكثف p12', !!q2 && q2.file === 'upper limb مكثف طلبة.pdf' && q2.page === 12, q2 ? q2.file + ' p' + q2.page : 'null');
    const q3 = await w24.MSK_APP._testMatchExcerpt('Axillary nerve injury deltoid paralysis', 'UL');
    check('Q3 (axillary nerve) with the UL filter returns UL content', !!q3 && /upper/i.test(q3.file), q3 ? q3.file + ' p' + q3.page : 'null');
    // The limb filter routes the SAME query to the other limb: with LL
    // the top hit is the LL book's nerve-injury chapter. (Without any
    // filter the LL chapter is a near-tie at #2 — the +10 phrase bonus
    // lifts a UL chunk just above it at #1 — so the filter, not the
    // bonus, is what keeps LL content out of the UL results.)
    const q3ll = await w24.MSK_APP._testMatchExcerpt('Axillary nerve injury deltoid paralysis', 'LL');
    check('Q3 with the LL filter returns the LL nerve-injury chapter', !!q3ll && q3ll.file === 'lower limb university book modified .pdf' && q3ll.page === 35, q3ll ? q3ll.file + ' p' + q3ll.page : 'null');
    check('limb detection reads upper/lower from the file name', w24.MSK_APP._testDetectLimb('Upper limb mock.pdf') === 'UL' && w24.MSK_APP._testDetectLimb('lower limb final.pdf') === 'LL' && w24.MSK_APP._testDetectLimb('mock 2022.pdf') === null && w24.MSK_APP._testCurriculumVersion === '2026-12-03', '');
    // Import (bypasses pdf.js): one constructed PDF-parsed question.
    const parsed24 = [{ qid: 'PDF-TEST-1', question: 'Which muscle initiates shoulder abduction from 0 to 15 degrees?', optionA: 'Supraspinatus', optionB: 'Deltoid', optionC: 'Infraspinatus', optionD: 'Teres major', source: 'test', sourceFile: 'Upper limb test.pdf', chapter: 'Scapular Ms', subtopic: 'Scapular Ms', correctOption: 'A', limb: 'UL' }];
    await w24.MSK_APP._testImportPdfQuestions(parsed24);
    const imported1 = w24.MSK_APP.getBank().questions.find((q) => q.qid === 'PDF-TEST-1');
    check('import stores the matched excerpt with file+page+version on the question record', !!imported1 && !!imported1.curriculumExcerpt && imported1.curriculumExcerpt.file === 'Upper limb تجميعات.pdf' && imported1.curriculumExcerpt.page === 3 && imported1.curriculumExcerpt.version === '2026-12-03', imported1 && imported1.curriculumExcerpt ? imported1.curriculumExcerpt.file + ' p' + imported1.curriculumExcerpt.page : 'none');
    // Details panel shows the excerpt + citation.
    w24.MSK_APP._testJumpToQid('PDF-TEST-1');
    click24(d24.querySelector('#detailsBtn'));
    check('review screen details panel shows the excerpt + citation', $24('detailsPanel').textContent.indexOf('مقتطف المنهج') !== -1 && $24('detailsPanel').textContent.indexOf('Upper limb تجميعات.pdf') !== -1 && $24('detailsPanel').textContent.indexOf('Abduction of arm from') !== -1, $24('detailsPanel').textContent.slice(0, 300));
    // Run log: solver on a question WITH an excerpt.
    w24.localStorage.setItem('msk-review-worker-token-v1', 'test-token');
    const ranSolver = await w24.MSK_APP._testRunAgent('solver');
    const runs24 = w24.MSK_APP._testAgentRuns();
    check('solver run on a question with an excerpt records used=true + version', ranSolver === true && runs24[0] && runs24[0].qid === 'PDF-TEST-1' && runs24[0].curriculumExcerptUsed === true && runs24[0].curriculumVersion === '2026-12-03', runs24[0] ? JSON.stringify({ qid: runs24[0].qid, used: runs24[0].curriculumExcerptUsed, v: runs24[0].curriculumVersion }) : 'no runs');
    check('run row shows مقتطف المنهج: مستخدم', $24('agentRunsLog').textContent.indexOf('مقتطف المنهج: مستخدم') !== -1, $24('agentRunsLog').textContent.slice(0, 300));
    // Classifier never receives an excerpt.
    const ranClassifier = await w24.MSK_APP._testRunAgent('classifier');
    const runs24b = w24.MSK_APP._testAgentRuns();
    check('classifier run records used=false (excerpt never sent to it)', ranClassifier === true && runs24b[0] && runs24b[0].agent === 'classifier' && runs24b[0].curriculumExcerptUsed === false, runs24b[0] ? JSON.stringify({ agent: runs24b[0].agent, used: runs24b[0].curriculumExcerptUsed }) : 'no runs');
    check('classifier row shows مقتطف المنهج: غير مطلوب لهذا الوكيل', $24('agentRunsLog').textContent.indexOf('غير مطلوب لهذا الوكيل') !== -1, $24('agentRunsLog').textContent.slice(0, 300));
    // Edit the excerpt, then clear it (two clicks); the cleared
    // question is the one WITHOUT an excerpt for the run-log check.
    w24.MSK_APP._testJumpToQid('PDF-TEST-1');
    click24(d24.querySelector('#detailsBtn'));
    click24(d24.querySelector('[data-curriculum-edit]'));
    const ta24 = $24('curriculumExcerptEdit');
    ta24.value = 'Edited excerpt text for the test.';
    click24(d24.querySelector('[data-curriculum-save]'));
    const edited1 = w24.MSK_APP.getBank().questions.find((q) => q.qid === 'PDF-TEST-1');
    check('edit (تعديل → textarea → حفظ) changes the stored excerpt', !!edited1 && edited1.curriculumExcerpt && edited1.curriculumExcerpt.excerpt === 'Edited excerpt text for the test.', edited1 && edited1.curriculumExcerpt ? edited1.curriculumExcerpt.excerpt : 'none');
    click24(d24.querySelector('[data-curriculum-clear]'));
    check('clear arms on the first click (no confirm dialog) and keeps the excerpt', d24.querySelector('[data-curriculum-clear]').textContent === 'تأكيد المسح؟' && !!w24.MSK_APP.getBank().questions.find((q) => q.qid === 'PDF-TEST-1').curriculumExcerpt, d24.querySelector('[data-curriculum-clear]') ? d24.querySelector('[data-curriculum-clear]').textContent : 'no button');
    click24(d24.querySelector('[data-curriculum-clear]'));
    check('clear (two clicks) nulls the excerpt', w24.MSK_APP.getBank().questions.find((q) => q.qid === 'PDF-TEST-1').curriculumExcerpt === null, '');
    check('details panel shows the no-excerpt line after clearing', $24('detailsPanel').textContent.indexOf('لا يوجد مقتطف من المنهج') !== -1, $24('detailsPanel').textContent.slice(0, 300));
    // Solver on the now excerpt-less question.
    const ranSolver2 = await w24.MSK_APP._testRunAgent('solver');
    const runs24c = w24.MSK_APP._testAgentRuns();
    check('solver run on a question without an excerpt records used=false', ranSolver2 === true && runs24c[0] && runs24c[0].qid === 'PDF-TEST-1' && runs24c[0].curriculumExcerptUsed === false, runs24c[0] ? JSON.stringify({ qid: runs24c[0].qid, used: runs24c[0].curriculumExcerptUsed }) : 'no runs');
    check('solver row without an excerpt shows غير موجود', $24('agentRunsLog').textContent.indexOf('مقتطف المنهج: غير موجود') !== -1, $24('agentRunsLog').textContent.slice(0, 300));

    // 41. Batch runner: eligibility, create, progress, sync-apply,
    //     needs-human routing, review gate, idempotent sync. Fresh
    //     page (w25); the Worker is a canned stub — create/status/sync
    //     never leave the process.
    const dom25 = await loadPage(port, {}, { skipGate: true });
    const w25 = dom25.window; const d25 = w25.document;
    errors = errors.concat(dom25._errors);
    const $25 = (id) => d25.getElementById(id);
    w25.MSK_APP._testSetReviewer('عبد الرحمن', 'admin');
    w25.localStorage.setItem('msk-review-worker-token-v1', 'test-token');
    let lastBatchCreateBody = null;
    let batchStatusPayload25 = { ok: true, batch: null, questions: [] };
    let batchSyncPayload25 = { ok: true, batch: null, questions: [] };
    w25.fetch = async (url, opts) => {
      const s = String(url);
      if (s.indexOf('/batch/create') !== -1) {
        lastBatchCreateBody = opts && opts.body ? JSON.parse(opts.body) : null;
        batchStatusPayload25 = { ok: true, batch: { id: 'b-test-41', status: 'active', selection: lastBatchCreateBody.selection, qids: lastBatchCreateBody.questions.map((q) => q.qid), agentIds: ['classifier', 'source-reviewer', 'solver', 'skeptic', 'general-reviewer', 'reporter'], provider: 'auto', disabledAgents: [], pos: { qi: 0, ai: 0 }, stats: { stepsDone: 0, callsMade: 0, tokensUsed: 0, questionsDone: 0, questionsNeedsHuman: 0 }, stoppedReason: null, stoppedDay: null, createdAt: Date.now(), createdBy: 'admin', finishedAt: null }, questions: lastBatchCreateBody.questions.map((q) => ({ qid: q.qid, done: false, needsHuman: false, stepsDone: 0, lastAgent: null, outcome: null })) };
        return { ok: true, status: 200, json: async () => ({ ok: true, batchId: 'b-test-41', questions: lastBatchCreateBody.questions.length, agents: batchStatusPayload25.batch.agentIds, status: 'active' }) };
      }
      if (s.indexOf('/batch/status') !== -1) return { ok: true, status: 200, json: async () => batchStatusPayload25 };
      if (s.indexOf('/batch/sync') !== -1) return { ok: true, status: 200, json: async () => batchSyncPayload25 };
      return { ok: false, status: 404, json: async () => ({}) };
    };
    w25.MSK_APP._testSetBatchCache(null);
    check('batch panel exists (scope + buttons + status)', !!$25('batchScopeSelect') && !!$25('batchStartBtn') && !!$25('batchPauseBtn') && !!$25('batchResumeBtn') && !!$25('batchStopBtn') && !!$25('batchSyncBtn') && !!$25('batchRefreshBtn') && !!$25('batchState'), '');
    // Seed bank: 85 questions, 15 approved, 4 held-out, no pipeline
    // stage yet → 66 eligible.
    const elig25 = w25.MSK_APP._testBatchEligible();
    check('eligible = 66 (85 - 15 approved - 4 held-out)', elig25.length === 66 && elig25.every((q) => !q.approved && !q.heldOut), String(elig25.length));
    const approvedQ25 = w25.MSK_APP.getBank().questions.find((q) => q.approved);
    check('an approved question is not eligible', !!approvedQ25 && elig25.every((q) => q.qid !== approvedQ25.qid), approvedQ25 ? approvedQ25.qid : 'none');
    const heldQ25 = w25.MSK_APP.getBank().questions.find((q) => q.heldOut);
    check('a held-out question is not eligible', !!heldQ25 && elig25.every((q) => q.qid !== heldQ25.qid), heldQ25 ? heldQ25.qid : 'none');
    const stageQ25 = elig25[0];
    w25.MSK_APP._testSetPipeline(stageQ25.qid, 'review', 'general-reviewer', 100);
    check('a question at review stage is not eligible', w25.MSK_APP._testBatchEligible().every((q) => q.qid !== stageQ25.qid), stageQ25.qid);
    const removedQ25 = w25.MSK_APP._testBatchEligible()[0];
    w25.MSK_APP._testSetQuestionStatus(removedQ25.qid, 'removed');
    check('a removed question is not eligible', w25.MSK_APP._testBatchEligible().every((q) => q.qid !== removedQ25.qid), removedQ25.qid);
    const nhQ25 = w25.MSK_APP._testBatchEligible()[0];
    w25.MSK_APP._testSetQuestionStatus(nhQ25.qid, 'needs-human');
    check('a needs-human question is not eligible', w25.MSK_APP._testBatchEligible().every((q) => q.qid !== nhQ25.qid), nhQ25.qid);
    const payloadQ25 = w25.MSK_APP._testBatchEligible()[0];
    const pay25 = w25.MSK_APP._testBatchPayload(payloadQ25);
    check('payload mirrors the site run input (qid + text + source, excerpt missing recorded)', !!pay25 && pay25.qid === payloadQ25.qid && pay25.question.indexOf(payloadQ25.qid) === 0 && pay25.originalFile === (payloadQ25.sourceFile || 'unknown') && pay25.curriculumExcerptMissing === true && pay25.curriculumVersion === '2026-12-03', JSON.stringify({ qid: pay25.qid, missing: pay25.curriculumExcerptMissing }));
    check('payload carries no text field (dedup, Speedup S1)', !!pay25 && pay25.text === undefined, JSON.stringify(Object.keys(pay25)));
    // Scope select: switching to one file updates the eligible count.
    const fileQ25 = w25.MSK_APP._testBatchEligible()[0].sourceFile;
    const fileCount25 = w25.MSK_APP._testBatchEligible().filter((q) => (q.sourceFile || '') === fileQ25).length;
    $25('batchScopeSelect').value = fileQ25;
    $25('batchScopeSelect').dispatchEvent(new w25.Event('change', { bubbles: true }));
    check('scope select to one file updates the eligible count', $25('batchEligibleCount').textContent.indexOf(String(fileCount25)) !== -1, $25('batchEligibleCount').textContent);
    $25('batchScopeSelect').value = 'all';
    $25('batchScopeSelect').dispatchEvent(new w25.Event('change', { bubbles: true }));
    // Count picker: 5 → the create sends only the first 5 eligible,
    // selection.limit === 5, and the count line mentions the limit.
    check('batch count input exists next to the scope select', !!$25('batchCountInput'), $25('batchCountInput') ? $25('batchCountInput').tagName : 'missing');
    $25('batchCountInput').value = '5';
    $25('batchCountInput').dispatchEvent(new w25.Event('input', { bubbles: true }));
    const firstFive25 = w25.MSK_APP._testBatchEligible().slice(0, 5).map((q) => q.qid);
    check('count limit updates the count line (first 5 of 63)', $25('batchEligibleCount').textContent.indexOf('الدفعة هتاخد أول 5') !== -1, $25('batchEligibleCount').textContent);
    const createdLim25 = await w25.MSK_APP._testBatchCreate();
    check('batch create with count limit sends the first 5 eligible (selection.limit 5)', createdLim25 !== false && !!lastBatchCreateBody && lastBatchCreateBody.questions.length === 5 && lastBatchCreateBody.selection.limit === 5 && lastBatchCreateBody.questions.map((q) => q.qid).join(',') === firstFive25.join(','), lastBatchCreateBody ? String(lastBatchCreateBody.questions.length) + ' limit=' + lastBatchCreateBody.selection.limit : 'no body');
    $25('batchCountInput').value = '';
    $25('batchCountInput').dispatchEvent(new w25.Event('input', { bubbles: true }));
    check('clearing the count limit restores the full count line', $25('batchEligibleCount').textContent.indexOf('63 سؤال مؤهل') !== -1 && $25('batchEligibleCount').textContent.indexOf('الدفعة هتاخد') === -1, $25('batchEligibleCount').textContent);
    // Create (all eligible: 66 - 3 excluded above = 63).
    const created25 = await w25.MSK_APP._testBatchCreate();
    check('batch create sends the eligible payloads (63, none approved)', created25 !== false && !!lastBatchCreateBody && lastBatchCreateBody.questions.length === 63 && lastBatchCreateBody.questions.every((q) => q.qid && q.curriculumExcerptMissing === true), lastBatchCreateBody ? String(lastBatchCreateBody.questions.length) : 'no body');
    check('panel shows the active batch + 0-of-63 progress', $25('batchState').textContent.indexOf('شغالة') !== -1 && $25('batchProgress').textContent.indexOf('0 من 63') !== -1, $25('batchState').textContent + ' | ' + $25('batchProgress').textContent);
    check('start is disabled while a batch is active', $25('batchStartBtn').disabled === true, String($25('batchStartBtn').disabled));
    // Sync: one needs-human question + one clean question, with the
    // full 6 decisions each (extractor excluded, Speedup S1 — the
    // Worker records no extractor step in a batch) with stable batch
    // ids, reporter perQuestion.
    function syncDecision(agent, stage, decision, extra) {
      return Object.assign({ id: 'b-test-41-QSYNC-' + agent, agent: agent, stage: stage, decision: decision, confidence: 90, reason: 'test reason ' + agent, result: {}, provider: 'groq', model: 'openai/gpt-oss-120b', serverMs: 1200, usage: { prompt: 100, completion: 50, total: 150, thoughts: null, cached: null }, curriculumVersion: '2026-12-03', curriculumExcerptUsed: false, ts: Date.now() }, extra || {});
    }
    const qSyncNH = w25.MSK_APP._testBatchEligible()[0].qid;
    const qSyncClean = w25.MSK_APP._testBatchEligible()[1].qid;
    batchSyncPayload25 = { ok: true, batch: batchStatusPayload25.batch, questions: [
      { qid: qSyncNH, payload: {}, decisions: [
        syncDecision('classifier', 2, 'ok', { result: { limb: 'UL', chapter: 'Scapular Ms', status: 'verified' } }),
        syncDecision('source-reviewer', 3, 'ok'), syncDecision('solver', 4, 'human', { result: { verified: false, answer: 'B' } }),
        syncDecision('skeptic', 5, 'human', { result: { verdict: 'break', solutionVerified: false } }),
        syncDecision('general-reviewer', 6, 'human', { result: { brief: {} } }),
        syncDecision('reporter', 7, 'ok', { result: { perQuestion: [{ qid: qSyncNH, status: 'needs-human', classification: 'UL — Scapular Ms', source: 'mock', verified: { status: true, classification: true, information: true, source: true, solution: false }, solutionConfirmed: false, changes: [], finalStatus: 'needs-human' }], report: '# تقرير' } }),
      ], attempts: {}, outcome: { needsHuman: true, reason: 'solver could not verify the answer', solutionVerified: false, finishedAt: Date.now() } },
      { qid: qSyncClean, payload: {}, decisions: [
        syncDecision('classifier', 2, 'ok', { result: { limb: 'UL', chapter: 'Scapular Ms', status: 'verified' } }),
        syncDecision('source-reviewer', 3, 'ok'), syncDecision('solver', 4, 'ok', { result: { verified: true, answer: 'A' } }),
        syncDecision('skeptic', 5, 'ok', { result: { verdict: 'no-break', solutionVerified: true } }),
        syncDecision('general-reviewer', 6, 'human', { result: { brief: {} } }),
        syncDecision('reporter', 7, 'ok', { result: { perQuestion: [{ qid: qSyncClean, status: 'verified', classification: 'UL — Scapular Ms', source: 'mock', verified: { status: true, classification: true, information: true, source: true, solution: true }, solutionConfirmed: true, changes: [], finalStatus: 'in-review' }], report: '# تقرير' } }),
      ], attempts: {}, outcome: { needsHuman: false, reason: '', solutionVerified: true, finishedAt: Date.now() } },
    ] };
    // Fix the stable ids (the helper above stamped the first qid).
    batchSyncPayload25.questions[1].decisions.forEach(function (d) { d.id = 'b-test-41-' + qSyncClean + '-' + d.agent; });
    const synced25 = await w25.MSK_APP._testBatchSync();
    const nhAfter = w25.MSK_APP.getBank().questions.find((q) => q.qid === qSyncNH);
    const cleanAfter = w25.MSK_APP.getBank().questions.find((q) => q.qid === qSyncClean);
    check('sync applies the needs-human question: status needs-human, stage review, never approved', synced25 === true && !!nhAfter && nhAfter.status === 'needs-human' && nhAfter.pipeline && nhAfter.pipeline.stage === 'review' && nhAfter.approved !== true, nhAfter ? JSON.stringify({ status: nhAfter.status, stage: nhAfter.pipeline && nhAfter.pipeline.stage, approved: nhAfter.approved }) : 'missing');
    check('needs-human question keeps its per-question summary', !!nhAfter && !!nhAfter.perQuestion && nhAfter.perQuestion.finalStatus === 'needs-human' && nhAfter.perQuestion.solutionConfirmed === false, nhAfter && nhAfter.perQuestion ? JSON.stringify(nhAfter.perQuestion.finalStatus) : 'none');
    check('sync applies the clean question as in-review (not approved, not done)', !!cleanAfter && cleanAfter.status === 'in-review' && cleanAfter.pipeline && cleanAfter.pipeline.stage === 'review' && cleanAfter.approved !== true, cleanAfter ? JSON.stringify({ status: cleanAfter.status, stage: cleanAfter.pipeline && cleanAfter.pipeline.stage }) : 'missing');
    check('review gate still blocks reported/done without approval', w25.MSK_APP._testSetPipeline(qSyncClean, 'reported', 'reporter', 100) === false && w25.MSK_APP.getBank().questions.find((q) => q.qid === qSyncClean).pipeline.stage === 'review', '');
    check('run log holds the 12 batch decisions with stable batch ids', w25.MSK_APP._testAgentRuns().filter((r) => r.batchRunId && r.batchRunId.indexOf('b-test-41-') === 0).length === 12, String(w25.MSK_APP._testAgentRuns().filter((r) => r.batchRunId).length));
    check('synced needs-human question drops out of eligibility', w25.MSK_APP._testBatchEligible().every((q) => q.qid !== qSyncNH), qSyncNH);
    const syncedAgain25 = await w25.MSK_APP._testBatchSync();
    check('second sync adds no duplicate run rows (idempotent)', syncedAgain25 === true && w25.MSK_APP._testAgentRuns().filter((r) => r.batchRunId && r.batchRunId.indexOf('b-test-41-') === 0).length === 12, String(w25.MSK_APP._testAgentRuns().filter((r) => r.batchRunId).length));
    // Follow-up fixes: a paged /batch/sync (hasMore) is followed
    // until every page is applied — one question per page here, so
    // the loop must fetch both pages.
    let syncPages25 = 0;
    const pagedSync25 = batchSyncPayload25;
    w25.fetch = async (url, opts) => {
      const s = String(url);
      if (s.indexOf('/batch/sync') !== -1) {
        syncPages25++;
        const m = s.match(/offset=(\d+)/);
        const off = m ? parseInt(m[1], 10) : 0;
        const pageQs = pagedSync25.questions.slice(off, off + 1);
        return { ok: true, status: 200, json: async () => ({ ok: true, batch: pagedSync25.batch, questions: pageQs, offset: off, limit: 1, total: pagedSync25.questions.length, hasMore: off + 1 < pagedSync25.questions.length }) };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    };
    const syncedPaged25 = await w25.MSK_APP._testBatchSync();
    check('paged /batch/sync is followed to the last page (2 pages for 2 questions)', syncedPaged25 === true && syncPages25 === 2, 'pages=' + syncPages25 + ' synced=' + syncedPaged25);
    // 42. Speedup S1: cache instrumentation + extractor skip + text
    //     dedup + provider-aware pacing. Fresh page (w26); fetch is
    //     stubbed with a deferred Worker (60ms per call) so the
    //     parallel waves can be observed, and the canned response
    //     carries usage.cached + rateLimit.
    const dom26 = await loadPage(port, {}, { skipGate: true });
    const w26 = dom26.window; const d26 = w26.document;
    errors = errors.concat(dom26._errors);
    const $26 = (id) => d26.getElementById(id);
    w26.MSK_APP._testSetReviewer('عبد الرحمن', 'admin');
    w26.localStorage.setItem('msk-review-worker-token-v1', 'test-token');
    let runBodies26 = [];
    let inFlight26 = 0; let maxInFlight26 = 0; let callLog26 = [];
    w26.fetch = async (url, opts) => {
      const s = String(url);
      if (s.indexOf('/run/') !== -1) {
        const agent = s.split('/run/')[1];
        const started = Date.now();
        inFlight26++; if (inFlight26 > maxInFlight26) maxInFlight26 = inFlight26;
        runBodies26.push({ agent: agent, body: opts && opts.body ? JSON.parse(opts.body) : null });
        await sleep(60);
        inFlight26--;
        callLog26.push({ agent: agent, started: started, ended: Date.now() });
        return { ok: true, status: 200, json: async () => ({ agent: agent, stage: 4, decision: 'ok', reason: 'ok', confidence: 90, result: {}, provider: 'groq', model: 'openai/gpt-oss-120b', serverMs: 60, usage: { prompt: 1000, completion: 200, total: 1200, thoughts: null, cached: 780 }, rateLimit: { limitRequests: 30, remainingRequests: 27, resetRequests: null, limitTokens: 8000, remainingTokens: 6200, resetTokens: null } }) };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    };
    const sixAgents26 = ['classifier', 'source-reviewer', 'solver', 'skeptic', 'general-reviewer', 'reporter'];
    const planGroq26 = w26.MSK_APP._testPipelinePlan('groq', sixAgents26);
    check('groq plan: waves of 3 + skeptic + general-reviewer + reporter alone, gap 2000', planGroq26.parallel === true && planGroq26.gapMs === 2000 && JSON.stringify(planGroq26.waves) === JSON.stringify([['classifier', 'source-reviewer', 'solver'], ['skeptic'], ['general-reviewer'], ['reporter']]), JSON.stringify(planGroq26));
    const planGem26 = w26.MSK_APP._testPipelinePlan('gemini', sixAgents26);
    check('gemini plan: one agent at a time, gap 13000', planGem26.parallel === false && planGem26.gapMs === 13000 && planGem26.waves.length === 6 && planGem26.waves.every((w) => w.length === 1), JSON.stringify(planGem26));
    const planAuto26 = w26.MSK_APP._testPipelinePlan('auto', ['classifier', 'solver']);
    check('auto plan: sequential like gemini', planAuto26.parallel === false && planAuto26.gapMs === 13000 && planAuto26.waves.length === 2, JSON.stringify(planAuto26));
    check('pipeline gap is 2000 for openrouter, 13000 for gemini', w26.MSK_APP._testPipelineGapMs('openrouter') === 2000 && w26.MSK_APP._testPipelineGapMs('gemini') === 13000, '');
    check('batch agent list excludes the extractor and the reporter (5 agents)', w26.MSK_APP._testBatchAgentIds().indexOf('extractor') === -1 && w26.MSK_APP._testBatchAgentIds().indexOf('reporter') === -1 && w26.MSK_APP._testBatchAgentIds().length === 5, w26.MSK_APP._testBatchAgentIds().join(','));
    const qPay26 = w26.MSK_APP.getBank().questions.find((q) => !q.approved);
    const pay26 = w26.MSK_APP._testBatchPayload(qPay26);
    check('batch payload carries no text field (dedup)', !!pay26 && pay26.text === undefined && !!pay26.question, JSON.stringify(pay26 && Object.keys(pay26)));
    const qPipe26 = w26.MSK_APP.getBank().questions.find((q) => q.approved);
    w26.MSK_APP._testSetRunProvider('groq');
    w26.MSK_APP._testJumpToQid(qPipe26.qid);
    const pipeStart26 = Date.now();
    const pipeStarted26 = await w26.MSK_APP._testRunPipeline();
    check('pipeline starts on groq', pipeStarted26 === true, String(pipeStarted26));
    await sleep(10);
    const manualDuring26 = await w26.MSK_APP._testRunAgent('reporter');
    check('manual run during a pipeline wave is refused', manualDuring26 === false, String(manualDuring26));
    let waited26 = 0;
    while (w26.MSK_APP._testPipelineRunning() && waited26 < 20000) { await sleep(200); waited26 += 200; }
    const pipeMs26 = Date.now() - pipeStart26;
    check('pipeline finishes (all waves done)', w26.MSK_APP._testPipelineRunning() === false && w26.MSK_APP._testWorkerRunning().length === 0, String(w26.MSK_APP._testPipelineRunning()));
    const called26 = runBodies26.map((b) => b.agent);
    check('pipeline ran the 6 per-question agents, never the extractor', called26.length === 6 && called26.indexOf('extractor') === -1 && sixAgents26.every((a) => called26.indexOf(a) !== -1), called26.join(','));
    check('parallel waves: max 3 concurrent calls', maxInFlight26 === 3, String(maxInFlight26));
    const rep26 = callLog26.find((c) => c.agent === 'reporter');
    const othersEnd26 = Math.max.apply(null, callLog26.filter((c) => c.agent !== 'reporter').map((c) => c.ended));
    check('reporter runs alone last, after every other agent finished', !!rep26 && rep26.started >= othersEnd26, JSON.stringify({ repStart: rep26 && rep26.started, othersEnd: othersEnd26 }));
    check('groq pipeline finishes in ~6s, not the sequential ~78s', pipeMs26 < 20000, String(pipeMs26));
    check('pipeline lands the question at reported (stage order kept)', w26.MSK_APP.getBank().questions.find((q) => q.qid === qPipe26.qid).pipeline.stage === 'reported', w26.MSK_APP.getBank().questions.find((q) => q.qid === qPipe26.qid).pipeline.stage);
    const solverBody26 = runBodies26.find((b) => b.agent === 'solver');
    check('solver run sends no text field (dedup)', !!solverBody26 && solverBody26.body && solverBody26.body.input && solverBody26.body.input.text === undefined && typeof solverBody26.body.input.question === 'string', JSON.stringify(solverBody26 && solverBody26.body && solverBody26.body.input && Object.keys(solverBody26.body.input)));
    const extRan26 = await w26.MSK_APP._testRunAgent('extractor');
    const extBody26 = runBodies26.filter((b) => b.agent === 'extractor').pop();
    check('manual extractor run still sends text (it is the agent that reads it)', extRan26 === true && !!extBody26 && typeof extBody26.body.input.text === 'string' && extBody26.body.input.text.length > 0, extBody26 ? String(extBody26.body.input.text.length) : 'none');
    const runs26 = w26.MSK_APP._testAgentRuns();
    const solverRun26 = runs26.find((r) => r.agent === 'solver');
    check('run record stores usage.cached from the worker', !!solverRun26 && solverRun26.usage && solverRun26.usage.cached === 780, JSON.stringify(solverRun26 && solverRun26.usage));
    check('run record stores the rate limit from the worker', !!solverRun26 && solverRun26.rateLimit && solverRun26.rateLimit.remainingRequests === 27 && solverRun26.rateLimit.remainingTokens === 6200, JSON.stringify(solverRun26 && solverRun26.rateLimit));
    const logHtml26 = $26('agentRunsLog') ? $26('agentRunsLog').innerHTML : '';
    check('expanded run row shows cached tokens + remaining rate limit', logHtml26.indexOf('مخزّن 780') !== -1 && logHtml26.indexOf('حد المعدل المتبقي') !== -1 && logHtml26.indexOf('27 طلب') !== -1, logHtml26.slice(0, 300));
    // 43. Speedup S2: reporter once per batch + skeptic wiring fix.
    //     Fresh page (w27); fetch is stubbed so the solver returns a
    //     real answer the skeptic must then receive.
    const dom27 = await loadPage(port, {}, { skipGate: true });
    const w27 = dom27.window; const d27 = w27.document;
    errors = errors.concat(dom27._errors);
    const $27 = (id) => d27.getElementById(id);
    w27.MSK_APP._testSetReviewer('عبد الرحمن', 'admin');
    w27.localStorage.setItem('msk-review-worker-token-v1', 'test-token');
    let runBodies27 = [];
    w27.fetch = async (url, opts) => {
      const s = String(url);
      if (s.indexOf('/run/') !== -1) {
        const agent = s.split('/run/')[1];
        runBodies27.push({ agent: agent, body: opts && opts.body ? JSON.parse(opts.body) : null });
        const result = agent === 'solver' ? { answer: 'B', reason: 'the excerpt points at the deltoid', verified: true, verification: 'curriculum', curriculumRef: 'تجميعات UL p3' } : {};
        return { ok: true, status: 200, json: async () => ({ agent: agent, stage: 4, decision: 'ok', reason: agent === 'solver' ? 'the excerpt points at the deltoid' : 'ok', confidence: 90, result: result, provider: 'groq', model: 'openai/gpt-oss-120b', serverMs: 60, usage: { prompt: 100, completion: 50, total: 150, thoughts: null, cached: null } }) };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    };
    const qPay27 = w27.MSK_APP.getBank().questions.find((q) => !q.approved);
    const pay27 = w27.MSK_APP._testBatchPayload(qPay27);
    check('batch payload carries the option count (Speedup S2)', !!pay27 && typeof pay27.optionCount === 'number' && pay27.optionCount >= 2, JSON.stringify(pay27 && pay27.optionCount));
    // The derived per-question summary, from recorded decisions only.
    // (Review fixes: the derivation gates on the decision — a mark
    // means the agent AGREED, so the fixture carries realistic
    // decision fields like the records the Worker writes.)
    const sum27 = w27.MSK_APP._testBuildPerQuestionSummary(
      { qid: 'Q-SUM', optionA: 'x', optionB: 'y', optionC: 'z', optionD: 'w' },
      { outcome: { needsHuman: false }, decisions: [
        { agent: 'classifier', decision: 'ok', result: { limb: 'UL', chapter: 'Scapular Ms' } },
        { agent: 'source-reviewer', decision: 'ok', result: { sourceType: 'mock', originalFile: 'Upper limb test.pdf', verified: { source: true, duplicate: true, curriculum: true } } },
        { agent: 'solver', decision: 'ok', result: { answer: 'A', verified: true, verification: 'curriculum', changes: [{ what: 'fixed wording', why: 'typo' }] } },
        { agent: 'skeptic', decision: 'ok', result: { solutionVerified: true } },
        { agent: 'general-reviewer', decision: 'human', result: { brief: {} } }
      ] });
    check('derived per-question summary carries classification + source + verifications', !!sum27 && sum27.classification === 'UL — Scapular Ms' && sum27.source === 'mock — Upper limb test.pdf' && sum27.verified && sum27.verified.source === true && sum27.verified.curriculum === true && sum27.verified.options === true && sum27.solutionConfirmed === true && Array.isArray(sum27.changes) && sum27.changes.length === 1 && sum27.finalStatus === 'in-review', JSON.stringify(sum27));
    // Review fixes: an 'error' source-reviewer shows NO marks, and a
    // solver routed to 'human' shows NO curriculum/wording marks
    // even when its result still carries verification: 'curriculum'.
    const sumErr27 = w27.MSK_APP._testBuildPerQuestionSummary(
      { qid: 'Q-ERR', optionA: 'x', optionB: 'y', optionC: 'z', optionD: 'w' },
      { outcome: { needsHuman: true }, decisions: [
        { agent: 'classifier', decision: 'ok', result: { limb: 'UL', chapter: 'Scapular Ms' } },
        { agent: 'source-reviewer', decision: 'error', confidence: 0, reason: 'Agent failed 3 times', result: null },
        { agent: 'solver', decision: 'ok', result: { answer: 'A', verified: true, verification: 'curriculum' } },
        { agent: 'skeptic', decision: 'ok', result: { solutionVerified: true } }
      ] });
    check('error source-reviewer shows NO verified source/duplicate marks', !!sumErr27 && sumErr27.verified && sumErr27.verified.source === false && sumErr27.verified.duplicate === false && sumErr27.verified.curriculum === true, JSON.stringify(sumErr27 && sumErr27.verified));
    const sumHum27 = w27.MSK_APP._testBuildPerQuestionSummary(
      { qid: 'Q-HUM', optionA: 'x', optionB: 'y', optionC: 'z', optionD: 'w' },
      { outcome: { needsHuman: true }, decisions: [
        { agent: 'classifier', decision: 'ok', result: { limb: 'UL', chapter: 'Scapular Ms' } },
        { agent: 'source-reviewer', decision: 'ok', result: { sourceType: 'mock', originalFile: 'f.pdf', verified: { source: true, duplicate: true, curriculum: true } } },
        { agent: 'solver', decision: 'human', confidence: 60, reason: 'Confidence 60% is below the 75% threshold', result: { answer: 'A', verified: true, verification: 'curriculum' } },
        { agent: 'skeptic', decision: 'ok', result: { solutionVerified: true } }
      ] });
    check('human solver shows NO verified curriculum/wording marks even with verification in its result', !!sumHum27 && sumHum27.verified && sumHum27.verified.curriculum === false && sumHum27.verified.wording === false && sumHum27.verified.source === true, JSON.stringify(sumHum27 && sumHum27.verified));
    // Follow-up fixes: solutionConfirmed needs the skeptic to have
    // ACTUALLY checked the solution — a missing, errored, or
    // 'human' skeptic never confirms it, even when the solver says
    // verified.
    const sumNoSkp27 = w27.MSK_APP._testBuildPerQuestionSummary(
      { qid: 'Q-NOSKP', optionA: 'x', optionB: 'y', optionC: 'z', optionD: 'w' },
      { outcome: { needsHuman: true }, decisions: [
        { agent: 'classifier', decision: 'ok', result: { limb: 'UL', chapter: 'Scapular Ms' } },
        { agent: 'source-reviewer', decision: 'ok', result: { sourceType: 'mock', originalFile: 'f.pdf', verified: { source: true, duplicate: true, curriculum: true } } },
        { agent: 'solver', decision: 'ok', result: { answer: 'A', verified: true, verification: 'curriculum' } },
        { agent: 'general-reviewer', decision: 'human', result: { brief: {} } }
      ] });
    check('missing skeptic → solutionConfirmed is false', !!sumNoSkp27 && sumNoSkp27.solutionConfirmed === false, JSON.stringify(sumNoSkp27 && sumNoSkp27.solutionConfirmed));
    const sumSkpErr27 = w27.MSK_APP._testBuildPerQuestionSummary(
      { qid: 'Q-SKPERR', optionA: 'x', optionB: 'y', optionC: 'z', optionD: 'w' },
      { outcome: { needsHuman: true }, decisions: [
        { agent: 'classifier', decision: 'ok', result: { limb: 'UL', chapter: 'Scapular Ms' } },
        { agent: 'source-reviewer', decision: 'ok', result: { sourceType: 'mock', originalFile: 'f.pdf', verified: { source: true, duplicate: true, curriculum: true } } },
        { agent: 'solver', decision: 'ok', result: { answer: 'A', verified: true, verification: 'curriculum' } },
        { agent: 'skeptic', decision: 'error', confidence: 0, reason: 'Agent failed 3 times', result: null },
        { agent: 'general-reviewer', decision: 'human', result: { brief: {} } }
      ] });
    check('errored skeptic → solutionConfirmed is false', !!sumSkpErr27 && sumSkpErr27.solutionConfirmed === false, JSON.stringify(sumSkpErr27 && sumSkpErr27.solutionConfirmed));
    const sumSkpHum27 = w27.MSK_APP._testBuildPerQuestionSummary(
      { qid: 'Q-SKPHUM', optionA: 'x', optionB: 'y', optionC: 'z', optionD: 'w' },
      { outcome: { needsHuman: true }, decisions: [
        { agent: 'classifier', decision: 'ok', result: { limb: 'UL', chapter: 'Scapular Ms' } },
        { agent: 'source-reviewer', decision: 'ok', result: { sourceType: 'mock', originalFile: 'f.pdf', verified: { source: true, duplicate: true, curriculum: true } } },
        { agent: 'solver', decision: 'ok', result: { answer: 'A', verified: true, verification: 'curriculum' } },
        { agent: 'skeptic', decision: 'human', confidence: 60, reason: 'Confidence 60% is below the 70% threshold', result: { verdict: 'no-break', solutionVerified: true } },
        { agent: 'general-reviewer', decision: 'human', result: { brief: {} } }
      ] });
    check('human skeptic → solutionConfirmed is false', !!sumSkpHum27 && sumSkpHum27.solutionConfirmed === false, JSON.stringify(sumSkpHum27 && sumSkpHum27.solutionConfirmed));
    // Sync applies the stored per-question summary (no reporter
    // decision in an S2 batch) — and falls back to the derived one.
    const qApply27 = w27.MSK_APP._testBatchEligible()[0];
    const applied27 = w27.MSK_APP._testBatchApply({ qid: qApply27.qid, outcome: { needsHuman: false, reason: '', solutionVerified: true, finishedAt: Date.now() }, perQuestion: { qid: qApply27.qid, status: 'in-review', classification: 'UL — Scapular Ms', source: 'mock', verified: { source: true, duplicate: true, curriculum: true, wording: true, options: true }, solutionConfirmed: true, changes: [], finalStatus: 'in-review' }, decisions: [
      { id: 'b-s2-1-classifier', agent: 'classifier', stage: 2, decision: 'ok', confidence: 90, reason: 'r', result: { limb: 'UL', chapter: 'Scapular Ms' } },
      { id: 'b-s2-1-solver', agent: 'solver', stage: 4, decision: 'ok', confidence: 90, reason: 'r', result: { answer: 'A', verified: true } }
    ] });
    const afterApply27 = w27.MSK_APP.getBank().questions.find((q) => q.qid === qApply27.qid);
    check('sync applies the stored per-question summary without a reporter decision', applied27 === 'applied' && !!afterApply27 && !!afterApply27.perQuestion && afterApply27.perQuestion.classification === 'UL — Scapular Ms' && afterApply27.perQuestion.solutionConfirmed === true, afterApply27 && afterApply27.perQuestion ? JSON.stringify(afterApply27.perQuestion) : 'none');
    const qApply2_27 = w27.MSK_APP._testBatchEligible()[1];
    w27.MSK_APP._testBatchApply({ qid: qApply2_27.qid, outcome: { needsHuman: false, reason: '', solutionVerified: true, finishedAt: Date.now() }, decisions: [
      { id: 'b-s2-2-classifier', agent: 'classifier', stage: 2, decision: 'ok', confidence: 90, reason: 'r', result: { limb: 'UL', chapter: 'Scapular Ms' } },
      { id: 'b-s2-2-solver', agent: 'solver', stage: 4, decision: 'ok', confidence: 90, reason: 'r', result: { answer: 'A', verified: true, verification: 'curriculum' } },
      { id: 'b-s2-2-skeptic', agent: 'skeptic', stage: 5, decision: 'ok', confidence: 90, reason: 'r', result: { solutionVerified: true } }
    ] });
    const afterApply2_27 = w27.MSK_APP.getBank().questions.find((q) => q.qid === qApply2_27.qid);
    check('sync without a stored summary derives it from the decisions', !!afterApply2_27 && !!afterApply2_27.perQuestion && afterApply2_27.perQuestion.classification === 'UL — Scapular Ms' && afterApply2_27.perQuestion.solutionConfirmed === true && afterApply2_27.perQuestion.verified.curriculum === true, afterApply2_27 && afterApply2_27.perQuestion ? JSON.stringify(afterApply2_27.perQuestion) : 'none');
    // The batch-end report renders on the Agents page.
    w27.MSK_APP._testSetBatchCache({ ok: true, batch: { id: 'b-s2-report', status: 'finished', selection: { rule: 'all-eligible' }, qids: [], agentIds: ['classifier', 'source-reviewer', 'solver', 'skeptic', 'general-reviewer'], provider: 'auto', disabledAgents: [], pos: { qi: 0, ai: 0 }, stats: { stepsDone: 0, callsMade: 0, tokensUsed: 0, questionsDone: 0, questionsNeedsHuman: 0 }, reportStatus: 'done', report: { report: '# تقرير الدفعة\n\nسؤال واحد خلص.', perQuestion: [], provider: 'groq', model: 'openai/gpt-oss-120b' } }, questions: [] });
    check('batch-end report renders on the Agents page', !!$27('batchReport') && $27('batchReport').innerHTML.indexOf('تقرير الدفعة') !== -1, $27('batchReport') ? $27('batchReport').innerHTML.slice(0, 200) : 'no batchReport div');
    // The manual skeptic run receives the solver's answer.
    const qSkep27 = w27.MSK_APP.getBank().questions.find((q) => q.approved);
    w27.MSK_APP._testJumpToQid(qSkep27.qid);
    const solverOk27 = await w27.MSK_APP._testRunAgent('solver');
    check('manual solver run succeeds first', solverOk27 === true, String(solverOk27));
    const skepOk27 = await w27.MSK_APP._testRunAgent('skeptic');
    const skepBody27 = runBodies27.find((b) => b.agent === 'skeptic');
    check('manual skeptic run carries the solver answer to check', skepOk27 === true && !!skepBody27 && !!skepBody27.body && !!skepBody27.body.input && !!skepBody27.body.input.solverAnswer && skepBody27.body.input.solverAnswer.answer === 'B' && skepBody27.body.input.solverAnswer.reason === 'the excerpt points at the deltoid', JSON.stringify(skepBody27 && skepBody27.body && skepBody27.body.input && skepBody27.body.input.solverAnswer));
    // 37. Google sign-in (reviewers): gate button, write-status card,
    //     and the PERMISSION_DENIED banner. sync.js is disabled in
    //     tests, so MSK_SYNC is mocked — the app seams are what is
    //     checked here (the real Firebase calls are verified live
    //     after merge, once Google is enabled in the console).
    const dom28 = await loadPage(port, null, { skipGate: false });
    const w28 = dom28.window; const d28 = w28.document;
    errors = errors.concat(dom28._errors);
    const $28 = (id) => d28.getElementById(id);
    const click28 = (el) => el.dispatchEvent(new w28.MouseEvent('click', { bubbles: true, cancelable: true }));
    check('gate shows a Google sign-in button next to the PIN form', !!$28('googleSignInBtn') && $28('googleSignInBtn').textContent.indexOf('جوجل') !== -1, $28('googleSignInBtn') ? $28('googleSignInBtn').textContent : 'no googleSignInBtn');
    // Successful Google sign-in: the session becomes the Google user
    // (mock swaps the fields the way sync.js does), the toast confirms
    // the anonymous session was replaced, and the profile shows the
    // UID plus the write status.
    w28.MSK_SYNC = { ready: true, uid: 'anon-uid-1', adminAuth: false, adminEmail: '', googleAuth: false, googleEmail: '', canWrite: false, writeStatus: 'anonymous', refreshWriteAccess: function () { return Promise.resolve(false); }, signInWithGoogle: function () { w28.MSK_SYNC.uid = 'google-uid-123'; w28.MSK_SYNC.googleAuth = true; w28.MSK_SYNC.googleEmail = 'malak@example.com'; w28.MSK_SYNC.canWrite = true; w28.MSK_SYNC.writeStatus = 'writer'; return Promise.resolve(true); } };
    click28($28('googleSignInBtn'));
    await sleep(100);
    check('successful Google sign-in toasts that the anonymous session was replaced', !!$28('toast') && $28('toast').textContent.indexOf('الجلسة المجهولة اتبدلت') !== -1, $28('toast') ? $28('toast').textContent : 'no toast');
    w28.MSK_APP._testSetReviewer('ملك', 'reviewer');
    click28($28('meBtn'));
    await sleep(50);
    check('profile shows the Google UID with a copy button after sign-in', !!$28('profCopyUidBtn') && d28.getElementById('profileBody').textContent.indexOf('google-uid-123') !== -1, d28.getElementById('profileBody') ? d28.getElementById('profileBody').textContent.slice(0, 200) : 'no profileBody');
    check('profile shows the writer status clearly after sign-in', d28.getElementById('profileBody').textContent.indexOf('تقدر تكتب في البنك') !== -1, d28.getElementById('profileBody').textContent.slice(0, 300));
    // Signed in but not yet authorized: the status names the missing
    // step (UID not in the write list — send it to the admin).
    w28.MSK_SYNC.canWrite = false; w28.MSK_SYNC.writeStatus = 'unauthorized';
    w28.MSK_APP.onWriteAccessChanged();
    check('unauthorized Google session says the UID is not in the write list yet', d28.getElementById('profileBody').textContent.indexOf('لسه مش في قايمة الكتابة') !== -1, d28.getElementById('profileBody').textContent.slice(0, 300));
    // Anonymous session: the profile says writes will be refused and
    // offers the Google button there too.
    w28.MSK_SYNC.googleAuth = false; w28.MSK_SYNC.googleEmail = ''; w28.MSK_SYNC.uid = 'anon-uid-1'; w28.MSK_SYNC.canWrite = false; w28.MSK_SYNC.writeStatus = 'anonymous';
    w28.MSK_APP.onWriteAccessChanged();
    check('anonymous session shows the write refusal warning and a Google button in the profile', d28.getElementById('profileBody').textContent.indexOf('الكتابة في البنك هتترفض') !== -1 && !!$28('profGoogleSignInBtn'), d28.getElementById('profileBody').textContent.slice(0, 300));
    // A failed Google sign-in shows its specific reason in the gate,
    // not a generic failure (Google provider not enabled in console).
    w28.MSK_SYNC.signInWithGoogle = function () { return Promise.reject({ code: 'auth/operation-not-allowed' }); };
    click28($28('googleSignInBtn'));
    await sleep(100);
    check('failed Google sign-in shows the console-enablement reason', $28('googleSignInErr').textContent.indexOf('تسجيل الدخول بجوجل لسه مش مفعّل') !== -1, $28('googleSignInErr').textContent);
    // PERMISSION_DENIED banner: names the failed action and the likely
    // cause, stays visible (separate from the sync notice), and the
    // dismiss button hides it.
    w28.MSK_APP.onWriteDenied('حفظ البنك');
    check('PERMISSION_DENIED shows a persistent banner naming the action and the cause', $28('writeDeniedBanner').hidden === false && $28('writeDeniedBanner').textContent.indexOf('حفظ البنك') !== -1 && $28('writeDeniedBanner').textContent.indexOf('جوجل') !== -1, $28('writeDeniedBanner').textContent);
    check('denied banner offers Google sign-in from the banner itself', !!$28('deniedGoogleBtn'), $28('writeDeniedBanner').innerHTML.slice(0, 200));
    click28($28('deniedDismissBtn'));
    check('denied banner dismiss hides it', $28('writeDeniedBanner').hidden === true, String($28('writeDeniedBanner').hidden));
    // The Agents page must not call a Google session "anonymous".
    w28.MSK_SYNC = { ready: true, uid: 'google-uid-123', adminAuth: false, adminEmail: '', googleAuth: true, googleEmail: 'malak@example.com', canWrite: false, writeStatus: 'unauthorized', refreshWriteAccess: function () { return Promise.resolve(false); } };
    w28.MSK_APP._testSetReviewer('عبد الرحمن', 'admin');
    click28(d28.querySelector('[data-view="agents"]'));
    check('Agents page names the Google session instead of "anonymous"', $28('adminAuthStatus').textContent.indexOf('مسجّل دخول بجوجل') !== -1 && $28('adminAuthStatus').textContent.indexOf('دخول مجهول') === -1, $28('adminAuthStatus').textContent);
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
