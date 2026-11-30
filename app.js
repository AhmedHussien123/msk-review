/* MSK Review — static site.
 * All state lives in localStorage under key "msk-review-v1".
 * Data is PER BROWSER: edits/approvals do NOT sync between users.
 * Only code changes via GitHub are shared. See README.md. */
(function () {
  'use strict';

  var STORAGE_KEY = 'msk-review-v1';
  var CHAPTERS = [
    'Bones', 'Muscles', 'Joints', 'Blood Supply',
    'Nerves & Dermatomes', 'Specials',
    'Surface anatomy & clinical & N injuries'
  ];
  var REVIEW_STATUSES = ['New', 'Verified', 'Needs Review', 'Disputed'];
  var KEEP_OPTIONS = ['Undecided', 'Keep', 'Remove'];

  /* ---------- helpers ---------- */
  function $(id) { return document.getElementById(id); }
  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }
  function clone(o) { return JSON.parse(JSON.stringify(o)); }
  function toast(msg) {
    var t = $('toast'); t.textContent = msg; t.hidden = false;
    clearTimeout(t._timer);
    t._timer = setTimeout(function () { t.hidden = true; }, 3500);
  }
  function downloadBlob(blob, filename) {
    var a = document.createElement('a');
    a.download = filename;
    function clickWith(url, revoke) {
      a.href = url;
      document.body.appendChild(a); a.click();
      setTimeout(function () { if (revoke) URL.revokeObjectURL(url); a.remove(); }, 500);
    }
    if (window.URL && typeof URL.createObjectURL === 'function') {
      clickWith(URL.createObjectURL(blob), true);
    } else if (typeof FileReader !== 'undefined') {
      // Fallback for environments without URL.createObjectURL.
      var r = new FileReader();
      r.onload = function () { clickWith(r.result, false); };
      r.readAsDataURL(blob);
    } else {
      toast('تعذر تنزيل الملف في هذا المتصفح.');
    }
  }
  function displayChapter(q) {
    return q.chapter && q.chapter.trim() ? q.chapter : 'غير مصنف';
  }
  function isUnclassified(q) { return !q.chapter || !q.chapter.trim(); }
  function optionsOf(q) {
    var out = [];
    ['A','B','C','D','E','F'].forEach(function (L) {
      var v = q['option' + L];
      if (v != null && String(v).trim() !== '') out.push({ letter: L, text: v });
    });
    return out;
  }
  function needsDecision(q) {
    return !q.approved || q.reviewStatus === 'Disputed' || q.reviewStatus === 'Needs Review';
  }

  /* ---------- state ---------- */
  function seedState() {
    return {
      questions: clone(window.MSK_SEED_DATA.questions),
      deletedFiles: []
    };
  }
  function loadState() {
    try {
      var raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return seedState();
      var s = JSON.parse(raw);
      if (!s || !Array.isArray(s.questions)) return seedState();
      if (!Array.isArray(s.deletedFiles)) s.deletedFiles = [];
      return s;
    } catch (e) { return seedState(); }
  }
  function saveState() {
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(state)); } catch (e) { /* storage full/blocked */ }
  }

  /* ---------- theme (dark is the default) ---------- */
  var THEME_KEY = 'msk-review-theme';
  function applyTheme(t) {
    if (t !== 'light') t = 'dark';
    document.documentElement.setAttribute('data-theme', t);
    try { localStorage.setItem(THEME_KEY, t); } catch (e) { /* storage unavailable */ }
    var b = $('themeBtn');
    if (b) b.textContent = t === 'dark' ? '☀️ فاتح' : '🌙 غامق';
  }
  function initTheme() {
    var t = 'dark';
    try { t = localStorage.getItem(THEME_KEY) || 'dark'; } catch (e) { t = 'dark'; }
    applyTheme(t);
  }

  var state = loadState();
  var undoStack = [];
  var currentIndex = 0;          // index into filtered list
  var detailsOpen = false;
  var dupOpen = false;
  var currentFilter = 'all';
  var currentChapter = 'all';
  var currentFile = null;        // sourceFile filter (null = all)
  var searchTerm = '';
  var previewTab = 'questions';  // word preview tab
  var pendingJsonFile = null;

  function pushUndo() {
    undoStack.push(JSON.stringify(state));
    if (undoStack.length > 50) undoStack.shift();
  }
  function doUndo() {
    if (!undoStack.length) { toast('لا يوجد شيء للتراجع عنه'); return; }
    state = JSON.parse(undoStack.pop());
    currentIndex = 0;
    saveState(); renderAll();
    toast('تم التراجع عن آخر تغيير');
  }

  /* ---------- derived data ---------- */
  function filesList() {
    var map = {};
    state.questions.forEach(function (q) {
      var f = q.sourceFile || 'بدون ملف';
      if (!map[f]) map[f] = { sourceFile: f, source: q.source || '', count: 0, approved: 0 };
      map[f].count++;
      if (q.approved) map[f].approved++;
    });
    return Object.keys(map).map(function (k) { return map[k]; });
  }
  function filteredQuestions() {
    var term = searchTerm.trim().toLowerCase();
    return state.questions.filter(function (q) {
      if (currentFile && q.sourceFile !== currentFile) return false;
      if (currentChapter !== 'all') {
        if (currentChapter === '__unclassified') { if (!isUnclassified(q)) return false; }
        else if (q.chapter !== currentChapter) return false;
      }
      if (term) {
        var hay = [q.qid, q.question, q.topic, q.source, q.chapter, q.subtopic,
          q.optionA, q.optionB, q.optionC, q.optionD, q.optionE, q.optionF]
          .join(' ').toLowerCase();
        if (hay.indexOf(term) === -1) return false;
      }
      switch (currentFilter) {
        case 'needsDecision': return needsDecision(q);
        case 'disputed': return q.reviewStatus === 'Disputed';
        case 'needsReview': return q.reviewStatus === 'Needs Review';
        case 'duplicates': return !!q.duplicateGroup;
        case 'heldOut': return !!q.heldOut;
        case 'approved': return !!q.approved;
        case 'flagged': return !!(q.flagForClaude && q.flagForClaude.trim());
        case 'wrongSource': return q.sourceAnswerStatus === 'Wrong';
        case 'unclassified': return isUnclassified(q);
        default: return true;
      }
    });
  }
  function counts() {
    var qs = state.questions;
    var dupGroups = {};
    qs.forEach(function (q) { if (q.duplicateGroup) dupGroups[q.duplicateGroup] = true; });
    return {
      total: qs.length,
      approved: qs.filter(function (q) { return q.approved; }).length,
      needsDecision: qs.filter(needsDecision).length,
      needsReview: qs.filter(function (q) { return q.reviewStatus === 'Needs Review'; }).length,
      disputed: qs.filter(function (q) { return q.reviewStatus === 'Disputed'; }).length,
      dupGroups: Object.keys(dupGroups).length,
      dupRows: qs.filter(function (q) { return !!q.duplicateGroup; }).length,
      unclassified: qs.filter(isUnclassified).length,
      heldOut: qs.filter(function (q) { return !!q.heldOut; }).length
    };
  }

  /* ---------- rendering ---------- */
  function renderCounts() {
    var c = counts();
    var items = [
      ['المجموع', c.total], ['المعتمدة', c.approved], ['محتاجة قرار', c.needsDecision],
      ['محتاجة مراجعة', c.needsReview], ['متنازع عليها', c.disputed],
      ['مجموعات مكررة', c.dupGroups + ' (' + c.dupRows + ' سؤال)'],
      ['غير مصنف', c.unclassified], ['مستبعدة', c.heldOut]
    ];
    $('counts').innerHTML = items.map(function (it) {
      return '<div class="count"><b>' + esc(it[1]) + '</b><span>' + esc(it[0]) + '</span></div>';
    }).join('');
    var pct = c.total ? Math.round(100 * c.approved / c.total) : 0;
    $('progressBar').style.width = pct + '%';
    $('progressText').textContent = 'الاعتماد: ' + c.approved + ' من ' + c.total + ' (' + pct + '٪)';
  }

  function renderChapterCounts() {
    var box = $('chapterCounts');
    if (box.hidden) return;
    var groups = {};
    state.questions.forEach(function (q) {
      var ch = displayChapter(q);
      if (!groups[ch]) groups[ch] = { total: 0, approved: 0, subs: {} };
      groups[ch].total++;
      if (q.approved) groups[ch].approved++;
      var sub = (q.subtopic || '').trim() || '—';
      if (!groups[ch].subs[sub]) groups[ch].subs[sub] = { total: 0, approved: 0 };
      groups[ch].subs[sub].total++;
      if (q.approved) groups[ch].subs[sub].approved++;
    });
    var rows = Object.keys(groups).map(function (ch) {
      var g = groups[ch];
      var subRows = Object.keys(g.subs).map(function (s) {
        var sg = g.subs[s];
        return '<tr><td>↳ ' + esc(s) + '</td><td>' + sg.total + '</td><td>' + sg.approved + '</td></tr>';
      }).join('');
      return '<tr><td><b>' + esc(ch) + '</b></td><td>' + g.total + '</td><td>' + g.approved + '</td></tr>' + subRows;
    }).join('');
    box.innerHTML = '<table><thead><tr><th>الشابتر</th><th>المجموع</th><th>المعتمدة</th></tr></thead><tbody>' + rows + '</tbody></table>';
  }

  function renderFilterOptions() {
    var chSel = $('chapterFilter');
    var cur = chSel.value || 'all';
    var chapters = [];
    state.questions.forEach(function (q) {
      if (q.chapter && chapters.indexOf(q.chapter) === -1) chapters.push(q.chapter);
    });
    CHAPTERS.forEach(function (c) { if (chapters.indexOf(c) === -1) chapters.push(c); });
    var html = '<option value="all">كل الشباتر</option>';
    chapters.forEach(function (c) { html += '<option value="' + esc(c) + '">' + esc(c) + '</option>'; });
    html += '<option value="__unclassified">غير مصنف</option>';
    chSel.innerHTML = html;
    chSel.value = chapters.indexOf(cur) !== -1 || cur === 'all' || cur === '__unclassified' ? cur : 'all';

    var fSel = $('fileFilter');
    var fcur = fSel.value || 'all';
    var fhtml = '<option value="all">كل الملفات</option>';
    filesList().forEach(function (f) {
      fhtml += '<option value="' + esc(f.sourceFile) + '">' + esc(f.sourceFile) + '</option>';
    });
    fSel.innerHTML = fhtml;
    fSel.value = currentFile || 'all';
    if (fcur !== 'all' && fSel.querySelector('option[value="' + fcur + '"]')) fSel.value = fcur;
  }

  function statusBadge(q) {
    if (q.reviewStatus === 'Disputed') return '<span class="badge badge-red">متنازع عليها</span>';
    if (q.reviewStatus === 'Needs Review') return '<span class="badge badge-amber">محتاجة مراجعة</span>';
    if (q.reviewStatus === 'Verified') return '<span class="badge badge-green">Verified</span>';
    return '<span class="badge badge-blue">New</span>';
  }

  function renderCard() {
    var list = filteredQuestions();
    if (currentIndex >= list.length) currentIndex = Math.max(0, list.length - 1);
    var card = $('questionCard');
    var pos = $('positionLabel'), qid = $('qidLabel');
    if (!list.length) {
      card.innerHTML = '<p class="empty">لا توجد أسئلة مطابقة للفلتر الحالي.</p>';
      pos.textContent = ''; qid.textContent = '';
      $('approveBtn').disabled = true;
      $('detailsPanel').hidden = true; $('dupPanel').hidden = true;
      $('dupBtn').hidden = true;
      return;
    }
    $('approveBtn').disabled = false;
    var q = list[currentIndex];
    pos.textContent = 'سؤال ' + (currentIndex + 1) + ' من ' + list.length;
    qid.textContent = q.qid;
    var srcAns = (q.sourceAnswer && q.sourceAnswer.trim()) ? esc(q.sourceAnswer) : 'لا توجد إجابة في المصدر';
    var srcStatus = q.sourceAnswerStatus ? esc(q.sourceAnswerStatus) : 'غير موجودة (Missing)';
    var opts = optionsOf(q).map(function (o) {
      var cls = o.letter === q.correctOption ? ' class="correct"' : '';
      var mark = o.letter === q.correctOption ? ' <span class="correct-mark">✓ الإجابة الصحيحة</span>' : '';
      return '<li' + cls + '><span class="opt-letter">' + o.letter + ')</span><span>' + esc(o.text) + mark + '</span></li>';
    }).join('');
    card.innerHTML =
      '<p class="meta-line"><b>المصدر:</b> ' + esc(q.source || '—') + ' <span class="muted">(' + esc(q.sourceFile || '') + ')</span></p>' +
      '<p class="meta-line"><b>الشابتر:</b> ' + esc(displayChapter(q)) +
        (q.subtopic ? ' — ' + esc(q.subtopic) : '') + '</p>' +
      '<p class="meta-line"><b>إجابة المصدر:</b> ' + srcAns + ' <span class="badge badge-blue">' + srcStatus + '</span>' + statusBadge(q) +
        (q.approved ? ' <span class="badge badge-green">معتمدة ✓</span>' : ' <span class="badge badge-amber">غير معتمدة</span>') +
        (q.heldOut ? ' <span class="badge badge-red">مستبعدة</span>' : '') + '</p>' +
      '<p class="q-stem">' + esc(q.question) + '</p>' +
      '<ul class="options">' + opts + '</ul>' +
      (q.duplicateGroup ? '<p class="meta-line"><b>مجموعة تكرار:</b> ' + esc(q.duplicateGroup) + ' — ' + esc(q.duplicateType || '') +
        ' — قرار الاحتفاظ: <b>' + esc(q.keepDecision || 'Undecided') + '</b></p>' : '');
    var ap = $('approveBtn');
    ap.textContent = q.approved ? '✓ معتمدة — اضغط للإلغاء' : '✓ اعتماد';
    ap.classList.toggle('approved', !!q.approved);
    $('dupBtn').hidden = !q.duplicateGroup;
    renderDetails(q);
    renderDup(q);
  }

  function renderDetails(q) {
    var panel = $('detailsPanel');
    if (!detailsOpen) { panel.hidden = true; return; }
    panel.hidden = false;
    var rows = [
      ['الموضوع (Topic)', q.topic], ['سبب الإجابة (Answer_Reason)', q.answerReason],
      ['ملاحظات', q.notes], ['ملاحظة التكرار (Variant Note)', q.variantNote],
      ['نوع التكرار', q.duplicateType], ['ملاحظة قرار الاحتفاظ', q.decisionNote],
      ['ملاحظة الاختيارات', q.optionsNote], ['المسؤول (Owner)', q.owner],
      ['علامة للمراجعة (Flag)', q.flagForClaude],
      ['الطرف (Limb)', q.limb], ['الموديول', q.module]
    ];
    panel.innerHTML = '<dl>' + rows.map(function (r) {
      return '<dt>' + esc(r[0]) + '</dt><dd>' + (r[1] ? esc(r[1]) : '—') + '</dd>';
    }).join('') + '</dl>';
  }

  function renderDup(q) {
    var panel = $('dupPanel');
    if (!dupOpen || !q.duplicateGroup) { panel.hidden = true; return; }
    panel.hidden = false;
    var members = state.questions.filter(function (x) { return x.duplicateGroup === q.duplicateGroup; });
    panel.innerHTML = '<h3>مجموعة التكرار: ' + esc(q.duplicateGroup) + '</h3>' +
      '<p class="muted">نوع التكرار: ' + esc(q.duplicateType || '—') + '</p>' +
      '<div class="dup-grid">' + members.map(function (m) {
        var opts = optionsOf(m).map(function (o) {
          return '<div class="wp-opt' + (o.letter === m.correctOption ? ' correct' : '') + '">' +
            o.letter + ') ' + esc(o.text) + (o.letter === m.correctOption ? ' ✓' : '') + '</div>';
        }).join('');
        return '<div class="dup-card"><b>' + esc(m.qid) + '</b> ' + statusBadge(m) +
          '<p>' + esc(m.question) + '</p>' + opts +
          '<p class="muted">ملاحظة التكرار: ' + esc(m.variantNote || '—') + '</p>' +
          '<p>قرار الاحتفاظ: <b>' + esc(m.keepDecision || 'Undecided') + '</b></p>' +
          '<button type="button" class="secondary" data-keep="' + esc(m.qid) + '">احتفاظ (Keep)</button> ' +
          '<button type="button" class="secondary" data-drop="' + esc(m.qid) + '">استبعاد (Remove)</button></div>';
      }).join('') + '</div>';
    panel.querySelectorAll('[data-keep]').forEach(function (b) {
      b.addEventListener('click', function () { setKeepDecision(b.getAttribute('data-keep'), 'Keep'); });
    });
    panel.querySelectorAll('[data-drop]').forEach(function (b) {
      b.addEventListener('click', function () { setKeepDecision(b.getAttribute('data-drop'), 'Remove'); });
    });
  }

  function setKeepDecision(qid, val) {
    var q = state.questions.find(function (x) { return x.qid === qid; });
    if (!q) return;
    pushUndo();
    q.keepDecision = val;
    saveState(); renderAll();
    toast(qid + ': قرار الاحتفاظ = ' + val);
  }

  function renderFiles() {
    var list = $('filesList');
    var files = filesList();
    if (!files.length) {
      list.innerHTML = '<p class="empty">لا توجد ملفات. استخدم "أضف ملف" لإضافة أسئلة.</p>';
      return;
    }
    list.innerHTML = files.map(function (f) {
      var active = currentFile === f.sourceFile;
      return '<div class="file-row">' +
        '<div class="file-row-top">' +
          '<button type="button" class="file-name' + (active ? ' active' : '') + '" data-file="' + esc(f.sourceFile) + '">' + esc(f.sourceFile) + '</button>' +
          '<button type="button" class="delete-file-btn" data-delete="' + esc(f.sourceFile) + '">🗑 حذف الملف</button>' +
        '</div>' +
        '<p class="file-source">المصدر: ' + esc(f.source || '—') + ' • ' + f.count + ' سؤال • ' + f.approved + ' معتمدة</p>' +
      '</div>';
    }).join('');
    list.querySelectorAll('[data-file]').forEach(function (b) {
      b.addEventListener('click', function () {
        var f = b.getAttribute('data-file');
        currentFile = (currentFile === f) ? null : f;
        currentIndex = 0;
        renderAll();
      });
    });
    list.querySelectorAll('[data-delete]').forEach(function (b) {
      b.addEventListener('click', function () { deleteFile(b.getAttribute('data-delete')); });
    });
  }

  function renderFileBanner() {
    var banner = $('fileBanner');
    if (!currentFile) { banner.hidden = true; return; }
    banner.hidden = false;
    $('fileBannerText').textContent = 'تعرض أسئلة الملف: ' + currentFile;
  }

  function renderAll() {
    renderCounts(); renderChapterCounts(); renderFilterOptions(); renderCard(); renderFiles(); renderFileBanner();
  }

  /* ---------- confirm modal ---------- */
  var confirmResolve = null;
  function closeConfirm(val) {
    $('confirmModal').hidden = true;
    if (confirmResolve) { var r = confirmResolve; confirmResolve = null; r(val); }
  }
  function askConfirm(title, text, yesLabel) {
    // If a confirm is already pending, resolve it as "no" first so the
    // new dialog never stacks on top of a stale one.
    if (confirmResolve) closeConfirm(false);
    $('confirmTitle').textContent = (title && title.trim()) ? title : 'تأكيد';
    // The text must always be visible: never leave the box empty.
    $('confirmText').textContent = (text && text.trim()) ? text : 'متأكد؟';
    $('confirmYesBtn').textContent = yesLabel || 'أيوه، احذف';
    $('confirmModal').hidden = false;
    return new Promise(function (resolve) { confirmResolve = resolve; });
  }
  $('confirmYesBtn').addEventListener('click', function () { closeConfirm(true); });
  $('confirmNoBtn').addEventListener('click', function () { closeConfirm(false); });
  $('confirmCloseBtn').addEventListener('click', function () { closeConfirm(false); });
  // Clicking the backdrop (outside the white box) cancels, like "إلغاء".
  $('confirmModal').addEventListener('click', function (e) {
    if (e.target === this) closeConfirm(false);
  });
  // Word modal: backdrop click and × close it (no unsaved state inside).
  $('wordModal').addEventListener('click', function (e) {
    if (e.target === this) this.hidden = true;
  });
  $('wordCloseXBtn').addEventListener('click', function () { $('wordModal').hidden = true; });
  $('editCloseBtn').addEventListener('click', function () { $('editModal').hidden = true; });

  /* ---------- file delete (soft, undoable) ---------- */
  function deleteFile(sourceFile) {
    askConfirm('حذف الملف', 'متأكد من حذف الملف؟ سيتم حذف كل أسئلة هذا الملف، ويمكنك التراجع من زر "تراجع".', 'أيوه، احذف')
      .then(function (ok) {
        if (!ok) return;
        var removed = state.questions.filter(function (q) { return q.sourceFile === sourceFile; });
        if (!removed.length) return;
        pushUndo();
        state.deletedFiles.push({
          sourceFile: sourceFile,
          source: removed[0].source || '',
          questions: removed
        });
        state.questions = state.questions.filter(function (q) { return q.sourceFile !== sourceFile; });
        if (currentFile === sourceFile) currentFile = null;
        currentIndex = 0;
        saveState(); renderAll();
        toast('تم حذف الملف (' + removed.length + ' سؤال). يمكنك التراجع.');
      });
  }

  /* ---------- navigation / approval ---------- */
  function goTo(idx) {
    var list = filteredQuestions();
    if (!list.length) return;
    currentIndex = (idx + list.length) % list.length;
    detailsOpen = false; dupOpen = false;
    $('detailsBtn').textContent = 'عرض التفاصيل وسبب الإجابة';
    $('dupBtn').textContent = 'عرض مجموعة التكرار';
    renderCard();
  }
  $('prevBtn').addEventListener('click', function () { goTo(currentIndex - 1); });
  $('nextBtn').addEventListener('click', function () { goTo(currentIndex + 1); });
  $('approveBtn').addEventListener('click', function () {
    var list = filteredQuestions();
    if (!list.length) return;
    var q = list[currentIndex];
    pushUndo();
    q.approved = !q.approved;
    saveState(); renderAll();
    toast(q.qid + (q.approved ? ' أصبحت معتمدة ✓' : ' تم إلغاء الاعتماد'));
  });
  $('detailsBtn').addEventListener('click', function () {
    detailsOpen = !detailsOpen;
    this.textContent = detailsOpen ? 'إخفاء التفاصيل' : 'عرض التفاصيل وسبب الإجابة';
    var list = filteredQuestions();
    if (list.length) renderDetails(list[currentIndex]);
  });
  $('dupBtn').addEventListener('click', function () {
    dupOpen = !dupOpen;
    this.textContent = dupOpen ? 'إخفاء مجموعة التكرار' : 'عرض مجموعة التكرار';
    var list = filteredQuestions();
    if (list.length) renderDup(list[currentIndex]);
  });
  $('undoBtn').addEventListener('click', doUndo);

  document.addEventListener('keydown', function (e) {
    var tag = (e.target && e.target.tagName) || '';
    var typing = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
    // Escape closes the topmost open modal first (confirm, then word, then edit),
    // even while typing inside a modal's input.
    if (e.key === 'Escape') {
      if (!$('confirmModal').hidden) { e.preventDefault(); closeConfirm(false); return; }
      if (!$('wordModal').hidden) { e.preventDefault(); $('wordModal').hidden = true; return; }
      if (!$('editModal').hidden) { e.preventDefault(); $('editModal').hidden = true; return; }
    }
    if ((e.ctrlKey || e.metaKey) && (e.key === 'z' || e.key === 'Z')) {
      // Never undo while a confirm dialog is awaiting an answer.
      if (!$('confirmModal').hidden) return;
      if (!typing) { e.preventDefault(); doUndo(); }
      return;
    }
    if (typing) return;
    if (!$('editModal').hidden || !$('wordModal').hidden || !$('confirmModal').hidden) return;
    if (e.key === 'ArrowLeft') { e.preventDefault(); goTo(currentIndex + 1); }   // RTL: left = next
    if (e.key === 'ArrowRight') { e.preventDefault(); goTo(currentIndex - 1); }  // RTL: right = previous
  });

  /* ---------- filters / search ---------- */
  $('filterSelect').addEventListener('change', function () { currentFilter = this.value; currentIndex = 0; renderAll(); });
  $('chapterFilter').addEventListener('change', function () { currentChapter = this.value; currentIndex = 0; renderAll(); });
  $('fileFilter').addEventListener('change', function () {
    currentFile = this.value === 'all' ? null : this.value;
    currentIndex = 0; renderAll();
  });
  $('searchInput').addEventListener('input', function () { searchTerm = this.value; currentIndex = 0; renderCard(); });
  $('clearFileFilterBtn').addEventListener('click', function () { currentFile = null; currentIndex = 0; renderAll(); });
  $('chapterCountsBtn').addEventListener('click', function () {
    var box = $('chapterCounts');
    box.hidden = !box.hidden;
    this.textContent = box.hidden ? 'عرض العدّادات حسب الشابتر' : 'إخفاء العدّادات حسب الشابتر';
    renderChapterCounts();
  });

  /* ---------- files section toggle ---------- */
  $('filesToggleBtn').addEventListener('click', function () {
    var list = $('filesList');
    list.hidden = !list.hidden;
    this.textContent = list.hidden ? 'عرض الملفات' : 'إخفاء الملفات';
    this.setAttribute('aria-expanded', String(!list.hidden));
  });

  /* ---------- edit question ---------- */
  var editingQid = null;
  function openEdit() {
    var list = filteredQuestions();
    if (!list.length) return;
    var q = list[currentIndex];
    editingQid = q.qid;
    $('editQid').textContent = q.qid;
    $('editStem').value = q.question || '';
    var grid = $('editOptions');
    grid.innerHTML = ['A','B','C','D','E','F'].map(function (L) {
      return '<label>الاختيار ' + L + ':<input type="text" data-opt="' + L + '" value="' + esc(q['option' + L] || '') + '"></label>';
    }).join('');
    $('editError').hidden = true;
    var chSel = $('editChapter');
    chSel.innerHTML = CHAPTERS.map(function (c) {
      return '<option value="' + esc(c) + '">' + esc(c) + '</option>';
    }).join('') + '<option value="">غير مصنف</option>';
    chSel.value = q.chapter || '';
    $('editSubtopic').value = q.subtopic || '';
    $('editCorrect').value = q.correctOption || 'A';
    $('editReview').value = q.reviewStatus || 'New';
    $('editKeep').value = q.keepDecision || 'Undecided';
    $('editReason').value = q.answerReason || '';
    $('editNotes').value = q.notes || '';
    $('editOwner').value = q.owner || '';
    $('editFlag').value = q.flagForClaude || '';
    $('editModal').hidden = false;
  }
  $('editBtn').addEventListener('click', openEdit);
  $('editCancelBtn').addEventListener('click', function () { $('editModal').hidden = true; });
  $('editForm').addEventListener('submit', function (e) {
    e.preventDefault();
    var q = state.questions.find(function (x) { return x.qid === editingQid; });
    if (!q) { $('editModal').hidden = true; return; }
    var opts = {};
    var filled = 0;
    document.querySelectorAll('#editOptions input[data-opt]').forEach(function (inp) {
      var v = inp.value.trim();
      opts[inp.getAttribute('data-opt')] = v;
      if (v) filled++;
    });
    if (filled < 4) {
      var err = $('editError');
      err.textContent = 'لا يمكن الحفظ: السؤال لازم يكون فيه 4 اختيارات على الأقل (عندك ' + filled + ' بس). املأ اختيار آخر قبل الحفظ.';
      err.hidden = false;
      return;
    }
    var correct = $('editCorrect').value;
    if (!opts[correct]) {
      var err2 = $('editError');
      err2.textContent = 'لا يمكن الحفظ: الإجابة الصحيحة (' + correct + ') فارغة. اختر إجابة صحيحة لها نص.';
      err2.hidden = false;
      return;
    }
    pushUndo();
    q.question = $('editStem').value.trim();
    ['A','B','C','D','E','F'].forEach(function (L) { q['option' + L] = opts[L]; });
    q.chapter = $('editChapter').value;
    q.subtopic = $('editSubtopic').value.trim();
    q.correctOption = correct;
    q.reviewStatus = $('editReview').value;
    q.keepDecision = $('editKeep').value;
    q.answerReason = $('editReason').value.trim();
    q.notes = $('editNotes').value.trim();
    q.owner = $('editOwner').value.trim();
    q.flagForClaude = $('editFlag').value.trim();
    saveState();
    $('editModal').hidden = true;
    renderAll();
    toast('تم حفظ تعديلات ' + q.qid);
  });

  /* ---------- Word files ---------- */
  function approvedQuestions() {
    return state.questions.filter(function (q) { return q.approved && !q.heldOut; });
  }
  function groupForWord(qs) {
    // Group by chapter, then subtopic. Numbering restarts at 1 in each group.
    var order = [];
    var map = {};
    qs.forEach(function (q) {
      var ch = displayChapter(q);
      var sub = (q.subtopic || '').trim();
      var key = ch + '||' + sub;
      if (!map[key]) { map[key] = { chapter: ch, subtopic: sub, questions: [] }; order.push(map[key]); }
      map[key].questions.push(q);
    });
    return order;
  }
  function wordHtml(qs, answersVersion) {
    var groups = groupForWord(qs);
    var html = '';
    groups.forEach(function (g) {
      html += '<h3>' + esc(g.chapter) + (g.subtopic ? ' — ' + esc(g.subtopic) : '') + '</h3>';
      g.questions.forEach(function (q, i) {
        html += '<div class="wp-q"><b>' + (i + 1) + '. ' + esc(q.question) + '</b>';
        optionsOf(q).forEach(function (o) {
          var isC = o.letter === q.correctOption;
          html += '<div class="wp-opt' + (answersVersion && isC ? ' correct' : '') + '">' +
            o.letter + ') ' + esc(o.text) + (answersVersion && isC ? ' ✓' : '') + '</div>';
        });
        html += '<div class="wp-source">المصدر: ' + esc(q.source || '—') + '</div></div>';
      });
    });
    return html || '<p class="empty">لا توجد أسئلة معتمدة بعد.</p>';
  }
  function openWordPreview() {
    var qs = approvedQuestions();
    $('wordPreviewMeta').textContent = 'من الأسئلة المعتمدة فقط: ' + qs.length + ' سؤال. الترقيم يبدأ من 1 في كل شابتر. في نسخة الإجابات الإجابة الصحيحة باللون الأحمر فقط.';
    renderWordPreview();
    $('wordModal').hidden = false;
  }
  function renderWordPreview() {
    var qs = approvedQuestions();
    $('tabQuestions').classList.toggle('active', previewTab === 'questions');
    $('tabAnswers').classList.toggle('active', previewTab === 'answers');
    $('wordPreview').innerHTML = wordHtml(qs, previewTab === 'answers');
  }
  $('previewWordBtn').addEventListener('click', openWordPreview);
  $('tabQuestions').addEventListener('click', function () { previewTab = 'questions'; renderWordPreview(); });
  $('tabAnswers').addEventListener('click', function () { previewTab = 'answers'; renderWordPreview(); });
  $('wordCloseBtn').addEventListener('click', function () { $('wordModal').hidden = true; });
  $('wordDownloadFromPreview').addEventListener('click', function () { downloadWordFiles(); });

  function wordPlainText(qs, answersVersion) {
    var groups = groupForWord(qs);
    var lines = [];
    groups.forEach(function (g) {
      lines.push(g.chapter + (g.subtopic ? ' — ' + g.subtopic : ''));
      lines.push('');
      g.questions.forEach(function (q, i) {
        lines.push((i + 1) + '. ' + q.question);
        optionsOf(q).forEach(function (o) {
          lines.push('   ' + o.letter + ') ' + o.text + (answersVersion && o.letter === q.correctOption ? '  [correct]' : ''));
        });
        lines.push('   المصدر: ' + (q.source || '—'));
        lines.push('');
      });
    });
    return lines.join('\n');
  }
  function downloadDocFallback(qs, answersVersion, filenameBase) {
    // Word-compatible .doc (HTML) fallback when the docx CDN/library is unavailable.
    var groups = groupForWord(qs);
    var html = '<html xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:w="urn:schemas-microsoft-com:office:word"><head><meta charset="UTF-8"><title>' + filenameBase + '</title></head><body dir="rtl">';
    groups.forEach(function (g) {
      html += '<h2>' + esc(g.chapter) + (g.subtopic ? ' — ' + esc(g.subtopic) : '') + '</h2>';
      g.questions.forEach(function (q, i) {
        html += '<p><b>' + (i + 1) + '. ' + esc(q.question) + '</b></p>';
        optionsOf(q).forEach(function (o) {
          var isC = o.letter === q.correctOption;
          var style = (answersVersion && isC) ? ' style="color:#FF0000;font-weight:bold"' : '';
          html += '<p' + style + '>' + o.letter + ') ' + esc(o.text) + '</p>';
        });
        html += '<p><small>المصدر: ' + esc(q.source || '—') + '</small></p>';
      });
    });
    html += '</body></html>';
    downloadBlob(new Blob(['\ufeff' + html], { type: 'application/msword' }), filenameBase + '.doc');
  }
  function downloadOneDocx(qs, answersVersion, filename) {
    var lib = window.docx;
    if (!lib) { downloadDocFallback(qs, answersVersion, filename.replace(/\.docx$/, '')); return 'doc'; }
    try {
      var children = [];
      groupForWord(qs).forEach(function (g) {
        children.push(new lib.Paragraph({ text: g.chapter + (g.subtopic ? ' — ' + g.subtopic : ''), heading: lib.HeadingLevel.HEADING_2 }));
        g.questions.forEach(function (q, i) {
          children.push(new lib.Paragraph({ children: [new lib.TextRun({ text: (i + 1) + '. ' + q.question, bold: true })] }));
          optionsOf(q).forEach(function (o) {
            var isC = o.letter === q.correctOption;
            children.push(new lib.Paragraph({
              children: [new lib.TextRun({
                text: o.letter + ') ' + o.text,
                bold: !!(answersVersion && isC),
                color: (answersVersion && isC) ? 'FF0000' : '000000'
              })]
            }));
          });
          children.push(new lib.Paragraph({ children: [new lib.TextRun({ text: 'المصدر: ' + (q.source || '—'), size: 20, color: '666666' })] }));
        });
      });
      var doc = new lib.Document({ sections: [{ children: children }] });
      lib.Packer.toBlob(doc).then(function (blob) { downloadBlob(blob, filename); });
      return 'docx';
    } catch (e) {
      downloadDocFallback(qs, answersVersion, filename.replace(/\.docx$/, ''));
      return 'doc';
    }
  }
  function downloadWordFiles() {
    var qs = approvedQuestions();
    if (!qs.length) {
      $('wordStatus').textContent = 'لا توجد أسئلة معتمدة بعد — اعتمد أسئلة أولاً.';
      toast('لا توجد أسئلة معتمدة بعد');
      return;
    }
    var f1 = downloadOneDocx(qs, false, 'MSK_Questions.docx');
    var f2 = downloadOneDocx(qs, true, 'MSK_Answers.docx');
    var fmt = (f1 === 'docx' && f2 === 'docx')
      ? 'تم تنزيل ملفي Word بصيغة .docx (الأسئلة والإجابات).'
      : 'مكتبة docx غير متاحة، فتم تنزيل الملفين بصيغة .doc المتوافقة مع Word بدلاً من .docx.';
    $('wordStatus').textContent = fmt + ' عدد الأسئلة: ' + qs.length + ' (معتمدة فقط).';
    toast(fmt);
  }
  $('downloadWordBtn').addEventListener('click', downloadWordFiles);

  /* ---------- add file / import ---------- */
  $('jsonFileInput').addEventListener('change', function () {
    pendingJsonFile = this.files[0] || null;
    $('importJsonBtn').disabled = !pendingJsonFile;
  });
  $('importJsonBtn').addEventListener('click', function () {
    if (!pendingJsonFile) return;
    var reader = new FileReader();
    reader.onload = function () {
      try {
        var data = JSON.parse(reader.result);
        var arr = Array.isArray(data) ? data : data.questions;
        if (!Array.isArray(arr) || !arr.length) throw new Error('empty');
        importQuestions(arr, pendingJsonFile.name);
      } catch (e) {
        toast('ملف JSON غير صالح: لازم يكون مصفوفة أسئلة أو كائن فيه questions.');
      }
    };
    reader.readAsText(pendingJsonFile);
  });
  function normalizeQuestion(raw, source, sourceFile) {
    var q = clone(raw) || {};
    q.qid = q.qid || ('Q-' + Math.random().toString(36).slice(2, 8).toUpperCase());
    q.question = q.question || '';
    ['A','B','C','D','E','F'].forEach(function (L) { if (q['option' + L] == null) q['option' + L] = ''; });
    q.chapter = q.chapter || '';
    q.subtopic = q.subtopic || '';
    q.correctOption = q.correctOption || 'A';
    q.reviewStatus = q.reviewStatus || 'New';
    q.source = source || q.source || '';
    q.sourceFile = sourceFile || q.sourceFile || '';
    q.sourceAnswer = q.sourceAnswer || '';
    q.sourceAnswerStatus = q.sourceAnswerStatus || '';
    q.answerReason = q.answerReason || '';
    q.notes = q.notes || '';
    q.topic = q.topic || '';
    q.duplicateGroup = q.duplicateGroup || '';
    q.duplicateType = q.duplicateType || '';
    q.variantNote = q.variantNote || '';
    q.keepDecision = q.keepDecision || 'Undecided';
    q.decisionNote = q.decisionNote || '';
    q.optionsNote = q.optionsNote || '';
    q.owner = q.owner || '';
    q.flagForClaude = q.flagForClaude || '';
    q.heldOut = !!q.heldOut;
    q.approved = false; // imported questions always start unapproved (manual approval only)
    q.approvedBy = '';
    return q;
  }
  function importQuestions(arr, fileName) {
    var source = $('newSourceInput').value.trim();
    if (!source) { toast('اكتب اسم المصدر الأول.'); return; }
    var existing = {};
    state.questions.forEach(function (q) { existing[q.qid] = true; });
    var imported = arr.map(function (raw) {
      var q = normalizeQuestion(raw, source, fileName);
      if (existing[q.qid]) {
        var base = q.qid, n = 2;
        while (existing[base + '-' + n]) n++;
        q.qid = base + '-' + n;
      }
      existing[q.qid] = true;
      return q;
    });
    pushUndo();
    state.questions = state.questions.concat(imported);
    saveState(); renderAll();
    $('jsonFileInput').value = ''; pendingJsonFile = null; $('importJsonBtn').disabled = true;
    toast('تم استيراد ' + imported.length + ' سؤال من ' + fileName + ' — كلها غير معتمدة.');
  }
  $('docFileInput').addEventListener('change', function () {
    var f = this.files[0];
    if (!f) return;
    var note = $('docNote');
    note.hidden = false;
    note.innerHTML = 'ملف "' + esc(f.name) + '" لا يمكن استخراجه هنا: استخراج الأسئلة من PDF/Word وحلّها وتصنيفها يحتاج سيرفر Muse (السبيس الأصلي)، والمتصفح وحده لا يستطيع ذلك. ' +
      'الحل: استخرج الأسئلة في سبيس Muse ثم صدّرها JSON واستوردها هنا، أو استخدم "تنزيل قالب JSON للاستيراد" واملأه بالأسئلة.';
    this.value = '';
  });
  $('templateBtn').addEventListener('click', function () {
    var template = [{
      qid: 'NEW-001', question: 'نص السؤال هنا',
      optionA: 'اختيار أ', optionB: 'اختيار ب', optionC: 'اختيار ج', optionD: 'اختيار د',
      optionE: '', optionF: '',
      chapter: 'Muscles', subtopic: 'Serratus & Arm Ms', correctOption: 'A',
      reviewStatus: 'New', sourceAnswer: '', sourceAnswerStatus: '',
      answerReason: '', notes: '', topic: '', duplicateGroup: '', duplicateType: '',
      variantNote: '', keepDecision: 'Undecided', heldOut: false
    }];
    downloadBlob(new Blob([JSON.stringify(template, null, 2)], { type: 'application/json' }), 'msk-import-template.json');
    toast('تم تنزيل قالب JSON للاستيراد');
  });

  /* ---------- backup / reset ---------- */
  $('exportBtn').addEventListener('click', function () {
    downloadBlob(new Blob([JSON.stringify({ exportedAt: new Date().toISOString(), questions: state.questions, deletedFiles: state.deletedFiles }, null, 2)], { type: 'application/json' }), 'msk-review-backup.json');
    toast('تم تصدير نسخة احتياطية JSON');
  });
  $('backupFileInput').addEventListener('change', function () {
    var f = this.files[0];
    if (!f) return;
    var reader = new FileReader();
    reader.onload = function () {
      try {
        var data = JSON.parse(reader.result);
        var arr = Array.isArray(data) ? data : data.questions;
        if (!Array.isArray(arr)) throw new Error('bad');
        askConfirm('استيراد نسخة احتياطية', 'سيتم استبدال كل الأسئلة الحالية بالنسخة الاحتياطية. متأكد؟', 'أيوه، استبدل')
          .then(function (ok) {
            if (!ok) return;
            pushUndo();
            state.questions = arr.map(function (raw) { return normalizeQuestion(raw, raw.source || '', raw.sourceFile || 'backup.json'); });
            // Backup import keeps the approval flags saved in the backup.
            state.questions.forEach(function (q, i) { q.approved = !!arr[i].approved; });
            state.deletedFiles = Array.isArray(data.deletedFiles) ? data.deletedFiles : [];
            currentIndex = 0; currentFile = null;
            saveState(); renderAll();
            toast('تم استيراد النسخة الاحتياطية (' + state.questions.length + ' سؤال).');
          });
      } catch (e) { toast('ملف النسخة الاحتياطية غير صالح.'); }
    };
    reader.readAsText(f);
    this.value = '';
  });
  $('resetBtn').addEventListener('click', function () {
    askConfirm('إعادة تعيين', 'سيتم حذف كل التعديلات والاعتماد والملفات المحذوفة والرجوع للـ 15 سؤال الأصليين. متأكد؟', 'أيوه، أعد التعيين')
      .then(function (ok) {
        if (!ok) return;
        pushUndo();
        state = seedState();
        currentIndex = 0; currentFile = null;
        saveState(); renderAll();
        toast('تمت إعادة التعيين للبيانات الأصلية (15 سؤال).');
      });
  });

  /* ---------- share ---------- */
  $('shareBtn').addEventListener('click', function () {
    var url = location.href;
    function done() { toast('تم نسخ رابط الموقع: ' + url); }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(url).then(done, function () { toast('رابط الموقع: ' + url); });
    } else { toast('رابط الموقع: ' + url); }
  });

  /* ---------- theme toggle ---------- */
  $('themeBtn').addEventListener('click', function () {
    var cur = document.documentElement.getAttribute('data-theme') === 'light' ? 'light' : 'dark';
    applyTheme(cur === 'dark' ? 'light' : 'dark');
  });

  /* ---------- init ---------- */
  initTheme();
  renderAll();
})();
