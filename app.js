/* MSK Review — static site.
 * Shared question bank: Firebase Realtime Database, path /bank
 * (project msk-review-52ea4, Spark free). sync.js (optional module)
 * signs in anonymously, seeds /bank once from data.js if empty, and
 * keeps every open browser in sync live. localStorage keys
 * "msk-review-v1" (questions) and "msk-review-trash-v1" (trash) are
 * the OFFLINE CACHE only: the page loads from cache instantly, then
 * the live bank replaces it when it arrives; edits made offline are
 * queued by the Firebase SDK and sent on reconnect.
 * If Firebase is unreachable (or anonymous auth is not enabled), the
 * site keeps working on the local cache only and says so in the
 * sync notice. See README.md. */
(function () {
  'use strict';

  var STORAGE_KEY = 'msk-review-v1';
  var TRASH_KEY = 'msk-review-trash-v1';
  var CHAPTERS = [
    'Bones', 'Muscles', 'Joints', 'Blood Supply',
    'Nerves & Dermatomes', 'Specials',
    'Surface anatomy & clinical & N injuries'
  ];
  var REVIEW_STATUSES = ['New', 'Verified', 'Needs Review', 'Disputed'];
  var KEEP_OPTIONS = ['Undecided', 'Keep', 'Remove'];
  var SOURCE_STATUSES = ['Missing', 'Correct', 'Wrong', 'Unverified'];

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
  /* Correct Arabic count of questions: 1 سؤال، 2 سؤالان، 3+ أسئلة. */
  function qCount(n) {
    n = Number(n) || 0;
    if (n === 1) return '1 سؤال';
    if (n === 2) return '2 سؤالان';
    return n + ' أسئلة';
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
  function displayLimb(q) { return (q.limb && q.limb.trim()) ? q.limb.trim().toUpperCase() : 'UL'; }
  function limbLabel(limb) {
    return limb === 'UL' ? 'Upper Limb (UL)' : limb === 'LL' ? 'Lower Limb (LL)' : limb;
  }
  function optionsOf(q) {
    var out = [];
    ['A','B','C','D','E','F'].forEach(function (L) {
      var v = q['option' + L];
      if (v != null && String(v).trim() !== '') out.push({ letter: L, text: v });
    });
    return out;
  }
  function isDupUndecided(q) {
    return !!q.duplicateGroup && q.keepDecision !== 'Keep' && q.keepDecision !== 'Remove';
  }
  function hasOpenIssue(q) {
    // A question is "done" only if it is approved AND has no open issue:
    // not Needs Review, not Disputed, no undecided duplicate decision,
    // and not held out. (Same definitions as the Space.)
    return !q.approved || q.reviewStatus === 'Disputed' || q.reviewStatus === 'Needs Review'
      || isDupUndecided(q) || !!q.heldOut;
  }
  function needsDecision(q) {
    // Same definition as the Space: unapproved + Disputed + Needs Review
    // + undecided duplicate-group decisions.
    return !q.approved || q.reviewStatus === 'Disputed' || q.reviewStatus === 'Needs Review'
      || isDupUndecided(q);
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
  /* Write the localStorage offline cache only (no sync push). */
  function writeCache() {
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(state)); } catch (e) { /* storage full/blocked */ }
    try { localStorage.setItem(TRASH_KEY, JSON.stringify(trash)); } catch (e) { /* storage full/blocked */ }
  }
  function saveState() {
    writeCache();
    schedulePush();
  }
  function loadTrash() {
    try {
      var raw = localStorage.getItem(TRASH_KEY);
      if (!raw) return [];
      var t = JSON.parse(raw);
      return Array.isArray(t) ? t : [];
    } catch (e) { return []; }
  }
  function saveTrash() {
    writeCache();
    schedulePush();
  }

  /* ---------- Firebase sync plumbing (sync.js is optional) ----------
   * Every local change is written to the cache immediately and pushed
   * to the shared /bank (debounced 300 ms) when the sync module is
   * ready. Remote snapshots arriving from other browsers replace the
   * local state (cache updated too) but never enter the undo stack:
   * undoing a teammate's change would overwrite their work, so a
   * remote update clears the local undo stack instead. */
  var lastPushedJson = null;
  var pushTimer = null;
  var pendingWrites = 0;
  var syncStatusReceived = false;
  var lastSyncAt = null;

  function bankSnapshot() {
    return { questions: clone(state.questions), trash: clone(trash) };
  }
  function bankJson(b) {
    return JSON.stringify({ q: b.questions || [], t: b.trash || [] });
  }
  function schedulePush() {
    if (!window.MSK_SYNC || !window.MSK_SYNC.pushBank) return;
    clearTimeout(pushTimer);
    pushTimer = setTimeout(function () {
      try {
        var bank = bankSnapshot();
        lastPushedJson = bankJson(bank);
        // pushBank itself calls markPending(true) once; do not count here
        // or the "saving…" indicator would never clear.
        window.MSK_SYNC.pushBank(bank);
      } catch (e) { /* sync unavailable */ }
    }, 300);
  }
  function seedBankForSync() {
    return {
      questions: clone(window.MSK_SEED_DATA.questions),
      trash: [],
      updatedAt: Date.now(),
      updatedBy: (window.MSK_SYNC && window.MSK_SYNC.uid) || 'seed'
    };
  }
  /* Pure seed decision, unit-testable: seed ONLY when the shared bank
   * is empty (null, or no questions array / empty array). An existing
   * bank is NEVER overwritten by the seed. */
  function decideSeed(existing) {
    if (existing && Array.isArray(existing.questions) && existing.questions.length) return { seed: false };
    return { seed: true, bank: seedBankForSync() };
  }
  function applyRemote(bank) {
    if (!bank || !Array.isArray(bank.questions)) return;
    var incoming = bankJson(bank);
    lastSyncAt = new Date();
    if (incoming === lastPushedJson) {
      // Echo of our own push: nothing new, just clear the pending flag.
      if (pendingWrites > 0) pendingWrites--;
      updateSyncLine();
      return;
    }
    lastPushedJson = incoming;
    if (pendingWrites > 0) pendingWrites--;
    // Remember where the user is (by qid) and the scroll position so a
    // remote update never yanks them to the top or resets the filter.
    var currentQid = null;
    var list = filteredQuestions();
    if (list.length && list[currentIndex]) currentQid = list[currentIndex].qid;
    var scrollY = window.scrollY || 0;
    undoStack.length = 0; // remote change: local undo snapshots are stale.
    state.questions = clone(bank.questions);
    trash = clone(Array.isArray(bank.trash) ? bank.trash : []);
    state.deletedFiles = [];
    writeCache(); // cache only — do NOT push back (would echo forever).
    var newList = filteredQuestions();
    var idx = -1;
    if (currentQid) newList.forEach(function (q, i) { if (q.qid === currentQid) idx = i; });
    currentIndex = idx >= 0 ? idx : 0;
    renderAll();
    window.scrollTo(0, scrollY);
    updateSyncLine();
  }
  var lastStatus = null;
  function renderSyncStatus() {
    var notice = $('syncNotice');
    var textEl = $('syncStatusText');
    if (!notice || !textEl || !lastStatus) return;
    var mode = lastStatus.mode || 'local-only';
    var msg = lastStatus.message || '';
    if (mode === 'online' && lastStatus.onlineCount != null) {
      msg += ' متصل الآن: ' + lastStatus.onlineCount + ' متصفح.';
    }
    if (pendingWrites > 0 && mode === 'online') msg += ' (جارٍ حفظ التغييرات…)';
    if (lastSyncAt) msg += ' آخر مزامنة: ' + lastSyncAt.toLocaleTimeString('ar-EG');
    textEl.textContent = msg;
    notice.classList.remove('sync-online', 'sync-offline', 'sync-error');
    if (mode === 'online') notice.classList.add('sync-online');
    else if (mode === 'offline') notice.classList.add('sync-offline');
    else if (mode === 'error') notice.classList.add('sync-error');
  }
  function setSyncStatus(status) {
    syncStatusReceived = true;
    // Merge: a presence-only update (onlineCount) keeps the last mode/message.
    lastStatus = {
      mode: (status && status.mode) || (lastStatus && lastStatus.mode) || 'local-only',
      message: (status && status.message) || (lastStatus && lastStatus.message) || '',
      onlineCount: (status && status.onlineCount != null) ? status.onlineCount
        : (lastStatus ? lastStatus.onlineCount : null)
    };
    // An 'online' status is proof of live contact with the shared backend:
    // the presence listener only fires when the server confirms a presence
    // change (every tab heartbeats every 15s), and .info/connected only
    // fires on a real connection. So the "آخر مزامنة" timestamp tracks the
    // last live contact — a data change OR a heartbeat — instead of looking
    // stale while the connection is alive. Offline / local-only / error
    // statuses never move it.
    if (lastStatus.mode === 'online') lastSyncAt = new Date();
    renderSyncStatus();
  }
  function updateSyncLine() { renderSyncStatus(); }
  function markPending(on) { if (on) { pendingWrites++; updateSyncLine(); } }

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
  var trash = loadTrash();
  // One-time migration: deleted files that were stored inside the old
  // state.deletedFiles array (no restore UI) move into the trash key.
  if (state.deletedFiles && state.deletedFiles.length) {
    state.deletedFiles.forEach(function (entry) {
      trash.push({
        sourceFile: entry.sourceFile,
        source: entry.source || '',
        questions: entry.questions || [],
        deletedAt: entry.deletedAt || new Date().toISOString()
      });
    });
    state.deletedFiles = [];
    saveState(); saveTrash();
  }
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
    undoStack.push(JSON.stringify({ state: state, trash: trash }));
    if (undoStack.length > 50) undoStack.shift();
  }
  function doUndo() {
    if (!undoStack.length) { toast('لا يوجد شيء للتراجع عنه'); return; }
    var snap = JSON.parse(undoStack.pop());
    state = snap.state;
    trash = snap.trash || [];
    currentIndex = 0;
    saveState(); saveTrash(); renderAll();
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
      done: qs.filter(function (q) { return !hasOpenIssue(q); }).length,
      needsDecision: qs.filter(needsDecision).length,
      needsReview: qs.filter(function (q) { return q.reviewStatus === 'Needs Review'; }).length,
      disputed: qs.filter(function (q) { return q.reviewStatus === 'Disputed'; }).length,
      dupGroups: Object.keys(dupGroups).length,
      dupRows: qs.filter(function (q) { return !!q.duplicateGroup; }).length,
      unclassified: qs.filter(isUnclassified).length,
      heldOut: qs.filter(function (q) { return !!q.heldOut; }).length
    };
  }
  /* Human-readable list of what is still open, by qid. */
  function openIssues() {
    var qs = state.questions;
    var review = qs.filter(function (q) { return q.reviewStatus === 'Needs Review'; }).map(function (q) { return q.qid; });
    var disputed = qs.filter(function (q) { return q.reviewStatus === 'Disputed'; }).map(function (q) { return q.qid; });
    var unapproved = qs.filter(function (q) { return !q.approved; }).map(function (q) { return q.qid; });
    var dupGroups = {};
    qs.forEach(function (q) { if (isDupUndecided(q)) dupGroups[q.duplicateGroup] = true; });
    var held = qs.filter(function (q) { return !!q.heldOut; }).map(function (q) { return q.qid; });
    return {
      review: review, disputed: disputed, unapproved: unapproved,
      dupGroups: Object.keys(dupGroups), heldOut: held
    };
  }

  /* ---------- rendering ---------- */
  function renderCounts() {
    var c = counts();
    var items = [
      ['المجموع', c.total], ['المعتمدة', c.approved], ['محتاجة قرار', c.needsDecision],
      ['محتاجة مراجعة', c.needsReview], ['متنازع عليها', c.disputed],
      ['مجموعات مكررة', c.dupGroups + ' (' + qCount(c.dupRows) + ')'],
      ['غير مصنف', c.unclassified], ['مستبعدة', c.heldOut]
    ];
    $('counts').innerHTML = items.map(function (it) {
      return '<div class="count"><b>' + esc(it[1]) + '</b><span>' + esc(it[0]) + '</span></div>';
    }).join('');
    // Progress = share of questions with NO open issue (approved AND not
    // Needs Review/Disputed AND no undecided duplicate decision AND not
    // held out). It can never be 100% while open issues exist.
    var pct = c.total ? Math.round(100 * c.done / c.total) : 0;
    $('progressBar').style.width = pct + '%';
    $('progressText').textContent = 'مكتمل بدون مشاكل مفتوحة: ' + c.done + ' من ' + c.total + ' (' + pct + '٪)' +
      ' • المعتمدة: ' + c.approved + ' من ' + c.total;
    renderOpenIssues();
  }
  function renderOpenIssues() {
    var box = $('openIssues');
    if (!box) return;
    var o = openIssues();
    var parts = [];
    if (o.review.length) parts.push(o.review.join(' و ') + ' محتاجين مراجعة');
    if (o.disputed.length) parts.push(o.disputed.join(' و ') + ' متنازع عليها');
    if (o.dupGroups.length) parts.push('مجموعة ' + o.dupGroups.join(' و ') + ' لسه متقررش Keep/Remove');
    if (o.unapproved.length) parts.push(o.unapproved.join(' و ') + ' مش معتمدة');
    if (o.heldOut.length) parts.push(o.heldOut.join(' و ') + ' مستبعدة');
    if (!parts.length) {
      box.innerHTML = '<p class="open-issues done">✓ لا توجد مشاكل مفتوحة — كل الأسئلة مكتملة.</p>';
      return;
    }
    box.innerHTML = '<p class="open-issues"><b>متبقي:</b> ' + esc(parts.join('، ') + '.') + '</p>';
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
    // Only chapters that actually have questions — never show empty ones.
    var chapters = [];
    state.questions.forEach(function (q) {
      if (q.chapter && chapters.indexOf(q.chapter) === -1) chapters.push(q.chapter);
    });
    var hasUnclassified = state.questions.some(isUnclassified);
    var html = '<option value="all">كل الشباتر</option>';
    chapters.forEach(function (c) { html += '<option value="' + esc(c) + '">' + esc(c) + '</option>'; });
    if (hasUnclassified) html += '<option value="__unclassified">غير مصنف</option>';
    chSel.innerHTML = html;
    chSel.value = chapters.indexOf(cur) !== -1 || cur === 'all' || (cur === '__unclassified' && hasUnclassified) ? cur : 'all';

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
    var srcStatus = (q.sourceAnswerStatus && q.sourceAnswerStatus.trim()) ? esc(q.sourceAnswerStatus) : 'Missing';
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
        ' — قرار الاحتفاظ: <b>' + esc(q.keepDecision || 'Undecided') + '</b>' +
        (q.keepDecision === 'Remove' ? ' <span class="badge badge-red">مستبعد من الوورد</span>' : '') + '</p>' : '');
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
      ['إجابة المصدر', q.sourceAnswer || '—'],
      ['حالة إجابة المصدر', q.sourceAnswerStatus || 'Missing'],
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
      '<p class="muted">قرار Remove يستبعد السؤال من ملفات الوورد حتى لو معتمد — وبيظهر في المعاينة كسؤال مستبعد.</p>' +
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
          '<button type="button" class="secondary" data-drop="' + esc(m.qid) + '">استبعاد (Remove)</button> ' +
          '<button type="button" class="secondary" data-undecided="' + esc(m.qid) + '">إلغاء القرار (Undecided)</button></div>';
      }).join('') + '</div>';
    panel.querySelectorAll('[data-keep]').forEach(function (b) {
      b.addEventListener('click', function () { setKeepDecision(b.getAttribute('data-keep'), 'Keep'); });
    });
    panel.querySelectorAll('[data-drop]').forEach(function (b) {
      b.addEventListener('click', function () { setKeepDecision(b.getAttribute('data-drop'), 'Remove'); });
    });
    panel.querySelectorAll('[data-undecided]').forEach(function (b) {
      b.addEventListener('click', function () { setKeepDecision(b.getAttribute('data-undecided'), 'Undecided'); });
    });
  }

  function setKeepDecision(qid, val) {
    var q = state.questions.find(function (x) { return x.qid === qid; });
    if (!q) return;
    pushUndo();
    q.keepDecision = val;
    saveState(); renderAll();
    toast(qid + ': قرار الاحتفاظ = ' + val + (val === 'Remove' ? ' — هيستبعد من ملفات الوورد' : ''));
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
        '<p class="file-source">المصدر: ' + esc(f.source || '—') + ' • ' + qCount(f.count) + ' • ' + f.approved + ' معتمدة</p>' +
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

  function renderTrash() {
    var list = $('trashList');
    var toggle = $('trashToggleBtn');
    if (!list) return;
    if (!trash.length) {
      list.innerHTML = '<p class="empty">سلة المحذوفات فاضية.</p>';
      if (toggle) toggle.textContent = 'عرض سلة المحذوفات (فاضية)';
      return;
    }
    if (toggle) toggle.textContent = 'عرض سلة المحذوفات (' + trash.length + ' ملف)';
    list.innerHTML = trash.map(function (entry, idx) {
      var approved = entry.questions.filter(function (q) { return q.approved; }).length;
      var when = entry.deletedAt ? new Date(entry.deletedAt).toLocaleString('ar-EG') : '';
      return '<div class="file-row trash-row">' +
        '<div class="file-row-top">' +
          '<span class="file-name">' + esc(entry.sourceFile) + '</span>' +
          '<button type="button" data-restore="' + idx + '">↩ استرجاع</button>' +
        '</div>' +
        '<p class="file-source">المصدر: ' + esc(entry.source || '—') + ' • ' + qCount(entry.questions.length) +
          ' • ' + approved + ' معتمدة • حُذف في: ' + esc(when) + '</p>' +
      '</div>';
    }).join('');
    list.querySelectorAll('[data-restore]').forEach(function (b) {
      b.addEventListener('click', function () { restoreFile(Number(b.getAttribute('data-restore'))); });
    });
  }

  function renderFileBanner() {
    var banner = $('fileBanner');
    if (!currentFile) { banner.hidden = true; return; }
    banner.hidden = false;
    $('fileBannerText').textContent = 'تعرض أسئلة الملف: ' + currentFile;
  }

  function renderAll() {
    renderCounts(); renderChapterCounts(); renderFilterOptions(); renderCard(); renderFiles(); renderTrash(); renderFileBanner();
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

  /* ---------- file delete (to trash, restorable after reload) ---------- */
  function deleteFile(sourceFile) {
    askConfirm('حذف الملف', 'متأكد من حذف الملف؟ سيتم نقل كل أسئلة هذا الملف لسلة المحذوفات، ويمكنك استرجاعه من هناك في أي وقت، أو التراجع من زر "تراجع".', 'أيوه، احذف')
      .then(function (ok) {
        if (!ok) return;
        var removed = state.questions.filter(function (q) { return q.sourceFile === sourceFile; });
        if (!removed.length) return;
        pushUndo();
        trash.push({
          sourceFile: sourceFile,
          source: removed[0].source || '',
          questions: removed,
          deletedAt: new Date().toISOString()
        });
        state.questions = state.questions.filter(function (q) { return q.sourceFile !== sourceFile; });
        if (currentFile === sourceFile) currentFile = null;
        currentIndex = 0;
        saveState(); saveTrash(); renderAll();
        toast('تم حذف الملف (' + qCount(removed.length) + ') — موجود في سلة المحذوفات ويمكن استرجاعه.');
      });
  }
  function restoreFile(idx) {
    var entry = trash[idx];
    if (!entry) return;
    pushUndo();
    state.questions = state.questions.concat(clone(entry.questions));
    trash.splice(idx, 1);
    currentIndex = 0;
    saveState(); saveTrash(); renderAll();
    toast('تم استرجاع الملف ' + entry.sourceFile + ' (' + qCount(entry.questions.length) + ') بأسئلته واعتماده.');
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
  var trashToggle = $('trashToggleBtn');
  if (trashToggle) trashToggle.addEventListener('click', function () {
    var list = $('trashList');
    list.hidden = !list.hidden;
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
    var saSel = $('editSourceAnswer');
    saSel.innerHTML = '<option value="">(فارغة — لا توجد إجابة في المصدر)</option>' +
      ['A','B','C','D','E','F'].map(function (L) { return '<option value="' + L + '">' + L + '</option>'; }).join('');
    saSel.value = q.sourceAnswer || '';
    var ssSel = $('editSourceStatus');
    ssSel.innerHTML = SOURCE_STATUSES.map(function (s) {
      return '<option value="' + s + '">' + s + '</option>';
    }).join('');
    ssSel.value = q.sourceAnswerStatus || 'Missing';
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
    q.sourceAnswer = $('editSourceAnswer').value;
    q.sourceAnswerStatus = $('editSourceStatus').value;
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

  /* ---------- Word files (limb-aware) ---------- */
  // Included in Word: approved AND not held out AND keepDecision is NOT "Remove".
  function wordQuestions() {
    return state.questions.filter(function (q) {
      return q.approved && !q.heldOut && q.keepDecision !== 'Remove';
    });
  }
  // Approved questions excluded ONLY because their keep decision is Remove.
  function excludedRemoved() {
    return state.questions.filter(function (q) {
      return q.approved && !q.heldOut && q.keepDecision === 'Remove';
    });
  }
  function limbsIn(qs) {
    var order = ['UL', 'LL'];
    var seen = [];
    qs.forEach(function (q) {
      var l = displayLimb(q);
      if (seen.indexOf(l) === -1) seen.push(l);
    });
    seen.sort(function (a, b) {
      var ia = order.indexOf(a), ib = order.indexOf(b);
      return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
    });
    return seen;
  }
  function wordFileName(limb, answersVersion) {
    return 'MSK_' + limb + '_' + (answersVersion ? 'Answers' : 'Questions') + '.docx';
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
  function wordHtmlForLimb(limb, qs, answersVersion) {
    var groups = groupForWord(qs);
    var html = '<h3>' + esc(limbLabel(limb)) + ' — ' + esc(wordFileName(limb, answersVersion)) + '</h3>';
    groups.forEach(function (g) {
      html += '<h4>' + esc(g.chapter) + (g.subtopic ? ' — ' + esc(g.subtopic) : '') + '</h4>';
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
    return html;
  }
  function wordHtml(qs, answersVersion) {
    var limbs = limbsIn(qs);
    if (!limbs.length) return '<p class="empty">لا توجد أسئلة معتمدة بعد.</p>';
    var html = '';
    var excluded = excludedRemoved();
    if (excluded.length) {
      html += '<p class="excluded-note">⚠ تم استبعاد ' + qCount(excluded.length) + ' معتمدة من ملفات الوورد لأن قرار الاحتفاظ لها Remove: ' +
        esc(excluded.map(function (q) { return q.qid; }).join('، ')) + '.</p>';
    }
    limbs.forEach(function (limb) {
      var lqs = qs.filter(function (q) { return displayLimb(q) === limb; });
      html += wordHtmlForLimb(limb, lqs, answersVersion);
    });
    return html;
  }
  function openWordPreview() {
    var qs = wordQuestions();
    var limbs = limbsIn(qs);
    var files = limbs.map(function (l) { return wordFileName(l, false) + ' + ' + wordFileName(l, true); }).join('، ');
    $('wordPreviewMeta').textContent = 'من الأسئلة المعتمدة فقط (ويُستبعد منها أي سؤال قراره Remove): ' + qCount(qs.length) +
      '. الملفات: ' + (files || 'لا توجد ملفات بعد') + '. الترقيم يبدأ من 1 في كل شابتر. في نسخة الإجابات الإجابة الصحيحة باللون الأحمر فقط.';
    renderWordPreview();
    $('wordModal').hidden = false;
  }
  function renderWordPreview() {
    var qs = wordQuestions();
    $('tabQuestions').classList.toggle('active', previewTab === 'questions');
    $('tabAnswers').classList.toggle('active', previewTab === 'answers');
    $('wordPreview').innerHTML = wordHtml(qs, previewTab === 'answers');
  }
  $('previewWordBtn').addEventListener('click', openWordPreview);
  $('tabQuestions').addEventListener('click', function () { previewTab = 'questions'; renderWordPreview(); });
  $('tabAnswers').addEventListener('click', function () { previewTab = 'answers'; renderWordPreview(); });
  $('wordCloseBtn').addEventListener('click', function () { $('wordModal').hidden = true; });
  $('wordDownloadFromPreview').addEventListener('click', function () { downloadWordFiles(); });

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
    var qs = wordQuestions();
    if (!qs.length) {
      $('wordStatus').textContent = 'لا توجد أسئلة معتمدة بعد — اعتمد أسئلة أولاً.';
      toast('لا توجد أسئلة معتمدة بعد');
      return;
    }
    var limbs = limbsIn(qs);
    var formats = [];
    var names = [];
    limbs.forEach(function (limb) {
      var lqs = qs.filter(function (q) { return displayLimb(q) === limb; });
      formats.push(downloadOneDocx(lqs, false, wordFileName(limb, false)));
      formats.push(downloadOneDocx(lqs, true, wordFileName(limb, true)));
      names.push(wordFileName(limb, false), wordFileName(limb, true));
    });
    var allDocx = formats.every(function (f) { return f === 'docx'; });
    var fmt = allDocx
      ? 'تم تنزيل ملفات Word بصيغة .docx: ' + names.join('، ') + '.'
      : 'مكتبة docx غير متاحة، فتم تنزيل الملفات بصيغة .doc المتوافقة مع Word بدلاً من .docx.';
    var excl = excludedRemoved();
    if (excl.length) fmt += ' تم استبعاد ' + qCount(excl.length) + ' لأن قرارها Remove (' + excl.map(function (q) { return q.qid; }).join('، ') + ').';
    $('wordStatus').textContent = fmt + ' عدد الأسئلة: ' + qCount(qs.length) + ' (معتمدة فقط، بدون المستبعدة).';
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
    q.sourceAnswerStatus = q.sourceAnswerStatus || 'Missing';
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
    q.limb = (q.limb && q.limb.trim()) ? q.limb.trim().toUpperCase() : 'UL';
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
    toast('تم استيراد ' + qCount(imported.length) + ' من ' + fileName + ' — كلها غير معتمدة.');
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
      reviewStatus: 'New', sourceAnswer: '', sourceAnswerStatus: 'Missing',
      answerReason: '', notes: '', topic: '', duplicateGroup: '', duplicateType: '',
      variantNote: '', keepDecision: 'Undecided', heldOut: false, limb: 'UL'
    }];
    downloadBlob(new Blob([JSON.stringify(template, null, 2)], { type: 'application/json' }), 'msk-import-template.json');
    toast('تم تنزيل قالب JSON للاستيراد');
  });

  /* ---------- backup / reset ---------- */
  $('exportBtn').addEventListener('click', function () {
    downloadBlob(new Blob([JSON.stringify({ exportedAt: new Date().toISOString(), questions: state.questions, trash: trash }, null, 2)], { type: 'application/json' }), 'msk-review-backup.json');
    toast('تم تصدير نسخة احتياطية JSON (تشمل سلة المحذوفات)');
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
        askConfirm('استيراد نسخة احتياطية', 'سيتم استبدال كل الأسئلة الحالية (وسلة المحذوفات) بالنسخة الاحتياطية. متأكد؟', 'أيوه، استبدل')
          .then(function (ok) {
            if (!ok) return;
            pushUndo();
            state.questions = arr.map(function (raw) { return normalizeQuestion(raw, raw.source || '', raw.sourceFile || 'backup.json'); });
            // Backup import keeps the approval flags saved in the backup.
            state.questions.forEach(function (q, i) { q.approved = !!arr[i].approved; });
            trash = Array.isArray(data.trash) ? data.trash : (Array.isArray(data.deletedFiles) ? data.deletedFiles : []);
            currentIndex = 0; currentFile = null;
            saveState(); saveTrash(); renderAll();
            toast('تم استيراد النسخة الاحتياطية (' + qCount(state.questions.length) + ').');
          });
      } catch (e) { toast('ملف النسخة الاحتياطية غير صالح.'); }
    };
    reader.readAsText(f);
    this.value = '';
  });
  $('resetBtn').addEventListener('click', function () {
    askConfirm('إعادة تعيين', 'سيتم حذف كل التعديلات والاعتماد والملفات المحذوفة (بما فيها سلة المحذوفات) والرجوع للـ 15 سؤال الأصليين. متأكد؟', 'أيوه، أعد التعيين')
      .then(function (ok) {
        if (!ok) return;
        pushUndo();
        state = seedState();
        trash = [];
        currentIndex = 0; currentFile = null;
        saveState(); saveTrash(); renderAll();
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

  /* API used by the optional sync.js module (Firebase). If the module
   * never reports a sync status (CDN blocked, no network, module
   * failed to load), show the honest local-only banner after a short
   * wait instead of leaving the "connecting…" text forever. The
   * timeout is overridable for tests via window.MSK_SYNC_TIMEOUT_MS. */
  window.MSK_APP = {
    getBank: function () {
      var b = bankSnapshot();
      b.updatedAt = Date.now();
      b.updatedBy = (window.MSK_SYNC && window.MSK_SYNC.uid) || 'local';
      return b;
    },
    getSeedBank: seedBankForSync,
    decideSeed: decideSeed,
    applyRemote: applyRemote,
    setSyncStatus: setSyncStatus,
    markPending: markPending
  };
  setTimeout(function () {
    if (!syncStatusReceived) {
      setSyncStatus({ mode: 'local-only', message: 'المزامنة غير متاحة حاليًا — تعمل محليًا فقط (التغييرات محفوظة في هذا المتصفح ولن تظهر في المتصفحات الأخرى).' });
    }
  }, (typeof window.MSK_SYNC_TIMEOUT_MS === 'number' ? window.MSK_SYNC_TIMEOUT_MS : 4000));
})();
