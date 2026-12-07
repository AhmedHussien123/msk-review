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
  var SNAP_KEY = 'msk-review-autosnap-v1'; // automatic local backup snapshots (last 5)
  var SNAP_MAX = 5;
  var SNAP_MIN_INTERVAL_MS = 60000; // at most one automatic snapshot per minute
  /* Dr Omar's 15 UL chapters, in his teaching order. Stored data still
   * carries the old 7-chapter values (and subtopics); displayChapter()
   * below maps those to this list, so nothing stored needs migrating. */
  var CHAPTERS = [
    'Bones', 'Pectoral Ms', 'Back Ms', 'Scapular Ms', 'Serratus & Arm Ms',
    'Flexors of FA', 'Extensors of FA', 'Hand Ms', 'Joints', 'Arteries',
    'Veins', 'Lymphatics', 'Nerves & Dermatomes', 'Specials',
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
  /* Effective chapter in Dr Omar's 15: the subtopic wins when it names
   * one of the 15 (it already does for most questions), else the stored
   * chapter when it names one of the 15, else unclassified. Stored data
   * is never rewritten by this — the mapping is derived at render time.
   * (Verified against the live bank: only 1 of 85 questions has neither
   * — MSK-IBW1-070, stored 'Muscles' with no subtopic.) */
  function displayChapter(q) {
    var sub = q.subtopic && q.subtopic.trim();
    if (sub && CHAPTERS.indexOf(sub) !== -1) return sub;
    var ch = q.chapter && q.chapter.trim();
    if (ch && CHAPTERS.indexOf(ch) !== -1) return ch;
    return 'غير مصنف';
  }
  function isUnclassified(q) { return displayChapter(q) === 'غير مصنف'; }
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
  /* Option letters are stored as capitals (A..F, matching correctOption)
   * but always DISPLAYED lowercase with a closing parenthesis: a) b) c) d).
   * Use optLabel() at every render site (card, dup panel, Word preview,
   * .doc fallback, .docx export) so the format can never drift. */
  function optLabel(letter) { return String(letter).toLowerCase() + ')'; }
  function isDupUndecided(q) {
    return isActiveDup(q) && q.keepDecision !== 'Keep' && q.keepDecision !== 'Remove';
  }
  /* Duplicate types — exactly 3, chosen per group (no 'same answer' type).
   * The seed stores English labels ("Same fact, different angle",
   * "Same-fact"); they normalize to the 'angle' key, so DG-BICEPS-ORIGIN
   * defaults to "نفس الفكرة بزاوية مختلفة". */
  var DUP_TYPES = { stem: 'نفس نص السؤال', options: 'نفس الاختيارات', angle: 'نفس الفكرة بزاوية مختلفة' };
  function dupTypeKey(v) {
    v = v || '';
    if (v === DUP_TYPES.stem || v === 'stem' || /نص السؤال/.test(v)) return 'stem';
    if (v === DUP_TYPES.options || v === 'options' || /الاختيارات/.test(v)) return 'options';
    return 'angle'; // covers 'Same fact, different angle', 'Same-fact', '', unknown
  }
  function dupTypeLabel(q) { return DUP_TYPES[dupTypeKey(q.duplicateType)]; }
  /* A question belongs to a live duplicate group only while the group is
   * not dissolved ("دول مش تكرار" sets q.dupDissolved on every member). */
  function isActiveDup(q) { return !!q.duplicateGroup && !q.dupDissolved; }
  /* Groups of questions sharing a duplicateGroup id. includeDissolved
   * keeps dissolved groups in the list (the report needs them); the
   * default (false) is only groups that still exist as groups. */
  function groupByDup(includeDissolved, qs) {
    var map = {}, order = [];
    (qs || moduleQuestions()).forEach(function (q) {
      if (!q.duplicateGroup) return;
      if (!includeDissolved && q.dupDissolved) return;
      if (!map[q.duplicateGroup]) { map[q.duplicateGroup] = { gid: q.duplicateGroup, members: [], dissolved: false }; order.push(map[q.duplicateGroup]); }
      map[q.duplicateGroup].members.push(q);
      if (q.dupDissolved) map[q.duplicateGroup].dissolved = true;
    });
    return order;
  }
  /* A group still needs a decision while any member is undecided. */
  function dupGroupNeedsDecision(g) {
    return g.members.some(function (m) { return isDupUndecided(m); });
  }
  /* Report rows for duplicate decisions — DERIVED, not stored. A group
   * counts as decided only when exactly one member is Keep and every
   * other member is Remove (partial states from the review panel are
   * not decisions yet); a dissolved group always counts. */
  function dupDecisionRows() {
    var rows = [];
    groupByDup(true).forEach(function (g) {
      var type = dupTypeLabel(g.members[0]);
      var qids = g.members.map(function (m) { return m.qid; });
      var by = '';
      g.members.forEach(function (m) { if (!by && m.dupDecidedBy) by = m.dupDecidedBy; });
      if (g.dissolved) {
        rows.push({ gid: g.gid, questions: qids, decision: 'دول مش تكرار — اتفكّت المجموعة، والسؤالان بقوا مستقلين', type: type, by: by });
        return;
      }
      var kept = g.members.filter(function (m) { return m.keepDecision === 'Keep'; });
      var removed = g.members.filter(function (m) { return m.keepDecision === 'Remove'; });
      if (g.members.length >= 2 && kept.length === 1 && removed.length === g.members.length - 1) {
        rows.push({ gid: g.gid, questions: qids, decision: 'Keep ' + kept[0].qid + ' · Remove ' + removed.map(function (m) { return m.qid; }).join('، ') + ' (يُستبعد)', type: type, by: by });
      }
    });
    return rows;
  }
  /* Pending Keep selection per group (gid → qid): session-only, not a
   * decision until the reviewer confirms it. */
  var pendingDupKeep = {};
  var dupHighlightGid = null;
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
  /* Open issues OTHER than "not approved" — these are what block
   * approval: a question with any of them cannot be approved until
   * the issue is resolved (change the review status, decide the
   * duplicate, or un-hold it). */
  function approvalBlockers(q) {
    var out = [];
    if (q.reviewStatus === 'Needs Review') out.push('محتاجة مراجعة');
    if (q.reviewStatus === 'Disputed') out.push('متنازع عليها');
    if (isDupUndecided(q)) out.push('قرار التكرار لسه متقررش (' + (q.duplicateGroup || '') + ')');
    if (q.heldOut) out.push('مستبعدة');
    return out;
  }
  /* Answer-source backing (fix 2026-12-04): a question is only
   * source-backed when its source answer is RECORDED — status
   * 'Correct' or 'Unverified' AND a non-empty sourceAnswer. 'Wrong'
   * is recorded but wrong, so it never backs an export; 'Missing'
   * (or an empty answer) is no source at all. All 85 seed questions
   * are 'Missing', so nothing is source-backed until a reviewer
   * records a source answer. */
  function hasAnswerSource(q) {
    var st = (q.sourceAnswerStatus || 'Missing').trim();
    return (st === 'Correct' || st === 'Unverified') && !!(q.sourceAnswer && q.sourceAnswer.trim());
  }
  function hasSourceAndChapter(q) {
    return !!(q.source && q.source.trim()) && displayChapter(q) !== 'غير مصنف';
  }
  /* "جاهز شكلاً" = the OLD ready definition: approved AND no open
   * issue. It says nothing about the answer source — a question can
   * be form-ready while its source answer is still 'Missing'. */
  function isFormReady(q) { return q.approved && !hasOpenIssue(q); }
  /* "جاهز للتصدير" = form-ready AND source-backed (recorded answer
   * source + question source + a classified chapter). Approval is
   * kept separate: approving a question never makes it ready, and
   * losing source backing never un-approves it. This is the ONE
   * number the dashboard leads with and the ONLY set Word export
   * draws from. */
  function isReady(q) { return isFormReady(q) && hasAnswerSource(q) && hasSourceAndChapter(q); }
  /* Partition of needsDecision() into disjoint buckets — DERIVED from
   * counts(), never computed by a second independent loop. counts()
   * builds the breakdown in the same single pass as every other count,
   * so the dashboard breakdown and the Review filter can never drift
   * apart again (fix 2026-12-04: the old partition counted unapproved
   * first, so a question that was BOTH unapproved AND Needs Review was
   * bucketed under "unapproved" and the dashboard showed 7 needs-review
   * while the Review filter showed 8). */
  function needsDecisionBreakdown() {
    return counts().breakdown;
  }
  /* Approved + form-ready but NOT source-backed: the group that used
   * to be exported as "ready". Never exported as source-backed. */
  function readyMissingSourceQuestions() {
    return moduleQuestions().filter(function (q) {
      return isFormReady(q) && !isReady(q) && q.keepDecision !== 'Remove';
    });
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
    takeAutoSnapshot('حفظ تلقائي');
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

  /* ---------- reviewer identity + activity log (piece 3) ----------
   * PIN login (name + personal 4-digit PIN), per-reviewer profile, admin
   * PIN resets, forgot-PIN requests, and the reviewers log — all
   * Firebase-backed (sibling RTDB nodes /reviewers, /activity,
   * /pinResetRequests; NEVER inside /bank, which pushBank whole-replaces).
   * The localStorage mirror below is the PRIMARY store in app.js (same
   * pattern as the bank): the feature works local-only and in jsdom
   * tests; Firebase is the shared mirror when window.MSK_SYNC exposes
   * the identity APIs (see sync.js). PINs are stored as SHA-256 hashes
   * (crypto.subtle when available; a documented non-crypto fallback in
   * jsdom / non-secure contexts only). Never plaintext. Known caveat:
   * a 4-digit hash under the current read-all rules is brute-forceable
   * — a lightweight deterrent for a 4-person team, not real security. */
  var TEAM = ['عبد الرحمن', 'أحمد', 'ملك', 'سلمى'];
  var PICKER_TEAM = ['عبد الرحمن', 'أحمد'];
  var ADMIN_NAME = TEAM[0];

  /* ---------- team roles + invite-by-link (brainstorm phase 4) ----------
   * Roles (decided in the brainstorm): Admin (Abdullrhman — everything,
   * manages team/roles/PIN resets, enables/disables agents), Approver
   * (Dr Omar — final approval, decides disputed/مرور cases), Reviewer
   * (team — review, edit, comment, propose approve/delete with a reason),
   * Uploader (upload PDFs, add questions via the form, no approve),
   * Viewer (view the bank + progress only). A role is enforced in the
   * UI (buttons disabled) AND in the action (guard + toast), so a
   * keyboard shortcut cannot bypass it. Roles live in reviewersLocal
   * (per name) and sync via the Firebase /roles sibling node; the
   * admin's role table in the profile is the place to change them.
   * Invite-by-link: the admin creates a one-time 6-char code with a
   * role; the link is site-url/#invite=CODE. Whoever opens it fills
   * name + PIN in the profile invite form and joins with that role —
   * no Firebase Console needed. */
  var ROLES = {
    admin: { label: 'أدمن', can: ['approve', 'edit', 'delete', 'upload', 'invite', 'agents', 'roles'] },
    approver: { label: 'معتمِد', can: ['approve', 'edit', 'comment'] },
    reviewer: { label: 'مراجع', can: ['approve', 'edit', 'delete', 'comment', 'upload'] },
    uploader: { label: 'رافع', can: ['upload', 'comment'] },
    viewer: { label: 'مشاهِد', can: ['comment'] }
  };
  var ROLE_DEFAULTS = { 'عبد الرحمن': 'admin', 'د. عمر': 'approver', 'أحمد': 'reviewer', 'ملك': 'reviewer', 'سلمى': 'reviewer' };
  var TEAM_ALL = ['عبد الرحمن', 'أحمد', 'ملك', 'سلمى', 'د. عمر'];
  function roleOf(name) {
    var r = reviewersLocal[name];
    if (r && r.role && ROLES[r.role]) return r.role;
    return ROLE_DEFAULTS[name] || 'reviewer';
  }
  function currentRole() { return reviewer ? roleOf(reviewer) : 'reviewer'; }
  function canDo(action) { return ROLES[currentRole()].can.indexOf(action) !== -1; }
  /* ---------- admin gating for the Agents view (Phase 1) ----------
   * The Agents screen is admin-only: the nav button and the dashboard
   * shortcut are hidden for everyone else, and showView('agents')
   * redirects non-admins to the dashboard. This is presentation only
   * — the real protection of the run log is the Firebase rules on
   * /agent-runs (admin UID). The PIN admin is عبد الرحمن (ADMIN_NAME);
   * canDo('agents') is true only for the admin role. */
  function isAdminUser() { return reviewer === ADMIN_NAME && canDo('agents'); }
  function applyAgentGating() {
    var show = canDo('agents');
    document.querySelectorAll('[data-view="agents"]').forEach(function (b) { b.hidden = !show; });
    document.querySelectorAll('[data-goto="agents"]').forEach(function (b) { b.hidden = !show; });
    if (!show && currentView === 'agents') showView('dashboard');
  }
  function pushRoleRemote(name, role) {
    var s = window.MSK_SYNC;
    if (s && typeof s.pushRole === 'function') { try { s.pushRole(name, role); } catch (e) {} }
  }
  function mergeRoles(entries) {
    if (!Array.isArray(entries)) return;
    var changed = false;
    entries.forEach(function (e) {
      if (!e || !e.name || !ROLES[e.role]) return;
      reviewersLocal[e.name] = reviewersLocal[e.name] || {};
      if (reviewersLocal[e.name].role !== e.role) { reviewersLocal[e.name].role = e.role; changed = true; }
    });
    if (changed) { saveReviewersLocal(); renderProfile(); }
  }
  function setRole(name, role) {
    if (!ROLES[role]) return;
    reviewersLocal[name] = reviewersLocal[name] || {};
    reviewersLocal[name].role = role;
    saveReviewersLocal();
    pushRoleRemote(name, role);
    logActivity('غيّر دور', name + ' → ' + ROLES[role].label);
    renderProfile();
  }
  var INVITES_KEY = 'msk-review-invites-v1';
  var invites = {};
  var pendingInviteCode = '';
  function loadInvites() {
    try { var raw = localStorage.getItem(INVITES_KEY); var o = raw ? JSON.parse(raw) : {}; invites = (o && typeof o === 'object') ? o : {}; }
    catch (e) { invites = {}; }
  }
  function saveInvites() {
    try { localStorage.setItem(INVITES_KEY, JSON.stringify(invites)); } catch (e) { /* storage full/blocked */ }
  }
  function pushInviteRemote(entry) {
    var s = window.MSK_SYNC;
    if (s && typeof s.pushInvite === 'function') { try { s.pushInvite(entry); } catch (e) {} }
  }
  function mergeInvites(entries) {
    if (!Array.isArray(entries)) return;
    var changed = false;
    entries.forEach(function (e) {
      if (!e || !e.code || !ROLES[e.role]) return;
      if (!invites[e.code]) { invites[e.code] = { role: e.role, by: e.by || '', at: e.at || 0, usedBy: e.usedBy || '' }; changed = true; }
      else if (e.usedBy && !invites[e.code].usedBy) { invites[e.code].usedBy = e.usedBy; changed = true; }
    });
    if (changed) saveInvites();
  }
  function createInvite(role) {
    if (!ROLES[role]) role = 'reviewer';
    var chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789', code = '';
    do { code = ''; for (var i = 0; i < 6; i++) code += chars.charAt(Math.floor(Math.random() * chars.length)); } while (invites[code]);
    invites[code] = { role: role, by: reviewer || 'الأدمن', at: Date.now(), usedBy: '' };
    saveInvites();
    pushInviteRemote({ code: code, role: role, by: invites[code].by, at: invites[code].at, usedBy: '' });
    logActivity('أنشأ دعوة انضمام', 'دور: ' + ROLES[role].label + ' — كود ' + code);
    return code;
  }
  function inviteLink(code) { return 'https://ahmedhussien123.github.io/msk-review/#invite=' + code; }
  function joinWithInvite(code, name, pin) {
    var inv = invites[(code || '').toUpperCase()];
    if (!inv) return Promise.resolve({ ok: false, error: 'الكود ده مش موجود — تأكد من الرابط.' });
    if (inv.usedBy) return Promise.resolve({ ok: false, error: 'الكود ده اتستخدم قبل كده — اطلب دعوة جديدة من الأدمن.' });
    if (!name || !pin || pin.length !== 4) return Promise.resolve({ ok: false, error: 'اكتب اسم و PIN من 4 أرقام.' });
    return hashPin(pin).then(function (hash) {
      return getReviewerHash(name).then(function (stored) {
        if (stored && stored !== hash) return { ok: false, error: 'الاسم ده ليه PIN تاني.' };
        if (!stored) setReviewerHash(name, hash);
        reviewersLocal[name] = reviewersLocal[name] || {};
        reviewersLocal[name].pinHash = hash;
        reviewersLocal[name].role = inv.role;
        saveReviewersLocal();
        inv.usedBy = name;
        saveInvites();
        pushInviteRemote({ code: (code || '').toUpperCase(), role: inv.role, by: inv.by, at: inv.at, usedBy: name });
        reviewer = name;
        try { localStorage.setItem(REVIEWER_KEY, name); } catch (e) {}
        writeSession(name, hash);
        renderMe(); renderProfile();
        logActivity('انضم بدعوة', name + ' — ' + ROLES[inv.role].label);
        return { ok: true, role: inv.role };
      });
    });
  }
  function rolesCardHtml() {
    var allMembers = TEAM_ALL.slice();
    Object.keys(reviewersLocal).forEach(function (nm) { if (allMembers.indexOf(nm) === -1) allMembers.push(nm); });
    var isAdmin = reviewer === ADMIN_NAME;
    return '<div class="card" style="margin-top:14px"><h3>الفريق والأدوار</h3>' +
      '<p class="hint">الأدمن يدير كل حاجة، المعتمِد (د. عمر) يعتمد نهائيًا ويحسم المتنازع عليه، المراجع يراجع ويعدّل ويقترح اعتماد/حذف، الرافع يرفع ويضيف بس من غير اعتماد، المشاهِد يشوف البنك والتقدّم بس.</p>' +
      allMembers.map(function (m) {
        var r = roleOf(m);
        var sel = isAdmin
          ? '<select data-role-for="' + esc(m) + '" aria-label="دور ' + esc(m) + '">' + Object.keys(ROLES).map(function (k) { return '<option value="' + k + '"' + (k === r ? ' selected' : '') + '>' + ROLES[k].label + '</option>'; }).join('') + '</select>'
          : '<span class="chip plain">' + ROLES[r].label + '</span>';
        return '<div class="log-row"><span class="log-av" style="background:' + avColor(m) + '">' + esc(m.trim().charAt(0)) + '</span><span class="lg-main"><b>' + esc(m) + '</b></span>' + sel + '</div>';
      }).join('') + '</div>';
  }
  function inviteCardHtml() {
    var isAdmin = reviewer === ADMIN_NAME;
    return '<div class="card" style="margin-top:14px"><h3>دعوة عضو جديد</h3>' +
      (isAdmin
        ? '<p class="hint">اختار الدور واعمل رابط دعوة — اللي يفتح الرابط يكتب اسمه والـ PIN بتاعه وينضم بالدور ده، من غير ما حد يدخل Firebase Console. الكود بيشتغل مرة واحدة بس.</p>' +
          '<div style="display:flex; gap:8px; flex-wrap:wrap; align-items:center"><select id="inviteRole" aria-label="دور الدعوة">' + Object.keys(ROLES).map(function (k) { return '<option value="' + k + '">' + ROLES[k].label + '</option>'; }).join('') + '</select>' +
          '<button class="btn primary small" id="inviteCreateBtn" type="button">إنشاء رابط دعوة</button></div>' +
          '<p id="inviteOut" class="muted" style="word-break:break-all"></p>'
        : '<p class="hint">عندك رابط دعوة؟ حط الكود واسمك والـ PIN وانضم.</p>') +
      '<div style="display:flex; gap:8px; flex-wrap:wrap; margin-top:8px"><input id="inviteCodeInput" placeholder="كود الدعوة" value="' + esc(pendingInviteCode || '') + '" style="width:130px" dir="ltr"><input id="inviteNameInput" placeholder="اسمك"><input id="invitePinInput" type="password" inputmode="numeric" maxlength="4" placeholder="PIN (4 أرقام)" style="width:130px" dir="ltr"><button class="btn small" id="inviteJoinBtn" type="button">انضم بالدعوة</button></div>' +
      '<p id="inviteStatus" class="muted"></p></div>';
  }

  var REVIEWER_KEY = 'msk-review-reviewer-v1';
  var REVIEWERS_KEY = 'msk-review-reviewers-v1';
  var ACTIVITY_KEY = 'msk-review-activity-v1';
  var PINREQ_KEY = 'msk-review-pinreq-v1';
  var ACTIVITY_MAX = 200;
  var reviewer = ''; // current logged-in name; NOT in `state` — never synced via /bank, never snapshotted
  var activity = [];
  var pinResetRequests = [];
  var reviewersLocal = {};
  var loginPick = '';
  var adminResetPick = '';
  var lastPinReset = null;
  var forgotPick = '';
  var lastForgotName = '';

  var AV_COLORS = ['#0E8C7A', '#0E9B63', '#9A6B00', '#D93A2B', '#0E7C90', '#07856E'];
  function avColor(name) {
    var h = 0; name = String(name || '');
    for (var i = 0; i < name.length; i++) h += name.charCodeAt(i);
    return AV_COLORS[h % AV_COLORS.length];
  }
  function nowTime() {
    try { return new Date().toLocaleTimeString('ar-EG', { hour: 'numeric', minute: '2-digit' }); }
    catch (e) { return 'الآن'; }
  }
  /* cyrb53 — TEST/DEV FALLBACK ONLY (jsdom / non-secure contexts lack
   * crypto.subtle and TextEncoder). It is NOT cryptographic; the hash is
   * a 4-digit-PIN deterrent, not a password hash. Production (GitHub
   * Pages = https) always has crypto.subtle, so real browsers never
   * take this path. */
  function cyrb53Hex(str) {
    var h1 = 0xdeadbeef, h2 = 0x41c6ce57;
    for (var i = 0, ch; i < str.length; i++) {
      ch = str.charCodeAt(i);
      h1 = Math.imul(h1 ^ ch, 2654435761);
      h2 = Math.imul(h2 ^ ch, 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return (h2 >>> 0).toString(16).padStart(8, '0') + (h1 >>> 0).toString(16).padStart(8, '0');
  }
  function hashPin(pin) {
    pin = String(pin);
    try {
      if (window.crypto && window.crypto.subtle && typeof window.crypto.subtle.digest === 'function' && typeof TextEncoder !== 'undefined') {
        return window.crypto.subtle.digest('SHA-256', new TextEncoder().encode(pin)).then(function (buf) {
          var bytes = new Uint8Array(buf), out = '';
          for (var i = 0; i < bytes.length; i++) out += ('0' + bytes[i].toString(16)).slice(-2);
          return out;
        }).catch(function () { return cyrb53Hex(pin); });
      }
    } catch (e) { /* fall through to the fallback */ }
    return Promise.resolve(cyrb53Hex(pin));
  }
  function loadReviewersLocal() {
    try { var raw = localStorage.getItem(REVIEWERS_KEY); var o = raw ? JSON.parse(raw) : {}; reviewersLocal = (o && typeof o === 'object') ? o : {}; }
    catch (e) { reviewersLocal = {}; }
  }
  function saveReviewersLocal() {
    try { localStorage.setItem(REVIEWERS_KEY, JSON.stringify(reviewersLocal)); } catch (e) {}
  }
  function loadActivity() {
    try { var raw = localStorage.getItem(ACTIVITY_KEY); var a = raw ? JSON.parse(raw) : []; activity = Array.isArray(a) ? a : []; }
    catch (e) { activity = []; }
  }
  function saveActivity() {
    try { localStorage.setItem(ACTIVITY_KEY, JSON.stringify(activity.slice(0, ACTIVITY_MAX))); } catch (e) {}
  }
  function loadPinReqs() {
    try { var raw = localStorage.getItem(PINREQ_KEY); var a = raw ? JSON.parse(raw) : []; pinResetRequests = Array.isArray(a) ? a : []; }
    catch (e) { pinResetRequests = []; }
  }
  function savePinReqs() {
    try { localStorage.setItem(PINREQ_KEY, JSON.stringify(pinResetRequests)); } catch (e) {}
  }
  /* Firebase-backed accessors: local mirror first, remote second (both
   * writes go to BOTH; reads prefer Firebase with a 2 s timeout, then
   * fall back to local). All no-op-safe when window.MSK_SYNC lacks the
   * identity APIs — local-only mode keeps working. */
  function getReviewerHash(name) {
    var local = reviewersLocal[name];
    var s = window.MSK_SYNC;
    if (s && typeof s.getReviewerHash === 'function') {
      return new Promise(function (resolve) {
        var done = false;
        var timer = setTimeout(function () { if (!done) { done = true; resolve(local ? local.pinHash : null); } }, 2000);
        var p = null;
        try { p = s.getReviewerHash(name); } catch (e) { p = null; }
        if (!p || typeof p.then !== 'function') { clearTimeout(timer); resolve(local ? local.pinHash : null); return; }
        p.then(function (h) {
          if (done) return; done = true; clearTimeout(timer);
          if (h) {
            reviewersLocal[name] = { pinHash: h, updatedAt: Date.now() };
            saveReviewersLocal();
            resolve(h);
          } else resolve(local ? local.pinHash : null);
        }, function () { if (!done) { done = true; clearTimeout(timer); resolve(local ? local.pinHash : null); } });
      });
    }
    return Promise.resolve(local ? local.pinHash : null);
  }
  function setReviewerHash(name, hash) {
    reviewersLocal[name] = { pinHash: hash, updatedAt: Date.now() };
    saveReviewersLocal();
    var s = window.MSK_SYNC;
    if (s && typeof s.setReviewerHash === 'function') {
      try { var p = s.setReviewerHash(name, hash); if (p && p.catch) p.catch(function () {}); } catch (e) {}
    }
    return Promise.resolve();
  }
  function pushActivityRemote(entry) {
    var s = window.MSK_SYNC;
    if (!s || typeof s.pushActivity !== 'function') return Promise.resolve(false);
    try {
      var p = s.pushActivity({ by: entry.by, what: entry.what, detail: entry.detail, time: entry.time, ts: entry.ts, type: entry.type, qid: entry.qid });
      if (!p || !p.then) return Promise.resolve(false);
      return p.then(function (key) {
        if (key) { entry.id = key; saveActivity(); return true; }
        return false;
      }).catch(function (err) {
        /* Was silently swallowed: a failed push looked exactly like a
         * working one, and the shared log stayed empty with no clue.
         * Surface it, and let the backfill retry it. */
        if (window.console && console.warn) console.warn('[activity] push failed, will retry:', err && (err.code || err.message || err));
        return false;
      });
    } catch (e) {
      if (window.console && console.warn) console.warn('[activity] push failed, will retry:', e);
      return Promise.resolve(false);
    }
  }
  /* Backfill: upload every local-only activity entry (local ids start
   * with 'a'; Firebase push keys start with '-') once sync is ready.
   * This heals the two failure modes that left /activity empty: pushes
   * attempted before MSK_SYNC existed (e.g. logging in seconds after
   * load), and pushes that failed silently. Entries that already have a
   * remote key are skipped, so a reload never double-pushes. Runs after
   * every /activity snapshot merge and after a successful login. */
  var pushingIds = {};
  var backfillTimer = null;
  function backfillActivity() {
    var s = window.MSK_SYNC;
    if (!s || typeof s.pushActivity !== 'function') return;
    activity.forEach(function (e) {
      if (!e || !e.id || e.id.charAt(0) !== 'a' || pushingIds[e.id]) return;
      var oldId = e.id;
      pushingIds[oldId] = true;
      pushActivityRemote(e).then(function (ok) {
        delete pushingIds[oldId];
        if (!ok && !backfillTimer) backfillTimer = setTimeout(function () { backfillTimer = null; backfillActivity(); }, 30000);
      });
    });
  }
  function pushPinRequestRemote(req) {
    var s = window.MSK_SYNC;
    if (s && typeof s.pushPinRequest === 'function') {
      try {
        var p = s.pushPinRequest({ name: req.name, time: req.time, ts: req.ts, resolved: !!req.resolved });
        if (p && p.then) p.then(function (key) { if (key) { req.key = key; savePinReqs(); } }).catch(function () {});
      } catch (e) {}
    }
  }
  function resolvePinRequest(key) {
    pinResetRequests.forEach(function (r) { if (r.key === key) r.resolved = true; });
    savePinReqs();
    var s = window.MSK_SYNC;
    if (s && typeof s.resolvePinRequest === 'function') {
      try { var p = s.resolvePinRequest(key); if (p && p.catch) p.catch(function () {}); } catch (e) {}
    }
  }
  function logActivity(what, detail, meta) {
    var entry = {
      id: 'a' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8),
      by: reviewer || 'مراجع',
      what: what,
      detail: detail || '',
      time: nowTime(),
      ts: Date.now(),
      type: (meta && meta.type) || '',
      qid: (meta && meta.qid) || ''
    };
    activity.unshift(entry);
    if (activity.length > ACTIVITY_MAX) activity.length = ACTIVITY_MAX;
    saveActivity();
    pushActivityRemote(entry);
    renderActivity();
    renderProfile();
  }
  function renderActivity() {
    var box = $('activityLog');
    if (!box) return;
    var counts = {};
    activity.forEach(function (a) { counts[a.by] = (counts[a.by] || 0) + 1; });
    var sum = $('revSummary');
    if (sum) {
      sum.innerHTML = Object.keys(counts).map(function (n) {
        return '<span class="chip plain"><span class="me-av" style="background:' + avColor(n) + '; width:18px; height:18px; font-size:10px">' + esc(n.trim().charAt(0)) + '</span>' + esc(n) + ' · ' + counts[n] + ' نشاط</span>';
      }).join('');
    }
    box.innerHTML = activity.length ? activity.map(function (a) {
      return '<div class="log-row"><span class="log-av" style="background:' + avColor(a.by) + '">' + esc(a.by.trim().charAt(0)) + '</span>' +
        '<span class="lg-main"><b>' + esc(a.by) + '</b> — ' + esc(a.what) +
        (a.detail ? '<span class="lg-detail">' + esc(a.detail) + '</span>' : '') + '</span>' +
        '<span class="lg-time">' + esc(a.time) + '</span></div>';
    }).join('') : '<div class="empty">لسه مفيش نشاط متسجّل</div>';
  }
  function renderMe() {
    var n = reviewer, av = $('meAv'), nm = $('meName');
    if (nm) nm.textContent = n || 'سجّل اسمك';
    if (av) { av.textContent = n ? n.trim().charAt(0) : '؟'; av.style.background = n ? avColor(n) : ''; }
    applyAgentGating();
    subscribeAgentRuns();
  }

  /* ---------- login gate (name + personal 4-digit PIN) ----------
   * Opens on EVERY entry (no auto-login). The last reviewer name is
   * pre-filled from localStorage (convenience only — the PIN is always
   * required). A new name binds its PIN on first use. A known name with
   * a different PIN is rejected — changing your OWN PIN via the gate is
   * impossible by design; own-PIN change goes through the admin reset
   * ("نسيت الـ PIN؟" → forgot flow). */
  function teamMember(name) { return TEAM.indexOf(name) >= 0 ? name : null; }
  function pickedName() {
    var typed = $('nameInput').value.trim();
    return typed || loginPick;
  }
  function renderPicker() {
    var box = $('revPicker');
    if (!box) return;
    box.innerHTML = PICKER_TEAM.map(function (m) {
      return '<button type="button" data-rev="' + esc(m) + '"' + (loginPick === m && !$('nameInput').value.trim() ? ' class="sel"' : '') + '><span class="me-av" style="background:' + avColor(m) + '">' + esc(m.charAt(0)) + '</span>' + esc(m) + '</button>';
    }).join('');
    box.querySelectorAll('[data-rev]').forEach(function (b) {
      b.addEventListener('click', function () {
        loginPick = b.getAttribute('data-rev');
        $('nameInput').value = '';
        hidePinErr(); validateGate(); renderPicker();
        $('pinInput').focus();
      });
    });
    $('pinHint').innerHTML = 'كل مراجع بيحدّد الـ PIN بتاعه أول مرة يدخل بيه، وبيبقى ملزم بيه بعد كده. الـ PIN حماية خفيفة بين أفراد التيم مش أمان كامل — ادخل من جهازك الخاص بس، ومتشاركش الـ PIN بتاعك مع حد.';
  }
  function hidePinErr() { var e = $('pinErr'); e.textContent = ''; e.classList.remove('show'); }
  function showPinErr(msg) { var e = $('pinErr'); e.textContent = msg; e.classList.add('show'); }
  function validateGate() {
    $('nameGo').disabled = !(pickedName() && $('pinInput').value.trim().length === 4);
  }
  /* "Remember me on this device": after a successful PIN login the
   * session is stored in localStorage, so a refresh does NOT ask for
   * the PIN again. Only the PIN *hash* is stored, never the PIN, and
   * it is checked against the stored binding — if the PIN was reset
   * since (admin reset, from any device), the session is dropped and
   * the gate re-opens. Switching names overwrites the session; the
   * test logout hook clears it. */
  var SESSION_KEY = 'msk-review-session-v1';
  function readSession() {
    try { var o = JSON.parse(localStorage.getItem(SESSION_KEY) || 'null'); return (o && o.name && o.pinHash) ? o : null; }
    catch (e) { return null; }
  }
  function writeSession(name, pinHash) {
    try { localStorage.setItem(SESSION_KEY, JSON.stringify({ name: name, pinHash: pinHash })); } catch (e) {}
  }
  function clearSession() {
    try { localStorage.removeItem(SESSION_KEY); } catch (e) {}
  }
  // Restore a remembered login at boot (synchronous, local mirror only,
  // fail-closed). Returns true when the gate can stay closed.
  function tryRestoreSession() {
    var s = readSession();
    if (!s) return false;
    var local = reviewersLocal[s.name];
    if (!local || local.pinHash !== s.pinHash) { clearSession(); return false; }
    reviewer = s.name;
    renderMe();
    return true;
  }
  // Async re-check (prefers Firebase): if the binding changed since the
  // session was stored — e.g. an admin reset the PIN from another device
  // — drop the remembered login and re-open the gate.
  function validateSessionAsync() {
    var s = readSession();
    if (!s || reviewer !== s.name) return;
    getReviewerHash(s.name).then(function (h) {
      if (!h || h === s.pinHash) return;
      clearSession();
      reviewer = '';
      renderMe(); renderActivity();
      openNameGate();
      toast('الـ PIN بتاعك اتغيّر — سجّل دخولك تاني بالـ PIN الجديد.');
    });
  }
  function openNameGate() {
    // Pre-fill the last reviewer name from localStorage (convenience
    // only — the PIN is always required). The in-session reviewer wins
    // when set (name switch flow); nameCancel visibility still depends
    // on the session reviewer, not the stored name.
    var eff = reviewer;
    if (!eff) { try { eff = localStorage.getItem(REVIEWER_KEY) || ''; } catch (e) { eff = ''; } }
    loginPick = (eff && teamMember(eff)) ? eff : '';
    $('nameInput').value = (eff && !teamMember(eff)) ? eff : '';
    $('pinInput').value = '';
    hidePinErr();
    $('nameCancel').hidden = !reviewer;
    renderPicker(); validateGate();
    $('nameOverlay').hidden = false;
    setTimeout(function () { (loginPick ? $('pinInput') : $('nameInput')).focus(); }, 60);
  }
  $('nameInput').addEventListener('input', function () { hidePinErr(); renderPicker(); validateGate(); });
  $('pinInput').addEventListener('input', function () {
    this.value = this.value.replace(/[^0-9]/g, '').slice(0, 4);
    hidePinErr(); validateGate();
  });
  $('pinInput').addEventListener('keydown', function (e) { if (e.key === 'Enter' && !$('nameGo').disabled) $('nameGo').click(); });
  $('nameInput').addEventListener('keydown', function (e) { if (e.key === 'Enter' && !$('nameGo').disabled) $('nameGo').click(); });
  $('nameCancel').addEventListener('click', function () { $('nameOverlay').hidden = true; });
  $('nameGo').addEventListener('click', function () {
    var n = pickedName(), pin = $('pinInput').value.trim();
    if (!n || pin.length !== 4) return;
    hashPin(pin).then(function (hash) {
      return getReviewerHash(n).then(function (stored) {
        if (stored && stored !== hash) {
          showPinErr('الـ PIN ده مش بتاع ' + n + ' — الدخول اترفض. لو نسيت الـ PIN بتاعك، دوس «نسيت الـ PIN؟» وابعث طلب إعادة تعيين للأدمن.');
          $('pinInput').value = ''; validateGate(); $('pinInput').focus();
          return;
        }
        if (!stored) setReviewerHash(n, hash);
        var first = !reviewer, changed = reviewer && reviewer !== n;
        reviewer = n;
        try { localStorage.setItem(REVIEWER_KEY, n); } catch (e) {}
        writeSession(n, hash); // remember me on this device
        renderMe();
        $('nameOverlay').hidden = true;
        backfillActivity(); // sync may have become ready since load
        if (first) { logActivity('دخل الموقع وسجّل اسمه كمراجع', 'تم التحقق بالـ PIN'); toast('أهلاً يا ' + n + ' — كل اللي هتعمله هيتسجّل باسمك في سجل المراجعين'); }
        else if (changed) { logActivity('بدّل المراجع المسجّل إلى «' + n + '»', 'تم التحقق بالـ PIN'); toast('بقيت مسجّل باسم ' + n); }
      });
    });
  });
  $('meBtn').addEventListener('click', function () {
    if (reviewer) { renderProfile(); showView('profile'); }
    else openNameGate();
  });

  /* ---------- Google sign-in (reviewers) ----------
   * A button in the name gate (and in the profile auth card, and in
   * the write-denied banner) signs the reviewer in with Google. The
   * Firebase session becomes the Google user — the anonymous session
   * is replaced, never kept alongside. The PIN name is separate:
   * Google gives the Firebase identity (the UID the future
   * /bankWriters rules check); the PIN name is what the activity log
   * attributes work to. So a reviewer may sign in with Google first
   * and still pick a name + PIN after, or the other way round. The
   * admin email sign-in and the PIN gate are untouched. */
  function hideGoogleSignInErr() { var e = $('googleSignInErr'); if (e) { e.textContent = ''; e.classList.remove('show'); } }
  function showGoogleSignInErr(msg) { var e = $('googleSignInErr'); if (e) { e.textContent = msg; e.classList.add('show'); } }
  function googleAuthErrorText(err) {
    var code = (err && err.code) || '';
    if (code === 'auth/operation-not-allowed') return 'تسجيل الدخول بجوجل لسه مش مفعّل في Firebase — فعّله من Authentication > Sign-in method > Google، وبعدين حاول تاني.';
    if (code === 'auth/popup-closed-by-user') return 'اتقفلت نافذة جوجل قبل ما تكمل — دوس تاني وحاول تكمل الدخول.';
    if (code === 'auth/popup-blocked') return 'المتصفح منع نافذة جوجل — اسمح بالنوافذ المنبثقة للموقع ده وحاول تاني.';
    if (code === 'auth/unauthorized-domain') return 'الدومين ده مش مسموح في Firebase — ضيف ahmedhussien123.github.io في Authentication > Settings > Authorized domains.';
    if (code === 'auth/cancelled-popup-request') return 'فيه محاولة دخول تانية شغالة — استنى ثانية وحاول تاني.';
    return 'تعذر تسجيل الدخول بجوجل' + (code ? ' (' + code + ')' : '') + ' — تحقق من الاتصال وحاول تاني.';
  }
  function signInWithGoogleFlow() {
    var s = window.MSK_SYNC;
    if (!s || typeof s.signInWithGoogle !== 'function') { showGoogleSignInErr('المزامنة مش متاحة دلوقتي — تسجيل دخول جوجل محتاج اتصال.'); return; }
    hideGoogleSignInErr();
    var btns = document.querySelectorAll('[data-google-signin]');
    btns.forEach(function (b) { b.disabled = true; });
    s.signInWithGoogle().then(function () {
      btns.forEach(function (b) { b.disabled = false; });
      toast('تم تسجيل الدخول بجوجل — الجلسة المجهولة اتبدلت بالحقيقية.');
      renderMe(); renderProfile();
    }).catch(function (err) {
      btns.forEach(function (b) { b.disabled = false; });
      showGoogleSignInErr(googleAuthErrorText(err));
      renderProfile();
    });
  }
  function signOutGoogleFlow() {
    var s = window.MSK_SYNC;
    if (!s || typeof s.signOutGoogle !== 'function') return;
    s.signOutGoogle().then(function () {
      toast('تم تسجيل خروج جوجل — رجعت للدخول المجهول.');
      renderMe(); renderProfile();
    }).catch(function () { renderProfile(); });
  }
  var googleGateBtn = $('googleSignInBtn');
  if (googleGateBtn) googleGateBtn.addEventListener('click', signInWithGoogleFlow);

  /* ---------- forgot PIN — a reset REQUEST goes to the admin ----------
   * «نسيت الـ PIN؟» never opens a self-service reset form: the reviewer
   * only confirms their name and sends a request; the admin sets a new
   * PIN from the admin section in their profile. */
  function forgotTargetName() {
    var typed = $('forgotNameInput').value.trim();
    return typed || forgotPick;
  }
  function hideForgotErr() { var e = $('forgotErr'); e.textContent = ''; e.classList.remove('show'); }
  function showForgotErr(msg) { var e = $('forgotErr'); e.textContent = msg; e.classList.add('show'); }
  function renderForgotPicker() {
    var box = $('forgotPicker');
    if (!box) return;
    box.innerHTML = PICKER_TEAM.map(function (m) {
      return '<button type="button" data-frev="' + esc(m) + '"' + (forgotPick === m && !$('forgotNameInput').value.trim() ? ' class="sel"' : '') + '><span class="me-av" style="background:' + avColor(m) + '">' + esc(m.charAt(0)) + '</span>' + esc(m) + '</button>';
    }).join('');
    box.querySelectorAll('[data-frev]').forEach(function (b) {
      b.addEventListener('click', function () {
        forgotPick = b.getAttribute('data-frev');
        $('forgotNameInput').value = '';
        hideForgotErr(); validateForgot(); renderForgotPicker();
        $('forgotGo').focus();
      });
    });
  }
  function validateForgot() {
    $('forgotGo').disabled = !forgotTargetName();
  }
  function openForgot(preset) {
    var base = (typeof preset === 'string' && preset) ? preset : pickedName();
    forgotPick = base && PICKER_TEAM.indexOf(base) >= 0 ? base : '';
    $('forgotNameInput').value = base && PICKER_TEAM.indexOf(base) === -1 ? base : '';
    hideForgotErr();
    $('forgotForm').hidden = false;
    $('forgotDone').hidden = true;
    renderForgotPicker(); validateForgot();
    $('nameOverlay').hidden = true;
    $('forgotOverlay').hidden = false;
    setTimeout(function () { (forgotPick ? $('forgotGo') : $('forgotNameInput')).focus(); }, 60);
  }
  function closeForgotToLogin() {
    $('forgotOverlay').hidden = true;
    openNameGate();
    /* Restore the login form to the name the request was sent as. */
    if (lastForgotName) {
      if (PICKER_TEAM.indexOf(lastForgotName) >= 0) { loginPick = lastForgotName; $('nameInput').value = ''; }
      else { loginPick = ''; $('nameInput').value = lastForgotName; }
      renderPicker(); validateGate();
    }
  }
  $('forgotPin').addEventListener('click', function () { openForgot(); });
  $('forgotCancel').addEventListener('click', closeForgotToLogin);
  $('forgotDoneBtn').addEventListener('click', closeForgotToLogin);
  $('forgotNameInput').addEventListener('input', function () { hideForgotErr(); renderForgotPicker(); validateForgot(); });
  $('forgotNameInput').addEventListener('keydown', function (e) { if (e.key === 'Enter' && !$('forgotGo').disabled) $('forgotGo').click(); });
  $('forgotGo').addEventListener('click', function () {
    var n = forgotTargetName();
    if (!n) return;
    var already = pinResetRequests.some(function (r) { return r.name === n && !r.resolved; });
    if (already) {
      showForgotErr('فيه طلب إعادة تعيين معلّق باسم ' + n + ' بالفعل — الأدمن هيشوفه ويعيّن الـ PIN الجديد ويبعتهولك.');
      return;
    }
    var req = { key: 'r' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8), name: n, time: nowTime(), ts: Date.now(), resolved: false };
    pinResetRequests.push(req);
    savePinReqs();
    pushPinRequestRemote(req);
    lastForgotName = n;
    $('forgotDoneDetail').textContent = 'الطلب اتبعت باسم «' + n + '» وهيظهر للأدمن في قسم الأدمن في بروفايله. أول ما يعيّن الـ PIN الجديد هيبعتهولك، وساعتها تقدر تدخل بيه.';
    $('forgotForm').hidden = true;
    $('forgotDone').hidden = false;
    renderProfile();
    setTimeout(function () { $('forgotDoneBtn').focus(); }, 60);
  });

  /* ---------- modal dismissal — Escape + backdrop ----------
   * The name gate is the entry point, not a dialog: Escape/backdrop
   * must NOT dismiss it while nobody is logged in yet. */
  $('nameOverlay').addEventListener('click', function (e) {
    if (e.target !== this) return;
    if (!reviewer) return;
    this.hidden = true;
  });
  $('forgotOverlay').addEventListener('click', function (e) {
    if (e.target !== this) return;
    closeForgotToLogin();
  });

  /* ---------- reviewer profile ----------
   * Clicking your name in the top bar opens your profile: your activity
   * from the reviewers log, and the questions you touched grouped by
   * touch type, each linking back to the review screen (or the trash).
   * The admin section shows ONLY on the admin's profile (TEAM[0]).
   * Changing your OWN PIN via the gate is impossible by design — use
   * «نسيت الـ PIN؟» to send the admin a reset request. */
  var ACT_TYPES = [
    { key: 'approve', label: 'اعتمدت', chip: 'green' },
    { key: 'edit', label: 'عدّلت', chip: 'blue' },
    { key: 'delete', label: 'حذفت', chip: 'red' },
    { key: 'restore', label: 'استرجعت', chip: 'plain' },
    { key: 'hard', label: 'علّمت مرور ★', chip: 'gold' },
    { key: 'dup', label: 'حسمت تكرار', chip: 'amber' },
    { key: 'notdup', label: 'فكّيت تكرار', chip: 'plain' },
    { key: 'resolve', label: 'حلّيت مشكلة', chip: 'plain' }
  ];
  function pinTelegramMsg(pin) {
    return 'الـ PIN الجديد بتاعك في Medscope QBank Reviewer هو ' + pin + ' — ادخل بيه من صفحة الدخول';
  }
  function copyText(txt, okMsg) {
    function done() { toast(okMsg); }
    function fallback() {
      try {
        var ta = document.createElement('textarea');
        ta.value = txt; ta.style.position = 'fixed'; ta.style.opacity = '0';
        document.body.appendChild(ta); ta.select();
        document.execCommand('copy'); document.body.removeChild(ta);
      } catch (e) {}
      done();
    }
    if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(txt).then(done, fallback);
    else fallback();
  }
  function questionPlace(qid) {
    var q = state.questions.find(function (x) { return x.qid === qid; });
    if (q) return { where: 'bank', q: q };
    for (var i = 0; i < trash.length; i++) {
      var e = trash[i];
      if (e.kind === 'question' && e.question && e.question.qid === qid) return { where: 'trash', q: e.question };
      if (Array.isArray(e.questions)) {
        for (var j = 0; j < e.questions.length; j++) {
          if (e.questions[j].qid === qid) return { where: 'trash', q: e.questions[j] };
        }
      }
    }
    return { where: 'gone', q: null };
  }
  /* Log out: drop the in-memory reviewer AND the remembered session, so
   * a refresh does not log the same reviewer back in. The shared
   * reviewers log and PIN bindings are untouched; the last reviewer name
   * stays pre-filled in the gate for convenience. */
  function logout() {
    reviewer = '';
    clearSession();
    renderMe();
    showView('dashboard');
    openNameGate();
    toast('سجّلت خروجك — ادخل تاني بالـ PIN لما ترجع.');
  }
  /* ---------- Firebase identity card (profile) ----------
   * Shows the real Firebase session and whether it can write to the
   * bank — read from window.MSK_SYNC after auth settles. The PIN name
   * is separate from the Firebase identity: the name attributes work,
   * Google gives the UID the future /bankWriters rules check. */
  function authCardHtml() {
    var s = window.MSK_SYNC;
    if (!s || !s.ready) return '<div class="card"><h3>حساب Firebase</h3><p class="hint">المزامنة مش متاحة دلوقتي (محلي بس) — حالة الدخول والكتابة هتظهر لما الاتصال يرجع.</p></div>';
    var uid = s.uid || '';
    var who = s.adminAuth ? ('أدمن — ' + (s.adminEmail || '')) : (s.googleAuth ? ('جوجل — ' + (s.googleEmail || '')) : 'دخول مجهول');
    var status = s.writeStatus || 'anonymous';
    var statusHtml;
    if (status === 'admin') statusHtml = '<span class="chip green">✅ تقدر تكتب في البنك (أدمن)</span>';
    else if (status === 'writer') statusHtml = '<span class="chip green">✅ تقدر تكتب في البنك</span>';
    else if (status === 'unauthorized') statusHtml = '<span class="chip amber">⚠️ مسجّل دخول بجوجل، بس الـ UID بتاعك لسه مش في قايمة الكتابة — انسخه وابعه للأدمن في رسالة خاصة</span>';
    else statusHtml = '<span class="chip red">⚠️ دخول مجهول — الكتابة في البنك هتترفض. سجّل دخول بجوجل من هنا.</span>';
    var googleBtn = s.adminAuth ? '' : (s.googleAuth
      ? '<button class="btn small" type="button" id="profGoogleSignOutBtn">تسجيل خروج جوجل</button>'
      : '<button class="btn primary small" type="button" id="profGoogleSignInBtn" data-google-signin>تسجيل الدخول بجوجل</button>');
    var refreshBtn = (s.googleAuth || s.adminAuth) ? '<button class="btn small" type="button" id="profRefreshAccessBtn">تحقق تاني من صلاحية الكتابة</button>' : '';
    return '<div class="card"><h3>حساب Firebase</h3>' +
      '<p style="margin:0 0 6px"><b>' + esc(who) + '</b></p>' +
      (uid ? '<p class="hint" style="margin:0 0 6px">الـ UID: <span class="mono" dir="ltr">' + esc(uid) + '</span> <button class="btn small" type="button" id="profCopyUidBtn">نسخ الـ UID</button></p>' : '') +
      '<p style="margin:0 0 10px">' + statusHtml + '</p>' +
      '<div style="display:flex; gap:8px; flex-wrap:wrap">' + googleBtn + refreshBtn + '</div>' +
      '<p class="hint" style="margin:10px 0 0">دخول الأدمن بالإيميل والـ PIN زي ما هم — جوجل للمراجعين بس، وبيعطي الـ UID اللي الأدمن بيضيفه لقايمة الكتابة.</p>' +
      '</div>';
  }
  function wireAuthCard() {
    var cp = $('profCopyUidBtn');
    if (cp) cp.addEventListener('click', function () {
      var s = window.MSK_SYNC;
      if (s && s.uid) copyText(s.uid, 'اتنسخ الـ UID — ابعته للأدمن في رسالة خاصة');
    });
    var gi = $('profGoogleSignInBtn');
    if (gi) gi.addEventListener('click', signInWithGoogleFlow);
    var go = $('profGoogleSignOutBtn');
    if (go) go.addEventListener('click', signOutGoogleFlow);
    var rf = $('profRefreshAccessBtn');
    if (rf) rf.addEventListener('click', function () {
      var s = window.MSK_SYNC;
      if (s && typeof s.refreshWriteAccess === 'function') s.refreshWriteAccess().then(function () { renderProfile(); });
    });
  }
  function renderProfile() {
    var box = $('profileBody');
    if (!box) return;
    var n = reviewer;
    if (!n) {
      box.innerHTML = authCardHtml() + '<div class="card"><h3>بروفايل المراجع</h3><p class="hint">سجّل اسمك الأول عشان يبقى ليك بروفايل، وكل نشاطك يتسجّل باسمك.</p><button class="btn primary" id="profLogin" type="button">تسجيل الاسم والـ PIN</button></div>';
      wireAuthCard();
      $('profLogin').addEventListener('click', openNameGate);
      return;
    }
    var mine = activity.filter(function (a) { return a.by === n; });
    var perType = {}, otherQ = [], counts = {};
    ACT_TYPES.forEach(function (t) { perType[t.key] = []; counts[t.key] = 0; });
    mine.forEach(function (a) {
      if (a.type && counts.hasOwnProperty(a.type)) counts[a.type]++;
      if (!a.qid) return;
      var arr = perType[a.type] || otherQ;
      if (arr.indexOf(a.qid) === -1) arr.push(a.qid);
    });
    function qRow(qid) {
      var p = questionPlace(qid);
      if (p.where === 'bank') {
        return '<button class="queue-item" data-popen="' + esc(qid) + '"><span class="sdot ' + statusOfQ(p.q) + '"></span><span class="mono" dir="ltr">' + esc(qid) + '</span><span class="grow ltr">' + esc(p.q.question) + '</span>' + (displayChapter(p.q) === 'غير مصنف' ? '<span class="chip red">غير مصنّف</span>' : '<span class="chip plain">' + esc(displayChapter(p.q)) + '</span>') + '</button>';
      }
      if (p.where === 'trash') {
        return '<button class="queue-item" data-ptrash="' + esc(qid) + '"><span class="mono" dir="ltr">' + esc(qid) + '</span><span class="grow ltr">' + esc(p.q.question) + '</span><span class="chip red">في سلة المهملات</span></button>';
      }
      return '<div class="queue-item" style="cursor:default"><span class="mono" dir="ltr">' + esc(qid) + '</span><span class="grow">السؤال ده مش في البنك حاليًا</span><span class="chip plain">اتستبعد</span></div>';
    }
    var groupsHtml = ACT_TYPES.map(function (t) {
      if (!perType[t.key].length) return '';
      return '<div style="margin-top:14px"><div style="display:flex; align-items:center; gap:8px; margin-bottom:8px"><span class="chip ' + t.chip + '">' + t.label + '</span><span style="font-size:13px; color:var(--ink2)">' + perType[t.key].length + ' سؤال · ' + counts[t.key] + ' مرة</span></div>' + perType[t.key].map(qRow).join('') + '</div>';
    }).join('');
    if (otherQ.length) {
      groupsHtml += '<div style="margin-top:14px"><div style="display:flex; align-items:center; gap:8px; margin-bottom:8px"><span class="chip plain">لمسات أخرى</span><span style="font-size:13px; color:var(--ink2)">' + otherQ.length + ' سؤال</span></div>' + otherQ.map(qRow).join('') + '</div>';
    }
    var touchedCount = ACT_TYPES.reduce(function (s, t) { return s + perType[t.key].length; }, 0) + otherQ.length;
    /* Admin section — only on the admin's profile (TEAM[0]). All reset
       UI strings say "الأدمن" only, never the admin's personal name. */
    var adminHtml = '';
    if (n === ADMIN_NAME) {
      var known = PICKER_TEAM.slice();
      if (adminResetPick && known.indexOf(adminResetPick) === -1) adminResetPick = '';
      var pendingReqs = pinResetRequests.filter(function (r) { return !r.resolved; });
      var pendingHtml = pendingReqs.length
        ? '<div style="margin-bottom:16px"><div style="font-weight:700; margin-bottom:4px">طلبات إعادة تعيين معلّقة (' + pendingReqs.length + ')</div>' +
          '<p class="hint" style="margin:0 0 6px">دول مراجعين داسوا «نسيت الـ PIN؟» وبعتوا طلب — عيّن لكل واحد PIN جديد ودوس «تعيين وإرسال»، والـ PIN الجديد هيتبعتله.</p>' +
          pendingReqs.map(function (r) {
            var idx = pinResetRequests.indexOf(r);
            return '<div class="edit-row" style="display:flex; gap:10px; align-items:center; flex-wrap:wrap">' +
              '<span class="me-av" style="background:' + avColor(r.name) + '">' + esc(r.name.trim().charAt(0)) + '</span>' +
              '<span style="flex:1; min-width:150px"><b>' + esc(r.name) + '</b> <span style="color:var(--ink2); font-size:12.5px">طلب إعادة تعيين الـ PIN · ' + esc(r.time) + '</span></span>' +
              '<input type="password" data-pending-pin="' + idx + '" inputmode="numeric" autocomplete="off" maxlength="4" placeholder="••••" dir="ltr" aria-label="الـ PIN الجديد لـ ' + esc(r.name) + '" style="width:110px; text-align:center; letter-spacing:4px; font-size:16px; border:1px solid var(--line2); background:var(--surface2); color:var(--ink); border-radius:9px; padding:8px" />' +
              '<button class="btn primary small" type="button" data-pending-go="' + idx + '" disabled>تعيين وإرسال للمراجع</button>' +
            '</div>';
          }).join('') + '</div>'
        : '<div class="pin-hint" style="margin:0 0 16px">مفيش طلبات إعادة تعيين معلّقة دلوقتي — أي مراجع يدوس «نسيت الـ PIN؟» طلبه هيظهر هنا باسمه ووقته.</div>';
      /* Reset-confirm block — admin only, after a reset: the new PIN
         itself, a copy button, and a ready Telegram message with its own
         copy button. The PIN is never stored in the log or the report —
         it disappears from here as soon as the admin hides the block. */
      var resetDoneHtml = '';
      if (lastPinReset) {
        var tgMsg = pinTelegramMsg(lastPinReset.pin);
        resetDoneHtml =
          '<div style="margin-top:16px; border:1px solid var(--green); background:var(--green-bg); border-radius:12px; padding:14px">' +
            '<div style="font-weight:700; margin-bottom:4px">اتعيّن PIN جديد لـ ' + esc(lastPinReset.name) + ' — ابعتهوله من هنا</div>' +
            '<p style="margin:0 0 10px; font-size:13px; color:var(--ink2)">الـ PIN بيظهر في البلوك ده بس، ومش بيتحفظ في سجل المراجعين ولا التقرير.</p>' +
            '<div style="display:flex; gap:8px; align-items:center; flex-wrap:wrap; margin-bottom:10px">' +
              '<span class="mono" dir="ltr" style="font-size:22px; font-weight:700; letter-spacing:6px; background:var(--surface); border:1px solid var(--line2); border-radius:9px; padding:4px 14px">' + esc(lastPinReset.pin) + '</span>' +
              '<button class="btn small" type="button" id="copyPinBtn">نسخ الـ PIN</button>' +
              '<span style="flex:1"></span>' +
              '<button class="btn small" type="button" id="hidePinBtn">إخفاء</button>' +
            '</div>' +
            '<div style="background:var(--surface); border:1px solid var(--line); border-radius:10px; padding:10px 12px; font-size:14px; margin-bottom:10px">' + esc(tgMsg) + '</div>' +
            '<div style="display:flex; gap:8px; flex-wrap:wrap">' +
              '<button class="btn small" type="button" id="copyPinMsgBtn">نسخ الرسالة</button>' +
            '</div>' +
          '</div>';
      }
      adminHtml =
        '<div class="card" style="margin-top:14px; border-color:var(--gold)">' +
          '<h3>قسم الأدمن — إعادة تعيين PIN المراجعين</h3>' +
          '<p class="hint">القسم ده بيظهر في بروفايلك أنت بس لأنك الأدمن. لو أي مراجع نسي الـ PIN بتاعه، اختاره من هنا وحطّله PIN جديد — مش هيحتاج يدخل القديم، والـ PIN الجديد بيبقى هو الملزم بيه بعد كده. إعادة التعيين بتتسجّل في «سجل المراجعين» كإجراء من الأدمن. بعد إعادة التعيين هيظهرلك الـ PIN الجديد هنا مع زرار نسخ ورسالة تليجرام جاهزة تبعتها للمراجع.</p>' +
          pendingHtml +
          '<div class="field"><label>المراجع اللي هيتعاد تعيين الـ PIN بتاعه</label><div class="rev-picker" id="adminPicker" role="group" aria-label="اختيار المراجع">' +
          known.map(function (m) { return '<button type="button" data-arev="' + esc(m) + '"' + (adminResetPick === m ? ' class="sel"' : '') + '><span class="me-av" style="background:' + avColor(m) + '">' + esc(m.charAt(0)) + '</span>' + esc(m) + '</button>'; }).join('') +
          '</div></div>' +
          '<div class="field"><label for="adminNameInput">أو اكتب اسم المراجع لو مش في القايمة</label><input id="adminNameInput" type="text" placeholder="اكتب اسم المراجع هنا…" autocomplete="name"></div>' +
          '<div class="field"><label for="adminNewPin">الـ PIN الجديد للمراجع (4 أرقام)</label><input id="adminNewPin" type="password" inputmode="numeric" autocomplete="off" maxlength="4" placeholder="••••" dir="ltr" style="text-align:center; letter-spacing:6px; font-size:18px" /></div>' +
          '<div class="pin-err" id="adminResetErr" role="alert"></div>' +
          '<div class="modal-actions" style="margin-top:12px"><button class="btn primary" id="adminResetGo" type="button" disabled>إعادة تعيين الـ PIN</button></div>' +
          resetDoneHtml +
        '</div>';
    }
    box.innerHTML =
      authCardHtml() +
      '<div class="card"><div style="display:flex; gap:14px; align-items:center; flex-wrap:wrap">' +
        '<span class="me-av" style="background:' + avColor(n) + '; width:52px; height:52px; font-size:22px">' + esc(n.trim().charAt(0)) + '</span>' +
        '<div style="flex:1; min-width:180px"><h3 style="font-size:20px; margin:0">' + esc(n) + '</h3>' +
        '<p class="hint" style="margin:2px 0 0">مراجع مسجّل · ' + mine.length + ' نشاط في الجلسة دي · لمس ' + touchedCount + ' سؤال</p></div>' +
        '<button class="btn" id="profChange" type="button">تغيير الاسم / الـ PIN</button>' +
        '<button class="btn" id="profReset" type="button">نسيت الـ PIN؟</button>' +
        '<button class="btn" id="profLogout" type="button">تسجيل الخروج</button>' +
      '</div>' +
      '<p class="hint" style="margin:10px 0 0">لو عايز تغيّر الـ PIN بتاعك نفسه، دوس «نسيت الـ PIN؟» وابعت طلب للأدمن — مفيش تغيير ذاتي للـ PIN من هنا.</p>' +
      '<div class="rev-summary" style="margin-top:14px">' + ACT_TYPES.map(function (t) { return '<span class="chip ' + t.chip + '">' + t.label + ': ' + counts[t.key] + '</span>'; }).join('') + '</div>' +
      '</div>' +
      adminHtml +
      rolesCardHtml() +
      inviteCardHtml() +
      '<div class="grid2" style="margin-top:14px"><div>' +
        '<div class="card"><h3>الأسئلة اللي لمستها</h3><p class="hint">متجمعة حسب نوع اللمسة — دوس على أي سؤال يفتحه في شاشة المراجعة.</p>' +
        (groupsHtml || '<div class="empty">لسه ملمستش أي سؤال — اعتمد أو عدّل أو علّم سؤال وهيظهر هنا</div>') + '</div>' +
      '</div><div>' +
        '<div class="card"><h3>نشاطك</h3><p class="hint">مدخلاتك أنت بس من سجل المراجعين، بالأحدث أولًا.</p>' +
        (mine.length ? mine.map(function (a) {
          return '<div class="log-row"><span class="log-av" style="background:' + avColor(a.by) + '">' + esc(a.by.trim().charAt(0)) + '</span><span class="lg-main">' + esc(a.what) + (a.detail ? '<span class="lg-detail">' + esc(a.detail) + '</span>' : '') + '</span><span class="lg-time">' + esc(a.time) + '</span></div>';
        }).join('') : '<div class="empty">لسه مفيش نشاط متسجّل باسمك</div>') + '</div>' +
      '</div></div>';
    wireAuthCard();
    $('profChange').addEventListener('click', openNameGate);
    $('profLogout').addEventListener('click', logout);
    document.querySelectorAll('[data-role-for]').forEach(function (sel) {
      sel.addEventListener('change', function () { setRole(sel.getAttribute('data-role-for'), sel.value); });
    });
    var icb = $('inviteCreateBtn');
    if (icb) icb.addEventListener('click', function () {
      var code = createInvite($('inviteRole').value);
      $('inviteOut').textContent = 'رابط الدعوة (يشتغل مرة واحدة): ' + inviteLink(code);
    });
    var ijb = $('inviteJoinBtn');
    if (ijb) ijb.addEventListener('click', function () {
      var st = $('inviteStatus');
      var nm = $('inviteNameInput').value.trim();
      joinWithInvite($('inviteCodeInput').value.trim(), nm, $('invitePinInput').value.trim()).then(function (res) {
        if (res.ok) st.textContent = 'أهلاً يا ' + nm + ' — انضممت بدور ' + ROLES[res.role].label + '.';
        else st.textContent = res.error;
      });
    });
    /* Wire the admin section (only in the DOM when the viewer is the admin). */
    var adminGo = $('adminResetGo');
    if (adminGo) {
      var adminPinInp = $('adminNewPin'), adminErr = $('adminResetErr');
      var adminNameInp = $('adminNameInput');
      var validateAdminReset = function () {
        var typed = adminNameInp ? adminNameInp.value.trim() : '';
        adminGo.disabled = !((typed || adminResetPick) && adminPinInp.value.trim().length === 4);
      };
      var refreshAdminPickerSel = function () {
        var typed = adminNameInp ? adminNameInp.value.trim() : '';
        document.querySelectorAll('#adminPicker [data-arev]').forEach(function (b) {
          b.classList.toggle('sel', b.getAttribute('data-arev') === adminResetPick && !typed);
        });
      };
      document.querySelectorAll('#adminPicker [data-arev]').forEach(function (b) {
        b.addEventListener('click', function () {
          adminResetPick = b.getAttribute('data-arev');
          if (adminNameInp) adminNameInp.value = '';
          refreshAdminPickerSel();
          validateAdminReset();
          var np = $('adminNewPin'); if (np) np.focus();
        });
      });
      if (adminNameInp) adminNameInp.addEventListener('input', function () {
        if (this.value.trim()) adminResetPick = '';
        refreshAdminPickerSel();
        validateAdminReset();
      });
      adminPinInp.addEventListener('input', function () {
        this.value = this.value.replace(/[^0-9]/g, '').slice(0, 4);
        adminErr.textContent = ''; adminErr.classList.remove('show');
        validateAdminReset();
      });
      adminPinInp.addEventListener('keydown', function (e) { if (e.key === 'Enter' && !adminGo.disabled) adminGo.click(); });
      adminGo.addEventListener('click', function () {
        var typed = adminNameInp ? adminNameInp.value.trim() : '';
        var target = typed || adminResetPick, newPin = adminPinInp.value.trim();
        if (!target || newPin.length !== 4) return;
        hashPin(newPin).then(function (hash) {
          setReviewerHash(target, hash);
          if (target === reviewer) writeSession(target, hash); // own PIN reset: keep the session valid
          lastPinReset = { name: target, pin: newPin };
          adminResetPick = '';
          logActivity('أعيد تعيين PIN ' + target + ' بواسطة الأدمن', 'المراجع نسى الـ PIN بتاعه، والأدمن عيّنله PIN جديد من قسم الأدمن في بروفايله');
          toast('اتعاد تعيين الـ PIN بتاع ' + target + ' — يقدر يدخل دلوقتي بالـ PIN الجديد');
        });
      });
      validateAdminReset();
      /* Pending requests: the admin sets a new PIN per request and the
         request resolves; the new PIN is confirmed (simulated) as sent
         to the reviewer, and the reset is logged. */
      document.querySelectorAll('#profileBody [data-pending-pin]').forEach(function (inp) {
        var idx = inp.getAttribute('data-pending-pin');
        var go = document.querySelector('#profileBody [data-pending-go="' + idx + '"]');
        inp.addEventListener('input', function () {
          this.value = this.value.replace(/[^0-9]/g, '').slice(0, 4);
          if (go) go.disabled = this.value.trim().length !== 4;
        });
        inp.addEventListener('keydown', function (e) { if (e.key === 'Enter' && go && !go.disabled) go.click(); });
      });
      document.querySelectorAll('#profileBody [data-pending-go]').forEach(function (b) {
        b.addEventListener('click', function () {
          var idx = parseInt(b.getAttribute('data-pending-go'), 10);
          var req = pinResetRequests[idx];
          var inp = document.querySelector('#profileBody [data-pending-pin="' + idx + '"]');
          if (!req || req.resolved || !inp || inp.value.trim().length !== 4) return;
          var newPin = inp.value.trim();
          hashPin(newPin).then(function (hash) {
            setReviewerHash(req.name, hash);
            if (req.name === reviewer) writeSession(req.name, hash); // own PIN reset: keep the session valid
            lastPinReset = { name: req.name, pin: newPin };
            resolvePinRequest(req.key);
            logActivity('أعيد تعيين PIN ' + req.name + ' بواسطة الأدمن', 'بناءً على طلب إعادة التعيين اللي بعته المراجع — الأدمن عيّن PIN جديد واتبعت للمراجع');
            toast('اتعيّن PIN جديد لـ ' + req.name + ' واتبعتله — يقدر يدخل بيه دلوقتي');
          });
        });
      });
      /* Reset-confirm block: copy the PIN, copy the ready Telegram
         message, or hide the block. No Telegram share-link button. */
      var cpPin = $('copyPinBtn'), cpMsg = $('copyPinMsgBtn'), hidePin = $('hidePinBtn');
      if (cpPin) cpPin.addEventListener('click', function () {
        if (lastPinReset) copyText(lastPinReset.pin, 'اتنسخ الـ PIN — الصقه وابعه للمراجع');
      });
      if (cpMsg) cpMsg.addEventListener('click', function () {
        if (lastPinReset) copyText(pinTelegramMsg(lastPinReset.pin), 'اتنسخت الرسالة — الصقها في تليجرام وابعتها للمراجع');
      });
      if (hidePin) hidePin.addEventListener('click', function () {
        lastPinReset = null;
        renderProfile();
      });
    }
    $('profReset').addEventListener('click', function () {
      openForgot(n);
    });
    box.querySelectorAll('[data-popen]').forEach(function (b) {
      b.addEventListener('click', function () { jumpToQid(b.getAttribute('data-popen')); });
    });
    box.querySelectorAll('[data-ptrash]').forEach(function (b) {
      b.addEventListener('click', function () {
        showView('trash');
        var tl = $('trashList'); if (tl) tl.hidden = false;
        var tt = $('trashToggleBtn'); if (tt) tt.setAttribute('aria-expanded', 'true');
      });
    });
  }

  /* ---------- Firebase identity listeners ----------
   * Subscribes (once) when window.MSK_SYNC exposes the identity APIs;
   * merges remote entries into the local mirror (dedupe by id/key, or by
   * name+timestamp for entries still waiting on their remote key). */
  var identityTries = 0;
  function subscribeIdentity() {
    var s = window.MSK_SYNC;
    if (s && typeof s.onActivity === 'function' && typeof s.onPinRequests === 'function') {
      try { s.onActivity(function (entries) { mergeActivity(entries); }); } catch (e) {}
      try { s.onPinRequests(function (entries) { mergePinReqs(entries); }); } catch (e) {}
      try { if (typeof s.onComments === 'function') s.onComments(function (entries) { mergeComments(entries); }); } catch (e) {}
      try { if (typeof s.onRoles === 'function') s.onRoles(function (entries) { mergeRoles(entries); }); } catch (e) {}
      try { if (typeof s.onInvites === 'function') s.onInvites(function (entries) { mergeInvites(entries); }); } catch (e) {}
      try { if (typeof s.onAgentFlags === 'function') s.onAgentFlags(function (entries) { mergeAgentFlags(entries); }); } catch (e) {}
      try { if (typeof s.onAudit === 'function') s.onAudit(function (entries) { mergeAudit(entries); }); } catch (e) {}
      subscribeAgentRuns();
      return;
    }
    identityTries++;
    if (identityTries < 30) setTimeout(subscribeIdentity, 1000);
  }
  function mergeActivity(entries) {
    if (!Array.isArray(entries)) return;
    var changed = false;
    entries.forEach(function (e) {
      if (!e || !e.what) return;
      var dup = null;
      activity.forEach(function (a) {
        if (a.id === e.id || (a.ts === e.ts && a.by === e.by && a.what === e.what && a.detail === (e.detail || ''))) dup = a;
      });
      if (dup) {
        /* Link a local-only entry to its remote copy, so the backfill
         * does not push it a second time. */
        if (dup.id && dup.id.charAt(0) === 'a' && e.id && e.id.charAt(0) === '-') { dup.id = e.id; changed = true; }
        return;
      }
      activity.push({ id: e.id || ('r' + Math.random().toString(36).slice(2, 10)), by: e.by || 'مراجع', what: e.what, detail: e.detail || '', time: e.time || '', ts: e.ts || 0, type: e.type || '', qid: e.qid || '' });
      changed = true;
    });
    if (changed) {
      activity.sort(function (a, b) { return (b.ts || 0) - (a.ts || 0); });
      if (activity.length > ACTIVITY_MAX) activity.length = ACTIVITY_MAX;
      saveActivity();
      renderActivity();
    }
    /* Even with nothing new to merge (e.g. an empty /activity), this is
     * the moment sync is known-ready — backfill local-only entries. */
    backfillActivity();
  }
  function mergePinReqs(entries) {
    if (!Array.isArray(entries)) return;
    var changed = false;
    entries.forEach(function (e) {
      if (!e || !e.name) return;
      var match = null;
      pinResetRequests.forEach(function (r) {
        if (r.key === e.key || (r.ts === e.ts && r.name === e.name)) match = r;
      });
      if (match) {
        if (e.resolved && !match.resolved) { match.resolved = true; changed = true; }
        return;
      }
      pinResetRequests.push({ key: e.key || ('r' + Math.random().toString(36).slice(2, 10)), name: e.name, time: e.time || '', ts: e.ts || 0, resolved: !!e.resolved });
      changed = true;
    });
    if (!changed) return;
    pinResetRequests.sort(function (a, b) { return (a.ts || 0) - (b.ts || 0); });
    savePinReqs();
    renderActivity();
    renderProfile();
  }

  /* ---------- in-question comment threads (brainstorm phase 2) ----------
   * A discussion lives on the question itself, not in Telegram: each
   * question has a thread (list of comments + a closed flag + the final
   * decision text). Closing a thread records the decision next to the
   * comments, and logs it in the activity log. Storage mirrors the
   * activity pattern: a localStorage key is primary; Firebase /comments
   * is a sibling node (never inside /bank) via sync.js pushComment /
   * onComments, so threads sync across the team. */
  var COMMENTS_KEY = 'msk-review-comments-v1';
  var comments = {}; // qid -> {list:[{id,by,text,time,ts,resolved,decision}], closed:bool, decision:''}
  function loadComments() {
    try { var raw = localStorage.getItem(COMMENTS_KEY); var c = raw ? JSON.parse(raw) : {}; comments = (c && typeof c === 'object') ? c : {}; }
    catch (e) { comments = {}; }
  }
  function saveComments() {
    try { localStorage.setItem(COMMENTS_KEY, JSON.stringify(comments)); } catch (e) { /* storage full/blocked */ }
  }
  function threadOf(qid) {
    if (!comments[qid] || !Array.isArray(comments[qid].list)) comments[qid] = { list: [], closed: false, decision: '' };
    return comments[qid];
  }
  function pushCommentRemote(row) {
    var s = window.MSK_SYNC;
    if (s && typeof s.pushComment === 'function') { try { s.pushComment(row); } catch (e) {} }
  }
  function addComment(qid, text) {
    var t = threadOf(qid);
    var row = { id: 'c' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8), qid: qid, by: reviewer || 'مراجع', text: text, time: nowTime(), ts: Date.now(), resolved: false, decision: '' };
    t.list.push(row);
    saveComments();
    pushCommentRemote(row);
    logActivity('كتب تعليق', qid, { type: 'comment', qid: qid });
    renderComments();
  }
  function closeThread(qid, decision) {
    var t = threadOf(qid);
    t.closed = true; t.decision = decision || '';
    var row = { id: 'c' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8), qid: qid, by: reviewer || 'مراجع', text: decision ? ('القرار: ' + decision) : 'النقاش اتقفل بدون قرار مكتوب', time: nowTime(), ts: Date.now(), resolved: true, decision: decision || '' };
    t.list.push(row);
    saveComments();
    pushCommentRemote(row);
    logActivity('قفل نقاش', decision ? decision : qid, { type: 'comment', qid: qid });
    renderComments();
  }
  function reopenThread(qid) {
    var t = threadOf(qid);
    t.closed = false;
    saveComments();
    renderComments();
  }
  function mergeComments(entries) {
    if (!Array.isArray(entries)) return;
    var changed = false;
    entries.forEach(function (e) {
      if (!e || !e.qid || !e.text) return;
      var t = threadOf(e.qid);
      var dup = null;
      t.list.forEach(function (c) { if (c.id === e.id || (c.ts === e.ts && c.by === e.by && c.text === e.text)) dup = c; });
      if (dup) {
        if (e.id && e.id.charAt(0) === '-' && dup.id && dup.id.charAt(0) === 'c') { dup.id = e.id; changed = true; }
        return;
      }
      t.list.push({ id: e.id || ('r' + Math.random().toString(36).slice(2, 10)), by: e.by || 'مراجع', text: e.text, time: e.time || '', ts: e.ts || 0, resolved: !!e.resolved, decision: e.decision || '' });
      if (e.decision) { t.closed = true; t.decision = e.decision; }
      changed = true;
    });
    if (changed) {
      Object.keys(comments).forEach(function (k) { comments[k].list.sort(function (a, b) { return (a.ts || 0) - (b.ts || 0); }); });
      saveComments();
      renderComments();
    }
    backfillComments();
  }
  function backfillComments() {
    var s = window.MSK_SYNC;
    if (!s || typeof s.pushComment !== 'function') return;
    Object.keys(comments).forEach(function (qid) {
      comments[qid].list.forEach(function (c) {
        if (c.id && c.id.charAt(0) === 'c') {
          try { s.pushComment({ qid: qid, by: c.by, text: c.text, time: c.time, ts: c.ts, resolved: !!c.resolved, decision: c.decision || '' }); } catch (e) {}
        }
      });
    });
  }
  function renderComments() {
    var box = $('commentsList');
    if (!box) return;
    var list = filteredQuestions();
    var q = list.length ? list[currentIndex] : null;
    var form = $('commentForm'), res = $('commentResolveRow'), closed = $('commentClosedRow');
    if (!q) {
      box.innerHTML = '<div class="empty">لا يوجد سؤال معروض.</div>';
      if (form) form.hidden = true;
      if (res) res.hidden = true;
      if (closed) closed.hidden = true;
      return;
    }
    var t = threadOf(q.qid);
    box.innerHTML = t.list.length ? t.list.map(function (c) {
      return '<div class="log-row"><span class="log-av" style="background:' + avColor(c.by) + '">' + esc(c.by.trim().charAt(0)) + '</span>' +
        '<span class="lg-main"><b>' + esc(c.by) + '</b> — ' + esc(c.text) + (c.decision ? '<span class="lg-detail">قرار موثّق</span>' : '') + '</span>' +
        '<span class="lg-time">' + esc(c.time) + '</span></div>';
    }).join('') : '<div class="empty">لسه مفيش تعليقات على السؤال ده — ابدأ النقاش.</div>';
    if (form) form.hidden = t.closed;
    if (res) res.hidden = t.closed;
    if (closed) closed.hidden = !t.closed;
    var dt = $('commentDecisionText');
    if (dt) dt.textContent = t.decision ? ('القرار: ' + t.decision) : '';
  }

  /* ---------- per-reviewer progress per chapter (brainstorm phase 2) ----------
   * Computed from the activity log (approve entries carry qid + type),
   * because approvedBy is never set on approve. An un-approve removes
   * the question from that reviewer's net count. */
  function renderReviewerProgress() {
    var box = $('reviewerProgress');
    if (!box) return;
    var sets = {}; // by -> {qid:true} net approvals
    activity.slice().reverse().forEach(function (a) {
      if (a.type !== 'approve' || !a.qid) return;
      if (!sets[a.by]) sets[a.by] = {};
      if (a.what && a.what.indexOf('ألغى اعتماد') === 0) delete sets[a.by][a.qid];
      else if (a.what && a.what.indexOf('اعتمد') === 0) sets[a.by][a.qid] = true;
    });
    var names = Object.keys(sets).filter(function (n) { return Object.keys(sets[n]).length > 0; });
    if (!names.length) { box.innerHTML = '<div class="empty">لسه مفيش اعتمادات متسجلة — تقدّم كل مراجع هيظهر هنا.</div>'; return; }
    box.innerHTML = names.map(function (n) {
      var byCh = {};
      Object.keys(sets[n]).forEach(function (qid) {
        var q = state.questions.find(function (x) { return x.qid === qid; });
        var ch = q ? displayChapter(q) : 'غير مصنف';
        byCh[ch] = (byCh[ch] || 0) + 1;
      });
      var chHtml = Object.keys(byCh).sort(function (a, b) { return byCh[b] - byCh[a]; }).map(function (ch) {
        return '<span class="chip plain">' + esc(ch) + ' · ' + byCh[ch] + '</span>';
      }).join(' ');
      return '<div class="log-row"><span class="log-av" style="background:' + avColor(n) + '">' + esc(n.trim().charAt(0)) + '</span>' +
        '<span class="lg-main"><b>' + esc(n) + '</b> — ' + Object.keys(sets[n]).length + ' اعتماد<span class="lg-detail">' + chHtml + '</span></span></div>';
    }).join('');
  }


  /* ---------- agent company UI: pipeline board, agents view, audit log (brainstorm phase 6) ----------
   * The site side of the agent company (docs/agents.md). The registry
   * below is an embedded copy of agents/agents.json (the worker's source
   * of truth) — keep stage/job/threshold in sync when the registry
   * changes. Per-question pipeline state lives on the question itself
   * (q.pipeline = {stage, agent, confidence, ts}) and is part of /bank,
   * so it syncs with the bank. The audit log is a Firebase sibling node
   * /audit (never inside /bank): every agent decision with its reason.
   * The emergency stop is a per-agent enabled flag (Firebase
   * /agentFlags), toggled by the admin only; a stopped agent's work is
   * routed to a human, the rest of the pipeline keeps running. */
  var AGENTS_UI = [
    { id: 'extractor', name: 'المستخرج', nameEn: 'Extractor', stage: 1, job: 'يقرأ الـ PDF ويطلع الأسئلة الخام بس — من غير حل ولا تصنيف ولا تعديل.', permissions: 'read-only', confidenceThreshold: 70 },
    { id: 'classifier', name: 'فاحص التصنيف', nameEn: 'Classification checker', stage: 2, job: 'يتأكد أن السؤال UL ولا LL وأي شابتر من الـ 15 — يصحح أو يعلّم «محتاج قرار بشري».', permissions: 'suggest', confidenceThreshold: 70 },
    { id: 'source-reviewer', name: 'مراجع المصدر والتكرار', nameEn: 'Source/Duplicate reviewer', stage: 3, job: 'يسجل نوع المصدر، يربط التكرار بأصله، ويعلّم المشبوه: منهج قديم؟ صياغة مشوهة؟ اختيار ناقص؟', permissions: 'suggest', confidenceThreshold: 70 },
    { id: 'solver', name: 'الحلّال', nameEn: 'Solver', stage: 4, job: 'يحل الأسئلة اللي من غير إجابة ويتحقق من الإجابات الموجودة مقابل المنهج — يوصّي بالاعتماد، ولا يعتمد أبدًا.', permissions: 'recommend-approve', confidenceThreshold: 75 },
    { id: 'skeptic', name: 'المشكك', nameEn: 'Skeptic', stage: 5, job: 'بعد الحلّال وقبل المراجع العام: يحاول يكسر السؤال — إجابتين صح؟ صياغة ملتبسة؟ اختيار مش منطقي؟', permissions: 'suggest', confidenceThreshold: 70 },
    { id: 'general-reviewer', name: 'المراجع العام', nameEn: 'General Reviewer', stage: 6, job: 'Muse / زعتر — يراجع شغل كل الوكلاء اللي قبله، ويرجّع الغلط لصاحبه، والتوصية النهائية للفريق ود. عمر.', permissions: 'recommend-approve', confidenceThreshold: 80 },
    { id: 'reporter', name: 'المُبلِّغ', nameEn: 'Reporter', stage: 7, job: 'يكتب تقرير كل دفعة: كام دخل واتقبل واترفض وليه، التكرارات، المشبوه، مين عمل إيه.', permissions: 'read-only', confidenceThreshold: 0 }
  ];
  /* The deployed agent-company Worker (Cloudflare). The site calls it
   * from the browser, so the Worker answers CORS preflight for the
   * site origin only (see worker/src/index.js). No Gemini key is ever
   * stored here: the Worker reads its GEMINI_API_KEY secret, and a
   * missing secret surfaces as a visible NO_API_KEY error, never a
   * silent failure. Wiring is live only after the CORS build is
   * deployed — see worker/README.md. */
  var WORKER_URL = 'https://msk-review-agents.jbdh2164.workers.dev';
  var workerStatus = { state: 'unknown', text: 'لم يتم فحص اتصال الـ Worker بعد.' };
  var WORKER_TOKEN_KEY = 'msk-review-worker-token-v1';
  function getWorkerToken() { try { return localStorage.getItem(WORKER_TOKEN_KEY) || ''; } catch (e) { return ''; } }
  function setWorkerToken(v) { try { if (v) localStorage.setItem(WORKER_TOKEN_KEY, v); else localStorage.removeItem(WORKER_TOKEN_KEY); } catch (e) {} }
  var workerStatusChecked = false;
  var workerRunning = {}; // agent ids currently running (parallel waves run up to 3 at once)
  var PIPELINE_STAGES = [
    { id: 'extracted', label: 'استخراج' },
    { id: 'classified', label: 'تصنيف' },
    { id: 'source-checked', label: 'مصدر وتكرار' },
    { id: 'solved', label: 'حل' },
    { id: 'skeptic-checked', label: 'مشكك' },
    { id: 'review', label: 'مراجعة عامة' },
    { id: 'reported', label: 'تقرير' },
    { id: 'done', label: 'تم' }
  ];
  var PIPELINE_LABEL = {};
  PIPELINE_STAGES.forEach(function (s) { PIPELINE_LABEL[s.id] = s.label; });
  var AGENT_FLAGS_KEY = 'msk-review-agents-v1';
  var AUDIT_KEY = 'msk-review-audit-v1';
  var AUDIT_MAX = 200;
  var agentFlags = {};
  var audit = [];
  function loadAgentFlags() {
    try { var raw = localStorage.getItem(AGENT_FLAGS_KEY); var o = raw ? JSON.parse(raw) : {}; agentFlags = (o && typeof o === 'object') ? o : {}; }
    catch (e) { agentFlags = {}; }
  }
  function saveAgentFlags() {
    try { localStorage.setItem(AGENT_FLAGS_KEY, JSON.stringify(agentFlags)); } catch (e) { /* storage full/blocked */ }
  }
  function isAgentEnabled(id) { return agentFlags[id] !== false; }
  function pushAgentFlagRemote(id, enabled) {
    var s = window.MSK_SYNC;
    if (s && typeof s.pushAgentFlag === 'function') { try { s.pushAgentFlag(id, enabled); } catch (e) {} }
  }
  function mergeAgentFlags(entries) {
    if (!Array.isArray(entries)) return;
    var changed = false;
    entries.forEach(function (e) {
      if (!e || !e.id || typeof e.enabled !== 'boolean') return;
      if (agentFlags[e.id] !== e.enabled) { agentFlags[e.id] = e.enabled; changed = true; }
    });
    if (changed) { saveAgentFlags(); renderAgents(); }
  }
  function setAgentEnabled(id, enabled) {
    if (!canDo('agents')) { toast('إيقاف/تشغيل الوكلاء للأدمن بس.'); return false; }
    var a = AGENTS_UI.find(function (x) { return x.id === id; });
    if (!a) return false;
    agentFlags[id] = !!enabled;
    saveAgentFlags();
    pushAgentFlagRemote(id, !!enabled);
    logActivity(enabled ? 'شغّل وكيل' : 'أوقف وكيل (طوارئ)', a.name + ' — ' + (enabled ? 'رجع للخط' : 'شغله بيتحول للبشري لحد ما يتصلح'));
    renderAgents();
    return true;
  }
  /* ---------- Worker calls (site -> Cloudflare Worker) ----------
   * checkWorkerStatus() GETs the Worker root once per page load and
   * shows the result in the agents view. runAgentOnCurrent() POSTs the
   * currently shown question to one agent and records the pipeline
   * stage it reached. Every failure is shown in #workerStatus — a
   * missing Gemini secret (503 NO_API_KEY), a model error, or a
   * network/CORS failure (fetch throwing) — never silent. A run result
   * is NOT written to the audit log: the worker's decision ('ok' /
   * 'human') is not an accept/reject/return verdict, and recording it
   * as one would mislabel the question. */
  /* ---------- run provider picker + cross-check (agents page) ----------
   * The picker chooses which provider a run goes to: 'auto' (the
   * Worker default — Gemini, then Groq, then OpenRouter on 429 /
   * quota / auth / 5xx) or one provider forced in the /run body
   * (body.provider). The cross-check box sends crosscheck: true, so
   * the Worker runs the same agent on Gemini + Groq and returns both
   * legs with crosscheck.agree — agreement only, never proof of
   * correctness (the log shows the Worker's agreementNote with it).
   * Both choices are per-device (localStorage), like the run token. */
  var RUN_PROVIDER_KEY = 'msk-review-run-provider-v1';
  var RUN_CROSSCHECK_KEY = 'msk-review-run-crosscheck-v1';
  var RUN_PROVIDERS = ['auto', 'gemini', 'groq', 'openrouter'];
  var PROVIDER_LABEL = { gemini: 'Gemini', groq: 'Groq', openrouter: 'OpenRouter' };
  function getRunProvider() {
    try { var v = localStorage.getItem(RUN_PROVIDER_KEY); return RUN_PROVIDERS.indexOf(v) !== -1 ? v : 'auto'; }
    catch (e) { return 'auto'; }
  }
  function setRunProvider(v) {
    if (RUN_PROVIDERS.indexOf(v) === -1) v = 'auto';
    try { localStorage.setItem(RUN_PROVIDER_KEY, v); } catch (e) {}
    renderAgents();
  }
  function runProviderLabel() {
    var p = getRunProvider();
    return p === 'auto' ? 'تلقائي — Gemini ثم Groq ثم OpenRouter' : PROVIDER_LABEL[p];
  }
  function crosscheckOn() {
    try { return localStorage.getItem(RUN_CROSSCHECK_KEY) === '1'; } catch (e) { return false; }
  }
  function setCrosscheckOn(v) {
    try { if (v) localStorage.setItem(RUN_CROSSCHECK_KEY, '1'); else localStorage.removeItem(RUN_CROSSCHECK_KEY); } catch (e) {}
    renderAgents();
  }
  /* ---------- cost guard (agents page, Phase 2) ----------
   * The per-source stop + daily request cap are enforced IN THE
   * WORKER (Cloudflare KV, bound as MSK_GUARD_KV) — the site only
   * reads the state (GET /guard/status) and sends admin commands
   * (POST /guard/stop, /guard/start, /guard/cap) with the same
   * x-worker-token the runs use. A stopped provider is never called
   * by the Worker, and a provider over its daily cap is not called
   * either. The old site-side stop (localStorage flags) is gone: it
   * blocked Gemini runs even when Groq was picked, and a UI-only
   * toggle is not enforcement. The cached status is the site's
   * pre-run gate for a FORCED provider only — with Auto the Worker
   * decides (it fails over), and its error is shown when all three
   * are stopped or capped. Defaults (free tier, per UTC day):
   * Gemini 20, Groq 1,000, OpenRouter 50 requests. */
  var GUARD_PROVIDERS = ['gemini', 'groq', 'openrouter'];
  var GUARD_DEFAULT_CAPS = { gemini: 20, groq: 1000, openrouter: 50 };
  var guardStatus = null; // { day, providers: { gemini: { stopped, todayCount, cap }, groq: { stopped, todayCount, cap, todayTokens, tokenCap, models: { '120b'|'20b'|qwen: { todayCount, cap, todayTokens, keys: [{ slot, todayCount, cap, todayTokens, tokenCap }] } } }, ... } } — groq tokenCap is the TOTAL effective cap (200,000 x 3 models x configured keys); each (model, key) entry carries its own 200,000/day token cap.
  var guardError = '';
  var guardStatusLoading = false;
  var guardStatusFetched = false;
  var guardCapDrafts = {};
  function sanitizeGuardStatus(data) {
    if (!data || typeof data !== 'object' || !data.providers || typeof data.providers !== 'object') return null;
    var out = { day: typeof data.day === 'string' ? data.day : '', providers: {} };
    GUARD_PROVIDERS.forEach(function (p) {
      var info = data.providers[p] || {};
      var entry = {
        stopped: info.stopped === true,
        todayCount: typeof info.todayCount === 'number' ? info.todayCount : 0,
        cap: typeof info.cap === 'number' ? info.cap : GUARD_DEFAULT_CAPS[p]
      };
      // Review fixes: the Worker already returns the per-model
      // breakdown + the total token cap for Groq (200,000 x keys)
      // — keep them instead of dropping them, or the panel can only
      // show the misleading total. todayTokens/tokenCap/models are
      // numbers or objects from the Worker, never user input.
      if (typeof info.todayTokens === 'number') entry.todayTokens = info.todayTokens;
      if (typeof info.tokenCap === 'number') entry.tokenCap = info.tokenCap;
      if (info.models && typeof info.models === 'object') {
        entry.models = {};
        Object.keys(info.models).forEach(function (mk) {
          var mi = info.models[mk] || {};
          entry.models[mk] = {
            todayCount: typeof mi.todayCount === 'number' ? mi.todayCount : 0,
            cap: typeof mi.cap === 'number' ? mi.cap : 0,
            todayTokens: typeof mi.todayTokens === 'number' ? mi.todayTokens : 0
          };
        });
      }
      out.providers[p] = entry;
    });
    return out;
  }
  function guardProviderInfo(provider) {
    return (guardStatus && guardStatus.providers && guardStatus.providers[provider]) || null;
  }
  function isGuardStopped(provider) {
    var info = guardProviderInfo(provider);
    return !!(info && info.stopped);
  }
  function guardFetch(path, opts) {
    var f = workerFetch();
    if (!f) return Promise.reject(new Error('no-fetch'));
    var ctrl = null;
    try { ctrl = new AbortController(); } catch (e) { ctrl = null; }
    var timer = null;
    if (ctrl) timer = setTimeout(function () { try { ctrl.abort(); } catch (e) {} }, 8000);
    var o = { method: (opts && opts.method) || 'GET', headers: { 'content-type': 'application/json', 'x-worker-token': getWorkerToken() } };
    if (opts && opts.body) o.body = JSON.stringify(opts.body);
    if (ctrl) o.signal = ctrl.signal;
    var p;
    try { p = f.call(window, WORKER_URL + path, o); }
    catch (e) { if (timer) clearTimeout(timer); return Promise.reject(e); }
    return Promise.resolve(p).then(function (res) {
      if (timer) clearTimeout(timer);
      return res.json().then(function (data) { return { res: res, data: data }; }, function () { return { res: res, data: null }; });
    }, function (err) {
      if (timer) clearTimeout(timer);
      throw err;
    });
  }
  function fetchGuardStatus() {
    if (guardStatusLoading) return Promise.resolve(guardStatus);
    var wtoken = getWorkerToken();
    if (!wtoken) { guardError = 'دخّل رمز تشغيل الوكلاء الأول — حالة الحارس محتاجة الرمز.'; return Promise.resolve(null); }
    guardStatusLoading = true;
    guardStatusFetched = true;
    return guardFetch('/guard/status').then(function (out) {
      guardStatusLoading = false;
      if (!out.res.ok || (out.data && out.data.error)) {
        guardStatus = null;
        guardError = workerErrorText(null, out.data, out.res.status);
      } else {
        guardStatus = sanitizeGuardStatus(out.data);
        guardError = guardStatus ? '' : 'الـ Worker رد بحالة حارس مش مفهومة — تحقق من نسخة الـ Worker المنشورة.';
      }
      renderAgents();
      return guardStatus;
    }).catch(function (err) {
      guardStatusLoading = false;
      guardStatus = null;
      guardError = workerErrorText(err, null, 0);
      renderAgents();
      return null;
    });
  }
  function maybeFetchGuardStatus() {
    if (currentView !== 'agents') return;
    if (!canDo('agents')) return;
    if (guardStatus || guardStatusLoading || guardStatusFetched) return;
    if (!getWorkerToken()) return;
    fetchGuardStatus();
  }
  function setGuardStopped(provider, stopped) {
    if (GUARD_PROVIDERS.indexOf(provider) === -1) return Promise.resolve(false);
    if (!canDo('agents')) { toast('إيقاف المصادر للأدمن بس.'); return Promise.resolve(false); }
    if (!getWorkerToken()) { toast('دخّل رمز تشغيل الوكلاء الأول.'); return Promise.resolve(false); }
    return guardFetch(stopped ? '/guard/stop' : '/guard/start', { method: 'POST', body: { provider: provider } }).then(function (out) {
      if (!out.res.ok || (out.data && out.data.error)) {
        toast('تعذر ' + (stopped ? 'إيقاف' : 'تشغيل') + ' ' + PROVIDER_LABEL[provider] + ': ' + workerErrorText(null, out.data, out.res.status));
        return false;
      }
      logActivity(stopped ? 'أوقف مصدر' : 'شغّل مصدر', PROVIDER_LABEL[provider] + ' — ' + (stopped ? 'حارس التكلفة في الـ Worker مش هيبعتله أي تشغيلة لحد ما ترجّعه' : 'رجع للشغل'));
      toast(stopped ? ('اتوقف ' + PROVIDER_LABEL[provider] + ' — مفيش تشغيلات جديدة هتروحله لحد ما ترجّعه.') : ('رجع ' + PROVIDER_LABEL[provider] + ' للشغل.'));
      guardStatusFetched = false;
      fetchGuardStatus();
      return true;
    }).catch(function (err) {
      toast('تعذر ' + (stopped ? 'إيقاف' : 'تشغيل') + ' ' + PROVIDER_LABEL[provider] + ': ' + workerErrorText(err, null, 0));
      return false;
    });
  }
  function setGuardCap(provider, cap) {
    if (GUARD_PROVIDERS.indexOf(provider) === -1) return Promise.resolve(false);
    if (!canDo('agents')) { toast('حدود الحارس للأدمن بس.'); return Promise.resolve(false); }
    if (!getWorkerToken()) { toast('دخّل رمز تشغيل الوكلاء الأول.'); return Promise.resolve(false); }
    var n = (cap === null || cap === '' || typeof cap === 'undefined') ? null : parseInt(cap, 10);
    if (n !== null && (isNaN(n) || n < 0)) { toast('اكتب الحد اليومي بعدد صحيح (0 بيقفل المصدر خالص) — أو سيبه فاضي ويرجع للافتراضي.'); return Promise.resolve(false); }
    return guardFetch('/guard/cap', { method: 'POST', body: { provider: provider, cap: n } }).then(function (out) {
      if (!out.res.ok || (out.data && out.data.error)) {
        toast('تعذر تظبيط حد ' + PROVIDER_LABEL[provider] + ': ' + workerErrorText(null, out.data, out.res.status));
        return false;
      }
      guardCapDrafts[provider] = '';
      // Review fixes: for Groq the cap is per model — say the
      // implied total in the toast, or "500" reads as 500/day when
      // it is really 1500. The Worker answers perModel: true.
      if (provider === 'groq' && out.data && out.data.perModel === true && n !== null) toast('اتظبط الحد اليومي لـ ' + PROVIDER_LABEL[provider] + ' على ' + n + ' طلب لكل موديل (الإجمالي ' + (n * 3) + ' طلب).');
      else if (provider === 'groq' && n === null) toast('رجع حد ' + PROVIDER_LABEL[provider] + ' للافتراضي (1000 طلب لكل موديل، 3000 إجمالي).');
      else toast(n === null ? ('رجع حد ' + PROVIDER_LABEL[provider] + ' للافتراضي (' + GUARD_DEFAULT_CAPS[provider] + ' طلب في اليوم).') : ('اتظبط الحد اليومي لـ ' + PROVIDER_LABEL[provider] + ' على ' + n + ' طلب.'));
      guardStatusFetched = false;
      fetchGuardStatus();
      return true;
    }).catch(function (err) {
      toast('تعذر تظبيط حد ' + PROVIDER_LABEL[provider] + ': ' + workerErrorText(err, null, 0));
      return false;
    });
  }
  /* Daily $ spend cap (site-side, separate from the Worker's request
   * caps above): all three providers are free tier, so cost is
   * $0.0000 and the cap never blocks today — the hook is real for
   * the day a paid provider is wired in. */
  var SPEND_CAP_KEY = 'msk-review-spend-cap-v1';
  function runCostUsd(r) { return (r && typeof r.costUsd === 'number') ? r.costUsd : 0; }
  function getSpendCap() {
    try { var v = parseFloat(localStorage.getItem(SPEND_CAP_KEY)); return (isNaN(v) || v < 0) ? 0 : v; }
    catch (e) { return 0; }
  }
  function setSpendCap(v) {
    if (!canDo('agents')) { toast('حد الإنفاق للأدمن بس.'); return false; }
    var n = parseFloat(v);
    if (isNaN(n) || n < 0) { toast('اكتب الحد اليومي بالأرقام الأول — مثال: 1.0000'); return false; }
    try { localStorage.setItem(SPEND_CAP_KEY, String(n)); } catch (e) { /* storage full/blocked */ }
    toast('اتظبط حد الإنفاق اليومي على $' + n.toFixed(4) + ' — التشغيل هيقف تلقائيًا أول ما إنفاق اليوم يعدّيه.');
    renderAgents();
    return true;
  }
  function todaySpendUsd() {
    var start = new Date(); start.setHours(0, 0, 0, 0);
    var t = start.getTime(); var s = 0;
    agentRuns.forEach(function (r) { if ((r.ts || 0) >= t) s += runCostUsd(r); });
    return s;
  }
  function spendCapBlocks() { var cap = getSpendCap(); return cap > 0 && todaySpendUsd() >= cap; }
  function workerFetch() {
    if (typeof window !== 'undefined' && typeof window.fetch === 'function') return window.fetch;
    if (typeof fetch === 'function') return fetch;
    return null;
  }
  function workerErrorText(err, resJson, status) {
    if (resJson && resJson.error === 'NO_API_KEY') return 'الـ Worker شغال بس مفيش مفتاح Gemini (NO_API_KEY) — حط الـ secret GEMINI_API_KEY في Cloudflare (Workers > msk-review-agents > Settings > Variables and Secrets).';
    if (resJson && resJson.error === 'MODEL_ERROR') return 'خطأ من النموذج: ' + (resJson.detail || 'من غير تفاصيل') + '.';
    if (resJson && resJson.error === 'GUARD_STORE_UNAVAILABLE') return 'حارس التكلفة مش لاقي مخزنه (KV) — اربط MSK_GUARD_KV في Cloudflare وانشر الـ Worker من جديد.';
    if (resJson && resJson.error === 'PROVIDER_STOPPED') return 'المصدر موقوف من حارس التكلفة — شغّله الأول من شاشة الوكلاء.';
    if (resJson && resJson.error === 'UNAUTHORIZED') return 'رمز تشغيل الوكلاء غلط أو مش متسجل — دخّل الرمز الصح في شاشة الوكلاء (بيتاخد من الأدمن، وبيتحفظ على الجهاز ده بس).';
    if (resJson && resJson.error === 'WORKER_TOKEN_NOT_SET') return 'رمز تشغيل الوكلاء لسه مش متظبط كـ secret في Cloudflare — حط WORKER_TOKEN في Workers > msk-review-agents > Settings > Variables and Secrets.';
    if (resJson && resJson.error === 'RATE_LIMITED') return 'طلبات كتير في الدقيقة من نفس الجهاز — استنى دقيقة وحاول تاني.';
    if (resJson && resJson.error) return 'خطأ من الـ Worker: ' + resJson.error + (resJson.detail ? ' — ' + resJson.detail : '') + '.';
    if (status) return 'الـ Worker رد بحالة ' + status + ' من غير تفاصيل.';
    if (err) return 'تعذر الوصول للـ Worker — تحقق من الاتصال، ومن أن نسخة CORS منشورة (الـ preflight بيرجع الهيدرز).';
    return 'خطأ غير معروف في الاتصال بالـ Worker.';
  }
  function setWorkerStatus(state, text) {
    workerStatus = { state: state, text: text };
    var box = $('workerStatus');
    if (box) box.textContent = text;
    // Health header: the dot + border follow the Worker state.
    var health = $('workerHealth');
    if (health) health.className = 'health health-' + (state === 'ok' ? 'ok' : state === 'error' ? 'error' : state === 'checking' ? 'checking' : 'unknown');
  }
  function checkWorkerStatus() {
    var f = workerFetch();
    if (!f) { setWorkerStatus('error', 'المتصفح ده مش بيدعم fetch — مش هينفع يكلم الـ Worker.'); return Promise.resolve(workerStatus); }
    setWorkerStatus('checking', 'جارٍ فحص اتصال الـ Worker…');
    var ctrl = null;
    try { ctrl = new AbortController(); } catch (e) { ctrl = null; }
    var timer = null;
    if (ctrl) timer = setTimeout(function () { try { ctrl.abort(); } catch (e) {} }, 8000);
    var p;
    try { p = f.call(window, WORKER_URL + '/', ctrl ? { signal: ctrl.signal } : {}); }
    catch (e) {
      if (timer) clearTimeout(timer);
      setWorkerStatus('error', workerErrorText(e, null, 0));
      return Promise.resolve(workerStatus);
    }
    return Promise.resolve(p).then(function (res) {
      if (timer) clearTimeout(timer);
      return res.json().then(function (data) {
        var n = data && Array.isArray(data.agents) ? data.agents.length : 0;
        if (res.ok && n) setWorkerStatus('ok', 'الـ Worker شغال — ' + n + ' وكلاء متاحين.');
        else setWorkerStatus('error', workerErrorText(null, data, res.status));
        return workerStatus;
      }, function () {
        setWorkerStatus('error', 'الـ Worker رد بس الرد مش JSON — تحقق من الرابط.');
        return workerStatus;
      });
    }).catch(function (err) {
      if (timer) clearTimeout(timer);
      setWorkerStatus('error', workerErrorText(err, null, 0));
      return workerStatus;
    });
  }
  function runAgentOnCurrent(agentId, runOpts) {
    var a = AGENTS_UI.find(function (x) { return x.id === agentId; });
    if (!a) return Promise.resolve(false);
    if (!canDo('agents')) { toast('تشغيل الوكلاء للأدمن بس.'); return Promise.resolve(false); }
    if (!isAgentEnabled(agentId)) { toast('الوكيل موقوف (طوارئ) — شغّله الأول.'); return Promise.resolve(false); }
    var selProvider = getRunProvider();
    if (selProvider !== 'auto' && isGuardStopped(selProvider)) { toast('مصدر ' + PROVIDER_LABEL[selProvider] + ' موقوف من حارس التكلفة — شغّله الأول من شاشة الوكلاء.'); return Promise.resolve(false); }
    if (spendCapBlocks()) { toast('حد الإنفاق اليومي اتعدّى ($' + getSpendCap().toFixed(4) + ') — التشغيل واقف لحد بكره.'); return Promise.resolve(false); }
    // Speedup S1: parallel waves run up to 3 agents at once, so the
    // running guard is per agent, not one global flag. A manual run
    // still waits for any running agent; a pipeline wave (fromPipeline)
    // skips that check — its own wave cap is what bounds concurrency.
    if (workerRunning[agentId]) { toast('الوكيل ده شغال دلوقتي — استنى يخلص.'); return Promise.resolve(false); }
    if (!(runOpts && runOpts.fromPipeline) && Object.keys(workerRunning).length) { toast('في وكيل شغال دلوقتي — استنى يخلص.'); return Promise.resolve(false); }
    var list = filteredQuestions();
    var q = list[currentIndex] || null;
    if (!q) { setWorkerStatus('error', 'مفيش سؤال حالي — افتح شاشة المراجعة واختار سؤال الأول.'); return Promise.resolve(false); }
    var f = workerFetch();
    if (!f) { setWorkerStatus('error', 'المتصفح ده مش بيدعم fetch — مش هينفع يكلم الـ Worker.'); return Promise.resolve(false); }
    var wtoken = getWorkerToken();
    if (!wtoken) { setWorkerStatus('error', 'دخّل رمز تشغيل الوكلاء الأول من شاشة الوكلاء (الرمز بيتاخد من الأدمن وبيتحفظ على الجهاز ده بس).'); renderAgents(); return Promise.resolve(false); }
    workerRunning[agentId] = true;
    setWorkerStatus('checking', 'جارٍ تشغيل ' + a.name + ' على ' + q.qid + '…');
    renderAgents();
    var optText = ['A', 'B', 'C', 'D', 'E', 'F'].map(function (k) { return q['option' + k] ? k + ') ' + q['option' + k] : ''; }).filter(function (s) { return !!s; }).join('\n');
    // Speedup S1: the Worker JSON-stringifies the whole input into the
    // solver/skeptic/source-reviewer/reporter prompts, so sending the
    // question text twice (question + text) doubles ~130 tokens per
    // call. `text` is sent ONLY to the extractor — it is the one agent
    // that reads input.text.
    var input = { qid: q.qid, question: q.qid + '\n' + (q.question || '') + (optText ? '\n' + optText : '') };
    if (agentId === 'extractor') input.text = (q.question || '') + (optText ? '\n' + optText : '');
    // Source metadata (decision 6): the site passes the original file +
    // the source type with every question, so the agents can identify
    // the source instead of guessing it. sourceType is not a bank field
    // yet, so it reads 'unknown' until the upload form records it.
    input.originalFile = q.sourceFile || 'unknown';
    input.sourceType = q.sourceType || 'unknown';
    // Curriculum reference (retrieval wiring): the excerpt matched at
    // import travels to the solver, skeptic and source-reviewer only —
    // the three agents that verify against the reference. A missing
    // excerpt is recorded as missing, never invented.
    input.curriculumVersion = CURRICULUM_VERSION;
    var excerptUsed = false;
    if (EXCERPT_AGENTS.indexOf(agentId) !== -1 && q.curriculumExcerpt) {
      input.curriculumExcerpt = q.curriculumExcerpt.excerpt;
      input.curriculumCitation = curriculumCitationText(q.curriculumExcerpt);
      excerptUsed = true;
    } else if (EXCERPT_AGENTS.indexOf(agentId) !== -1) {
      input.curriculumExcerptMissing = true;
    }
    // Speedup S2: the skeptic checks the solver's proposed answer —
    // it must not re-solve blind. The latest non-error solver run
    // for this question (from the run log) carries the answer; the
    // Worker JSON-stringifies the whole input into the skeptic
    // prompt, so the field reaches the model. When there is no
    // solver answer to check (solver not run yet, or it errored),
    // the missing flag is sent instead — never invented.
    if (agentId === 'skeptic') {
      var solverRun = null;
      for (var si = agentRuns.length - 1; si >= 0; si--) {
        var sr = agentRuns[si];
        if (sr && sr.agent === 'solver' && sr.qid === q.qid && sr.decision !== 'error') { solverRun = sr; break; }
      }
      if (solverRun) {
        var sdet = solverRun.details || {};
        input.solverAnswer = {
          answer: typeof sdet.answer === 'string' ? sdet.answer : null,
          reason: typeof solverRun.reason === 'string' ? solverRun.reason : '',
          verified: typeof sdet.verified === 'boolean' ? sdet.verified : null,
          verification: typeof sdet.verification === 'string' ? sdet.verification : null,
          curriculumRef: typeof sdet.curriculumRef === 'string' ? sdet.curriculumRef : null
        };
      } else {
        input.solverAnswerMissing = true;
      }
    }
    var disabled = AGENTS_UI.filter(function (x) { return !isAgentEnabled(x.id); }).map(function (x) { return x.id; });
    var ctrl = null;
    try { ctrl = new AbortController(); } catch (e) { ctrl = null; }
    var timer = null;
    if (ctrl) timer = setTimeout(function () { try { ctrl.abort(); } catch (e) {} }, 60000);
    var runBody = { input: input, disabledAgents: disabled };
    if (selProvider !== 'auto') runBody.provider = selProvider;
    if (crosscheckOn()) runBody.crosscheck = true;
    var opts = { method: 'POST', headers: { 'content-type': 'application/json', 'x-worker-token': wtoken }, body: JSON.stringify(runBody) };
    if (ctrl) opts.signal = ctrl.signal;
    var p;
    try { p = f.call(window, WORKER_URL + '/run/' + agentId, opts); }
    catch (e) {
      if (timer) clearTimeout(timer);
      delete workerRunning[agentId];
      setWorkerStatus('error', 'تشغيل ' + a.name + ' على ' + q.qid + ' فشل: ' + workerErrorText(e, null, 0));
      recordAgentRun(agentId, q.qid, { ok: false, decision: 'error', confidence: 0, reason: workerErrorText(e, null, 0), curriculumVersion: CURRICULUM_VERSION, curriculumExcerptUsed: excerptUsed, curriculumCitation: excerptUsed ? curriculumCitationText(q.curriculumExcerpt) : null });
      renderAgents();
      return Promise.resolve(false);
    }
    return Promise.resolve(p).then(function (res) {
      if (timer) clearTimeout(timer);
      return res.json().then(function (data) { return { res: res, data: data }; }, function () { return { res: res, data: null }; });
    }).then(function (out) {
      delete workerRunning[agentId];
      var data = out.data;
      if (!out.res.ok || (data && data.error)) {
        var errText = workerErrorText(null, data, out.res.status);
        setWorkerStatus('error', 'تشغيل ' + a.name + ' على ' + q.qid + ' فشل: ' + errText);
        recordAgentRun(agentId, q.qid, { ok: false, decision: 'error', confidence: 0, reason: errText, provider: data && data.provider, model: data && data.model, serverMs: data && data.serverMs, usage: data && data.usage, rateLimit: data && data.rateLimit, curriculumVersion: CURRICULUM_VERSION, curriculumExcerptUsed: excerptUsed, curriculumCitation: excerptUsed ? curriculumCitationText(q.curriculumExcerpt) : null });
        renderAgents();
        return false;
      }
      var conf = data && typeof data.confidence === 'number' ? data.confidence : 0;
      var stage = PIPELINE_STAGES[a.stage - 1] ? PIPELINE_STAGES[a.stage - 1].id : null;
      var piped = true;
      if (stage) piped = setPipeline(q.qid, stage, agentId, conf);
      // The reporter's per-question summary (decision 11) is stored on
      // the question's own bank record and mirrored into the report.
      if (agentId === 'reporter' && data && data.result) storePerQuestionSummary(q, data.result);
      if (!piped) {
        setWorkerStatus('error', 'نجح تشغيل ' + a.name + ' على ' + q.qid + ' بس السؤال ميوصلش لمرحلة «' + (PIPELINE_LABEL[stage] || stage) + '» من غير توصية المراجع العام + اعتماد بشري — راجع السؤال واعتمده الأول.');
      } else {
        setWorkerStatus('ok', 'نجح تشغيل ' + a.name + ' على ' + q.qid + ' — قرار: ' + ((data && data.decision) || 'ok') + ' · ثقة ' + conf + '% · ' + ((data && data.reason) || 'من غير سبب مكتوب') + '.');
      }
      recordAgentRun(agentId, q.qid, { ok: true, decision: (data && data.decision) || 'ok', confidence: conf, reason: (data && data.reason) || '', result: data && data.result, provider: data && data.provider, model: data && data.model, serverMs: data && data.serverMs, usage: data && data.usage, rateLimit: data && data.rateLimit, crosscheck: data && data.crosscheck, curriculumVersion: CURRICULUM_VERSION, curriculumExcerptUsed: excerptUsed, curriculumCitation: excerptUsed ? curriculumCitationText(q.curriculumExcerpt) : null });
      renderAgents();
      return true;
    }).catch(function (err) {
      if (timer) clearTimeout(timer);
      delete workerRunning[agentId];
      setWorkerStatus('error', 'تشغيل ' + a.name + ' على ' + q.qid + ' فشل: ' + workerErrorText(err, null, 0));
      recordAgentRun(agentId, q.qid, { ok: false, decision: 'error', confidence: 0, reason: workerErrorText(err, null, 0), curriculumVersion: CURRICULUM_VERSION, curriculumExcerptUsed: excerptUsed, curriculumCitation: excerptUsed ? curriculumCitationText(q.curriculumExcerpt) : null });
      renderAgents();
      return false;
    });
  }
  /* ---------- spaced pipeline run (agents page) ----------
   * Runs the agents on the current question. The extractor is NOT in
   * the per-question pipeline (Speedup S1): it runs at PDF import,
   * and re-extracting an existing question adds ~1,100 tokens for
   * nothing. It stays manually runnable from its card.
   *
   * Pacing is provider-aware (Speedup S1): Gemini's free tier allows
   * 5 generate_content requests/min/model, so Gemini (and 'auto',
   * which tries Gemini first) still runs one agent at a time with a
   * 13s gap between starts — firing all 7 at once 429s the last one
   * (that is exactly what happened to the Reporter on ARM-001). On
   * Groq/OpenRouter the agents run in parallel waves of up to 3 with
   * a 2s gap between waves (measured 2.6x faster, 5.7s -> 2.2s, same
   * tokens). NEVER 6 at once: 6 calls in ~6s returned 502 on Groq
   * (8,000 TPM minute cap), so waves stay 2-3.
   *
   * Wave order keeps the pipeline stages in order: stages 2-4
   * (classifier, source-reviewer, solver) share one wave, then the
   * skeptic alone, then the general-reviewer, then the reporter
   * alone last — the reporter needs every prior decision for its
   * per-question summary, and the review gate needs the stage to be
   * 'review' before the reporter may set 'reported'. Skips
   * emergency-stopped agents; stops the chain if the picked source
   * is stopped (Worker guard) or the daily spend cap is hit. */
  var pipelineRunning = false;
  function pipelineWaves(ids) {
    // Stage groups in pipeline order; the early stages share one wave
    // (at most 3 agents), the later stages run alone so the pipeline
    // stage never lands out of order.
    var early = [];
    var later = { 5: [], 6: [], 7: [] };
    ids.forEach(function (id) {
      var a = AGENTS_UI.find(function (x) { return x.id === id; });
      if (!a) return;
      if (a.stage >= 2 && a.stage <= 4) early.push(id);
      else if (later[a.stage]) later[a.stage].push(id);
    });
    var waves = [];
    for (var i = 0; i < early.length; i += 3) waves.push(early.slice(i, i + 3));
    [5, 6, 7].forEach(function (st) { if (later[st].length) waves.push(later[st]); });
    return waves;
  }
  function pipelineGapMs(provider) {
    // 2s between wave starts on Groq/OpenRouter; 13s between starts
    // on Gemini (and 'auto', which tries Gemini first).
    return (provider === 'groq' || provider === 'openrouter') ? 2000 : 13000;
  }
  function pipelinePlan(provider, ids) {
    // The plan the pipeline run actually follows: waves + gap. The
    // parallel path is Groq/OpenRouter only; Gemini and 'auto' stay
    // one agent at a time.
    var parallel = provider === 'groq' || provider === 'openrouter';
    return { parallel: parallel, gapMs: pipelineGapMs(provider), waves: parallel ? pipelineWaves(ids) : ids.map(function (id) { return [id]; }) };
  }
  function runPipelineOnCurrent() {
    if (!canDo('agents')) { toast('تشغيل الوكلاء للأدمن بس.'); return Promise.resolve(false); }
    if (pipelineRunning) { toast('خط الإنتاج شغال دلوقتي — استنى يخلص.'); return Promise.resolve(false); }
    if (getRunProvider() !== 'auto' && isGuardStopped(getRunProvider())) { toast('مصدر ' + PROVIDER_LABEL[getRunProvider()] + ' موقوف من حارس التكلفة — شغّله الأول من شاشة الوكلاء.'); return Promise.resolve(false); }
    if (spendCapBlocks()) { toast('حد الإنفاق اليومي اتعدّى ($' + getSpendCap().toFixed(4) + ') — التشغيل واقف لحد بكره.'); return Promise.resolve(false); }
    var ids = AGENTS_UI.filter(function (a) { return a.id !== 'extractor' && isAgentEnabled(a.id); }).map(function (a) { return a.id; });
    if (!ids.length) { toast('مفيش وكيل شغّال في خط السؤال — شغّل واحد على الأقل الأول.'); return Promise.resolve(false); }
    pipelineRunning = true;
    renderAgents();
    var plan = pipelinePlan(getRunProvider(), ids);
    var waves = plan.waves;
    var wi = 0; var lastStart = 0;
    function next() {
      if (wi >= waves.length) { pipelineRunning = false; renderAgents(); toast('اكتملت جولة خط الإنتاج.'); return; }
      if ((getRunProvider() !== 'auto' && isGuardStopped(getRunProvider())) || spendCapBlocks()) { pipelineRunning = false; renderAgents(); toast('اتوقف خط الإنتاج — المصدر موقوف أو حد الإنفاق اتعدّى.'); return; }
      var wait = Math.max(0, plan.gapMs - (Date.now() - lastStart));
      setTimeout(function () {
        lastStart = Date.now();
        var wave = waves[wi++];
        var ps = wave.map(function (id) { return runAgentOnCurrent(id, { fromPipeline: true }); });
        Promise.all(ps).then(function () { next(); }, function () { next(); });
      }, wait);
    }
    next();
    return Promise.resolve(true);
  }
  /* ---------- batch runner (Phase 3) ----------
   * The pipeline over MANY questions, driven by the Worker's Cron
   * Trigger — NOT by this tab. The site only CREATES the batch (it
   * picks the eligible questions and sends their payloads to the
   * Worker), MONITORS it (GET /batch/status), and APPLIES the results
   * to the bank (GET /batch/sync). The model calls happen server-side,
   * one agent step per cron tick; the tab never has to stay open.
   *
   * Eligibility (the rule, stated once here and in the PR body):
   * a question enters a batch only when it is NOT approved, NOT
   * removed, NOT already waiting for a human, NOT held out by the
   * team, and its pipeline stage has not reached 'review' yet.
   * Approved questions never re-enter; neither do removed ones.
   *
   * Applying (sync): each recorded decision is replayed through the
   * SAME functions the single-question flow uses — setPipeline (so
   * the review gate still blocks 'reported'/'done' without human
   * approval), recordAgentRun (run log + Firebase mirror), and
   * storePerQuestionSummary (the per-question summary on the question
   * record — Speedup S2: the deterministic summary the Worker
   * stored, or the reporter decision for pre-S2 batches, or the same
   * fields derived locally as a fallback). A question whose outcome is needs-human gets
   * q.status = 'needs-human' and waits for a human; a clean question
   * waits at 'review' for the Muse loop + team approval. q.approved
   * is NEVER set here. Decisions carry the stable batch id
   * ('b-<batch>-<qid>-<agent>'), so a second sync skips rows already
   * in the run log — sync is safe to run twice. The batch-end report
   * (Speedup S2: the reporter runs once per batch) is shown on the
   * Agents page from the batch record — it is not applied to the
   * bank; the per-question summaries already are. */
  var batchStatusCache = null;
  var batchSyncing = false;
  var lastBatchScopeOptions = '';
  var BATCH_STATUS_LABEL = { active: 'شغالة', paused: 'موقوفة مؤقتًا', 'paused-cap': 'واقفة — حد الإنفاق اليومي', 'paused-error': 'واقفة — خطأ', finished: 'خلصت', stopped: 'اتوقفت نهائيًا' };
  function batchAgentIds() {
    // Speedup S1: the extractor runs at PDF import, never per
    // question. Speedup S2: the reporter runs once per batch, at
    // batch end, never per question. The Worker excludes both from
    // the batch's agent list too, so this only guards the "all
    // agents stopped" check.
    return AGENTS_UI.filter(function (a) { return a.id !== 'extractor' && a.id !== 'reporter' && isAgentEnabled(a.id); }).map(function (a) { return a.id; });
  }
  function batchEligibleQuestions() {
    return state.questions.filter(function (q) {
      if (!q || !q.qid) return false;
      if (q.approved) return false;
      if (q.status === 'removed' || q.status === 'needs-human') return false;
      if (q.heldOut) return false;
      var st = q.pipeline && q.pipeline.stage;
      if (st === 'review' || st === 'reported' || st === 'done') return false;
      return true;
    });
  }
  function batchQuestionPayload(q) {
    var optText = ['A', 'B', 'C', 'D', 'E', 'F'].map(function (k) { return q['option' + k] ? k + ') ' + q['option' + k] : ''; }).filter(function (s) { return !!s; }).join('\n');
    // Speedup S1: no `text` — the question is sent once (in
    // `question`); the extractor is the only agent that reads `text`,
    // and it never runs in a batch.
    var p = {
      qid: q.qid,
      question: q.qid + '\n' + (q.question || '') + (optText ? '\n' + optText : ''),
      originalFile: q.sourceFile || 'unknown',
      sourceType: q.sourceType || 'unknown',
      curriculumVersion: CURRICULUM_VERSION,
      // Speedup S2: the option count, so the Worker can derive the
      // per-question summary's verified.options flag without
      // guessing (the site's fields are the source of truth).
      optionCount: ['A', 'B', 'C', 'D', 'E', 'F'].filter(function (k) { return !!q['option' + k]; }).length
    };
    if (q.curriculumExcerpt && q.curriculumExcerpt.excerpt) {
      p.curriculumExcerpt = q.curriculumExcerpt.excerpt;
      p.curriculumCitation = curriculumCitationText(q.curriculumExcerpt);
    } else {
      p.curriculumExcerptMissing = true;
    }
    return p;
  }
  function batchCreate() {
    if (!canDo('agents')) { toast('الدفعات للأدمن بس.'); return Promise.resolve(false); }
    if (!getWorkerToken()) { toast('دخّل رمز تشغيل الوكلاء الأول من شاشة الوكلاء.'); return Promise.resolve(false); }
    var scope = $('batchScopeSelect') ? $('batchScopeSelect').value : 'all';
    var list = batchEligibleQuestions();
    if (scope !== 'all') list = list.filter(function (q) { return (q.sourceFile || '') === scope; });
    // Batch count picker: a number N takes the first N eligible
    // questions in bank order; empty/invalid/≤0 means all eligible.
    var limitEl = $('batchCountInput');
    var limit = limitEl ? parseInt(limitEl.value, 10) : NaN;
    if (!(limit >= 1)) limit = null;
    if (limit) list = list.slice(0, limit);
    if (!list.length) { toast('مفيش أسئلة مؤهلة في النطاق ده.'); return Promise.resolve(false); }
    if (!batchAgentIds().length) { toast('كل الوكلاء موقوفين — شغّل واحد على الأقل الأول.'); return Promise.resolve(false); }
    var body = {
      questions: list.map(batchQuestionPayload),
      selection: { rule: scope === 'all' ? 'all-eligible' : 'source-file', sourceFile: scope === 'all' ? null : scope, limit: limit },
      provider: getRunProvider(),
      disabledAgents: AGENTS_UI.filter(function (a) { return !isAgentEnabled(a.id); }).map(function (a) { return a.id; }),
      createdBy: (typeof reviewer === 'string' && reviewer) ? reviewer : 'admin'
    };
    return guardFetch('/batch/create', { method: 'POST', body: body }).then(function (out) {
      if (!out.res.ok || (out.data && out.data.error)) { toast('إنشاء الدفعة فشل: ' + workerErrorText(null, out.data, out.res.status)); return false; }
      toast('اتعملت الدفعة — ' + out.data.questions + ' سؤال، والـ Worker هيمشيها لوحده (خطوة في الدقيقة).');
      return batchRefresh();
    }).catch(function (err) {
      toast('إنشاء الدفعة فشل: ' + workerErrorText(err, null, 0));
      return false;
    });
  }
  function batchControl(path, doneMsg) {
    if (!canDo('agents')) { toast('الدفعات للأدمن بس.'); return Promise.resolve(false); }
    if (!getWorkerToken()) { toast('دخّل رمز تشغيل الوكلاء الأول من شاشة الوكلاء.'); return Promise.resolve(false); }
    return guardFetch(path, { method: 'POST', body: {} }).then(function (out) {
      if (!out.res.ok || (out.data && out.data.error)) { toast(workerErrorText(null, out.data, out.res.status)); return false; }
      if (doneMsg) toast(doneMsg);
      return batchRefresh();
    }).catch(function (err) {
      toast(workerErrorText(err, null, 0));
      return false;
    });
  }
  // Follow-up fixes (user review #2): /batch/status and /batch/sync
  // now page (40 per page) — loop all pages so the progress list
  // and the sync still see every question. A response without
  // hasMore is one page (old Worker / mocks).
  function batchFetchAll(path) {
    var all = [];
    var offset = 0;
    function page() {
      return guardFetch(path + '?offset=' + offset + '&limit=40').then(function (out) {
        if (!out.res.ok || (out.data && out.data.error)) {
          var err = new Error(workerErrorText(null, out.data, out.res.status));
          err.workerOut = out;
          throw err;
        }
        var qs = out.data.questions || [];
        all = all.concat(qs);
        if (out.data.hasMore === true && qs.length) { offset += qs.length; return page(); }
        return { batch: out.data.batch, questions: all, total: typeof out.data.total === 'number' ? out.data.total : all.length, hasMore: false };
      });
    }
    return page();
  }
  function batchRefresh() {
    if (!getWorkerToken()) { batchStatusCache = null; renderAgents(); return Promise.resolve(null); }
    return batchFetchAll('/batch/status').then(function (data) {
      batchStatusCache = data;
      renderAgents();
      return batchStatusCache;
    }).catch(function () {
      batchStatusCache = null;
      renderAgents();
      return null;
    });
  }
  // Speedup S2 — the same deterministic per-question summary the
  // Worker derives (batchPerQuestionSummary), derived locally from
  // the recorded decisions. Used only as a fallback at sync when
  // the Worker record carries no stored perQuestion (older
  // batches); the fields and rules match the Worker's, so the two
  // never disagree on what a summary says.
  function buildPerQuestionSummary(q, qs) {
    if (!q || !qs || typeof qs !== 'object') return null;
    var byAgent = {};
    (qs.decisions || []).forEach(function (d) { if (d && d.agent) byAgent[d.agent] = d; });
    var entry = { qid: q.qid };
    entry.status = (qs.outcome && qs.outcome.needsHuman) ? 'needs-human' : 'in-review';
    var cls = byAgent.classifier && byAgent.classifier.result;
    if (cls && typeof cls === 'object') {
      var cparts = [];
      if (typeof cls.limb === 'string' && cls.limb) cparts.push(cls.limb);
      if (typeof cls.chapter === 'string' && cls.chapter) cparts.push(cls.chapter);
      if (cparts.length) entry.classification = cparts.join(' — ');
    }
    var srcD = byAgent['source-reviewer'];
    var src = srcD && srcD.result;
    if (src && typeof src === 'object') {
      var sparts = [];
      if (typeof src.sourceType === 'string' && src.sourceType) sparts.push(src.sourceType);
      if (typeof src.originalFile === 'string' && src.originalFile) sparts.push(src.originalFile);
      if (sparts.length) entry.source = sparts.join(' — ');
    }
    var solD = byAgent.solver;
    var sol = solD && solD.result;
    var skp = byAgent.skeptic && byAgent.skeptic.result;
    // Review fixes: a mark means the agent AGREED (decision 'ok' AND
    // the result affirms it) — not merely that the agent ran. Must
    // match the Worker's batchPerQuestionSummary exactly, so the two
    // never disagree.
    var verified = {
      source: !!(srcD && srcD.decision === 'ok' && src && src.verified && src.verified.source === true),
      duplicate: !!(srcD && srcD.decision === 'ok' && src && src.verified && src.verified.duplicate === true),
      curriculum: !!(solD && solD.decision === 'ok' && sol && sol.verification === 'curriculum'),
      wording: !!(solD && solD.decision === 'ok')
    };
    var optCount = ['A', 'B', 'C', 'D', 'E', 'F'].filter(function (k) { return !!q['option' + k]; }).length;
    verified.options = optCount >= 4;
    entry.verified = verified;
    var solD = byAgent.solver;
    var skpD = byAgent.skeptic;
    // Follow-up fixes (user review #2): solutionConfirmed needs the
    // skeptic to have ACTUALLY checked the solution — a missing,
    // errored, or 'human'-routed skeptic never confirms it, even
    // when the solver says verified. Same decision-gating as the
    // verified marks above (PR #51 fixed the marks but missed this
    // field, and it feeds the report counters). Must stay in sync
    // with the Worker's batchPerQuestionSummary.
    entry.solutionConfirmed = !!(solD && solD.decision === 'ok' && sol && sol.verified === true && skpD && skpD.decision === 'ok' && !(skp && skp.solutionVerified === false));
    if (sol && Array.isArray(sol.changes) && sol.changes.length) entry.changes = sol.changes;
    entry.finalStatus = entry.status;
    return entry;
  }
  function batchApplyQuestion(qs) {
    var q = state.questions.find(function (x) { return x.qid === qs.qid; });
    if (!q || !qs.outcome) return 'skipped';
    var applied = 0;
    (qs.decisions || []).forEach(function (d) {
      if (!d || !d.agent) return;
      var dup = agentRuns.some(function (r) { return r.batchRunId === d.id; });
      if (!dup) {
        recordAgentRun(d.agent, qs.qid, { ok: d.decision !== 'error', decision: d.decision, confidence: typeof d.confidence === 'number' ? d.confidence : 0, reason: d.reason || '', result: d.result, provider: d.provider, model: d.model, serverMs: d.serverMs, usage: d.usage, rateLimit: d.rateLimit, curriculumVersion: d.curriculumVersion, curriculumExcerptUsed: false, curriculumCitation: null, batchRunId: d.id });
        applied++;
      }
      var stage = PIPELINE_STAGES[(d.stage || 1) - 1] ? PIPELINE_STAGES[(d.stage || 1) - 1].id : null;
      if (stage) setPipeline(qs.qid, stage, d.agent, typeof d.confidence === 'number' ? d.confidence : 0);
    });
    // Speedup S2: the per-question summary no longer comes from a
    // reporter decision — the reporter runs once per batch, at batch
    // end. Priority: a reporter decision if the batch had one
    // (pre-S2 batches), then the deterministic summary the Worker
    // stored on the question record, then the same fields derived
    // locally from the recorded decisions as a fallback.
    var rep = (qs.decisions || []).filter(function (d) { return d.agent === 'reporter' && d.result; })[0];
    if (rep) storePerQuestionSummary(q, rep.result);
    else if (qs.perQuestion) storePerQuestionSummary(q, { perQuestion: [qs.perQuestion] });
    else {
      var derived = buildPerQuestionSummary(q, qs);
      if (derived) storePerQuestionSummary(q, { perQuestion: [derived] });
    }
    q.status = qs.outcome.needsHuman ? 'needs-human' : 'in-review';
    if (qs.outcome.needsHuman) q.batchNeedsHumanReason = qs.outcome.reason || '';
    else if (q.batchNeedsHumanReason) delete q.batchNeedsHumanReason;
    return applied ? 'applied' : 'already';
  }
  function batchSync() {
    if (!canDo('agents')) { toast('الدفعات للأدمن بس.'); return Promise.resolve(false); }
    if (!getWorkerToken()) { toast('دخّل رمز تشغيل الوكلاء الأول من شاشة الوكلاء.'); return Promise.resolve(false); }
    if (batchSyncing) { toast('المزامنة شغالة دلوقتي — استنى تخلص.'); return Promise.resolve(false); }
    batchSyncing = true;
    renderAgents();
    // Follow-up fixes: /batch/sync now pages — batchFetchAll loops
    // all pages so a >48-question batch still syncs fully.
    return batchFetchAll('/batch/sync').then(function (data) {
      batchSyncing = false;
      var counts = { applied: 0, already: 0, skipped: 0, needsHuman: 0 };
      (data.questions || []).forEach(function (qs) {
        var r = batchApplyQuestion(qs);
        counts[r === 'applied' ? 'applied' : r === 'already' ? 'already' : 'skipped']++;
        if (qs.outcome && qs.outcome.needsHuman) counts.needsHuman++;
      });
      saveState();
      renderAgents();
      toast('المزامنة خلصت — ' + counts.applied + ' سؤال اتطبقوا، ' + counts.already + ' كانوا متطبقين قبل كده، ' + counts.needsHuman + ' محتاجين بشري.');
      return true;
    }).catch(function (err) {
      batchSyncing = false;
      toast('المزامنة فشلت: ' + (err && err.workerOut ? workerErrorText(null, err.workerOut.data, err.workerOut.res.status) : workerErrorText(err, null, 0)));
      renderAgents();
      return false;
    });
  }
  function renderAgentsBatch() {
    var admin = canDo('agents');
    var b = batchStatusCache && batchStatusCache.batch;
    var sel = $('batchScopeSelect');
    if (sel) {
      var files = {};
      batchEligibleQuestions().forEach(function (q) { files[q.sourceFile || ''] = true; });
      var opts = '<option value="all">كل الأسئلة المؤهلة</option>' + Object.keys(files).sort().map(function (f) { return '<option value="' + esc(f) + '">' + esc(f || 'من غير ملف') + '</option>'; }).join('');
      if (opts !== lastBatchScopeOptions) { lastBatchScopeOptions = opts; sel.innerHTML = opts; }
      sel.disabled = !admin;
    }
    var cnt = $('batchEligibleCount');
    if (cnt) {
      var scope = sel ? sel.value : 'all';
      var n = batchEligibleQuestions().length;
      if (scope !== 'all') n = batchEligibleQuestions().filter(function (q) { return (q.sourceFile || '') === scope; }).length;
      var limEl = $('batchCountInput');
      var lim = limEl ? parseInt(limEl.value, 10) : NaN;
      if (!(lim >= 1)) lim = null;
      var eff = lim ? Math.min(lim, n) : n;
      cnt.textContent = n ? (n + ' سؤال مؤهل في النطاق ده' + (lim ? ' — الدفعة هتاخد أول ' + eff : '')) : 'مفيش أسئلة مؤهلة في النطاق ده';
    }
    var st = $('batchState');
    if (st) {
      st.textContent = batchSyncing ? 'جارٍ المزامنة…' : (b ? ('دفعة ' + (BATCH_STATUS_LABEL[b.status] || b.status) + ' — ' + b.id) : 'مفيش دفعة شغالة');
      st.className = 'badge ' + (!b ? '' : b.status === 'active' ? 'badge-green' : b.status === 'finished' ? 'badge-green' : (b.status && b.status.indexOf('paused') === 0 ? 'badge-amber' : 'badge-red'));
    }
    function dis(id, v) { var el = $(id); if (el) el.disabled = !!v; }
    var resumable = !!(b && (b.status === 'active' || b.status === 'paused' || b.status === 'paused-cap' || b.status === 'paused-error'));
    dis('batchCountInput', !admin);
    dis('batchStartBtn', !admin || resumable);
    dis('batchPauseBtn', !admin || !b || b.status !== 'active');
    dis('batchResumeBtn', !admin || !b || !(b.status === 'paused' || b.status === 'paused-cap' || b.status === 'paused-error'));
    dis('batchStopBtn', !admin || !resumable);
    dis('batchSyncBtn', !admin || !b || batchSyncing);
    dis('batchRefreshBtn', !admin);
    var sb = $('batchStatus');
    if (sb) {
      if (!b) { sb.textContent = ''; }
      else {
        var lines = ['الحالة: ' + (BATCH_STATUS_LABEL[b.status] || b.status) + ' · النطاق: ' + (b.selection && b.selection.rule === 'source-file' ? ('ملف ' + (b.selection.sourceFile || '')) : 'كل الأسئلة المؤهلة')];
        if (b.stoppedReason) lines.push('سبب التوقف: ' + b.stoppedReason);
        sb.textContent = lines.join(' — ');
      }
    }
    var pr = $('batchProgress');
    if (pr) {
      if (!b) { pr.textContent = ''; }
      else {
        var s = b.stats || {};
        var cur = (b.pos && b.qids && b.qids[b.pos.qi]) ? ('الحالي: ' + b.qids[b.pos.qi] + ' — ' + ((AGENTS_UI[b.pos.ai] && AGENTS_UI[b.pos.ai].name) || '')) : '';
        pr.textContent = (s.questionsDone || 0) + ' من ' + b.qids.length + ' سؤال خلصوا · ' + (s.questionsNeedsHuman || 0) + ' محتاجين بشري · ' + (s.callsMade || 0) + ' مكالمة موديل · ' + (s.tokensUsed || 0) + ' توكن' + (cur ? ' · ' + cur : '');
      }
    }
    var qbox = $('batchQuestions');
    if (qbox) {
      var qs = (batchStatusCache && batchStatusCache.questions) || [];
      qbox.innerHTML = (!b || !qs.length) ? '' : qs.map(function (s) {
        var badge = s.done ? (s.needsHuman ? '<span class="badge badge-amber">محتاج بشري</span>' : '<span class="badge badge-green">خلص</span>') : '<span class="badge">لسه</span>';
        return '<div class="log-row"><span class="lg-main"><span class="mono" dir="ltr">' + esc(s.qid) + '</span> ' + badge + ' <span class="lg-detail">' + (s.stepsDone || 0) + ' خطوات' + (s.outcome && s.outcome.reason ? ' — ' + esc(s.outcome.reason) : '') + '</span></span></div>';
      }).join('');
    }
    // Speedup S2: the batch-end report — the reporter runs once per
    // batch, at batch end. Shown collapsed (the report is long); an
    // error state says so instead of showing a stale report.
    var rbox = $('batchReport');
    if (rbox) {
      if (!b || !b.reportStatus || b.reportStatus === 'pending') { rbox.innerHTML = ''; }
      else if (b.reportStatus === 'done' && b.report && b.report.report) {
        rbox.innerHTML = '<details class="run-row"><summary class="run-grid"><span><b>تقرير الدفعة</b></span><span class="lg-detail">' + esc((b.report.model || '') + (b.report.provider ? ' · ' + b.report.provider : '')) + '</span></summary><div class="run-details">' + esc(b.report.report).replace(/\n/g, '<br>') + '</div></details>';
      } else if (b.reportStatus === 'error') {
        rbox.innerHTML = '<div class="log-row"><span class="lg-main">تقرير الدفعة فشل بعد 3 محاولات: ' + esc(b.reportError || 'من غير سبب مكتوب') + ' — ملخصات الأسئلة محفوظة على كل سؤال.</span></div>';
      } else if (b.reportStatus === 'skipped') {
        rbox.innerHTML = '<div class="log-row"><span class="lg-main">تقرير الدفعة متخطّى — المراسل موقوف في الدفعة دي.</span></div>';
      } else { rbox.innerHTML = ''; }
    }
  }
  function loadAudit() {
    try { var raw = localStorage.getItem(AUDIT_KEY); var a = raw ? JSON.parse(raw) : []; audit = Array.isArray(a) ? a : []; }
    catch (e) { audit = []; }
  }
  function saveAudit() {
    try { localStorage.setItem(AUDIT_KEY, JSON.stringify(audit.slice(0, AUDIT_MAX))); } catch (e) { /* storage full/blocked */ }
  }
  function pushAuditRemote(entry) {
    var s = window.MSK_SYNC;
    if (s && typeof s.pushAudit === 'function') { try { s.pushAudit(entry); } catch (e) {} }
  }
  function logAudit(entry) {
    // Every agent decision is recorded WITH its reason — an entry without
    // a reason, a valid decision, or a 0-100 confidence is refused.
    if (!entry || !entry.qid) return false;
    var known = AGENTS_UI.some(function (x) { return x.id === entry.agent; });
    if (!known) return false;
    if (['accept', 'reject', 'return', 'human'].indexOf(entry.decision) === -1) return false;
    if (!entry.reason || !String(entry.reason).trim()) return false;
    if (typeof entry.confidence !== 'number' || entry.confidence < 0 || entry.confidence > 100) return false;
    var row = {
      id: 'u' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8),
      qid: entry.qid, agent: entry.agent, decision: entry.decision,
      reason: String(entry.reason).trim(), confidence: entry.confidence,
      time: nowTime(), ts: Date.now()
    };
    audit.unshift(row);
    if (audit.length > AUDIT_MAX) audit.length = AUDIT_MAX;
    saveAudit();
    pushAuditRemote(row);
    renderAgents();
    return true;
  }
  function mergeAudit(entries) {
    if (!Array.isArray(entries)) return;
    var changed = false;
    entries.forEach(function (e) {
      if (!e || !e.qid || !e.agent || !e.reason) return;
      var dup = null;
      audit.forEach(function (a) { if (a.id === e.id || (a.ts === e.ts && a.qid === e.qid && a.agent === e.agent && a.reason === e.reason)) dup = a; });
      if (dup) {
        if (e.id && e.id.charAt(0) === '-' && dup.id && dup.id.charAt(0) === 'u') { dup.id = e.id; changed = true; }
        return;
      }
      audit.push({ id: e.id || ('r' + Math.random().toString(36).slice(2, 10)), qid: e.qid, agent: e.agent, decision: e.decision || 'human', reason: e.reason, confidence: typeof e.confidence === 'number' ? e.confidence : 0, time: e.time || '', ts: e.ts || 0 });
      changed = true;
    });
    if (changed) {
      audit.sort(function (a, b) { return (b.ts || 0) - (a.ts || 0); });
      if (audit.length > AUDIT_MAX) audit.length = AUDIT_MAX;
      saveAudit();
      renderAgents();
    }
    backfillAudit();
  }
  function backfillAudit() {
    var s = window.MSK_SYNC;
    if (!s || typeof s.pushAudit !== 'function') return;
    audit.forEach(function (a) {
      if (a.id && a.id.charAt(0) === 'u') {
        try { s.pushAudit({ qid: a.qid, agent: a.agent, decision: a.decision, reason: a.reason, confidence: a.confidence, time: a.time, ts: a.ts }); } catch (e) {}
      }
    });
  }
  /* ---------- agent run log (Phase 1) ----------
   * Every /run call the site makes — success AND failure — is logged
   * here and in Firebase /agent-runs (admin-only by the rules). The
   * local mirror is primary (same pattern as the audit log): it works
   * local-only and in jsdom tests; Firebase is the shared mirror.
   * Logged fields only: time, agent, qid, decision, confidence,
   * reason, provider, model, serverMs, usage {prompt, completion,
   * total, thoughts, cached}. NO key or token is ever in a log entry:
   * recordAgentRun() only copies fields from the run RESPONSE, and
   * the worker token never passes through it. Agreement between two
   * models is agreement only, never proof of correctness — the ground
   * truth stays the human answer sources. */
  var AGENT_RUNS_KEY = 'msk-review-agent-runs-v1';
  var AGENT_RUNS_MAX = 100;
  var agentRuns = [];
  var agentRunsUnavailable = false;
  var agentRunsSubscribed = false;
  function loadAgentRuns() {
    try { var raw = localStorage.getItem(AGENT_RUNS_KEY); var a = raw ? JSON.parse(raw) : []; agentRuns = Array.isArray(a) ? a : []; }
    catch (e) { agentRuns = []; }
  }
  function saveAgentRuns() {
    try { localStorage.setItem(AGENT_RUNS_KEY, JSON.stringify(agentRuns.slice(0, AGENT_RUNS_MAX))); } catch (e) { /* storage full/blocked */ }
  }
  function pushAgentRunRemote(entry) {
    var s = window.MSK_SYNC;
    if (s && typeof s.pushAgentRun === 'function') {
      try {
        var r = s.pushAgentRun(entry);
        if (r && typeof r.catch === 'function') r.catch(function (err) {
          if (err && err.code === 'PERMISSION_DENIED') { agentRunsUnavailable = true; renderAgents(); }
        });
      } catch (e) { /* local mirror already has it */ }
    }
  }
  /* The reason text shown in a run row's expanded detail. Most agents
   * return a top-level `reason`; the Reporter returns none — its
   * decision text is `result.report` (markdown) — and the Skeptic
   * returns none either — its decision text is the `proof` of each
   * break in `result.breaks`. Use the Worker's own text, verbatim;
   * never invent a summary. The Extractor returns no reason text at
   * all (its output is the extracted questions), so its rows keep the
   * "no reason" note — as do runs recorded before this change, which
   * carry no reason. */
  function runReasonFromResponse(data) {
    if (data && typeof data.reason === 'string' && data.reason.trim()) return data.reason;
    var res = data && data.result;
    if (res && typeof res.report === 'string' && res.report.trim()) return res.report;
    if (res && Array.isArray(res.breaks) && res.breaks.length) {
      var proofs = res.breaks.map(function (b) { return b && typeof b.proof === 'string' ? b.proof : ''; }).filter(function (s) { return !!s; });
      if (proofs.length) return proofs.join('\n');
    }
    return '';
  }
  /* Cross-check result, copied from the Worker response only: both
   * legs (provider + model + decision + confidence + reason each),
   * the agreement flag, and the Worker's agreementNote — agreement
   * is agreement only, never proof of correctness. Failed legs keep
   * their error + detail instead of a decision. */
  function sanitizeCrosscheck(cc) {
    if (!cc || typeof cc !== 'object') return null;
    var runs = Array.isArray(cc.runs) ? cc.runs.map(function (leg) {
      if (!leg || typeof leg !== 'object') return null;
      var clean = { provider: leg.provider || null, ok: leg.ok === true };
      if (clean.ok) {
        clean.model = leg.model || null;
        clean.decision = leg.decision || null;
        clean.confidence = typeof leg.confidence === 'number' ? leg.confidence : null;
        clean.reason = runReasonFromResponse(leg);
      } else {
        clean.error = leg.error || 'error';
        clean.detail = String(leg.detail || '');
      }
      return clean;
    }).filter(function (x) { return !!x; }) : [];
    return {
      agree: (cc.agree === true || cc.agree === false) ? cc.agree : null,
      providers: Array.isArray(cc.providers) ? cc.providers.filter(function (p) { return typeof p === 'string'; }).slice(0, 2) : [],
      runs: runs,
      agreementNote: typeof cc.agreementNote === 'string' ? cc.agreementNote : ''
    };
  }
  /* Sanitized run details (new in this PR): the Worker now returns the
   * approved prompts' new fields (status, verified, solutionVerified,
   * changes, perQuestion, ...). The run-log row stores them sanitized —
   * never the raw result object — so the expanded row can show the
   * status, what was verified and whether the solution was confirmed.
   * Accepts either a run response (outcome.result) or an already
   * stored row (outcome.details), so merge/backfill stay idempotent. */
  function sanitizeChanges(changes) {
    if (!Array.isArray(changes)) return [];
    return changes.slice(0, 20).map(function (c) {
      if (typeof c === 'string') return { what: c.slice(0, 500), why: '' };
      if (c && typeof c === 'object') return { what: typeof c.what === 'string' ? c.what.slice(0, 500) : '', why: typeof c.why === 'string' ? c.why.slice(0, 500) : '' };
      return null;
    }).filter(function (c) { return c && (c.what || c.why); });
  }
  function sanitizePerQuestionSummary(entry) {
    if (!entry || typeof entry !== 'object') return null;
    var s = {};
    s.qid = typeof entry.qid === 'string' ? entry.qid.slice(0, 40) : '';
    if (!s.qid) return null;
    if (typeof entry.status === 'string') s.status = entry.status.slice(0, 40);
    if (typeof entry.classification === 'string') s.classification = entry.classification.slice(0, 120);
    if (typeof entry.source === 'string') s.source = entry.source.slice(0, 200);
    if (entry.verified && typeof entry.verified === 'object') {
      s.verified = {};
      ['source', 'duplicate', 'curriculum', 'wording', 'options'].forEach(function (k) { if (typeof entry.verified[k] === 'boolean') s.verified[k] = entry.verified[k]; });
    }
    if (typeof entry.solutionConfirmed === 'boolean') s.solutionConfirmed = entry.solutionConfirmed;
    if (Array.isArray(entry.changes)) { var ch = sanitizeChanges(entry.changes); if (ch.length) s.changes = ch; }
    if (typeof entry.finalStatus === 'string') s.finalStatus = entry.finalStatus.slice(0, 40);
    return s;
  }
  function sanitizeRunDetails(outcome) {
    if (!outcome || typeof outcome !== 'object') return null;
    var res = outcome.result || outcome.details || null;
    if (!res || typeof res !== 'object') return null;
    var d = {};
    if (typeof res.status === 'string') d.status = res.status.slice(0, 40);
    if (typeof res.limb === 'string') d.limb = res.limb.slice(0, 10);
    if (typeof res.chapter === 'string') d.chapter = res.chapter.slice(0, 80);
    if (typeof res.answer === 'string') d.answer = res.answer.slice(0, 10);
    if (typeof res.curriculumRef === 'string') d.curriculumRef = res.curriculumRef.slice(0, 300);
    if (typeof res.verified === 'boolean') d.verified = res.verified;
    if (res.verified && typeof res.verified === 'object') {
      d.verified = {};
      ['source', 'duplicate', 'curriculum', 'wording', 'options'].forEach(function (k) { if (typeof res.verified[k] === 'boolean') d.verified[k] = res.verified[k]; });
    }
    if (typeof res.verification === 'string') d.verification = res.verification.slice(0, 40);
    if (typeof res.solutionVerified === 'boolean') d.solutionVerified = res.solutionVerified;
    if (typeof res.originalFile === 'string') d.originalFile = res.originalFile.slice(0, 200);
    if (typeof res.sourceType === 'string') d.sourceType = res.sourceType.slice(0, 40);
    if (typeof res.duplicateOf === 'string') d.duplicateOf = res.duplicateOf.slice(0, 40);
    if (res.identified && typeof res.identified === 'object') {
      var id = {};
      if (typeof res.identified.topic === 'string') id.topic = res.identified.topic.slice(0, 300);
      if (Array.isArray(res.identified.structures)) id.structures = res.identified.structures.filter(function (s) { return typeof s === 'string'; }).slice(0, 20).map(function (s) { return s.slice(0, 100); });
      if (id.topic || (id.structures && id.structures.length)) d.identified = id;
    }
    if (Array.isArray(res.candidateChapters)) d.candidateChapters = res.candidateChapters.filter(function (s) { return typeof s === 'string'; }).slice(0, 5).map(function (s) { return s.slice(0, 60); });
    if (Array.isArray(res.unverifiedNotes)) d.unverifiedNotes = res.unverifiedNotes.filter(function (s) { return typeof s === 'string'; }).slice(0, 10).map(function (s) { return s.slice(0, 300); });
    if (Array.isArray(res.flags)) d.flags = res.flags.filter(function (s) { return typeof s === 'string'; }).slice(0, 10).map(function (s) { return s.slice(0, 40); });
    if (Array.isArray(res.changes)) { var ch2 = sanitizeChanges(res.changes); if (ch2.length) d.changes = ch2; }
    if (Array.isArray(res.breaks)) {
      d.breaks = res.breaks.slice(0, 10).map(function (b) {
        if (!b || typeof b !== 'object') return null;
        return { type: typeof b.type === 'string' ? b.type.slice(0, 60) : '', proof: typeof b.proof === 'string' ? b.proof.slice(0, 1000) : '' };
      }).filter(function (b) { return b && (b.type || b.proof); });
    }
    if (Array.isArray(res.perQuestion)) {
      var pq = res.perQuestion.slice(0, 100).map(function (e) { return sanitizePerQuestionSummary(e); }).filter(function (e) { return !!e; });
      if (pq.length) d.perQuestion = pq;
    }
    return Object.keys(d).length ? d : null;
  }
  /* Per-question summary (decision 11): the reporter's perQuestion
   * entry for this question is stored on the question's own bank
   * record and mirrored into the overall report (the reporter's
   * run-log row carries the same summary in its details). */
  function storePerQuestionSummary(q, result) {
    if (!q || !result || !Array.isArray(result.perQuestion)) return false;
    var entry = null;
    result.perQuestion.forEach(function (e) { if (e && e.qid === q.qid) entry = e; });
    var summary = sanitizePerQuestionSummary(entry);
    if (!summary) return false;
    q.perQuestion = summary;
    saveState();
    return true;
  }
  function recordAgentRun(agentId, qid, outcome) {
    var a = AGENTS_UI.find(function (x) { return x.id === agentId; });
    if (!a || !qid) return false;
    var usage = null;
    var u = outcome && outcome.usage;
    if (u && typeof u === 'object') {
      usage = {
        prompt: typeof u.prompt === 'number' ? u.prompt : null,
        completion: typeof u.completion === 'number' ? u.completion : null,
        total: typeof u.total === 'number' ? u.total : null,
        thoughts: typeof u.thoughts === 'number' ? u.thoughts : null,
        cached: typeof u.cached === 'number' ? u.cached : null
      };
    }
    var crosscheck = sanitizeCrosscheck(outcome && outcome.crosscheck);
    // Cache instrumentation (Speedup S1): the provider's rate-limit
    // headers ride the run record so a real batch can be measured
    // against the official limits. Missing headers read null.
    var rateLimit = null;
    var rl = outcome && outcome.rateLimit;
    if (rl && typeof rl === 'object') {
      rateLimit = {
        limitRequests: typeof rl.limitRequests === 'number' ? rl.limitRequests : null,
        remainingRequests: typeof rl.remainingRequests === 'number' ? rl.remainingRequests : null,
        resetRequests: typeof rl.resetRequests === 'number' ? rl.resetRequests : null,
        limitTokens: typeof rl.limitTokens === 'number' ? rl.limitTokens : null,
        remainingTokens: typeof rl.remainingTokens === 'number' ? rl.remainingTokens : null,
        resetTokens: typeof rl.resetTokens === 'number' ? rl.resetTokens : null
      };
    }
    var row = {
      id: 'u' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8),
      time: nowTime(), ts: Date.now(),
      agent: agentId, qid: qid,
      decision: (outcome && outcome.decision) || (outcome && outcome.ok ? 'ok' : 'error'),
      confidence: typeof (outcome && outcome.confidence) === 'number' ? outcome.confidence : 0,
      reason: runReasonFromResponse(outcome),
      provider: (outcome && outcome.provider) || null,
      model: (outcome && outcome.model) || null,
      serverMs: typeof (outcome && outcome.serverMs) === 'number' ? outcome.serverMs : null,
      costUsd: typeof (outcome && outcome.costUsd) === 'number' ? outcome.costUsd : 0,
      usage: usage,
      rateLimit: rateLimit,
      crosscheck: crosscheck,
      // Curriculum reference used by this run (retrieval wiring):
      // the index version, whether the matched excerpt was actually
      // sent to one of the three excerpt agents, and its citation.
      curriculumVersion: (outcome && outcome.curriculumVersion) || null,
      curriculumExcerptUsed: outcome && outcome.curriculumExcerptUsed === true,
      curriculumCitation: (outcome && outcome.curriculumCitation) || null,
      // Batch sync idempotency: a decision recorded from a batch
      // carries its stable batch id ('b-<batch>-<qid>-<agent>') so a
      // second sync skips it instead of logging it twice.
      batchRunId: (outcome && outcome.batchRunId) || null,
      // Sanitized new fields from the approved prompts (status,
      // verified, solutionVerified, changes, perQuestion, ...) — the
      // raw result object is never stored.
      details: sanitizeRunDetails(outcome)
    };
    agentRuns.unshift(row);
    if (agentRuns.length > AGENT_RUNS_MAX) agentRuns.length = AGENT_RUNS_MAX;
    saveAgentRuns();
    pushAgentRunRemote(row);
    renderAgents();
    return true;
  }
  function mergeAgentRuns(entries) {
    if (!Array.isArray(entries)) return;
    var changed = false;
    entries.forEach(function (e) {
      if (!e || !e.qid || !e.agent) return;
      var dup = null;
      agentRuns.forEach(function (r) { if (r.id === e.id || (r.ts === e.ts && r.qid === e.qid && r.agent === e.agent)) dup = r; });
      if (dup) {
        if (e.id && e.id.charAt(0) === '-' && dup.id && dup.id.charAt(0) === 'u') { dup.id = e.id; changed = true; }
        return;
      }
      agentRuns.push({ id: e.id || ('r' + Math.random().toString(36).slice(2, 10)), time: e.time || '', ts: e.ts || 0, agent: e.agent, qid: e.qid, decision: e.decision || 'error', confidence: typeof e.confidence === 'number' ? e.confidence : 0, reason: e.reason || '', provider: e.provider || null, model: e.model || null, serverMs: typeof e.serverMs === 'number' ? e.serverMs : null, costUsd: typeof e.costUsd === 'number' ? e.costUsd : 0, usage: e.usage || null, rateLimit: e.rateLimit || null, crosscheck: sanitizeCrosscheck(e.crosscheck), curriculumVersion: e.curriculumVersion || null, curriculumExcerptUsed: e.curriculumExcerptUsed === true, curriculumCitation: e.curriculumCitation || null, batchRunId: e.batchRunId || null, details: sanitizeRunDetails(e) });
      changed = true;
    });
    if (changed) {
      agentRuns.sort(function (a, b) { return (b.ts || 0) - (a.ts || 0); });
      if (agentRuns.length > AGENT_RUNS_MAX) agentRuns.length = AGENT_RUNS_MAX;
      saveAgentRuns();
      renderAgents();
    }
    backfillAgentRuns();
  }
  function backfillAgentRuns() {
    var s = window.MSK_SYNC;
    if (!s || typeof s.pushAgentRun !== 'function') return;
    agentRuns.forEach(function (r) {
      if (r.id && r.id.charAt(0) === 'u') {
        try { s.pushAgentRun({ time: r.time, ts: r.ts, agent: r.agent, qid: r.qid, decision: r.decision, confidence: r.confidence, reason: r.reason, provider: r.provider, model: r.model, serverMs: r.serverMs, usage: r.usage, rateLimit: r.rateLimit || null, crosscheck: r.crosscheck || null, curriculumVersion: r.curriculumVersion || null, curriculumExcerptUsed: r.curriculumExcerptUsed === true, curriculumCitation: r.curriculumCitation || null, details: r.details || null }); } catch (e) {}
      }
    });
  }
  /* Subscribe to /agent-runs — admin only, and only once per session.
   * A denied read (PERMISSION_DENIED — the rules allow the admin UID
   * only) shows the log as unavailable instead of breaking the site;
   * the local mirror keeps working. The flag resets on denial so a
   * later admin sign-in can subscribe again. */
  function subscribeAgentRuns() {
    if (!canDo('agents') || agentRunsSubscribed) return;
    var s = window.MSK_SYNC;
    if (!s || typeof s.onAgentRuns !== 'function') return;
    agentRunsSubscribed = true;
    try {
      s.onAgentRuns(function (entries) { agentRunsUnavailable = false; mergeAgentRuns(entries); }, function (err) {
        agentRunsSubscribed = false;
        agentRunsUnavailable = true;
        renderAgents();
      });
    } catch (e) { agentRunsSubscribed = false; }
  }
  /* ---------- admin sign-in with real Firebase Auth (Phase 1) ----------
   * The site signs every visitor in anonymously (sync.js) — so the
   * rules cannot tell the admin apart. For admin actions the admin
   * signs in here with a real Firebase Auth account (email + password);
   * auth.uid is then the stable UID the /agent-runs rules check
   * against the /admins node. The PIN stays the admin UI gate; this
   * only changes the Firebase identity. The password is cleared after
   * every attempt and is never stored or logged. */
  function setAdminAuthStatus(text) { var aas = $('adminAuthStatus'); if (aas) aas.textContent = text; }
  /* A failed admin sign-in must leave its specific reason visible.
   * renderAgents() rewrites #adminAuthStatus on every render, so a
   * plain setAdminAuthStatus() in the failure path is wiped at once
   * by the generic "anonymous sign-in" line. Keep the last error
   * plus its time; renderAgents() shows it (while fresh) instead of
   * the generic line. Cleared on a new attempt or a successful
   * sign-in, so a stale reason never outlives the attempt. */
  var lastAdminAuthError = '';
  var lastAdminAuthErrorAt = 0;
  var ADMIN_AUTH_ERROR_TTL_MS = 60000;
  function setAdminAuthError(text) {
    lastAdminAuthError = text;
    lastAdminAuthErrorAt = Date.now();
    setAdminAuthStatus(text);
  }
  function clearAdminAuthError() { lastAdminAuthError = ''; lastAdminAuthErrorAt = 0; }
  function freshAdminAuthError() {
    return (lastAdminAuthError && (Date.now() - lastAdminAuthErrorAt) < ADMIN_AUTH_ERROR_TTL_MS) ? lastAdminAuthError : '';
  }
  function adminAuthErrorText(err) {
    var code = (err && err.code) || '';
    if (code === 'auth/operation-not-allowed') return 'تسجيل دخول الأدمن بالإيميل لسه مش مفعّل في Firebase — فعّله من Authentication > Sign-in method > Email/Password، وبعدين حاول تاني.';
    if (code === 'auth/user-not-found' || code === 'auth/wrong-password' || code === 'auth/invalid-credential') return 'الإيميل أو كلمة السر غلط — اتأكد وحاول تاني.';
    if (code === 'auth/invalid-email') return 'صيغة الإيميل غلط.';
    if (code === 'auth/too-many-requests') return 'محاولات كتير — استنى شوية وحاول تاني.';
    return 'تعذر تسجيل دخول الأدمن' + (code ? ' (' + code + ')' : '') + ' — تحقق من الاتصال وحاول تاني.';
  }
  /* Review gate (decision 10): no question reaches 'reported' or
   * 'done' without the general-reviewer's recommendation (pipeline
   * stage 'review' — the brief was prepared for Muse) AND human
   * approval (q.approved in the review screen). The Worker cannot
   * enforce this (it never sets stages); the site is the only place
   * stages are set, so setPipeline is the gate. Earlier stages are
   * not gated: the agents' own verdicts (needsHuman / low confidence
   * / verified false / a skeptic break) already route a question to
   * a human. Returns false when the gate blocks the move. */
  function reviewGateAllows(q, stage) {
    if (stage !== 'reported' && stage !== 'done') return true;
    if (!q.approved) return false;
    var st = q.pipeline && q.pipeline.stage;
    if (stage === 'reported') return st === 'review';
    return st === 'reported';
  }
  function setPipeline(qid, stage, agent, confidence) {
    var q = state.questions.find(function (x) { return x.qid === qid; });
    if (!q || !PIPELINE_LABEL[stage]) return false;
    if (!reviewGateAllows(q, stage)) return false;
    q.pipeline = { stage: stage, agent: agent || '', confidence: typeof confidence === 'number' ? confidence : 0, ts: Date.now() };
    saveState();
    renderPipeline();
    return true;
  }
  function renderPipeline() {
    var box = $('pipelineBoard');
    if (!box) return;
    var counts = {};
    var notStarted = 0;
    moduleQuestions().forEach(function (q) {
      var st = q.pipeline && q.pipeline.stage;
      if (st && PIPELINE_LABEL[st]) counts[st] = (counts[st] || 0) + 1;
      else notStarted++;
    });
    box.innerHTML = PIPELINE_STAGES.map(function (s) {
      return '<span class="chip plain">' + s.label + ' · ' + (counts[s.id] || 0) + '</span>';
    }).join(' ') + (notStarted ? ' <span class="chip amber">لسه ما دخلتش الخط · ' + notStarted + '</span>' : '');
  }
  var AUDIT_DECISION_LABEL = { accept: 'قبل', reject: 'رفض', return: 'رجّع', human: 'للبشري' };
  var AGENT_RUN_DECISION_LABEL = { ok: 'نجح', error: 'فشل', human: 'للبشري' };
  // Arabic labels for the approved prompts' status / verified fields
  // (shared by the expanded run row and the per-question summary).
  var RUN_STATUS_LABEL = { draft: 'مسودة', 'in-review': 'قيد المراجعة', verified: 'تم التحقق', unverified: 'غير موثّق', 'needs-human': 'محتاج بشري', approved: 'معتمد', removed: 'محذوف', 'extracted-raw': 'مستخرج خام' };
  var VERIFIED_LABEL = { source: 'المصدر', duplicate: 'التكرار', curriculum: 'المنهج', wording: 'الصياغة', options: 'الاختيارات' };
  var VERIFICATION_LABEL = { curriculum: 'من المنهج (الكتاب + الملاحظات)', 'source-key': 'من مفتاح إجابة المصدر', none: 'غير موثّق' };
  /* ---------- run-log filters (agents page) ----------
   * The log is filtered by re-rendering from agentRuns (not by hiding
   * rows): status (all/ok/fail), agent (card click), search text.
   * '/' focuses the search, Esc clears all three. */
  var logStatusFilter = 'all';
  var selectedLogAgent = null;
  var logSearchTerm = '';
  /* ---------- agent card details (agents page) ----------
   * Which agent cards have their "تفاصيل" expander open. The cards
   * re-render from scratch on every renderAgents(), so the open state
   * lives here (not in the DOM) and renderAgentsCards() re-applies it. */
  var expandedAgentDetails = {};
  function filteredAgentRuns() {
    var q = (logSearchTerm || '').trim();
    return agentRuns.filter(function (r) {
      if (logStatusFilter === 'ok' && r.decision !== 'ok') return false;
      if (logStatusFilter === 'fail' && r.decision === 'ok') return false;
      if (selectedLogAgent && r.agent !== selectedLogAgent) return false;
      if (q) {
        var ag = AGENTS_UI.find(function (x) { return x.id === r.agent; });
        var hay = ((ag ? ag.name : r.agent) + ' ' + (r.qid || '') + ' ' + (r.reason || '') + ' ' + (r.provider || '') + ' ' + (r.model || '')).toLowerCase();
        if (hay.indexOf(q.toLowerCase()) === -1) return false;
      }
      return true;
    });
  }
  function runCostText(r) {
    if (!r.provider) return '—';
    return '$' + runCostUsd(r).toFixed(4);
  }
  function applyLogFilters() { renderAgents(); }
  function clearLogFilters() {
    logStatusFilter = 'all'; selectedLogAgent = null; logSearchTerm = '';
    var ls = $('logSearch'); if (ls) ls.value = '';
    renderAgents();
  }
  function exportLogCsv() {
    var rows = filteredAgentRuns();
    var lines = ['الوقت,الوكيل,السؤال,الحالة,الثقة,الزمن,المزوّد,النموذج,التوكنز,التكلفة'];
    rows.forEach(function (r) {
      var ag = AGENTS_UI.find(function (x) { return x.id === r.agent; });
      var cells = [r.time, ag ? ag.name : r.agent, r.qid, AGENT_RUN_DECISION_LABEL[r.decision] || r.decision, (r.confidence || 0) + '%', (typeof r.serverMs === 'number' ? r.serverMs + 'ms' : '—'), r.provider || '—', r.model || '—', (r.usage && r.usage.total != null ? r.usage.total : '—'), runCostText(r)];
      lines.push(cells.map(function (v) { return '"' + String(v).replace(/"/g, '""') + '"'; }).join(','));
    });
    try {
      var blob = new Blob(['\ufeff' + lines.join('\n')], { type: 'text/csv;charset=utf-8' });
      var url = URL.createObjectURL(blob);
      var a = document.createElement('a');
      a.href = url; a.download = 'agent-runs-log.csv';
      document.body.appendChild(a); a.click(); document.body.removeChild(a);
      setTimeout(function () { URL.revokeObjectURL(url); }, 500);
      toast('اتنزّل ملف سجل التشغيل CSV — ' + rows.length + ' تشغيلات');
    } catch (e) { toast('تعذر تنزيل الـ CSV في المتصفح ده.'); }
  }
  /* Cross-check block inside a run row: both legs (provider + model
   * + decision + confidence), the agreement badge, and the honesty
   * line — the Worker's agreementNote when the run has one, else the
   * site's Arabic sentence. Agreement is shown with its note every
   * time; never as proof of correctness. */
  var CROSSCHECK_HONESTY_AR = 'اتفاق المزوّدين معناه اتفاق بس، مش دليل صحة — المرجع المعتمد هو مصادر الإجابات البشرية.';
  function crosscheckHtml(cc) {
    if (!cc) return '';
    var legs = (cc.runs || []).map(function (leg) {
      if (leg.ok) {
        return '<span class="lg-detail">' + esc(leg.provider || '—') + ' · <span class="mono" style="font-size:12px">' + esc(leg.model || '—') + '</span> — ' + esc(AGENT_RUN_DECISION_LABEL[leg.decision] || leg.decision || '—') + (typeof leg.confidence === 'number' ? ' · ثقة ' + leg.confidence + '%' : '') + (leg.reason ? ' — ' + esc(leg.reason) : '') + '</span>';
      }
      return '<span class="lg-detail">' + esc(leg.provider || '—') + ' — فشل: ' + esc(leg.error || 'error') + (leg.detail ? ' — ' + esc(leg.detail) : '') + '</span>';
    }).join('');
    var agreeBadge = cc.agree === true
      ? '<span class="badge ok">متفقان</span>'
      : cc.agree === false
        ? '<span class="badge fail">مختلفان</span>'
        : '<span class="badge warn">مش قابل للمقارنة</span>';
    var note = (cc.agreementNote && cc.agreementNote.trim()) ? cc.agreementNote : CROSSCHECK_HONESTY_AR;
    return '<div style="margin-top:8px"><b>مقارنة بين مزودين:</b> ' + agreeBadge + legs +
      '<span class="lg-detail">' + esc(note) + '</span></div>';
  }
  /* Expanded run row: the approved prompts' new fields — the status,
   * what was verified, whether the solution was confirmed, the
   * changes — rendered from the sanitized details, all escaped. */
  function runDetailsHtml(d) {
    if (!d || typeof d !== 'object') return '';
    var lines = [];
    if (d.status) lines.push('الحالة: ' + (RUN_STATUS_LABEL[d.status] || d.status));
    if (d.limb || d.chapter) lines.push('التصنيف: ' + [d.limb, d.chapter].filter(Boolean).join(' / '));
    if (d.identified && (d.identified.topic || (d.identified.structures && d.identified.structures.length))) {
      lines.push('السؤال عن: ' + [d.identified.topic, (d.identified.structures || []).join('، ')].filter(Boolean).join(' — '));
    }
    if (d.candidateChapters && d.candidateChapters.length) lines.push('شابترات مرشحة: ' + d.candidateChapters.join('، '));
    if (typeof d.verified === 'boolean') lines.push('موثّق: ' + (d.verified ? 'أيوه' : 'لأ — يروح لبشري'));
    if (d.verified && typeof d.verified === 'object') {
      var parts = Object.keys(d.verified).map(function (k) { return (VERIFIED_LABEL[k] || k) + ' ' + (d.verified[k] ? '✓' : '✗'); });
      if (parts.length) lines.push('تم التحقق من: ' + parts.join(' · '));
    }
    if (d.verification) lines.push('طريقة التوثيق: ' + (VERIFICATION_LABEL[d.verification] || d.verification));
    if (typeof d.solutionVerified === 'boolean') lines.push('الحل مؤكد: ' + (d.solutionVerified ? 'أيوه' : 'لأ — الحل غير مؤكد'));
    if (d.answer) lines.push('الإجابة المقترحة: ' + d.answer);
    if (d.curriculumRef) lines.push('المرجع: ' + d.curriculumRef);
    if (d.originalFile && d.originalFile !== 'unknown') lines.push('الملف الأصلي: ' + d.originalFile);
    if (d.sourceType && d.sourceType !== 'unknown') lines.push('نوع المصدر: ' + d.sourceType);
    if (d.duplicateOf) lines.push('تكرار لـ: ' + d.duplicateOf);
    if (d.unverifiedNotes && d.unverifiedNotes.length) lines.push('مش موثّق: ' + d.unverifiedNotes.join('؛ '));
    if (d.flags && d.flags.length) lines.push('علامات: ' + d.flags.join('، '));
    if (d.breaks && d.breaks.length) lines.push('كسر: ' + d.breaks.map(function (b) { return (b.type ? b.type + ': ' : '') + b.proof; }).join('؛ '));
    if (d.changes && d.changes.length) lines.push('التعديلات: ' + d.changes.map(function (c) { return c.what + (c.why ? ' (' + c.why + ')' : ''); }).join('؛ '));
    if (!lines.length) return '';
    return lines.map(function (l) { return '<span class="lg-detail">' + esc(l) + '</span>'; }).join('');
  }
  /* Curriculum excerpt line in the expanded run row: for the three
   * excerpt agents it says whether the run used the matched excerpt
   * (with its citation) or none was attached; other agents never
   * receive an excerpt, so the line says so. Old runs (no version)
   * show nothing. */
  function runExcerptLine(r) {
    if (!r.curriculumVersion) return '';
    var line;
    if (EXCERPT_AGENTS.indexOf(r.agent) !== -1) {
      line = r.curriculumExcerptUsed ? 'مقتطف المنهج: مستخدم — ' + (r.curriculumCitation || '') : 'مقتطف المنهج: غير موجود';
    } else {
      line = 'مقتطف المنهج: غير مطلوب لهذا الوكيل';
    }
    return '<span class="lg-detail">' + esc(line) + ' · نسخة المنهج: ' + esc(r.curriculumVersion) + '</span>';
  }
  // Cache instrumentation (Speedup S1): the provider's remaining
  // rate limit, when the Worker reported it (Groq/OpenRouter only).
  function runRateLimitLine(r) {
    var rl = r.rateLimit || null;
    if (!rl) return '';
    var req = rl.remainingRequests != null ? rl.remainingRequests : null;
    var tok = rl.remainingTokens != null ? rl.remainingTokens : null;
    if (req === null && tok === null) return '';
    var line = 'حد المعدل المتبقي: ' + (req !== null ? req + ' طلب' : '—') + ' · ' + (tok !== null ? tok + ' توكن' : '—');
    return '<span class="lg-detail">' + esc(line) + '</span>';
  }
  function agentRunsHtml() {
    var rows = filteredAgentRuns();
    if (!rows.length) return '';
    return rows.map(function (r) {
      var ag = AGENTS_UI.find(function (x) { return x.id === r.agent; });
      var u = r.usage || {};
      var tokens = r.usage
        ? 'توكنز: ' + (u.total != null ? u.total : '—') + ' (دخل ' + (u.prompt != null ? u.prompt : '—') + ' · مخرجات ' + (u.completion != null ? u.completion : '—') + ' · تفكير ' + (u.thoughts != null ? u.thoughts : '—') + (u.cached != null ? ' · مخزّن ' + u.cached : '') + ')'
        : 'التوكنز مش متاحة للتشغيل ده';
      var statusTxt = AGENT_RUN_DECISION_LABEL[r.decision] || r.decision;
      if (r.decision === 'error' && /429/.test(r.reason || '')) statusTxt = 'فشل — 429';
      var badgeCls = r.decision === 'ok' ? 'ok' : r.decision === 'human' ? 'warn' : 'fail';
      var conf = Math.max(0, Math.min(100, r.confidence || 0));
      return '<details class="run-row"><summary class="run-grid">' +
        '<span class="mono">' + esc(r.time) + '</span>' +
        '<span><b>' + esc(ag ? ag.name : r.agent) + '</b></span>' +
        '<span class="qid mono">' + esc(r.qid) + '</span>' +
        '<span><span class="badge ' + badgeCls + '">' + esc(statusTxt) + '</span></span>' +
        '<span><span class="confcell"><span class="confbar"><i style="width:' + conf + '%' + (r.decision === 'error' ? ';background:var(--red)' : '') + '"></i></span><b>' + conf + '%</b></span></span>' +
        '<span class="mono">' + (typeof r.serverMs === 'number' ? r.serverMs + 'ms' : '—') + '</span>' +
        '<span>' + esc(r.provider || '—') + '</span>' +
        '<span class="mono" style="font-size:12px">' + esc(r.model || '—') + '</span>' +
        '<span class="mono">' + (u.total != null ? u.total : '—') + '</span>' +
        '<span class="mono">' + runCostText(r) + '</span>' +
        '</summary>' +
        '<div class="run-detail">' + esc(r.reason || 'من غير سبب مكتوب') +
        runDetailsHtml(r.details) +
        '<span class="lg-detail">المزوّد: ' + esc(r.provider || '—') + ' · النموذج: ' + esc(r.model || '—') + ' · ' + tokens + '</span>' +
        runExcerptLine(r) +
        runRateLimitLine(r) +
        crosscheckHtml(r.crosscheck) + '</div></details>';
    }).join('');
  }
  var AGENT_ICONS = {
    extractor: '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M7 3h7l4 4v14H7z"/><path d="M14 3v4h4M10 12h5M10 16h5"/></svg>',
    classifier: '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M4 5.5 9.5 4l10 2v13l-10-2-5.5 1.5z"/><path d="M9.5 4v13M19.5 6v13"/></svg>',
    'source-reviewer': '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><rect x="3.5" y="3.5" width="12" height="12" rx="2.5"/><path d="M8.5 20.5h12v-12"/></svg>',
    solver: '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M9 18h6M10 21h4"/><path d="M12 3a6 6 0 0 0-3.5 10.9c.7.5 1 1.2 1.2 2.1h4.6c.2-.9.5-1.6 1.2-2.1A6 6 0 0 0 12 3Z"/></svg>',
    skeptic: '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><circle cx="11" cy="11" r="7"/><path d="m20.5 20.5-4.6-4.6M9.5 9.2c.3-1 1.3-1.7 2.4-1.5 1.2.2 2 1.2 1.8 2.3-.1.9-.8 1.4-1.7 1.9v.6M12 15.8h.01"/></svg>',
    'general-reviewer': '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M12 3.5 5 6v5.5c0 4.4 2.9 7.4 7 9 4.1-1.6 7-4.6 7-9V6z"/><path d="m9 11.8 2.2 2.2L15.5 9.5"/></svg>',
    reporter: '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M5 4h14v16H5z"/><path d="M8.5 8.5h7M8.5 12h7M8.5 15.5h4"/></svg>'
  };
  function renderAgents() {
    var ws = $('workerStatus');
    if (ws) ws.textContent = workerStatus.text;
    if (!workerStatusChecked) { workerStatusChecked = true; checkWorkerStatus(); }
    var admin = canDo('agents');
    renderAgentsStats();
    renderAgentsToken(admin);
    renderAgentsRunControls(admin);
    renderAgentsAlert();
    renderAgentsPipeline();
    renderAgentsCards(admin);
    renderAgentsHealth(admin);
    renderAgentsLog();
    renderAgentsBatch();
    maybeFetchGuardStatus();
    var aas = $('adminAuthStatus');
    if (aas) {
      var s = window.MSK_SYNC;
      if (s && s.adminAuth) {
        aas.textContent = 'مسجّل دخول أدمن: ' + (s.adminEmail || '') + ' — سجل التشغيل المشترك بيتزامن.';
      } else if (s && s.ready) {
        var recentErr = freshAdminAuthError();
        if (recentErr) aas.textContent = recentErr;
        else if (s.googleAuth) aas.textContent = 'مسجّل دخول بجوجل: ' + (s.googleEmail || '') + ' — ' + (s.canWrite ? 'الكتابة في البنك مسموحة.' : 'الكتابة في البنك لسه محتاجة إضافة الـ UID لقايمة الكتابة.');
        else aas.textContent = 'دخول مجهول — سجل التشغيل المشترك مش هيتزامن إلا بعد تسجيل دخول الأدمن.';
      } else {
        aas.textContent = 'المزامنة مش متاحة دلوقتي (محلي بس) — تسجيل دخول الأدمن محتاج اتصال.';
      }
    }
    var aso = $('adminSignOutBtn');
    if (aso) { var s2 = window.MSK_SYNC; aso.hidden = !(s2 && s2.adminAuth); }
    var log = $('auditLog');
    if (log) {
      log.innerHTML = audit.length ? audit.map(function (a) {
        var ag = AGENTS_UI.find(function (x) { return x.id === a.agent; });
        return '<div class="log-row"><span class="log-av" style="background:' + avColor(a.agent) + '">' + esc((ag ? ag.name : a.agent).trim().charAt(0)) + '</span>' +
          '<span class="lg-main"><b>' + esc(ag ? ag.name : a.agent) + '</b> — ' + esc(AUDIT_DECISION_LABEL[a.decision] || a.decision) + ' <span class="mono" dir="ltr">' + esc(a.qid) + '</span> · ثقة ' + a.confidence + '%' +
          '<span class="lg-detail">' + esc(a.reason) + '</span></span>' +
          '<span class="lg-time">' + esc(a.time) + '</span></div>';
      }).join('') : '<div class="empty">لسه مفيش قرارات وكلاء متسجلة — كل قرار هيتسجل هنا بسببه وثقته.</div>';
    }
  }
  /* Stat band: 5 live cards. The approved card carries the honest red
   * line — how many of the approved questions actually have a recorded
   * answer source (0/85 on the live bank). */
  function renderAgentsStats() {
    var box = $('agentsStats');
    if (!box) return;
    var qs = moduleQuestions();
    var total = qs.length;
    var approved = qs.filter(function (q) { return q.approved; }).length;
    var sourced = qs.filter(function (q) { return hasAnswerSource(q); }).length;
    var files = {};
    qs.forEach(function (q) { if (q.file) files[q.file] = true; });
    var fileCount = Object.keys(files).length;
    var okRuns = agentRuns.filter(function (r) { return r.decision === 'ok'; });
    var failRuns = agentRuns.filter(function (r) { return r.decision !== 'ok'; });
    var confs = okRuns.map(function (r) { return r.confidence || 0; });
    var avgConf = confs.length ? (confs.reduce(function (a, b) { return a + b; }, 0) / confs.length) : null;
    var times = agentRuns.filter(function (r) { return typeof r.serverMs === 'number'; }).map(function (r) { return r.serverMs; });
    var avgMs = times.length ? (times.reduce(function (a, b) { return a + b; }, 0) / times.length) : null;
    var latestQid = agentRuns.length ? agentRuns[0].qid : null;
    function stat(label, num, sub) {
      return '<div class="stat"><div class="s-label">' + label + '</div><div class="s-num">' + num + '</div><div class="s-sub">' + sub + '</div></div>';
    }
    box.innerHTML =
      stat('أسئلة في البنك', total, 'من ' + fileCount + ' ملف مرفوع لحد دلوقتي') +
      stat('معتمد نهائيًا', approved + '<small> / ' + total + '</small>',
        '<b>' + (total ? Math.round(approved / total * 1000) / 10 : 0) + '%</b> معتمد — ' + (sourced < total
          ? '<span class="bad">لكن ' + sourced + ' من ' + total + ' ليهم مصدر إجابة مسجل</span>، فالبنك لسه مش جاهز للنشر'
          : '<span>كل الأسئلة ليها مصدر إجابة مسجل ✓</span>')) +
      stat('تشغيلات مسجلة', agentRuns.length,
        agentRuns.length ? ('على <span class="mono">' + esc(latestQid || '') + '</span> — ' + okRuns.length + ' نجاح و<span class="bad">' + failRuns.length + ' فشل</span>') : 'لسه مفيش تشغيلات') +
      stat('متوسط ثقة الناجح', avgConf != null ? avgConf.toFixed(1) + '<small>%</small>' : '—',
        confs.length ? ('أعلى: ' + Math.max.apply(null, confs) + '% — أدنى: ' + Math.min.apply(null, confs) + '%') : 'لسه مفيش تشغيلات ناجحة') +
      stat('متوسط زمن التشغيل', avgMs != null ? (avgMs / 1000).toFixed(1) + '<small>s</small>' : '—',
        times.length ? ('أسرع ' + (Math.min.apply(null, times) / 1000).toFixed(1) + ' ث — أبطأ ' + (Math.max.apply(null, times) / 1000).toFixed(1) + ' ث (من غير صف التسليم البشري)') : 'لسه مفيش تشغيلات موثّقة بزمن');
  }
  function renderAgentsToken(admin) {
    var st = $('tokenState');
    var has = !!getWorkerToken();
    if (st) {
      st.textContent = has ? 'متظبط — جاهز للتشغيل' : 'مش متظبط — أي تشغيل هيرجع 401';
      st.className = 'badge ' + (has ? 'badge-green' : 'badge-red');
    }
    var inp = $('workerTokenInput');
    if (inp && document.activeElement !== inp) inp.value = getWorkerToken();
    if (inp) inp.disabled = !admin;
    document.querySelectorAll('[data-worker-token-save],[data-worker-token-clear]').forEach(function (b) { b.disabled = !admin; });
    var prb = $('pipelineRunBtn');
    if (prb) { prb.disabled = !admin || pipelineRunning; prb.textContent = pipelineRunning ? '⏳ بيشغّل خط الإنتاج…' : '▶ تشغيل خط الإنتاج كله'; }
  }
  /* Run controls (head-actions): provider picker + cross-check box.
   * The picker's value and the box are synced from localStorage on
   * every render, and disabled for non-admins like the run buttons. */
  function renderAgentsRunControls(admin) {
    var ps = $('runProviderSelect');
    if (ps) { ps.value = getRunProvider(); ps.disabled = !admin; }
    var cx = $('runCrosscheck');
    if (cx) { cx.checked = crosscheckOn(); cx.disabled = !admin; }
  }
  /* The 429 alert shows only when a rate-limited run actually exists
   * in the log — it is live state, not a hardcoded banner. */
  function renderAgentsAlert() {
    var box = $('agentsAlert429');
    if (!box) return;
    var r429 = null;
    agentRuns.forEach(function (r) { if (!r429 && r.decision === 'error' && /429|RATE_LIMITED|طلبات كتير/.test(r.reason || '')) r429 = r; });
    box.hidden = !r429;
    if (r429) {
      var ag = AGENTS_UI.find(function (x) { return x.id === r429.agent; });
      var t = $('agentsAlert429Title');
      if (t) t.textContent = 'تشغيل واحد فشل — ' + (ag ? ag.name : r429.agent) + ' على ' + r429.qid;
    }
  }
  /* Pipeline: one step per agent, state from its latest run. */
  function renderAgentsPipeline() {
    var box = $('agentsPipeline');
    if (!box) return;
    var latestQid = agentRuns.length ? agentRuns[0].qid : null;
    var latestByAgent = {};
    agentRuns.forEach(function (r) { if (!latestByAgent[r.agent]) latestByAgent[r.agent] = r; });
    box.innerHTML = AGENTS_UI.map(function (a, i) {
      var last = latestByAgent[a.id];
      var cls = last ? (last.decision === 'ok' ? 'done' : 'fail') : '';
      var ball = last ? (last.decision === 'ok' ? '✓' : '✕') : String(i + 1);
      var lbl = a.nameEn + (last && last.decision === 'error' && /429/.test(last.reason || '') ? ' — 429' : '');
      return '<div class="step ' + cls + '"><div class="ball">' + ball + '</div><span class="num">' + ('0' + (i + 1)).slice(-2) + '</span><b>' + esc(a.name) + '</b><span class="lbl">' + esc(lbl) + '</span></div>';
    }).join('');
    var note = $('agentsPipelineNote');
    if (note) {
      if (!latestQid) { note.textContent = 'لسه مفيش جولة — شغّل أي وكيل من الكروت تحت، أو شغّل خط الإنتاج كله على السؤال الحالي.'; return; }
      var qRuns = agentRuns.filter(function (r) { return r.qid === latestQid; });
      var done = qRuns.filter(function (r) { return r.decision === 'ok'; }).length;
      var failed = qRuns.filter(function (r) { return r.decision !== 'ok'; }).map(function (r) { var ag = AGENTS_UI.find(function (x) { return x.id === r.agent; }); return ag ? ag.name : r.agent; });
      note.innerHTML = 'آخر جولة كاملة: <b>' + done + ' من 7</b> خلّصوا بنجاح على <span class="mono">' + esc(latestQid) + '</span>. ' +
        (failed.length ? ('اللي وقفوا: ' + failed.map(esc).join('، ') + ' — إعادة تشغيلهم لوحدهم بعد 20 ثانية بتكمل الجولة.') : 'كل الوكلاء خلّصوا بنجاح.');
    }
  }
  /* Agent cards: 4+3 grid (the 7 agents, then the Phase 2 placeholder
   * spanning the full width). Clicking a card filters the run log to
   * that agent; the run/stop buttons are wired by delegation. */
  function renderAgentsCards(admin) {
    var list = $('agentsList');
    if (!list) return;
    var perAgent = {};
    agentRuns.forEach(function (r) {
      var s = perAgent[r.agent] || (perAgent[r.agent] = { n: 0, ok: 0, ms: [], last: null });
      s.n++; if (r.decision === 'ok') s.ok++;
      if (typeof r.serverMs === 'number') s.ms.push(r.serverMs);
      if (!s.last) s.last = r;
    });
    list.innerHTML = AGENTS_UI.map(function (a) {
      var on = isAgentEnabled(a.id);
      var s = perAgent[a.id];
      var lastConf = s && s.last ? (s.last.confidence || 0) : null;
      var avgMs = s && s.ms.length ? Math.round(s.ms.reduce(function (x, y) { return x + y; }, 0) / s.ms.length) : null;
      var okPct = s && s.n ? Math.round(s.ok / s.n * 100) : null;
      var permCls = a.permissions === 'read-only' ? 'perm-read' : a.permissions === 'suggest' ? 'perm-suggest' : 'perm-rec';
      var permLbl = a.permissions === 'read-only' ? 'قراءة فقط' : a.permissions === 'suggest' ? 'اقتراح فقط' : 'توصية بالاعتماد';
      var en = a.id === 'general-reviewer' ? 'GENERAL REVIEWER · زعتر' : a.nameEn.toUpperCase();
      var running = !!workerRunning[a.id];
      var lastFailed = s && s.last && s.last.decision !== 'ok';
      var detailsOpen = !!expandedAgentDetails[a.id];
      return '<article class="agent' + (selectedLogAgent === a.id ? ' selected' : '') + (detailsOpen ? ' details-open' : '') + '" data-agent="' + a.id + '" tabindex="0">' +
        '<div class="a-ic">' + (AGENT_ICONS[a.id] || '') + '</div>' +
        '<div class="a-main">' +
          '<div class="a-title"><h4>' + esc(a.name) + '</h4><span class="en">' + esc(en) + '</span><span class="status ' + (on ? 'on' : 'off') + '">' + (on ? 'شغال' : 'متوقف') + '</span></div>' +
          '<div class="a-details"><p>' + esc(a.job) + '</p>' +
          '<div class="agent-meta"><span class="chip ' + permCls + '">' + permLbl + '</span><span class="chip">حد الثقة للقبول: ' + a.confidenceThreshold + '%</span></div></div>' +
          '<button type="button" class="a-details-toggle" data-agent-details="' + a.id + '" aria-expanded="' + (detailsOpen ? 'true' : 'false') + '">تفاصيل <span class="chev" aria-hidden="true">▾</span></button>' +
        '</div>' +
        '<div class="a-side">' +
          '<div><div class="conf-row"><span>ثقة آخر تشغيل' + (s && s.last ? ' — ' + esc(s.last.qid) : '') + '</span><b' + (lastFailed ? ' style="color:var(--red)"' : '') + '>' + (lastConf != null ? (lastFailed ? 'فشل' : lastConf + '%') : '—') + '</b></div>' +
          '<div class="confbar"><i style="width:' + (lastConf != null ? Math.max(0, Math.min(100, lastConf)) : 0) + '%' + (lastFailed ? ';background:var(--red)' : '') + '"></i></div></div>' +
          '<div class="a-details"><div class="a-stats"><span><b>' + (s ? s.n : 0) + '</b> تشغيلات</span><span><b>' + (okPct != null ? okPct + '%' : '—') + '</b> نجاح</span><span><b>' + (avgMs != null ? (avgMs / 1000).toFixed(1) + 's' : '—') + '</b> متوسط الزمن</span></div></div>' +
          '<div class="agent-foot">' +
            '<button type="button" class="btn-run" data-agent-run="' + a.id + '"' + (admin && !running && !pipelineRunning ? '' : ' disabled') + '>' + (running ? '<span class="spin"></span> بيشغّل…' : (lastFailed ? '↻ إعادة تشغيل' : '▶ تشغيل')) + '</button>' +
            '<button type="button" class="btn-stop' + (on ? '' : ' armed') + '" data-agent-toggle="' + a.id + '"' + (admin ? '' : ' disabled') + '>' + (on ? 'إيقاف طارئ' : 'متوقف — دوس للتشغيل') + '</button>' +
          '</div>' +
        '</div>' +
      '</article>';
    }).join('') +
    '<article class="agent phase2">' +
      '<div class="a-ic"><svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg></div>' +
      '<div class="a-main">' +
        '<div class="a-title"><h4 style="color:var(--ink2)">المرحلة التانية — شغالة دلوقتي</h4><span class="en">PHASE 2 — MULTI-PROVIDER · LIVE</span></div>' +
        '<p>مزوّدين إضافيين مجانيين عشان الحمل يتوزع وحد الـ 5 طلبات/دقيقة ما يوقفش الشغل: Groq بمفتاح جديد خاص بـ MSK، و OpenRouter بالنماذج المجانية — مع مقارنة بين النماذج، واتفاق نموذجين معناه اتفاق بس مش صحة: المرجع هو مصادر الإجابات البشرية.</p>' +
        '<div class="agent-meta"><span class="chip">Groq — gpt-oss-120b</span><span class="chip">OpenRouter :free</span><span class="chip">Gemini — أساسي</span></div>' +
      '</div>' +
    '</article>';
  }
  /* Health aside: live provider/model, rate limit, token breakdown of
   * the latest usage-bearing run, per-source stop, spend cap, rules. */
  /* Cost-guard block (health aside): per-provider usage today vs the
   * daily cap, stop/start, and cap setting — all Worker-enforced
   * (KV). Without a cached status the rows show the default caps
   * with '—' counts; the refresh button (or opening the view with a
   * token) fetches the live numbers. */
  function guardRowsHtml(admin) {
    var statusLine;
    if (guardStatusLoading) statusLine = '<div class="h-row"><span>الحالة</span><b>جارٍ جلب حالة الحارس…</b></div>';
    else if (guardError) statusLine = '<div class="h-row"><span>الحالة</span><b style="color:var(--red)">تعذر جلب الحالة</b></div><div class="meter-note">' + esc(guardError) + '</div>';
    else if (guardStatus) statusLine = '<div class="h-row"><span>الحالة</span><b>متزامن' + (guardStatus.day ? ' — يوم ' + esc(guardStatus.day) + ' UTC' : '') + '</b></div>';
    else if (!getWorkerToken()) statusLine = '<div class="h-row"><span>الحالة</span><b>محتاج رمز التشغيل</b></div><div class="meter-note">دخّل رمز التشغيل فوق عشان حالة الحارس تظهر.</div>';
    else statusLine = '<div class="h-row"><span>الحالة</span><b>لسه ما اتجابتش</b></div>';
    var rows = GUARD_PROVIDERS.map(function (p) {
      var info = guardProviderInfo(p);
      var cap = info ? info.cap : GUARD_DEFAULT_CAPS[p];
      var count = info ? info.todayCount : null;
      var stopped = info ? info.stopped : false;
      var overCap = info ? (count >= cap) : false;
      var pct = cap > 0 ? Math.min(100, Math.round((count || 0) / cap * 100)) : 100;
      var badge = stopped ? '<span class="badge fail">متوقف</span>' : (overCap ? '<span class="badge warn">وصل للحد</span>' : '<span class="badge ok">شغال</span>');
      var sub = (count != null ? count : '—') + ' / ' + cap + ' طلب اليوم' + (p === 'groq' ? ' (الإجمالي)' : '');
      var draft = guardCapDrafts[p];
      var canAct = admin && !!guardStatus;
      // Review fixes: for Groq the cap is PER MODEL (Speedup S3) —
      // the input sets each model's cap, so the label says so and
      // the implied total (cap x 3) is shown, with the per-model
      // breakdown and the per-model token total underneath. Without
      // this the panel showed the 3000 total while the input set
      // 1000.
      var capLabel = 'الحد اليومي (طلبات)';
      var capPlaceholder = cap;
      var extra = '';
      if (p === 'groq') {
        capLabel = 'الحد اليومي لكل موديل (طلبات)';
        var gmodels = (info && info.models) || null;
        var perModelCap = (gmodels && gmodels['120b'] && typeof gmodels['120b'].cap === 'number') ? gmodels['120b'].cap : GUARD_DEFAULT_CAPS.groq;
        capPlaceholder = perModelCap;
        extra += '<div class="meter-note">الإجمالي: ' + (perModelCap * 3) + ' طلب في اليوم (الحد × 3 موديلات).</div>';
        if (gmodels) {
          var mparts = ['120b', '20b', 'qwen'].map(function (mk) {
            var mi = gmodels[mk] || {};
            return mk + ': ' + (typeof mi.todayCount === 'number' ? mi.todayCount : '—') + ' / ' + (typeof mi.cap === 'number' ? mi.cap : '—');
          });
          extra += '<div class="meter-note">لكل موديل — ' + esc(mparts.join(' · ')) + '</div>';
        }
        if (info && typeof info.todayTokens === 'number' && typeof info.tokenCap === 'number') {
          extra += '<div class="meter-note">التوكنز: ' + info.todayTokens + ' / ' + info.tokenCap + ' (200 ألف لكل موديل في كل مفتاح)</div>';
        }
      }
      return '<div class="prov-row"><div class="prov-main"><b>' + PROVIDER_LABEL[p] + '</b><span>' + sub + '</span></div>' +
        badge +
        '<button type="button" class="btn-stop' + (stopped ? ' armed' : '') + '" data-guard-toggle="' + p + '"' + (canAct ? '' : ' disabled') + '>' + (stopped ? 'متوقف — دوس للتشغيل' : 'إيقاف المصدر') + '</button></div>' +
        '<div class="meter"><i style="width:' + pct + '%"></i></div>' +
        extra +
        '<div class="cap-row"><label for="guardCapInput-' + p + '">' + capLabel + '</label>' +
        '<input class="cap-input mono" id="guardCapInput-' + p + '" type="number" min="0" step="1" placeholder="' + capPlaceholder + '" value="' + esc(draft != null ? draft : '') + '"' + (canAct ? '' : ' disabled') + '>' +
        '<button type="button" class="btn small" data-guard-cap-save="' + p + '"' + (canAct ? '' : ' disabled') + '>حفظ الحد</button></div>';
    }).join('');
    return '<h4>حارس التكلفة — استخدام اليوم</h4>' + statusLine + rows +
      '<div class="meter-note">الحارس متنفذ في الـ Worker نفسه (KV) — الإيقاف والحد بيمنعوا أي تشغيلة جديدة على المصدر فورًا، وده غير إيقاف وكيل بعينه من كارته. سيب الحد فاضي ودوس «حفظ الحد» عشان يرجع للافتراضي (Gemini ‏20، Groq ‏1000 لكل موديل = 3000 إجمالي، OpenRouter ‏50). حد التوكنز لـ Groq: 200,000 توكن في اليوم لكل موديل في كل مفتاح (الإجمالي = 200,000 × 3 موديلات × عدد المفاتيح). العدّاد بيتصفر كل يوم UTC.</div>' +
      '<div class="cap-row"><button type="button" class="btn small" data-guard-refresh' + (admin ? '' : ' disabled') + '>تحديث حالة الحارس</button></div>';
  }
  function renderAgentsHealth(admin) {
    var box = $('agentsHealth');
    if (!box) return;
    var capInput = $('spendCapInput');
    var capDraft = capInput ? capInput.value : null;
    var capFocused = !!(capInput && document.activeElement === capInput);
    GUARD_PROVIDERS.forEach(function (p) { var gci = $('guardCapInput-' + p); if (gci) guardCapDrafts[p] = gci.value; });
    var lastRun = agentRuns.length ? agentRuns[0] : null;
    var lastWithUsage = null;
    agentRuns.forEach(function (r) { if (!lastWithUsage && r.usage && typeof r.usage.total === 'number') lastWithUsage = r; });
    var lastMinute = 0;
    var now = Date.now();
    agentRuns.forEach(function (r) { if ((r.ts || 0) > now - 60000) lastMinute++; });
    var cap = getSpendCap();
    var spent = todaySpendUsd();
    var capPct = cap > 0 ? Math.min(100, Math.round(spent / cap * 100)) : 0;
    var rulesApplied = agentRunsSubscribed;
    var tokHtml;
    if (lastWithUsage) {
      var u = lastWithUsage.usage;
      var total = u.total || 0;
      var ag = AGENTS_UI.find(function (x) { return x.id === lastWithUsage.agent; });
      var sum = (u.prompt || 0) + (u.completion || 0) + (u.thoughts || 0);
      tokHtml = '<div style="font-size:12px;color:var(--ink3)">' + esc(ag ? ag.name : lastWithUsage.agent) + ' على ' + esc(lastWithUsage.qid) + ' — المجموع <span class="mono">' + total + '</span></div>' +
        tokRow('المدخلات', u.prompt, 'var(--blue)') +
        tokRow('المخرجات', u.completion, 'var(--green)') +
        tokRow('التفكير', u.thoughts, 'var(--gold)') +
        '<div class="meter-note">' + (u.prompt != null ? u.prompt : '—') + ' + ' + (u.completion != null ? u.completion : '—') + ' + ' + (u.thoughts != null ? u.thoughts : '—') + ' = ' + total + (sum === total ? ' بالظبط' : '') + ' — توكنز التفكير بتتسجل لوحدها من PR #34.</div>';
    } else {
      tokHtml = '<div class="meter-note">لسه مفيش تشغيلة موثّقة بالتوكنز — التوكنز بترجع من الـ Worker مع كل تشغيلة (PR #34).</div>';
    }
    box.innerHTML =
      '<div>' +
        '<div class="h-row"><b>المزوّد الحالي</b><span>' + esc(runProviderLabel()) + '</span></div>' +
        '<div class="h-row" style="margin-top:6px"><b>النموذج</b><span class="mono">' + esc((lastRun && lastRun.model) || 'gemini-3.6-flash') + '</span></div>' +
        '<div class="h-row" style="margin-top:6px"><b>الخادم</b><span>Cloudflare Worker</span></div>' +
      '</div>' +
      '<div class="health-div">' +
        '<h4>حد الطلبات — الخطة المجانية</h4>' +
        '<div class="h-row"><span>طلبات في الدقيقة لكل نموذج</span><b class="mono">5 / min</b></div>' +
        '<div class="meter"><i style="width:' + Math.min(100, lastMinute / 5 * 100) + '%"></i></div>' +
        '<div class="meter-note">' + (lastMinute ? ('في آخر دقيقة: ' + lastMinute + ' من 5 طلبات.') : 'لسه مفيش طلبات في آخر دقيقة.') + ' التشغيل المتسلسل بفاصل 13 ثانية بيحافظ على الحد — 7 وكلاء ياخدوا ~91 ثانية.</div>' +
      '</div>' +
      '<div class="health-div">' +
        '<h4>تفصيلة توكنز آخر تشغيل موثّق</h4>' + tokHtml +
      '</div>' +
      '<div class="health-div">' + guardRowsHtml(admin) + '</div>' +
      '<div class="health-div">' +
        '<h4>حد الإنفاق اليومي</h4>' +
        '<div class="h-row"><span>إنفاق النهارده</span><b class="mono">$' + spent.toFixed(4) + '</b></div>' +
        '<div class="meter"><i style="width:' + capPct + '%"></i></div>' +
        '<div class="cap-row"><label for="spendCapInput">الحد اليومي ($)</label><input class="cap-input mono" id="spendCapInput" type="number" min="0" step="0.0001" placeholder="مثال: 1.0000" value="' + (capFocused && capDraft != null ? esc(capDraft) : (cap > 0 ? cap.toFixed(4) : '')) + '"' + (admin ? '' : ' disabled') + '><button type="button" class="btn small" data-spend-cap-save' + (admin ? '' : ' disabled') + '>تظبيط الحد</button></div>' +
        '<div class="meter-note">الخطة المجانية إنفاقها صفر لحد دلوقتي. أول ما مزوّد مدفوع يتربط، تكلفة كل تشغيلة بتتحسب بـ 4 أرقام عشرية وتظهر في السجل، والتشغيل بيقف تلقائيًا أول ما إنفاق اليوم يعدّي الحد ده.</div>' +
      '</div>' +
      '<div class="health-div">' +
        '<h4>حماية السجل</h4>' +
        '<div class="h-row"><span>قراءة وكتابة سجل التشغيل</span><b>أدمن فقط</b></div>' +
        '<div class="h-row" style="margin-top:6px"><span>دخول الأدمن</span><b>إيميل + كلمة سر</b></div>' +
        '<div class="h-row" style="margin-top:6px"><span>حالة القواعد</span><b style="color:var(--amber)">' + (rulesApplied ? 'مطبقة — القراءة للأدمن بس' : 'لسه ما اتطبقتش') + '</b></div>' +
        '<div class="meter-note">لحد ما قواعد Firebase تتطبق، السجل المشترك مفتوح زي باقي البنك — والنسخة المحلية هي الشغالة فعليًا دلوقتي.</div>' +
      '</div>';
    function tokRow(nm, val, color) {
      var pct = total ? Math.round((val || 0) / total * 100) : 0;
      return '<div class="tok-row"><span class="nm">' + nm + '</span><div class="bar"><i style="width:' + pct + '%;background:' + color + '"></i></div><b class="mono">' + (val != null ? val : '—') + '</b></div>';
    }
    if (capFocused) { var ni = $('spendCapInput'); if (ni) ni.focus(); }
  }
  function renderAgentsLog() {
    var runs = $('agentRunsLog');
    if (!runs) return;
    var body = agentRunsHtml();
    if (!agentRuns.length) {
      runs.innerHTML = '<div class="empty">لسه مفيش تشغيلات متسجلة — كل تشغيل وكيل هيتسجل هنا بنتيجته وثقته والتوكنز.</div>';
    } else if (!body) {
      runs.innerHTML = '<div class="empty">مفيش تشغيلات مطابقة للفلتر الحالي — غيّر الفلتر أو امسحه بـ Esc.</div>';
    } else {
      runs.innerHTML = (agentRunsUnavailable
        ? '<div class="empty">سجل التشغيل المشترك غير متاح — قواعد Firebase بتسمح للأدمن بس، أو تسجيل دخول الأدمن لسه مش مفعّل. المعروض هنا نسخة الجهاز بس.</div>'
        : '') + body;
    }
    var foot = $('logFoot');
    if (foot) {
      var shown = filteredAgentRuns().length;
      var ag = selectedLogAgent ? AGENTS_UI.find(function (x) { return x.id === selectedLogAgent; }) : null;
      foot.textContent = 'بيعرض ' + shown + ' من ' + agentRuns.length + ' تشغيلات' +
        (ag ? ' — وكيل: ' + ag.name : '') +
        (logSearchTerm ? ' — بحث: «' + logSearchTerm + '»' : '') +
        ' — صف «المراجع العام» بزمن — ده تسليم للمراجعة البشرية مش زمن نموذج، ومش محسوب في متوسط الزمن. التكلفة $0.0000 لكل التشغيلات لأن الخطة مجانية، وبتتحسب بـ 4 أرقام عشرية أول ما مزوّد مدفوع يتربط. السجل المحلي على الجهاز ده دلوقتي، والمشترك بيتزامن بعد دخول الأدمن بالإيميل وتطبيق القواعد.';
    }
    document.querySelectorAll('[data-log-filter]').forEach(function (b) {
      b.classList.toggle('active', b.getAttribute('data-log-filter') === logStatusFilter);
    });
  }

  /* ---------- module template + EGU launch (brainstorm phase 7) ----------
   * One bank, one module filter. Each module reuses the same 7-agent
   * pipeline, the same roles and the same review flow; only the chapters
   * (in teaching order), known sources, team and approved reference
   * differ per module. The source of truth is modules.json — the list
   * below is an embedded copy for the static site; keep them in sync.
   * EGU is a placeholder only: chapters, team and reference are unknown
   * and nothing is invented. MSK finishes and stabilises first
   * (including LL when it arrives), then EGU is the first copy of the
   * template. */
  var MODULES_UI = [
    { id: 'MSK', name: 'MSK — Musculoskeletal', status: 'active', chapters: CHAPTERS.slice(), note: '' },
    { id: 'EGU', name: 'EGU', status: 'planned', chapters: [], note: 'قريبًا — الشباتر لسه مش معروفة.' }
  ];
  var MODULE_KEY = 'msk-review-module-v1';
  var currentModule = 'MSK';
  try { var _m = localStorage.getItem(MODULE_KEY); if (_m === 'MSK' || _m === 'EGU') currentModule = _m; } catch (e) {}
  function moduleQuestions() {
    return state.questions.filter(function (q) { return (q.module || 'MSK') === currentModule; });
  }
  function setModule(id) {
    if (id !== 'MSK' && id !== 'EGU') return;
    currentModule = id;
    try { localStorage.setItem(MODULE_KEY, id); } catch (e) {}
    currentFilter = 'all'; currentChapter = 'all'; currentFile = null; currentSource = 'all';
    hardOnly = false; searchTerm = ''; currentIndex = 0;
    renderAll();
  }
  function renderModules() {
    var box = $('modulesList');
    if (!box) return;
    box.innerHTML = MODULES_UI.map(function (m) {
      var count = countsForModule(m.id).total;
      return '<div class="log-row"><span class="log-av" style="background:' + (m.status === 'active' ? '#0E9B63' : '#9A6B00') + '">' + esc(m.id.charAt(0)) + '</span>' +
        '<span class="lg-main"><b>' + esc(m.name) + '</b> — ' + (m.status === 'active' ? 'نشط' : 'قريبًا') + ' · ' + count + ' سؤال' +
        '<span class="lg-detail">' + (m.chapters.length ? m.chapters.length + ' شابتر' : esc(m.note || 'الشباتر لسه مش معروفة.')) + '</span></span>' +
        (m.id === currentModule ? '<span class="chip green">الحالي</span>' : '<button type="button" class="btn small" data-module-switch="' + m.id + '">فتح</button>') + '</div>';
    }).join('');
  }
  /* ---------- automatic local backup snapshots ----------
   * Before any destructive action (reset / backup import / snapshot
   * restore) a snapshot of the CURRENT bank is forced, and every save
   * also snapshots (throttled to one per minute). The last 5 snapshots
   * live in localStorage only, so a wipe of the shared bank can be
   * undone from this browser even though the shared bank itself keeps
   * no server-side history. Each snapshot is ~100KB (85 questions);
   * 5 is the cap so localStorage (~5MB) is never filled by snapshots. */
  var lastSnapAt = 0;
  function readSnaps() {
    try { var raw = localStorage.getItem(SNAP_KEY); var a = raw ? JSON.parse(raw) : []; return Array.isArray(a) ? a : []; } catch (e) { return []; }
  }
  function writeSnaps(list) {
    try { localStorage.setItem(SNAP_KEY, JSON.stringify(list)); } catch (e) { /* storage full/blocked */ }
  }
  function takeAutoSnapshot(reason, force) {
    var now = Date.now();
    if (!force && now - lastSnapAt < SNAP_MIN_INTERVAL_MS) return;
    lastSnapAt = now;
    var list = readSnaps();
    list.unshift({ at: new Date().toISOString(), label: reason || 'حفظ تلقائي', questions: clone(state.questions), trash: clone(trash) });
    if (list.length > SNAP_MAX) list.length = SNAP_MAX;
    writeSnaps(list);
  }
  function renderAutoSnaps() {
    var box = $('autoSnapList');
    if (!box) return;
    var list = readSnaps();
    if (!list.length) {
      box.innerHTML = '<p class="muted">لا توجد نسخ تلقائية بعد — تُحفظ نسخة قبل أي عملية خطيرة ومع كل حفظ (مرة كل دقيقة على الأكثر).</p>';
      return;
    }
    box.innerHTML = list.map(function (s, i) {
      var when = s.at ? new Date(s.at).toLocaleString('ar-EG') : '';
      var n = Array.isArray(s.questions) ? s.questions.length : 0;
      var ap = Array.isArray(s.questions) ? s.questions.filter(function (q) { return q.approved; }).length : 0;
      return '<div class="file-row"><div class="file-row-top"><span class="file-name">' + esc(when) + '</span>' +
        '<button type="button" data-autosnap="' + i + '">↩ استرجاع هذه النسخة</button></div>' +
        '<p class="file-source">' + esc(s.label || '') + ' • ' + qCount(n) + ' • ' + ap + ' معتمدة</p></div>';
    }).join('');
    box.querySelectorAll('[data-autosnap]').forEach(function (b) {
      b.addEventListener('click', function () { restoreAutoSnap(Number(b.getAttribute('data-autosnap'))); });
    });
  }
  function restoreAutoSnap(idx) {
    var snap = readSnaps()[idx];
    if (!snap || !Array.isArray(snap.questions)) { toast('هذه النسخة غير صالحة.'); return; }
    askConfirm('استرجاع نسخة تلقائية', 'سيتم استبدال الأسئلة الحالية بنسخة ' + (snap.at ? new Date(snap.at).toLocaleString('ar-EG') : '') + ' (' + qCount(snap.questions.length) + '). سيتم حفظ نسخة من الحالة الحالية أولاً، ويمكنك التراجع من زر "تراجع". متأكد؟', 'أيوه، استرجع')
      .then(function (ok) {
        if (!ok) return;
        takeAutoSnapshot('قبل استرجاع نسخة تلقائية', true);
        pushUndo();
        state.questions = clone(snap.questions);
        trash = clone(Array.isArray(snap.trash) ? snap.trash : []);
        currentIndex = 0; currentFile = null;
        saveState(); saveTrash(); renderAll();
        toast('تم استرجاع النسخة التلقائية (' + qCount(snap.questions.length) + ').');
      });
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
  /* Loading gate: the dashboard/counters must not render as if live
   * until the first sync settles — either live data arrived
   * (applyRemote) or sync proved unavailable (any setSyncStatus with
   * a mode other than 'connecting'). Until then the page shows a
   * loading veil over the working sections (see index.html + the
   * .sync-pending rules in styles.css), because the seed cache says
   * "15 approved" while the live bank may say something else. */
  var syncSettled = false;
  function markSyncSettled() {
    if (syncSettled) return;
    syncSettled = true;
    document.body.classList.remove('sync-pending');
    var veil = $('loadingVeil');
    if (veil) veil.hidden = true;
    renderAll();
  }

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
    markSyncSettled(); // live data arrived: the numbers are real now.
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
    // Any settled status (online / offline / local-only / error) means
    // we know the state of the world — 'connecting' is the only mode
    // that keeps the loading veil up.
    if (lastStatus.mode !== 'connecting') markSyncSettled();
    renderSyncStatus();
  }
  function updateSyncLine() { renderSyncStatus(); }
  function markPending(on) { if (on) { pendingWrites++; updateSyncLine(); } }
  // A rules denial is terminal (no echo will ever arrive), so the
  // pending count for that push must drop instead of sticking on
  // "جارٍ حفظ التغييرات…" forever.
  function clearPending() { if (pendingWrites > 0) { pendingWrites--; updateSyncLine(); } }

  /* ---------- PERMISSION_DENIED banner ----------
   * A rules denial used to fail silently (the call sites swallow the
   * rejection and the local UI looks fine). sync.js now reports every
   * denial here: a persistent banner that names the failed action and
   * the likely cause, with a Google sign-in button and a dismiss
   * button. It is a separate element from the sync notice, so the
   * presence heartbeat never overwrites it. */
  var lastDeniedAction = '';
  function showWriteDenied(action) {
    lastDeniedAction = action || '';
    var b = $('writeDeniedBanner');
    if (!b) return;
    b.innerHTML = '<b>اترفضت الكتابة' + (lastDeniedAction ? ': ' + esc(lastDeniedAction) : '') + '.</b> ' +
      'غالبًا لأن الجلسة مجهولة، أو لأنك مش مسجّل دخول بجوجل، أو الـ UID بتاعك لسه مش في قايمة الكتابة — سجّل دخول بجوجل من البروفايل وابعت الـ UID للأدمن في رسالة خاصة.' +
      ' <button class="btn small" type="button" id="deniedGoogleBtn" data-google-signin>تسجيل الدخول بجوجل</button>' +
      ' <button class="btn small" type="button" id="deniedDismissBtn">إخفاء</button>';
    b.hidden = false;
    var gb = $('deniedGoogleBtn');
    if (gb) gb.addEventListener('click', signInWithGoogleFlow);
    var db = $('deniedDismissBtn');
    if (db) db.addEventListener('click', hideWriteDenied);
  }
  function hideWriteDenied() { var b = $('writeDeniedBanner'); if (b) b.hidden = true; }

  /* ---------- theme (dark is the default) ---------- */
  var THEME_KEY = 'msk-review-theme';
  function applyTheme(t) {
    if (t !== 'light') t = 'dark';
    document.documentElement.setAttribute('data-theme', t);
    try { localStorage.setItem(THEME_KEY, t); } catch (e) { /* storage unavailable */ }
    var b = $('themeBtn');
    // The button names the CURRENT mode (not the mode it switches to):
    // in dark mode it says "غامق", in light mode "فاتح".
    if (b) {
      b.textContent = t === 'dark' ? '🌙 غامق' : '☀️ فاتح';
      b.title = t === 'dark' ? 'الوضع الغامق حاليًا — اضغط للتبديل للفاتح' : 'الوضع الفاتح حاليًا — اضغط للتبديل للغامق';
    }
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
  var currentSource = 'all';   // source filter (new in piece 1)
  var hardOnly = false;        // مرور-only toggle (new in piece 1)
  var showAnswer = false;      // answer reveal, per question (new in piece 1)
  /* Smart review queue (brainstorm phase 1): when ON, the review list is
   * ordered by what blocks the export — Disputed first, then Needs Review,
   * then questions still needing a decision, then unapproved, then
   * approved-but-not-ready, then ready. Default OFF so the first question
   * stays the bank's first question (ARM-001) until the reviewer opts in;
   * the choice is remembered per device. Word export never uses this
   * order (wordQuestions() has its own chapter order). */
  var SMART_QUEUE_KEY = 'msk-review-smartqueue-v1';
  var smartQueue = false;
  try { smartQueue = localStorage.getItem(SMART_QUEUE_KEY) === '1'; } catch (e) {}
  function queuePriority(q) {
    if (q.reviewStatus === 'Disputed') return 0;
    if (q.reviewStatus === 'Needs Review') return 1;
    if (needsDecision(q)) return 2;
    if (isUnclassified(q)) return 3;
    if (!q.approved) return 4;
    if (hasOpenIssue(q)) return 5;
    return 6;
  }
  var currentView = 'dashboard';
  var delTarget = null;        // question awaiting delete confirmation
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
    moduleQuestions().forEach(function (q) {
      var f = q.sourceFile || 'بدون ملف';
      if (!map[f]) map[f] = { sourceFile: f, source: q.source || '', count: 0, approved: 0 };
      map[f].count++;
      if (q.approved) map[f].approved++;
    });
    return Object.keys(map).map(function (k) { return map[k]; });
  }
  function filteredQuestions() {
    var term = searchTerm.trim().toLowerCase();
    var list = state.questions.filter(function (q) {
      if ((q.module || 'MSK') !== currentModule) return false;
      if (currentFile && q.sourceFile !== currentFile) return false;
      if (currentSource !== 'all' && q.source !== currentSource) return false;
      if (hardOnly && !q.hardForReview) return false;
      if (currentChapter !== 'all') {
        if (currentChapter === '__unclassified') { if (!isUnclassified(q)) return false; }
        else if (displayChapter(q) !== currentChapter) return false;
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
        case 'ready': return isReady(q);
        case 'pending': return !q.approved;
        case 'duplicates': return isActiveDup(q);
        case 'heldOut': return !!q.heldOut;
        case 'approved': return !!q.approved;
        case 'flagged': return !!(q.flagForClaude && q.flagForClaude.trim());
        case 'hardForReview': return !!q.hardForReview;
        case 'wrongSource': return q.sourceAnswerStatus === 'Wrong';
        case 'unclassified': return isUnclassified(q);
        default: return true;
      }
    });
    if (smartQueue) {
      // Stable sort by blocking priority; equal priority keeps bank order.
      var withIdx = list.map(function (q, i) { return { q: q, i: i }; });
      withIdx.sort(function (a, b) {
        var d = queuePriority(a.q) - queuePriority(b.q);
        return d !== 0 ? d : a.i - b.i;
      });
      return withIdx.map(function (x) { return x.q; });
    }
    return list;
  }
  /* THE single counting source (fix 2026-12-04): every count the
   * Dashboard, the Review screen, the tiles and the Word export show
   * comes from countsForModule() — one pass over one module's questions.
   * No screen computes its own count with a separate query/filter, so
   * two screens can never disagree about the same number again.
   * The needsDecision breakdown is built in the SAME pass, partitioned
   * status-first (Needs Review, then Disputed, then unapproved, then
   * duplicate-decision-only): a question that is BOTH unapproved AND
   * Needs Review is bucketed under Needs Review, so breakdown.needsReview
   * IS the raw Needs Review count the Review filter shows, and the four
   * buckets are disjoint and sum exactly to needsDecision. */
  function countsForModule(moduleId) {
    var qs = state.questions.filter(function (q) { return (q.module || 'MSK') === moduleId; });
    // "مجموعات مكررة" counts only groups that still need a decision
    // (not dissolved, at least one member undecided) — decided and
    // dissolved groups leave the badge/tile, like the dashboard queue.
    var pendingGroups = groupByDup(false, qs).filter(dupGroupNeedsDecision);
    var pendingRows = 0;
    pendingGroups.forEach(function (g) { pendingRows += g.members.length; });
    var c = {
      total: 0, approved: 0, ready: 0, formReady: 0, readyMissingSource: 0,
      sourceMissing: 0, approvedNotReady: 0, needsDecision: 0, needsReview: 0,
      disputed: 0, dupGroups: pendingGroups.length, dupRows: pendingRows,
      unclassified: 0, heldOut: 0, hardForReview: 0,
      breakdown: { needsReview: 0, disputed: 0, unapproved: 0, dupOnly: 0 }
    };
    qs.forEach(function (q) {
      c.total++;
      if (q.approved) c.approved++;
      if (isReady(q)) c.ready++;
      if (isFormReady(q)) c.formReady++;
      if (isFormReady(q) && !isReady(q)) c.readyMissingSource++;
      if (!hasAnswerSource(q)) c.sourceMissing++;
      if (q.approved && hasOpenIssue(q)) c.approvedNotReady++;
      if (q.reviewStatus === 'Needs Review') c.needsReview++;
      if (q.reviewStatus === 'Disputed') c.disputed++;
      if (isUnclassified(q)) c.unclassified++;
      if (q.heldOut) c.heldOut++;
      if (q.hardForReview) c.hardForReview++;
      if (needsDecision(q)) {
        c.needsDecision++;
        if (q.reviewStatus === 'Needs Review') c.breakdown.needsReview++;
        else if (q.reviewStatus === 'Disputed') c.breakdown.disputed++;
        else if (!q.approved) c.breakdown.unapproved++;
        else c.breakdown.dupOnly++;
      }
    });
    return c;
  }
  function counts() { return countsForModule(currentModule); }
  /* Human-readable list of what is still open, by qid. */
  function openIssues() {
    var qs = moduleQuestions();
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
      ['غير مصنف', c.unclassified], ['مستبعدة', c.heldOut], ['مرور', c.hardForReview],
      ['جاهز للتصدير', c.ready],
      ['جاهز شكلاً (ناقص مصدر إجابة)', c.readyMissingSource]
    ];
    $('counts').innerHTML = items.map(function (it) {
      return '<div class="count"><b>' + esc(it[1]) + '</b><span>' + esc(it[0]) + '</span></div>';
    }).join('');
    // Headline = "جاهز للتصدير" (approved AND no open issue). The old
    // text led with "مكتمل بدون مشاكل" while also printing "المعتمدة"
    // next to it, so 85/85 approved next to 8 still Needs Review read
    // as a contradiction. The approved-but-not-ready count is printed
    // explicitly so nothing can be misread.
    var pct = c.total ? Math.round(100 * c.ready / c.total) : 0;
    $('progressBar').style.width = pct + '%';
    // Name the two disjoint parts the approved total splits into, so the
    // tiles can't be mis-added (63 ready + 8 needs-review is NOT the
    // total — needs-review is one kind of open issue inside the 22).
    $('progressText').textContent = 'جاهز للتصدير (بمصدر): ' + c.ready + ' من ' + c.total + ' (' + pct + '٪)' +
      ' • المعتمدة: ' + c.approved + ' من ' + c.total +
      ' (منها ' + c.ready + ' جاهزة بمصدر، و ' + c.readyMissingSource + ' جاهزة شكلاً لكن ناقصها مصدر إجابة، و ' + c.approvedNotReady + ' فيها مشاكل مفتوحة)';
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
    // Approved questions that still have open issues are surfaced
    // explicitly — they are NOT silently un-approved, but they are not
    // "ready" either, and they never reach the Word files.
    var notReady = moduleQuestions().filter(function (q) { return q.approved && hasOpenIssue(q); }).map(function (q) { return q.qid; });
    if (notReady.length) parts.push('معتمدة لكن فيها مشاكل مفتوحة: ' + notReady.join('، '));
    // Form-ready but missing a source answer: approved, no open issue,
    // yet NOT ready for export. Count only (the list is long) — the
    // Word preview names them individually.
    var missingSrc = counts().readyMissingSource; // same single source as the tiles, not a second filter
    if (missingSrc) parts.push('جاهزة شكلاً لكن ناقصها مصدر إجابة: ' + missingSrc + ' (مش هتدخل الوورد لحد ما يتسجل مصدر الإجابة)');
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
    moduleQuestions().forEach(function (q) {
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
    // In Dr Omar's order, by effective chapter (subtopic-aware).
    var chapters = [];
    CHAPTERS.forEach(function (c) {
      if (moduleQuestions().some(function (q) { return displayChapter(q) === c; })) chapters.push(c);
    });
    var hasUnclassified = moduleQuestions().some(isUnclassified);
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
    var sSel = $('sourceFilter');
    if (sSel) {
      var sources = [];
      moduleQuestions().forEach(function (q) { if (q.source && sources.indexOf(q.source) === -1) sources.push(q.source); });
      sSel.innerHTML = '<option value="all">كل المصادر</option>' + sources.map(function (s) {
        return '<option value="' + esc(s) + '">' + esc(s) + '</option>';
      }).join('');
      sSel.value = sources.indexOf(currentSource) !== -1 ? currentSource : 'all';
      if (sSel.value !== currentSource) currentSource = sSel.value;
    }
    if (fcur !== 'all' && fSel.querySelector('option[value="' + fcur + '"]')) fSel.value = fcur;
  }

  function statusBadge(q) {
    if (q.reviewStatus === 'Disputed') return '<span class="badge badge-red">متنازع عليها</span>';
    if (q.reviewStatus === 'Needs Review') return '<span class="badge badge-amber">محتاجة مراجعة</span>';
    if (q.reviewStatus === 'Verified') return '<span class="badge badge-green">Verified</span>';
    return '<span class="badge badge-blue">New</span>';
  }

  /* ---------- new-UI helpers (piece 1) ---------- */
  function statusOfQ(q) {
    if (isReady(q)) return 'ready';
    if (hasOpenIssue(q)) return 'review';
    if (isFormReady(q)) return 'review'; // form-ready but no source answer: still needs work
    return 'pending';
  }
  function setBadge(id, n) {
    var b = $(id);
    if (!b) return;
    if (n > 0) { b.hidden = false; b.textContent = String(n); }
    else b.hidden = true;
  }
  /* Dashboard (mockup layout, real numbers). */
  function renderDashboard() {
    var c = counts();
    var rn = $('readyNum'); if (rn) rn.textContent = c.ready;
    var tn = $('totalNum'); if (tn) tn.textContent = c.total;
    // Dashboard "محتاجة قرار" = needsDecision (unapproved + Disputed +
    // Needs Review + undecided duplicate decisions). It is NOT
    // total-ready and NOT the Needs-Review status count — those are
    // different numbers that used to share one label (fix 2026-12-04).
    var rv = $('reviewNum'); if (rv) rv.textContent = c.needsDecision;
    var rs = $('reviewSub');
    if (rs) {
      var bd = needsDecisionBreakdown();
      rs.textContent = 'منها ' + bd.needsReview + ' محتاجة مراجعة · ' + bd.disputed + ' متنازع عليها · ' +
        bd.unapproved + ' مش معتمدة · ' + bd.dupOnly + ' قرار تكرار';
    }
    var hn = $('hardNum'); if (hn) hn.textContent = c.hardForReview;
    setBadge('navPending', c.total - c.ready);
    setBadge('navDup', c.dupGroups);
    setBadge('navTrash', trash.length);
    // Decision queue: the questions that block a full export, top 6.
    var o = openIssues();
    var items = [];
    o.review.slice(0, 4).forEach(function (qid) { items.push({ qid: qid, chip: 'محتاجة مراجعة', cls: 'amber' }); });
    o.disputed.slice(0, 2).forEach(function (qid) { items.push({ qid: qid, chip: 'متنازع عليها', cls: 'red' }); });
    o.dupGroups.slice(0, 2).forEach(function (g) { items.push({ gid: g, chip: 'قرار تكرار', cls: 'blue' }); });
    o.unapproved.slice(0, 2).forEach(function (qid) { items.push({ qid: qid, chip: 'بانتظار الاعتماد', cls: 'plain' }); });
    items = items.slice(0, 6);
    var ql = $('queueList');
    if (ql) {
      ql.innerHTML = items.length ? items.map(function (it) {
        var label = it.qid || ('مجموعة ' + it.gid);
        return '<button type="button" class="queue-item" data-qid="' + esc(it.qid || '') + '" data-gid="' + esc(it.gid || '') + '">' +
          '<span class="mono" dir="ltr">' + esc(label) + '</span>' +
          '<span class="grow">' + esc(it.qid ? questionShort(it.qid) : '') + '</span>' +
          '<span class="chip ' + it.cls + '">' + esc(it.chip) + '</span></button>';
      }).join('') : '<p class="empty">لا توجد مشاكل مفتوحة — كل الأسئلة مكتملة ✓</p>';
      ql.querySelectorAll('.queue-item').forEach(function (b) {
        b.addEventListener('click', function () {
          var gid = b.getAttribute('data-gid');
          if (gid) { currentFilter = 'duplicates'; currentIndex = 0; showView('review'); renderAll(); return; }
          jumpToQid(b.getAttribute('data-qid'));
        });
      });
    }
    // Dedicated مرور list (brainstorm phase 1): the hard questions in
    // one place, with a jump button each — reviewed in a dedicated
    // session with Dr Omar, not mixed into the daily queue.
    var ml = $('mururList');
    if (ml) {
      var hardQs = moduleQuestions().filter(function (q) { return !!q.hardForReview; });
      ml.innerHTML = hardQs.length ? hardQs.map(function (q) {
        return '<button type="button" class="queue-item" data-qid="' + esc(q.qid) + '">' +
          '<span class="mono" dir="ltr">' + esc(q.qid) + '</span>' +
          '<span class="grow">' + esc(questionShort(q.qid)) + '</span>' +
          '<span class="chip amber">⭐ مرور</span></button>';
      }).join('') : '<p class="empty">لسه مفيش أسئلة معلّمة مرور — علّم السؤال الصعب بـ ★ من شاشة المراجعة.</p>';
      ml.querySelectorAll('.queue-item').forEach(function (b) {
        b.addEventListener('click', function () { jumpToQid(b.getAttribute('data-qid')); });
      });
    }
    renderReviewerProgress();
    renderPipeline();
    renderModules();
    // Chapter bars: ready / total per chapter, in Dr Omar's chapter order.
    var groups = {};
    moduleQuestions().forEach(function (q) {
      var ch = displayChapter(q);
      if (!groups[ch]) groups[ch] = { total: 0, ready: 0 };
      groups[ch].total++;
      if (isReady(q)) groups[ch].ready++;
    });
    var order = CHAPTERS.concat(['غير مصنف']);
    var names = Object.keys(groups).sort(function (a, b) {
      var ia = order.indexOf(a), ib = order.indexOf(b);
      if (ia === -1) ia = 999; if (ib === -1) ib = 999;
      return ia - ib || (groups[b].total - groups[a].total);
    });
    var cb = $('chapterBars');
    if (cb) {
      cb.innerHTML = names.map(function (ch) {
        var g = groups[ch];
        var pct = g.total ? Math.round(100 * g.ready / g.total) : 0;
        return '<div class="bar-row"><span>' + esc(ch) + '</span><span class="bar"><i style="width:' + pct + '%"></i></span><span class="n">' + g.ready + '/' + g.total + '</span></div>';
      }).join('');
    }
    // Recent edits (from the same editReportSections the report uses).
    var re = $('recentEdits');
    if (re) {
      var all = [];
      editReportSections().forEach(function (s) {
        s.items.forEach(function (it) { all.push({ title: s.title, qid: it.qid, note: it.note, by: it.by }); });
      });
      re.innerHTML = all.length ? all.slice(0, 4).map(function (it) {
        return '<div class="edit-row"><div class="er-top"><span class="chip blue">' + esc(it.title) + '</span><span class="mono" dir="ltr">' + esc(it.qid) + '</span></div>' +
          '<div class="er-reason">' + esc(it.note) + (it.by ? ' · ' + esc(it.by) : '') + '</div></div>';
      }).join('') : '<p class="empty">لسه مفيش تعديلات متتبَّعة.</p>';
    }
    // Export warning.
    var ew = $('exportWarn');
    if (ew) {
      if (c.readyMissingSource) {
        ew.innerHTML = '<p class="excluded-note">⚠ ' + c.readyMissingSource + ' سؤال جاهز شكلاً لكن ناقصه مصدر إجابة — مش هيدخل ملفات الوورد لحد ما يتسجل مصدر الإجابة (حالة إجابة المصدر + إجابة المصدر + المصدر + الشابتر). الجاهز بمصدر: ' + c.ready + ' سؤال.</p>';
      } else if (c.ready < c.total) {
        ew.innerHTML = '<p class="excluded-note">لسه فيه ' + (c.total - c.ready) + ' سؤال مش جاهز — ملفات الوورد هتطلع من الجاهز بمصدر بس (' + c.ready + ' سؤال).</p>';
      } else {
        ew.innerHTML = '<p class="open-issues done">كل الأسئلة جاهزة للتصدير بمصدر ✓</p>';
      }
    }
    renderActivity();
  }
  function questionShort(qid) {
    var q = state.questions.find(function (x) { return x.qid === qid; });
    if (!q || !q.question) return '';
    return q.question.length > 80 ? q.question.slice(0, 80) + '…' : q.question;
  }
  /* Keep the visible filter controls in sync with state (the seg, the
   * hard toggle and the source select are the visible ones; the old
   * filterSelect/fileFilter selects stay hidden for compat). */
  function syncFilterControls() {
    var fs = $('filterSelect');
    if (fs) fs.value = ['all', 'needsDecision', 'disputed', 'needsReview', 'duplicates', 'heldOut', 'approved', 'flagged', 'hardForReview', 'wrongSource', 'unclassified'].indexOf(currentFilter) !== -1 ? currentFilter : 'all';
    var seg = $('statusSeg');
    if (seg) {
      var map = { all: 'all', ready: 'ready', needsReview: 'review', pending: 'pending' };
      var want = map[currentFilter] || '';
      seg.querySelectorAll('button').forEach(function (b) {
        b.classList.toggle('active', b.getAttribute('data-s') === want);
      });
      var c = counts();
      var cnt = { all: c.total, ready: c.ready, review: c.needsReview, pending: c.total - c.approved, hard: c.hardForReview };
      seg.querySelectorAll('[data-cnt]').forEach(function (el) {
        var k = el.getAttribute('data-cnt');
        if (cnt[k] != null) el.textContent = cnt[k];
      });
    }
    var mf = $('moduleFilter');
    if (mf) mf.value = currentModule;
    var sq = $('smartQueueBtn');
    if (sq) { sq.classList.toggle('on', smartQueue); sq.textContent = smartQueue ? '🧠 الطابور الذكي: شغال' : '🧠 طابور ذكي'; }
    var ht = $('hardToggle');
    if (ht) {
      ht.classList.toggle('on', hardOnly);
      var hc = ht.querySelector('[data-cnt="hard"]');
      if (hc) hc.textContent = counts().hardForReview;
    }
    var si = $('searchInput');
    if (si && si.value !== searchTerm) si.value = searchTerm;
  }
  var VIEW_TITLES = { dashboard: 'لوحة المتابعة', review: 'مراجعة الأسئلة', duplicates: 'مجموعات التكرار', report: 'تقرير التعديلات', import: 'استيراد PDF', trash: 'سلة المهملات', guide: 'ابدأ من هنا', profile: 'بروفايل المراجع', agents: 'شركة الوكلاء' };
  /* ---------- Focus mode (mobile review) ---------- */
  // One question filling the screen, a big approve button, filters behind
  // a single button. Default: ON on small screens, OFF on desktop; the
  // choice is remembered per device. Applies only on the review view.
  var FOCUS_KEY = 'msk-review-focus-v1';
  var focusPref = null;
  try { var _fp = localStorage.getItem(FOCUS_KEY); focusPref = _fp === null ? null : _fp === '1'; } catch (e) {}
  function focusModeOn() {
    if (focusPref !== null) return focusPref;
    try { return !!(window.matchMedia && window.matchMedia('(max-width: 900px)').matches); } catch (e) { return false; }
  }
  function updateFocusProgress() {
    var p = $('focusProgress'); if (!p) return;
    if (currentView !== 'review') { p.textContent = ''; return; }
    var list = filteredQuestions();
    p.textContent = list.length ? ('سؤال ' + (currentIndex + 1) + ' من ' + list.length) : '';
  }
  function applyFocusMode() {
    var on = currentView === 'review' && focusModeOn();
    document.body.classList.toggle('focus-mode', on);
    if (!on) document.body.classList.remove('focus-filters-open');
    var t = $('focusToggleBtn'); if (t) t.textContent = on ? '✕ إلغاء التركيز' : '🎯 وضع التركيز';
    var f = $('focusFilterBtn'); if (f) { f.hidden = !on; if (!on) f.textContent = '🔍 الفلاتر'; }
    var p = $('focusProgress'); if (p) p.hidden = !on;
    updateFocusProgress();
  }
  function showView(view) {
    // Admin-only view: a non-admin reaching it (keyboard, deep link,
    // stale button) lands on the dashboard instead.
    if (view === 'agents' && !canDo('agents')) view = 'dashboard';
    currentView = view;
    document.querySelectorAll('.view').forEach(function (s) { s.classList.toggle('active', s.id === 'view-' + view); });
    document.querySelectorAll('[data-view]').forEach(function (b) { b.classList.toggle('active', b.getAttribute('data-view') === view); });
    var t = $('viewTitle'); if (t) t.textContent = VIEW_TITLES[view] || 'لوحة المتابعة';
    var ms = $('moreSheet'); if (ms) ms.hidden = true;
    var sb = document.querySelector('.sidebar');
    if (sb) sb.classList.remove('open');
    var mt = $('menuToggle'); if (mt) mt.setAttribute('aria-expanded', 'false');
    window.scrollTo(0, 0);
    if (view === 'review') renderCard();
    if (view === 'dashboard') renderDashboard();
    if (view === 'duplicates') renderDupView();
    if (view === 'profile') renderProfile();
    if (view === 'agents') renderAgents();
    applyFocusMode();
  }
  function jumpToQid(qid) {
    currentFilter = 'all'; currentChapter = 'all'; currentFile = null; currentSource = 'all'; hardOnly = false; searchTerm = '';
    showAnswer = false; detailsOpen = false; dupOpen = false;
    var list = filteredQuestions();
    var idx = -1;
    list.forEach(function (q, i) { if (q.qid === qid) idx = i; });
    currentIndex = idx >= 0 ? idx : 0;
    showView('review');
    renderAll();
  }
  /* Question delete (new in piece 1): confirmation + mandatory reason,
   * the question moves to the trash (restorable) instead of vanishing. */
  function openDeleteCurrent() {
    if (!canDo('delete')) { toast('دورك الحالي (' + ROLES[currentRole()].label + ') مش بيسمح بالحذف.'); return; }
    var list = filteredQuestions();
    if (!list.length) return;
    delTarget = list[currentIndex];
    $('delSub').innerHTML = '<span class="mono" dir="ltr">' + esc(delTarget.qid) + '</span> · ' + esc(delTarget.question || '');
    $('delReason').value = '';
    $('confirmDel').disabled = true;
    $('delOverlay').hidden = false;
    setTimeout(function () { $('delReason').focus(); }, 60);
  }
  function confirmDeleteCurrent() {
    if (!delTarget) return;
    var reason = $('delReason').value.trim();
    if (!reason) return;
    pushUndo();
    trash.unshift({ kind: 'question', qid: delTarget.qid, question: clone(delTarget), reason: reason, deletedAt: new Date().toISOString() });
    state.questions = state.questions.filter(function (q) { return q.qid !== delTarget.qid; });
    var qid = delTarget.qid;
    delTarget = null;
    $('delOverlay').hidden = true;
    currentIndex = Math.max(0, Math.min(currentIndex, Math.max(0, filteredQuestions().length - 1)));
    saveState(); saveTrash(); renderAll();
    logActivity('حذف ' + qid + ' ونقله لسلة المهملات', 'سبب الحذف: ' + reason, { type: 'delete', qid: qid });
    toast('اتنقل ' + qid + ' لسلة المهملات — الاسترجاع متاح من هناك');
  }
  function restoreQuestion(idx) {
    var entry = trash[idx];
    if (!entry || entry.kind !== 'question' || !entry.question) return;
    pushUndo();
    if (!state.questions.some(function (q) { return q.qid === entry.question.qid; })) {
      state.questions.push(clone(entry.question));
    }
    trash.splice(idx, 1);
    currentIndex = 0;
    saveState(); saveTrash(); renderAll();
    logActivity('استرجع ' + entry.question.qid + ' من سلة المهملات', entry.reason ? 'سبب الحذف كان: ' + entry.reason : '', { type: 'restore', qid: entry.question.qid });
    toast('تم استرجاع السؤال ' + entry.question.qid);
  }
  function toggleDetails() {
    detailsOpen = !detailsOpen;
    var list = filteredQuestions();
    if (list.length) renderDetails(list[currentIndex]);
    var b = $('detailsBtn'); if (b) b.textContent = detailsOpen ? 'إخفاء التفاصيل' : 'عرض التفاصيل وسبب الإجابة';
  }
  function toggleDup() {
    dupOpen = !dupOpen;
    var list = filteredQuestions();
    if (list.length) renderDup(list[currentIndex]);
    var b = $('dupBtn'); if (b) b.textContent = dupOpen ? 'إخفاء مجموعة التكرار' : 'عرض مجموعة التكرار';
  }
  function approveCurrent() {
    if (!canDo('approve')) { toast('دورك الحالي (' + ROLES[currentRole()].label + ') مش بيسمح بالاعتماد.'); return; }
    var list = filteredQuestions();
    if (!list.length) return;
    var q = list[currentIndex];
    if (!q.approved && !q.correctOption) {
      toast('لا يمكن اعتماد سؤال بلا إجابة صحيحة — حدّد الإجابة من "تعديل السؤال" أولاً.');
      return;
    }
    if (!q.approved) {
      // Approving is blocked while open issues exist: approval must mean
      // "ready to export". Name the blockers so the reviewer knows what
      // to fix (review status, duplicate decision, held out). Already-
      // approved questions with open issues are NOT silently un-approved;
      // they surface as "معتمدة لكن فيها مشاكل مفتوحة" instead.
      var blockers = approvalBlockers(q);
      if (blockers.length) {
        toast('لا يمكن اعتماد ' + q.qid + ' — فيه مشاكل مفتوحة: ' + blockers.join('، ') + '. حلّها الأول من "تعديل السؤال" أو مجموعة التكرار.');
        return;
      }
    }
    pushUndo();
    var wasApproving = !q.approved;
    q.approved = !q.approved;
    saveState(); renderAll();
    logActivity((q.approved ? 'اعتمد ' : 'ألغى اعتماد ') + q.qid, q.approved ? 'السؤال بقى جاهز للتصدير' : '', { type: 'approve', qid: q.qid });
    toast(q.qid + (q.approved ? ' أصبحت معتمدة ✓' : ' تم إلغاء الاعتماد'));
    if (wasApproving) goTo(currentIndex + 1); // auto-advance to the next question
  }
  function toggleMururCurrent() {
    var list = filteredQuestions();
    if (!list.length) return;
    var q = list[currentIndex];
    pushUndo();
    q.hardForReview = !q.hardForReview;
    saveState(); renderAll();
    logActivity(q.hardForReview ? 'علّم ' + q.qid + ' بعلامة مرور ★' : 'شال علامة المرور من ' + q.qid, q.hardForReview ? 'محفوظ لجلسة المرور مع دكتور عمر' : '', { type: 'hard', qid: q.qid });
    toast(q.qid + (q.hardForReview ? ' اتعلمت مرور ⭐' : ' اتشالت من المرور'));
  }
  /* Review list (left column): one row per question — status dot, code,
   * chapter chip on its own line (long chapter names wrap instead of
   * being clipped), and a two-line text clamp. */
  function renderReviewList(list) {
    var box = $('qList');
    if (!box) return;
    if (!list.length) {
      box.innerHTML = '<p class="empty">لا توجد أسئلة مطابقة للفلتر الحالي.</p>';
      return;
    }
    box.innerHTML = list.map(function (q, i) {
      var st = statusOfQ(q);
      return '<button type="button" class="qitem' + (i === currentIndex ? ' sel' : '') + '" data-qid="' + esc(q.qid) + '">' +
        '<span class="top"><span class="sdot ' + st + '"></span><span class="mono" dir="ltr">' + esc(q.qid) + '</span>' +
        (q.hardForReview ? '<span aria-label="مرور">★</span>' : '') + '</span>' +
        '<span class="qchap"><span class="chip ' + (q.chapter ? 'blue' : 'plain') + '">' + esc(displayChapter(q)) + '</span></span>' +
        '<span class="txt">' + esc(q.question) + '</span></button>';
    }).join('');
    box.querySelectorAll('.qitem').forEach(function (b) {
      b.addEventListener('click', function () {
        var idx = -1;
        list.forEach(function (q, i) { if (q.qid === b.getAttribute('data-qid')) idx = i; });
        if (idx >= 0) {
          currentIndex = idx; showAnswer = false; detailsOpen = false; dupOpen = false;
          renderCard();
          var el = box.querySelector('.qitem.sel');
          if (el && el.scrollIntoView) el.scrollIntoView({ block: 'nearest' });
        }
      });
    });
  }
  function renderCard() {
    var list = filteredQuestions();
    if (currentIndex >= list.length) currentIndex = Math.max(0, list.length - 1);
    renderReviewList(list);
    var card = $('questionCard');
    var q = list.length ? list[currentIndex] : null;
    var dis = q ? '' : ' disabled';
    var body = '';
    if (q) {
      var chips = '';
      if (q.approved) chips += '<span class="chip green">معتمدة ✓</span>';
      else chips += '<span class="chip plain">غير معتمدة</span>';
      if (isReady(q)) chips += '<span class="chip green">جاهز للتصدير</span>';
      else if (isFormReady(q)) chips += '<span class="chip amber">جاهز شكلاً — ناقص مصدر الإجابة</span>';
      else if (hasOpenIssue(q)) chips += '<span class="chip amber">محتاجة مراجعة</span>';
      if (q.approved && hasOpenIssue(q)) chips += '<span class="chip red">معتمدة لكن فيها مشاكل مفتوحة</span>';
      if (q.heldOut) chips += '<span class="chip red">مستبعدة</span>';
      if (q.hardForReview) chips += '<span class="chip amber">⭐ مرور</span>';
      if (q.wordingEdited) chips += '<span class="chip blue">صياغة معدّلة</span>';
      if (q.oldCurriculum) chips += '<span class="chip red">منهج قديم</span>';
      if (q.keepDecision === 'Remove') chips += '<span class="chip red">مستبعد من الوورد</span>';
      var srcAns = (q.sourceAnswer && q.sourceAnswer.trim()) ? esc(q.sourceAnswer) : 'لا توجد إجابة في المصدر';
      var srcStatus = (q.sourceAnswerStatus && q.sourceAnswerStatus.trim()) ? esc(q.sourceAnswerStatus) : 'Missing';
      // dir="ltr": the stem and options are English — inside the Arabic
      // RTL page their punctuation/numbers jump to the wrong end without it.
      // The correct option is revealed only after "إظهار الإجابة"
      // (review-only design from the mockup); the details panel below
      // still shows the source answer when opened.
      var opts = optionsOf(q).map(function (o) {
        var isCorrect = o.letter === q.correctOption;
        var cls = 'opt' + (showAnswer && isCorrect ? ' correct' : '');
        var mark = (showAnswer && isCorrect) ? ' <span class="tag">إجابة صحيحة ✓</span>' : '';
        return '<div class="' + cls + '"><span class="letter opt-letter">' + optLabel(o.letter) + '</span><span>' + esc(o.text) + '</span>' + mark + '</div>';
      }).join('');
      var blockers = approvalBlockers(q);
      var issuesHtml = '';
      if (blockers.length) {
        issuesHtml = '<div class="issues"><h4>مشاكل مفتوحة — الاعتماد مقفول لحد ما تتحل</h4>' +
          blockers.map(function (b) { return '<div class="issue-row"><span>⚠ ' + esc(b) + '</span></div>'; }).join('') +
          '<div class="issue-row"><button type="button" class="btn small" id="fixFromEdit">حلّ من التعديل</button>' +
          (isActiveDup(q) ? ' <button type="button" class="btn small" id="fixFromDup">عرض مجموعة التكرار</button>' : '') + '</div></div>';
      }
      body =
        '<div class="qcard-head">' + chips +
          '<span class="chip blue wrap">' + esc(displayChapter(q)) + (q.subtopic ? ' — ' + esc(q.subtopic) : '') + '</span>' +
          '<span class="chip plain">' + esc(q.source || '—') + '</span>' +
          (isActiveDup(q) ? '<span class="chip blue">مجموعة تكرار: ' + esc(q.duplicateGroup) + ' — ' + esc(dupTypeLabel(q)) + '</span>' : '') +
          '<span class="spacer"></span>' +
          '<span class="mono" id="qidLabel" dir="ltr">' + esc(q.qid) + '</span>' +
          '<button type="button" class="star-btn' + (q.hardForReview ? ' on' : '') + '" id="mururBtn" title="مرور (M)" aria-label="علامة مرور">' + (q.hardForReview ? '★' : '☆') + '</button>' +
        '</div>' +
        '<div class="qcard-head" style="padding-top:0"><span class="chip plain">إجابة المصدر: ' + srcAns + '</span><span class="chip blue">' + srcStatus + '</span>' + statusBadge(q) + '</div>' +
        '<div class="qtext q-stem" dir="ltr">' + esc(q.question) + '</div>' +
        '<div class="opts options" dir="ltr">' + opts + '</div>' +
        '<div class="explain' + (showAnswer && q.answerReason ? ' show' : '') + '">' + (q.answerReason ? esc(q.answerReason) : '') + '</div>' +
        issuesHtml;
    } else {
      body = '<p class="empty">لا توجد أسئلة مطابقة للفلتر الحالي.</p>' +
        '<span class="mono" id="qidLabel" dir="ltr"></span>';
    }
    card.innerHTML = body +
      '<div class="qactions">' +
        '<button type="button" id="approveBtn" class="btn primary approve' + (q && q.approved ? ' approved' : '') + '"' + (dis || (!canDo('approve') ? ' disabled' : '')) + '>' + (q && q.approved ? '✓ معتمدة — اضغط للإلغاء' : '✓ اعتماد') + '</button>' +
        '<button type="button" id="answerBtn" class="btn"' + dis + '>' + (showAnswer ? 'إخفاء الإجابة' : 'إظهار الإجابة') + ' <kbd>S</kbd></button>' +
        '<button type="button" id="editBtn" class="btn"' + (dis || (!canDo('edit') ? ' disabled' : '')) + '>تعديل <kbd>E</kbd></button>' +
        '<button type="button" id="delBtn" class="btn danger"' + (dis || (!canDo('delete') ? ' disabled' : '')) + '>حذف <kbd>Del / T</kbd></button>' +
        '<button type="button" id="detailsBtn" class="btn"' + dis + '>' + (detailsOpen ? 'إخفاء التفاصيل' : 'عرض التفاصيل وسبب الإجابة') + '</button>' +
        '<button type="button" id="dupBtn" class="btn"' + ((!q || !isActiveDup(q)) ? ' hidden' : '') + '>' + (dupOpen ? 'إخفاء مجموعة التكرار' : 'عرض مجموعة التكرار') + '</button>' +
        '<span class="spacer"></span>' +
        '<span class="kbd-hint"><span id="positionLabel">' + (q ? 'سؤال ' + (currentIndex + 1) + ' من ' + list.length : '') + '</span> · <kbd>A</kbd> اعتماد · <kbd>S</kbd> إجابة · <kbd>E</kbd> تعديل · <kbd>Del / T</kbd> حذف</span>' +
        '<button type="button" id="prevBtn" class="btn"' + dis + '>→ السابق</button>' +
        '<button type="button" id="nextBtn" class="btn"' + dis + '>التالي ←</button>' +
      '</div>';
    if (!q) {
      $('detailsPanel').hidden = true;
      $('dupPanel').hidden = true;
      updateFocusProgress();
      renderComments();
      return;
    }
    renderDetails(q);
    renderDup(q);
    updateFocusProgress();
    renderComments();
  }
  /* Per-question summary (decision 11): the reporter's summary for
   * this question, stored on the question's bank record. */
  function perQuestionSummaryHtml(pq) {
    if (!pq || typeof pq !== 'object') return '';
    var lines = [];
    if (pq.status) lines.push('الحالة: ' + (RUN_STATUS_LABEL[pq.status] || pq.status));
    if (pq.classification) lines.push('التصنيف: ' + pq.classification);
    if (pq.source) lines.push('المصدر: ' + pq.source);
    if (pq.verified && typeof pq.verified === 'object') {
      var parts = Object.keys(pq.verified).map(function (k) { return (VERIFIED_LABEL[k] || k) + ' ' + (pq.verified[k] ? '✓' : '✗'); });
      if (parts.length) lines.push('تم التحقق من: ' + parts.join(' · '));
    }
    if (typeof pq.solutionConfirmed === 'boolean') lines.push('الحل مؤكد: ' + (pq.solutionConfirmed ? 'أيوه' : 'لأ — الحل غير مؤكد'));
    if (pq.changes && pq.changes.length) lines.push('التعديلات: ' + pq.changes.map(function (c) { return c.what + (c.why ? ' (' + c.why + ')' : ''); }).join('؛ '));
    if (pq.finalStatus) lines.push('الحالة النهائية: ' + (RUN_STATUS_LABEL[pq.finalStatus] || pq.finalStatus));
    if (!lines.length) return '';
    return '<h3>ملخص الوكلاء للسؤال</h3>' + lines.map(function (l) { return '<p class="muted">' + esc(l) + '</p>'; }).join('');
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
      ['نوع التكرار', q.duplicateGroup ? dupTypeLabel(q) : ''], ['ملاحظة قرار الاحتفاظ', q.decisionNote],
      ['ملاحظة الاختيارات', q.optionsNote], ['المسؤول (Owner)', q.owner],
      ['علامة للمراجعة (Flag)', q.flagForClaude],
      ['سؤال صعب (مرور)', q.hardForReview ? 'نعم' : ''],
      ['تم تعديل الصياغة', q.wordingEdited ? 'نعم' + (q.wordingEditNote ? ' — ' + q.wordingEditNote : '') : ''],
      ['تم إكمال اختيار ناقص', q.optionCompleted ? 'نعم — الاختيار المضاف: ' + (q.completedOption ? optLabel(q.completedOption) : '—') : ''],
      ['منهج قديم (مستبعد)', q.oldCurriculum ? 'نعم' + (q.oldCurriculumReason ? ' — ' + q.oldCurriculumReason : '') : ''],
      ['الطرف (Limb)', q.limb], ['الموديول', q.module]
    ];
    panel.innerHTML = '<dl>' + rows.map(function (r) {
      return '<dt>' + esc(r[0]) + '</dt><dd>' + (r[1] ? esc(r[1]) : '—') + '</dd>';
    }).join('') + '</dl>' + perQuestionSummaryHtml(q.perQuestion) + curriculumExcerptHtml(q);
    var editExcerptBtn = panel.querySelector('[data-curriculum-edit]');
    if (editExcerptBtn) editExcerptBtn.addEventListener('click', function () { startCurriculumExcerptEdit(q); });
    var clearExcerptBtn = panel.querySelector('[data-curriculum-clear]');
    if (clearExcerptBtn) clearExcerptBtn.addEventListener('click', function () {
      // Two-click arm (no native dialog anywhere in app.js): the first
      // click arms the button, the second actually clears.
      if (clearExcerptBtn.getAttribute('data-armed') === '1') { saveCurriculumExcerpt(q.qid, null); return; }
      clearExcerptBtn.setAttribute('data-armed', '1');
      clearExcerptBtn.textContent = 'تأكيد المسح؟';
    });
  }

  function renderDup(q) {
    var panel = $('dupPanel');
    if (!dupOpen || !isActiveDup(q)) { panel.hidden = true; return; }
    panel.hidden = false;
    var members = state.questions.filter(function (x) { return x.duplicateGroup === q.duplicateGroup && isActiveDup(x); });
    panel.innerHTML = '<h3>مجموعة التكرار: ' + esc(q.duplicateGroup) + '</h3>' +
      '<p class="muted">نوع التكرار: ' + esc(dupTypeLabel(q)) + '</p>' +
      '<p class="muted">قرار Remove يستبعد السؤال من ملفات الوورد حتى لو معتمد — وبيظهر في المعاينة كسؤال مستبعد.</p>' +
      '<div class="dup-grid">' + members.map(function (m) {
        var opts = optionsOf(m).map(function (o) {
          return '<div class="wp-opt' + (o.letter === m.correctOption ? ' correct' : '') + '">' +
            optLabel(o.letter) + ' ' + esc(o.text) + (o.letter === m.correctOption ? ' ✓' : '') + '</div>';
        }).join('');
        return '<div class="dup-card"><b>' + esc(m.qid) + '</b> ' + statusBadge(m) +
          '<p dir="ltr">' + esc(m.question) + '</p>' + opts +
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

  /* ---------- duplicates view (piece 2) ---------- */
  function setDupType(gid, key) {
    var g = groupByDup(false).filter(function (x) { return x.gid === gid; })[0];
    if (!g || !DUP_TYPES[key]) return;
    pushUndo();
    g.members.forEach(function (m) { m.duplicateType = DUP_TYPES[key]; });
    saveState(); renderAll();
    toast('اتحدّد نوع تكرار ' + gid + ': ' + DUP_TYPES[key]);
  }
  function confirmDupDecision(gid) {
    var keepQid = pendingDupKeep[gid];
    var g = groupByDup(false).filter(function (x) { return x.gid === gid; })[0];
    if (!keepQid || !g) return;
    pushUndo();
    g.members.forEach(function (m) { m.keepDecision = (m.qid === keepQid ? 'Keep' : 'Remove'); m.dupDecidedBy = reviewer; });
    delete pendingDupKeep[gid];
    saveState(); renderAll();
    var removed = g.members.filter(function (m) { return m.qid !== keepQid; }).map(function (m) { return m.qid; }).join('، ');
    logActivity('حسم مجموعة التكرار ' + gid, keepQid + ' فضل (Keep) و' + removed + ' اتستبعد (Remove)', { type: 'dup', qid: keepQid });
    toast('اتحسمت المجموعة: ' + keepQid + ' فضل، و' + removed + ' اتستبعد واتسجّل في التقرير');
  }
  function dissolveDupGroup(gid) {
    var g = groupByDup(true).filter(function (x) { return x.gid === gid; })[0];
    if (!g) return;
    pushUndo();
    g.members.forEach(function (m) { m.dupDissolved = true; m.keepDecision = 'Undecided'; m.dupDecidedBy = reviewer; });
    delete pendingDupKeep[gid];
    saveState(); renderAll();
    logActivity('فكّ مجموعة التكرار ' + gid + ' — دول مش تكرار', g.members.map(function (m) { return m.qid; }).join(' و') + ' بقوا سؤالين مستقلين، وكل واحد هيتراجع ويتعتمد لوحده', { type: 'notdup', qid: g.members[0] ? g.members[0].qid : '' });
    toast('اتفكّت مجموعة ' + gid + ' — ' + g.members.map(function (m) { return m.qid; }).join(' و') + ' بقوا سؤالين مستقلين');
  }
  function renderDupView() {
    var box = $('dupList');
    if (!box) return;
    // Drop pending selections whose group no longer needs a decision
    // (remote sync may have changed the bank mid-selection).
    var groups = groupByDup(false).filter(dupGroupNeedsDecision);
    var gids = {};
    groups.forEach(function (g) { gids[g.gid] = true; });
    Object.keys(pendingDupKeep).forEach(function (gid) { if (!gids[gid]) delete pendingDupKeep[gid]; });
    if (!groups.length) {
      box.innerHTML = '<p class="empty">مفيش مجموعات تكرار مستنية قرار — كل المجموعات اتحسمت أو اتفكّت (مش تكرار).</p>';
      return;
    }
    groups.sort(function (a, b) { return a.gid < b.gid ? -1 : a.gid > b.gid ? 1 : 0; });
    box.innerHTML = groups.map(function (g) {
      var typeKey = dupTypeKey(g.members[0].duplicateType);
      var keepQid = pendingDupKeep[g.gid] || null;
      var note = g.members[0].variantNote || '';
      var cards = g.members.map(function (m) {
        var opts = optionsOf(m).map(function (o) {
          return '<div class="wp-opt' + (o.letter === m.correctOption ? ' correct' : '') + '">' +
            optLabel(o.letter) + ' ' + esc(o.text) + (o.letter === m.correctOption ? ' ✓' : '') + '</div>';
        }).join('');
        var isKept = keepQid === m.qid;
        return '<div class="dup-card' + (keepQid && !isKept ? ' removed' : '') + '">' +
          '<button type="button" class="qid-jump" data-jump-qid="' + esc(m.qid) + '" dir="ltr">' + esc(m.qid) + '</button> ' + statusBadge(m) +
          '<p dir="ltr" class="q">' + esc(m.question) + '</p>' + opts +
          '<p class="muted">المصدر: ' + esc(m.source || '—') + '</p>' +
          '<p>قرار الاحتفاظ: <b>' + esc(m.keepDecision || 'Undecided') + '</b></p>' +
          '<button type="button" class="btn small' + (isKept ? ' primary' : '') + '" data-keep="' + esc(m.qid) + '" data-gid="' + esc(g.gid) + '">احتفاظ (Keep)</button> ' +
          '<button type="button" class="btn small" data-remove="' + esc(m.qid) + '" data-gid="' + esc(g.gid) + '">استبعاد (Remove)</button></div>';
      }).join('');
      var removedQids = g.members.filter(function (m) { return m.qid !== keepQid; }).map(function (m) { return m.qid; }).join('، ');
      var summary = keepQid
        ? '<span class="chip green dup-summary">القرار: ' + esc(keepQid) + ' يفضل، و' + esc(removedQids) + ' يُستبعد</span>'
        : '<span class="chip amber dup-summary">لسه مخترتش — القرار مطلوب قبل التصدير الكامل</span>';
      return '<div class="dup-group" id="dup-group-' + esc(g.gid) + '">' +
        '<h4>مجموعة التكرار: <span class="mono" dir="ltr">' + esc(g.gid) + '</span></h4>' +
        (note ? '<p class="dup-note">' + esc(note) + '</p>' : '') +
        '<div class="dup-type-box"><div class="muted" style="margin-bottom:6px">إيه اللي متكرر بالظبط؟ — اختار نوع التكرار:</div>' +
          Object.keys(DUP_TYPES).map(function (k) {
            return '<button type="button" class="btn small' + (k === typeKey ? ' primary' : '') + '" data-dtype="' + k + '" data-gid="' + esc(g.gid) + '">' + DUP_TYPES[k] + '</button>';
          }).join(' ') +
        '</div>' +
        '<div class="dup-grid">' + cards + '</div>' +
        '<div class="dup-actions">' + summary +
          '<button type="button" class="btn primary" data-confirm-gid="' + esc(g.gid) + '"' + (keepQid ? '' : ' disabled') + '>تأكيد القرار</button> ' +
          '<button type="button" class="btn" data-notdup-gid="' + esc(g.gid) + '" title="السؤالان دول مش تكرار — بيسألوا عن معلومتين مختلفتين، فكّ المجموعة وخلي كل سؤال مستقل">دول مش تكرار</button>' +
        '</div></div>';
    }).join('');
    box.querySelectorAll('[data-dtype]').forEach(function (b) {
      b.addEventListener('click', function () { setDupType(b.getAttribute('data-gid'), b.getAttribute('data-dtype')); });
    });
    box.querySelectorAll('[data-keep]').forEach(function (b) {
      b.addEventListener('click', function () { pendingDupKeep[b.getAttribute('data-gid')] = b.getAttribute('data-keep'); renderDupView(); });
    });
    box.querySelectorAll('[data-remove]').forEach(function (b) {
      b.addEventListener('click', function () {
        // Remove on one member = keep the other one(s): in a 2-member
        // group that fully determines the pending decision.
        var gid = b.getAttribute('data-gid');
        var g = groupByDup(false).filter(function (x) { return x.gid === gid; })[0];
        if (!g) return;
        var others = g.members.filter(function (m) { return m.qid !== b.getAttribute('data-remove'); });
        if (others.length === 1) pendingDupKeep[gid] = others[0].qid;
        renderDupView();
      });
    });
    box.querySelectorAll('[data-confirm-gid]').forEach(function (b) {
      b.addEventListener('click', function () { confirmDupDecision(b.getAttribute('data-confirm-gid')); });
    });
    box.querySelectorAll('[data-notdup-gid]').forEach(function (b) {
      b.addEventListener('click', function () { dissolveDupGroup(b.getAttribute('data-notdup-gid')); });
    });
    box.querySelectorAll('[data-jump-qid]').forEach(function (b) {
      b.addEventListener('click', function () {
        var qid = b.getAttribute('data-jump-qid');
        currentFilter = 'all'; currentChapter = 'all'; currentFile = null; currentSource = 'all'; hardOnly = false; searchTerm = qid;
        showAnswer = false; detailsOpen = false; dupOpen = false;
        var list = filteredQuestions();
        var idx = -1;
        list.forEach(function (q, i) { if (q.qid === qid) idx = i; });
        currentIndex = idx >= 0 ? idx : 0;
        showView('review');
        renderAll();
      });
    });
    if (dupHighlightGid) {
      var el = document.getElementById('dup-group-' + dupHighlightGid);
      if (el) {
        el.style.outline = '2px solid var(--accent)';
        try { el.scrollIntoView(); } catch (e) { /* jsdom: no-op */ }
      }
      dupHighlightGid = null;
    }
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
    if (toggle) toggle.textContent = 'عرض سلة المحذوفات (' + trash.length + ' ' + (trash.some(function (e) { return e.kind === 'question'; }) ? 'عنصر' : 'ملف') + ')';
    list.innerHTML = trash.map(function (entry, idx) {
      if (entry.kind === 'question') {
        var qq = entry.question || {};
        var qwhen = entry.deletedAt ? new Date(entry.deletedAt).toLocaleString('ar-EG') : '';
        return '<div class="file-row trash-row">' +
          '<div class="file-row-top">' +
          '<span class="file-name">' + esc(entry.qid || qq.qid || 'سؤال') + '</span>' +
          '<button type="button" data-restore-q="' + idx + '">↩ استرجاع</button>' +
          '</div>' +
          '<p class="file-source">' + esc(qq.question || '') + '</p>' +
          '<p class="file-source">سبب الحذف: ' + esc(entry.reason || '—') + ' • حُذف في: ' + esc(qwhen) + '</p>' +
        '</div>';
      }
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
    list.querySelectorAll('[data-restore-q]').forEach(function (b) {
      b.addEventListener('click', function () { restoreQuestion(Number(b.getAttribute('data-restore-q'))); });
    });
  }

  function renderFileBanner() {
    var banner = $('fileBanner');
    if (!currentFile) { banner.hidden = true; return; }
    banner.hidden = false;
    $('fileBannerText').textContent = 'تعرض أسئلة الملف: ' + currentFile;
  }

  /* Edit-tracking report for Dr Omar's final report: counts + lists of
   * wording-edited, option-completed and old-curriculum-excluded questions,
   * each with its recorded reason. editReportSections() is the single
   * source of truth — the panel and the download below both render from
   * it, so the downloaded file always contains exactly what the panel
   * shows. Renders only while the panel is open. */
  function editReportSections() {
    function items(arr, noteFn) {
      return arr.map(function (q) { return { qid: q.qid, note: noteFn(q) || 'بدون سبب مسجل', by: q.lastEditedBy || '' }; });
    }
    return [
      { title: 'صياغة معدّلة', items: items(state.questions.filter(function (q) { return q.wordingEdited; }), function (q) { return q.wordingEditNote; }) },
      { title: 'اختيار مكمَّل', items: items(state.questions.filter(function (q) { return q.optionCompleted; }), function (q) { return 'الاختيار المضاف: ' + (q.completedOption ? optLabel(q.completedOption) : '—'); }) },
      { title: 'مستبعدة (منهج قديم)', items: items(state.questions.filter(function (q) { return q.oldCurriculum; }), function (q) { return q.oldCurriculumReason; }) },
      { title: 'قرارات مجموعات التكرار', items: dupDecisionRows().map(function (r) { return { qid: r.gid, note: r.decision + ' — نوع التكرار: ' + r.type, by: r.by || '' }; }), rows: dupDecisionRows() }
    ];
  }
  function renderEditReport() {
    var box = $('editReport');
    if (!box || box.hidden) return;
    function list(items) {
      if (!items.length) return '<p class="muted">لا يوجد.</p>';
      return '<ul>' + items.map(function (it) {
        return '<li><b>' + esc(it.qid) + '</b> — ' + esc(it.note) + (it.by ? ' — بواسطة ' + esc(it.by) : '') + '</li>';
      }).join('') + '</ul>';
    }
    box.innerHTML =
      '<h3>تقرير التعديلات (لتقرير د. عمر النهائي)</h3>' +
      editReportSections().map(function (s) {
        if (s.rows) {
          var body = !s.rows.length
            ? '<p class="muted">مفيش قرارات تكرار لسه — أي مجموعة هتتحسم (Keep/Remove) أو تتفكّ («دول مش تكرار») هتظهر هنا بنوع تكرارها.</p>'
            : '<table><thead><tr><th>المجموعة</th><th>الأسئلة</th><th>القرار</th><th>نوع التكرار</th><th>بواسطة</th></tr></thead><tbody>' +
              s.rows.map(function (r) {
                return '<tr><td class="mono" dir="ltr">' + esc(r.gid) + '</td><td class="mono" dir="ltr">' + esc(r.questions.join('، ')) + '</td><td>' + esc(r.decision) + '</td><td>' + esc(r.type) + '</td><td>' + esc(r.by || '—') + '</td></tr>';
              }).join('') + '</tbody></table>';
          return '<p><b>' + esc(s.title) + ':</b> ' + s.items.length + '</p>' + body;
        }
        return '<p><b>' + esc(s.title) + ':</b> ' + s.items.length + '</p>' + list(s.items);
      }).join('');
  }

  /* Downloadable edit-tracking report, generated from live state at click
   * time. Real .docx via the docx CDN library — same pattern as the Word
   * files — with a Word-compatible .doc (HTML) fallback when the library
   * is unavailable. */
  function editReportDateText() {
    return new Date().toISOString().slice(0, 10);
  }
  function downloadEditReportDoc(sections, dateText) {
    var html = '<html xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:w="urn:schemas-microsoft-com:office:word"><head><meta charset="UTF-8"><title>MSK_Edit_Report</title></head><body dir="rtl">';
    html += '<h1>تقرير التعديلات — بنك أسئلة MSK</h1><p>التاريخ: ' + esc(dateText) + '</p>';
    sections.forEach(function (s) {
      html += '<h2>' + esc(s.title) + ': ' + s.items.length + '</h2>';
      if (s.rows) {
        if (!s.rows.length) html += '<p>لا يوجد.</p>';
        else html += '<ul>' + s.rows.map(function (r) { return '<li><b>' + esc(r.gid) + '</b> — الأسئلة: ' + esc(r.questions.join(', ')) + ' — القرار: ' + esc(r.decision) + ' — نوع التكرار: ' + esc(r.type) + (r.by ? ' — بواسطة ' + esc(r.by) : '') + '</li>'; }).join('') + '</ul>';
      } else if (!s.items.length) html += '<p>لا يوجد.</p>';
      else html += '<ul>' + s.items.map(function (it) { return '<li><b>' + esc(it.qid) + '</b> — ' + esc(it.note) + (it.by ? ' — بواسطة ' + esc(it.by) : '') + '</li>'; }).join('') + '</ul>';
    });
    html += '</body></html>';
    downloadBlob(new Blob(['\ufeff' + html], { type: 'application/msword' }), 'MSK_Edit_Report.doc');
  }
  function downloadEditReport() {
    var lib = window.docx;
    var sections = editReportSections();
    var dateText = editReportDateText();
    if (!lib) { downloadEditReportDoc(sections, dateText); logActivity('حمّل تقرير التعديلات (Word)', 'التقرير الجاهز لدكتور عمر'); return 'doc'; }
    try {
      var children = [];
      children.push(new lib.Paragraph({ text: 'تقرير التعديلات — بنك أسئلة MSK', heading: lib.HeadingLevel.HEADING_1 }));
      children.push(new lib.Paragraph({ text: 'التاريخ: ' + dateText }));
      sections.forEach(function (s) {
        children.push(new lib.Paragraph({ text: s.title + ': ' + s.items.length, heading: lib.HeadingLevel.HEADING_2 }));
        if (s.rows) {
          if (!s.rows.length) children.push(new lib.Paragraph({ text: 'لا يوجد.' }));
          s.rows.forEach(function (r) {
            children.push(new lib.Paragraph({ text: r.gid + ' — الأسئلة: ' + r.questions.join(', ') + ' — القرار: ' + r.decision + ' — نوع التكرار: ' + r.type + (r.by ? ' — بواسطة ' + r.by : '') }));
          });
        } else {
          if (!s.items.length) children.push(new lib.Paragraph({ text: 'لا يوجد.' }));
          s.items.forEach(function (it) {
            children.push(new lib.Paragraph({ text: it.qid + ' — ' + it.note + (it.by ? ' — بواسطة ' + it.by : '') }));
          });
        }
      });
      var doc = new lib.Document({ sections: [{ children: children }] });
      lib.Packer.toBlob(doc).then(function (blob) { downloadBlob(blob, 'MSK_Edit_Report.docx'); });
      logActivity('حمّل تقرير التعديلات (Word)', 'التقرير الجاهز لدكتور عمر');
      return 'docx';
    } catch (e) {
      downloadEditReportDoc(sections, dateText);
      logActivity('حمّل تقرير التعديلات (Word)', 'التقرير الجاهز لدكتور عمر');
      return 'doc';
    }
  }
  $('downloadEditReportBtn').addEventListener('click', downloadEditReport);

  function renderAll() {
    renderCounts(); renderChapterCounts(); renderEditReport(); renderFilterOptions(); renderCard(); renderFiles(); renderTrash(); renderAutoSnaps(); renderFileBanner(); renderDashboard(); renderDupView(); syncFilterControls();
    applyAgentGating();
  }

  /* ---------- confirm modal ---------- */
  var confirmResolve = null;
  var confirmWord = null; // typed-confirmation word for destructive actions (null = plain confirm)
  function refreshConfirmYes() {
    $('confirmYesBtn').disabled = !!(confirmWord && $('confirmWordInput').value.trim() !== confirmWord);
  }
  function closeConfirm(val) {
    $('confirmModal').hidden = true;
    // Leave the modal pristine for the next confirm (plain or typed).
    confirmWord = null;
    var inp = $('confirmWordInput');
    if (inp) { inp.value = ''; inp.hidden = true; }
    var hint = $('confirmWordHint');
    if (hint) hint.hidden = true;
    $('confirmYesBtn').disabled = false;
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
  $('confirmWordInput').addEventListener('input', refreshConfirmYes);
  /* Destructive actions (reset to seed, backup import) need a TYPED
   * confirmation, not just one click: the user must type a short word
   * (shown in the dialog) before the confirm button enables. This is
   * the only thing standing between a stray click and wiping the shared
   * bank for everyone. askConfirm() itself is unchanged — ordinary
   * confirms (delete file, undo, restore) keep working as before. */
  function askDestructiveConfirm(title, text, yesLabel, word) {
    if (confirmResolve) closeConfirm(false);
    confirmWord = word;
    $('confirmTitle').textContent = (title && title.trim()) ? title : 'تأكيد';
    $('confirmText').textContent = (text && text.trim()) ? text : 'متأكد؟';
    var input = $('confirmWordInput');
    var hint = $('confirmWordHint');
    input.value = '';
    input.hidden = false;
    hint.hidden = false;
    hint.textContent = 'للتأكيد، اكتب كلمة: ' + word;
    $('confirmYesBtn').textContent = yesLabel || 'أيوه، نفّذ';
    refreshConfirmYes();
    $('confirmModal').hidden = false;
    try { input.focus(); } catch (e) { /* ignore */ }
    return new Promise(function (resolve) { confirmResolve = resolve; });
  }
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
    logActivity('استرجع ملف ' + entry.sourceFile + ' من سلة المهملات', qCount(entry.questions.length) + ' — بأسئلتها واعتمادها', { type: 'restore', qid: '' });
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
  /* Question-card actions are delegated: the buttons are re-created on
   * every renderCard, so static listeners would die on the first render. */
  $('questionCard').addEventListener('click', function (e) {
    var b = e.target && e.target.closest ? e.target.closest('button') : null;
    if (!b || b.disabled) return;
    switch (b.id) {
      case 'approveBtn': approveCurrent(); break;
      case 'answerBtn': showAnswer = !showAnswer; renderCard(); break;
      case 'mururBtn': toggleMururCurrent(); break;
      case 'delBtn': openDeleteCurrent(); break;
      case 'editBtn': openEdit(); break;
      case 'detailsBtn': toggleDetails(); break;
      case 'dupBtn': toggleDup(); break;
      case 'prevBtn': goTo(currentIndex - 1); break;
      case 'nextBtn': goTo(currentIndex + 1); break;
      case 'fixFromEdit': openEdit(); break;
      case 'fixFromDup': { var cq = filteredQuestions()[currentIndex]; if (cq && isActiveDup(cq)) { dupHighlightGid = cq.duplicateGroup; showView('duplicates'); renderAll(); } break; }
    }
  });
  /* Agents view: one delegated listener for every control — token,
   * agent run/stop, guard controls, spend cap, pipeline, log filters,
   * CSV export — plus card-click log filtering. */
  var av = $('view-agents');
  if (av) av.addEventListener('click', function (e) {
    var t = e.target && e.target.closest ? e.target : null;
    if (!t) return;
    function closest(sel) { return t.closest ? t.closest(sel) : null; }
    var ts = closest('[data-worker-token-save]');
    if (ts && !ts.disabled) { var inp = $('workerTokenInput'); var v = inp ? inp.value.trim() : ''; setWorkerToken(v); guardStatus = null; guardError = ''; guardStatusFetched = false; toast(v ? 'اتحفظ رمز تشغيل الوكلاء على الجهاز ده.' : 'اتمسح رمز تشغيل الوكلاء.'); renderAgents(); return; }
    var tc = closest('[data-worker-token-clear]');
    if (tc && !tc.disabled) { var inp2 = $('workerTokenInput'); if (inp2) inp2.value = ''; setWorkerToken(''); guardStatus = null; guardError = ''; guardStatusFetched = false; toast('اتمسح رمز تشغيل الوكلاء.'); renderAgents(); return; }
    var b = closest('[data-agent-toggle]');
    if (b && !b.disabled) { var tid = b.getAttribute('data-agent-toggle'); setAgentEnabled(tid, !isAgentEnabled(tid)); return; }
    var r = closest('[data-agent-run]');
    if (r && !r.disabled) { runAgentOnCurrent(r.getAttribute('data-agent-run')); return; }
    var dt = closest('[data-agent-details]');
    if (dt && !dt.disabled) {
      var did = dt.getAttribute('data-agent-details');
      expandedAgentDetails[did] = !expandedAgentDetails[did];
      renderAgentsCards(canDo('agents'));
      // The card was re-rendered: put focus back on its toggle so
      // keyboard users stay where they were.
      var nb = document.querySelector('[data-agent-details="' + did + '"]');
      if (nb) nb.focus();
      return;
    }
    var gv = closest('[data-guard-toggle]');
    if (gv && !gv.disabled) { var gpid = gv.getAttribute('data-guard-toggle'); setGuardStopped(gpid, !isGuardStopped(gpid)); return; }
    var gc = closest('[data-guard-cap-save]');
    if (gc && !gc.disabled) { var gcpid = gc.getAttribute('data-guard-cap-save'); var gci = $('guardCapInput-' + gcpid); setGuardCap(gcpid, gci ? gci.value : ''); return; }
    var gr = closest('[data-guard-refresh]');
    if (gr && !gr.disabled) { guardStatusFetched = false; guardStatus = null; guardError = ''; fetchGuardStatus(); return; }
    var sc = closest('[data-spend-cap-save]');
    if (sc && !sc.disabled) { var ci = $('spendCapInput'); setSpendCap(ci ? ci.value : ''); return; }
    var pr = closest('[data-pipeline-run]');
    if (pr && !pr.disabled) { runPipelineOnCurrent(); return; }
    var bs = closest('#batchStartBtn');
    if (bs && !bs.disabled) { batchCreate(); return; }
    var bp = closest('#batchPauseBtn');
    if (bp && !bp.disabled) { batchControl('/batch/pause', 'اتوقفت الدفعة مؤقتًا.'); return; }
    var br = closest('#batchResumeBtn');
    if (br && !br.disabled) { batchControl('/batch/resume', 'استؤنفت الدفعة.'); return; }
    var bt = closest('#batchStopBtn');
    if (bt && !bt.disabled) { batchControl('/batch/stop', 'اتوقفت الدفعة نهائيًا.'); return; }
    var by = closest('#batchSyncBtn');
    if (by && !by.disabled) { batchSync(); return; }
    var bf = closest('#batchRefreshBtn');
    if (bf && !bf.disabled) { batchRefresh(); return; }
    var lf = closest('[data-log-filter]');
    if (lf) { logStatusFilter = lf.getAttribute('data-log-filter'); applyLogFilters(); return; }
    var csv = closest('[data-log-csv]');
    if (csv) { exportLogCsv(); return; }
    var card = closest('.agent[data-agent]');
    if (card) {
      var aid = card.getAttribute('data-agent');
      selectedLogAgent = selectedLogAgent === aid ? null : aid;
      applyLogFilters();
      try { var lr = $('agentRunsLog'); if (lr && selectedLogAgent) lr.scrollIntoView({ behavior: 'smooth', block: 'nearest' }); } catch (err) {}
    }
  });
  var ls2 = $('logSearch');
  if (ls2) ls2.addEventListener('input', function () { logSearchTerm = ls2.value; applyLogFilters(); });
  var bsc = $('batchScopeSelect');
  if (bsc) bsc.addEventListener('change', function () { renderAgentsBatch(); });
  var bci = $('batchCountInput');
  if (bci) bci.addEventListener('input', function () { renderAgentsBatch(); });
  var al2 = $('agentsList');
  if (al2) al2.addEventListener('keydown', function (e) {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    // The "تفاصيل" toggle is a real button: let Enter/Space activate it
    // natively instead of filtering the log like a card press does.
    if (e.target && e.target.closest && e.target.closest('[data-agent-details]')) return;
    var card = e.target && e.target.closest ? e.target.closest('.agent[data-agent]') : null;
    if (!card) return;
    e.preventDefault();
    var aid = card.getAttribute('data-agent');
    selectedLogAgent = selectedLogAgent === aid ? null : aid;
    applyLogFilters();
  });
  var wcb = $('workerCheckBtn');
  if (wcb) wcb.addEventListener('click', function () { workerStatusChecked = true; checkWorkerStatus(); });
  var rps = $('runProviderSelect');
  if (rps) rps.addEventListener('change', function () { setRunProvider(rps.value); });
  var rcx = $('runCrosscheck');
  if (rcx) rcx.addEventListener('change', function () { setCrosscheckOn(rcx.checked); });
  var asib = $('adminSignInBtn');
  if (asib) asib.addEventListener('click', function () {
    var s = window.MSK_SYNC;
    var em = $('adminEmailInput'); var pw = $('adminPassInput');
    var email = em ? em.value.trim() : ''; var pass = pw ? pw.value : '';
    if (!s || typeof s.signInAdmin !== 'function') { setAdminAuthStatus('المزامنة مش متاحة دلوقتي — تسجيل دخول الأدمن محتاج اتصال.'); return; }
    if (!email || !pass) { setAdminAuthStatus('اكتب إيميل الأدمن وكلمة السر الأول.'); return; }
    clearAdminAuthError();
    setAdminAuthStatus('جارٍ تسجيل دخول الأدمن…');
    asib.disabled = true;
    s.signInAdmin(email, pass).then(function () {
      asib.disabled = false;
      if (pw) pw.value = '';
      clearAdminAuthError();
      toast('تم تسجيل دخول الأدمن — سجل التشغيل المشترك هيتزامن.');
      renderAgents();
    }).catch(function (err) {
      asib.disabled = false;
      if (pw) pw.value = '';
      setAdminAuthError(adminAuthErrorText(err));
      renderAgents();
    });
  });
  var asob = $('adminSignOutBtn');
  if (asob) asob.addEventListener('click', function () {
    var s = window.MSK_SYNC;
    if (!s || typeof s.signOutAdmin !== 'function') return;
    s.signOutAdmin().then(function () { clearAdminAuthError(); toast('تم تسجيل خروج الأدمن — رجعت للدخول المجهول.'); renderAgents(); }).catch(function () { renderAgents(); });
  });
  $('firstUnapprovedBtn').addEventListener('click', function () {
    // Go to the first unapproved question in the whole bank (not just
    // the current filter): clear the filters so the question is visible.
    var idx = -1;
    state.questions.forEach(function (q, i) { if (idx === -1 && !q.approved) idx = i; });
    if (idx === -1) { toast('كل الأسئلة معتمدة ✓'); return; }
    currentFilter = 'all'; currentChapter = 'all'; currentFile = null; currentSource = 'all'; hardOnly = false; searchTerm = '';
    showAnswer = false;
    $('filterSelect').value = 'all';
    $('chapterFilter').value = 'all';
    $('fileFilter').value = 'all';
    $('searchInput').value = '';
    detailsOpen = false; dupOpen = false;
    var targetQid = state.questions[idx] ? state.questions[idx].qid : null;
    var fl = filteredQuestions();
    var fidx = -1;
    fl.forEach(function (q, i) { if (q.qid === targetQid) fidx = i; });
    currentIndex = fidx >= 0 ? fidx : idx;
    renderAll();
  });
  $('focusToggleBtn').addEventListener('click', function () {
    // Flip the remembered preference (default is the small-screen default).
    focusPref = !focusModeOn();
    try { localStorage.setItem(FOCUS_KEY, focusPref ? '1' : '0'); } catch (e) {}
    applyFocusMode();
  });
  $('focusFilterBtn').addEventListener('click', function () {
    var open = document.body.classList.toggle('focus-filters-open');
    this.textContent = open ? '✕ إغلاق الفلاتر' : '🔍 الفلاتر';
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
      // Name gate: Escape must NOT dismiss it while nobody is logged in
      // (it is the entry point, not a dialog); the forgot overlay goes
      // back to the login dialog.
      if (!$('nameOverlay').hidden) {
        e.preventDefault();
        if (!reviewer) return;
        $('nameOverlay').hidden = true; return;
      }
      if (!$('forgotOverlay').hidden) { e.preventDefault(); closeForgotToLogin(); return; }
      // Agents view: Esc clears the run-log filters (search / agent /
      // status) instead of doing nothing when no modal is open.
      if (currentView === 'agents' && (logSearchTerm || selectedLogAgent || logStatusFilter !== 'all')) {
        e.preventDefault();
        if (typing && e.target && e.target.blur) e.target.blur();
        clearLogFilters(); return;
      }
    }
    // Name gate: nothing (not even Ctrl+Z) works before login — except
    // in tests, where window.MSK_SKIP_LOGIN_GATE bypasses the gate.
    if (!reviewer && !window.MSK_SKIP_LOGIN_GATE) return;
    if ((e.ctrlKey || e.metaKey) && (e.key === 'z' || e.key === 'Z')) {
      // Never undo while a confirm dialog is awaiting an answer.
      if (!$('confirmModal').hidden) return;
      if (!typing) { e.preventDefault(); doUndo(); }
      return;
    }
    if (typing) return;
    if (!$('editModal').hidden || !$('wordModal').hidden || !$('confirmModal').hidden || !$('delOverlay').hidden || !$('nameOverlay').hidden || !$('forgotOverlay').hidden) return;
    // e.code is the physical key position — layout-independent, so the
    // shortcuts keep working even when the keyboard is set to Arabic
    // (where e.key for the A key is "ش", not "a").
    var act = (e.key || '').toLowerCase();
    if (e.code && e.code.indexOf('Key') === 0) act = e.code.slice(3).toLowerCase();
    // '/' focuses the run-log search on the agents view (not while typing).
    if (e.key === '/' && currentView === 'agents') { e.preventDefault(); var ls = $('logSearch'); if (ls) ls.focus(); return; }
    if (act === 'w') { e.preventDefault(); openWordPreview(); return; }       // Word export
    if (currentView !== 'review') return;
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') e.preventDefault();
    var list = filteredQuestions();
    if (!list.length) return;
    function clickBtn(id) { var b = document.getElementById(id); if (b && !b.disabled) { e.preventDefault(); b.click(); } }
    if (e.key === 'ArrowLeft' || act === 'n') { goTo(currentIndex + 1); }      // RTL: left = next
    else if (e.key === 'ArrowRight' || act === 'p') { goTo(currentIndex - 1); } // RTL: right = previous
    else if (act === 'a') { clickBtn('approveBtn'); }
    else if (act === 's') { clickBtn('answerBtn'); }
    else if (act === 'e') { clickBtn('editBtn'); }
    else if (e.key === 'Delete' || act === 't') { clickBtn('delBtn'); }   // delete (Del or T)
    else if (act === 'm') { clickBtn('mururBtn'); }
  });

  /* ---------- filters / search ---------- */
  $('filterSelect').addEventListener('change', function () { currentFilter = this.value; currentIndex = 0; renderAll(); });
  $('sourceFilter').addEventListener('change', function () { currentSource = this.value; currentIndex = 0; renderAll(); });
  $('chapterFilter').addEventListener('change', function () { currentChapter = this.value; currentIndex = 0; renderAll(); });
  $('fileFilter').addEventListener('change', function () {
    currentFile = this.value === 'all' ? null : this.value;
    currentIndex = 0; renderAll();
  });
  $('searchInput').addEventListener('input', function () { searchTerm = this.value; currentIndex = 0; renderCard(); });
  $('clearFileFilterBtn').addEventListener('click', function () { currentFile = null; currentIndex = 0; renderAll(); });

  $('editReportBtn').addEventListener('click', function () {
    var box = $('editReport');
    box.hidden = !box.hidden;
    this.textContent = box.hidden ? 'عرض تقرير التعديلات' : 'إخفاء تقرير التعديلات';
    renderEditReport();
  });

  /* ---------- new-UI navigation / filters (piece 1) ---------- */
  document.querySelectorAll('[data-view]').forEach(function (b) {
    b.addEventListener('click', function () {
      var v = b.getAttribute('data-view');
      if (v === 'more') { $('moreSheet').hidden = false; return; }
      showView(v);
    });
  });
  document.querySelectorAll('[data-goto]').forEach(function (b) {
    b.addEventListener('click', function () { showView(b.getAttribute('data-goto')); });
  });
  $('closeMore').addEventListener('click', function () { $('moreSheet').hidden = true; });
  $('moreSheet').addEventListener('click', function (e) { if (e.target === this) this.hidden = true; });
  $('statusSeg').querySelectorAll('button').forEach(function (b) {
    b.addEventListener('click', function () {
      var s = b.getAttribute('data-s');
      currentFilter = s === 'all' ? 'all' : s === 'ready' ? 'ready' : s === 'review' ? 'needsReview' : s === 'pending' ? 'pending' : 'all';
      currentIndex = 0; renderAll();
    });
  });
  $('hardToggle').addEventListener('click', function () { hardOnly = !hardOnly; currentIndex = 0; renderAll(); });
  $('moduleFilter').addEventListener('change', function () { setModule(this.value); });
  var ml = $('modulesList');
  if (ml) ml.addEventListener('click', function (e) {
    var b = e.target && e.target.closest ? e.target.closest('[data-module-switch]') : null;
    if (b) setModule(b.getAttribute('data-module-switch'));
  });
  $('smartQueueBtn').addEventListener('click', function () {
    smartQueue = !smartQueue;
    try { localStorage.setItem(SMART_QUEUE_KEY, smartQueue ? '1' : '0'); } catch (e) {}
    currentIndex = 0; renderAll();
    toast(smartQueue ? 'الطابور الذكي شغال — المشاكل المفتوحة الأول' : 'الطابور الذكي اتقفل — الترتيب العادي رجع');
  });
  $('commentAddBtn').addEventListener('click', function () {
    var inp = $('commentInput');
    var list = filteredQuestions();
    var q = list.length ? list[currentIndex] : null;
    if (!q || !inp || !inp.value.trim()) return;
    addComment(q.qid, inp.value.trim());
    inp.value = '';
  });
  $('commentResolveBtn').addEventListener('click', function () {
    var list = filteredQuestions();
    var q = list.length ? list[currentIndex] : null;
    if (!q) return;
    var di = $('commentDecisionInput');
    closeThread(q.qid, di ? di.value.trim() : '');
    if (di) di.value = '';
  });
  $('commentReopenBtn').addEventListener('click', function () {
    var list = filteredQuestions();
    var q = list.length ? list[currentIndex] : null;
    if (q) reopenThread(q.qid);
  });
  $('exportTopBtn').addEventListener('click', openWordPreview);
  $('delReason').addEventListener('input', function () { $('confirmDel').disabled = this.value.trim() === ''; });
  $('cancelDel').addEventListener('click', function () { $('delOverlay').hidden = true; delTarget = null; });
  $('confirmDel').addEventListener('click', confirmDeleteCurrent);
  $('delOverlay').addEventListener('click', function (e) { if (e.target === this) { this.hidden = true; delTarget = null; } });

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
    if (!canDo('edit')) { toast('دورك الحالي (' + ROLES[currentRole()].label + ') مش بيسمح بالتعديل.'); return; }
    var list = filteredQuestions();
    if (!list.length) return;
    var q = list[currentIndex];
    editingQid = q.qid;
    $('editQid').textContent = q.qid;
    $('editStem').value = q.question || '';
    var grid = $('editOptions');
    grid.innerHTML = ['A','B','C','D','E','F'].map(function (L) {
      return '<label>الاختيار ' + optLabel(L) + ':<input type="text" data-opt="' + L + '" value="' + esc(q['option' + L] || '') + '"></label>';
    }).join('');
    $('editError').hidden = true;
    var chSel = $('editChapter');
    chSel.innerHTML = CHAPTERS.map(function (c) {
      return '<option value="' + esc(c) + '">' + esc(c) + '</option>';
    }).join('') + '<option value="">غير مصنف</option>';
    chSel.value = displayChapter(q) === 'غير مصنف' ? '' : displayChapter(q);
    $('editSubtopic').value = q.subtopic || '';
    $('editCorrect').value = q.correctOption || 'A';
    var saSel = $('editSourceAnswer');
    saSel.innerHTML = '<option value="">(فارغة — لا توجد إجابة في المصدر)</option>' +
      ['A','B','C','D','E','F'].map(function (L) { return '<option value="' + L + '">' + optLabel(L) + '</option>'; }).join('');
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
    $('editHard').checked = !!q.hardForReview;
    $('editWordingEdited').checked = !!q.wordingEdited;
    $('editWordingNote').value = q.wordingEditNote || '';
    $('editOptionCompleted').checked = !!q.optionCompleted;
    $('editCompletedOption').value = q.completedOption || '';
    $('editOldCurriculum').checked = !!q.oldCurriculum;
    $('editOldCurrReason').value = q.oldCurriculumReason || '';
    $('editModal').hidden = false;
  }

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
    var oldReviewStatus = q.reviewStatus;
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
    q.hardForReview = $('editHard').checked;
    q.wordingEdited = $('editWordingEdited').checked;
    q.wordingEditNote = $('editWordingNote').value.trim();
    q.optionCompleted = $('editOptionCompleted').checked;
    q.completedOption = $('editCompletedOption').value;
    q.oldCurriculum = $('editOldCurriculum').checked;
    q.oldCurriculumReason = $('editOldCurrReason').value.trim();
    q.lastEditedBy = reviewer;
    saveState();
    $('editModal').hidden = true;
    renderAll();
    var trackBits = [];
    if (q.wordingEdited) trackBits.push('تعديل صياغة' + (q.wordingEditNote ? ': ' + q.wordingEditNote : ''));
    if (q.optionCompleted) trackBits.push('تكملة اختيار ناقص' + (q.completedOption ? ' (' + optLabel(q.completedOption) + ')' : ''));
    if (q.oldCurriculum) trackBits.push('استبعاد — منهج قديم' + (q.oldCurriculumReason ? ': ' + q.oldCurriculumReason : ''));
    logActivity('عدّل ' + q.qid, trackBits.length ? trackBits.join(' · ') : 'تعديل داخلي — من غير تسجيل في التقرير', { type: 'edit', qid: q.qid });
    if ((oldReviewStatus === 'Needs Review' || oldReviewStatus === 'Disputed') && (q.reviewStatus === 'Verified' || q.reviewStatus === 'New')) {
      logActivity('حلّ مشكلة في ' + q.qid, 'حالة المراجعة كانت «' + oldReviewStatus + '» وبقت «' + q.reviewStatus + '»', { type: 'resolve', qid: q.qid });
    }
    toast('تم حفظ تعديلات ' + q.qid);
  });

  /* ---------- Word files (limb-aware) ---------- */
  // Included in Word: READY questions only — approved AND no open issue
  // (not Needs Review/Disputed, no undecided duplicate decision, not
  // held out) AND keepDecision is NOT "Remove". Approving used to be
  // independent of open issues, so approved-but-not-ready questions
  // leaked into the export; they are now listed in the preview as a
  // warning instead (see notReadyApproved()).
  function wordQuestions() {
    return moduleQuestions().filter(function (q) {
      return isReady(q) && q.keepDecision !== 'Remove';
    });
  }
  // Approved but with open issues: excluded from Word, shown as a warning.
  function notReadyApproved() {
    return moduleQuestions().filter(function (q) {
      return q.approved && hasOpenIssue(q) && q.keepDecision !== 'Remove';
    });
  }
  // Approved questions excluded ONLY because their keep decision is Remove.
  function excludedRemoved() {
    return moduleQuestions().filter(function (q) {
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
    // Group by effective chapter, then subtopic (when it differs from the
    // chapter — it usually IS the chapter now, so no duplicated heading).
    // Numbering restarts at 1 in each group; groups follow Dr Omar's order.
    var order = [];
    var map = {};
    qs.forEach(function (q) {
      var ch = displayChapter(q);
      var sub = (q.subtopic || '').trim();
      if (sub === ch) sub = '';
      var key = ch + '||' + sub;
      if (!map[key]) { map[key] = { chapter: ch, subtopic: sub, questions: [] }; order.push(map[key]); }
      map[key].questions.push(q);
    });
    order.sort(function (a, b) {
      var ia = CHAPTERS.indexOf(a.chapter), ib = CHAPTERS.indexOf(b.chapter);
      if (ia === -1) ia = 999; if (ib === -1) ib = 999;
      return ia - ib;
    });
    return order;
  }
  function wordHtmlForLimb(limb, qs, answersVersion) {
    var groups = groupForWord(qs);
    var html = '<h3>' + esc(limbLabel(limb)) + ' — ' + esc(wordFileName(limb, answersVersion)) + '</h3>';
    groups.forEach(function (g) {
      html += '<h4>' + esc(g.chapter) + (g.subtopic ? ' — ' + esc(g.subtopic) : '') + '</h4>';
      g.questions.forEach(function (q, i) {
        html += '<div class="wp-q"><b dir="ltr">' + (i + 1) + '. ' + esc(q.question) + '</b>';
        optionsOf(q).forEach(function (o) {
          var isC = o.letter === q.correctOption;
          html += '<div class="wp-opt' + (answersVersion && isC ? ' correct' : '') + '">' +
            optLabel(o.letter) + ' ' + esc(o.text) + (answersVersion && isC ? ' ✓' : '') + '</div>';
        });
        html += '<div class="wp-source">المصدر: ' + esc(q.source || '—') + '</div></div>';
      });
    });
    return html;
  }
  function wordHtml(qs, answersVersion) {
    var limbs = limbsIn(qs);
    var html = '';
    // Warnings come FIRST, before the empty check: with source gating
    // the exportable set can be empty while excluded questions exist,
    // and the reviewer must still see WHY nothing is exported.
    if (!limbs.length) {
      html += '<p class="empty">لا توجد أسئلة جاهزة للتصدير بمصدر بعد.</p>';
    }
    var notReady = notReadyApproved();
    if (notReady.length) {
      html += '<p class="excluded-note">⚠ ' + qCount(notReady.length) + ' معتمدة لكن فيها مشاكل مفتوحة ولم تدخل ملفات الوورد: ' +
        esc(notReady.map(function (q) { return q.qid; }).join('، ')) + '. حلّ المشاكل وستدخل تلقائيًا في التصدير.</p>';
    }
    // Form-ready but missing a source answer: excluded from Word and
    // named explicitly, so nobody mistakes them for source-backed.
    var missingSrc = readyMissingSourceQuestions();
    if (missingSrc.length) {
      html += '<p class="excluded-note">⚠ ' + qCount(missingSrc.length) + ' جاهزة شكلاً لكن ناقصها مصدر إجابة ولم تدخل ملفات الوورد: ' +
        esc(missingSrc.map(function (q) { return q.qid; }).join('، ')) + '. سجّل إجابة المصدر وحالتها (ومصدر السؤال وشابتره) وستدخل تلقائيًا في التصدير.</p>';
    }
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
    var nr = notReadyApproved().length;
    var ms = readyMissingSourceQuestions().length;
    $('wordPreviewMeta').textContent = 'من الأسئلة الجاهزة للتصدير بمصدر فقط (معتمدة وبدون مشاكل مفتوحة ومصدر إجابتها مسجَّل — ويُستبعد منها أي سؤال قراره Remove): ' + qCount(qs.length) +
      (nr ? ' • معتمدة لكن فيها مشاكل مفتوحة (مستبعدة من التصدير): ' + nr + '.' : '') +
      (ms ? ' • جاهزة شكلاً لكن ناقصها مصدر إجابة (مستبعدة من التصدير): ' + ms + '.' : '') +
      ' الملفات: ' + (files || 'لا توجد ملفات بعد') + '. الترقيم يبدأ من 1 في كل شابتر. في نسخة الإجابات الإجابة الصحيحة باللون الأحمر فقط.';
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
        html += '<p dir="ltr"><b>' + (i + 1) + '. ' + esc(q.question) + '</b></p>';
        optionsOf(q).forEach(function (o) {
          var isC = o.letter === q.correctOption;
          var style = (answersVersion && isC) ? ' style="color:#FF0000;font-weight:bold"' : '';
          html += '<p' + style + '>' + optLabel(o.letter) + ' ' + esc(o.text) + '</p>';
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
                text: optLabel(o.letter) + ' ' + o.text,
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
    var qs = wordQuestions(); // source-gated: isReady() requires a recorded answer source
    if (!qs.length) {
      var ms0 = readyMissingSourceQuestions().length;
      $('wordStatus').textContent = ms0
        ? 'لا توجد أسئلة جاهزة بمصدر بعد — فيه ' + ms0 + ' سؤال جاهز شكلاً لكن ناقصه مصدر إجابة؛ سجّل مصدر الإجابة أولاً قبل التصدير.'
        : 'لا توجد أسئلة جاهزة للتصدير بعد — اعتمد أسئلة بدون مشاكل مفتوحة وسجّل مصدر إجابتها أولاً.';
      toast('لا توجد أسئلة جاهزة بمصدر بعد');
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
    logActivity('صدّر ملفي Word (أسئلة + إجابات)', qCount(qs.length) + ' سؤال جاهز اتصدّروا');
    var allDocx = formats.every(function (f) { return f === 'docx'; });
    var fmt = allDocx
      ? 'تم تنزيل ملفات Word بصيغة .docx: ' + names.join('، ') + '.'
      : 'مكتبة docx غير متاحة، فتم تنزيل الملفات بصيغة .doc المتوافقة مع Word بدلاً من .docx.';
    var excl = excludedRemoved();
    if (excl.length) fmt += ' تم استبعاد ' + qCount(excl.length) + ' لأن قرارها Remove (' + excl.map(function (q) { return q.qid; }).join('، ') + ').';
    var nr = notReadyApproved();
    if (nr.length) fmt += ' تم استبعاد ' + qCount(nr.length) + ' معتمدة لكن فيها مشاكل مفتوحة (' + nr.map(function (q) { return q.qid; }).join('، ') + ').';
    var ms2 = readyMissingSourceQuestions();
    if (ms2.length) fmt += ' تم استبعاد ' + qCount(ms2.length) + ' جاهزة شكلاً لكن ناقصها مصدر إجابة (' + ms2.map(function (q) { return q.qid; }).join('، ') + ').';
    $('wordStatus').textContent = fmt + ' عدد الأسئلة: ' + qCount(qs.length) + ' (جاهزة للتصدير فقط).';
    toast(fmt);
  }
  $('downloadWordBtn').addEventListener('click', downloadWordFiles);

  /* ---------- PDF import (site-side, mechanical only, no AI) ----------
   * The browser extracts the PDF text with pdf.js (CDN, see index.html)
   * and this code splits it into questions. No LLM, no API key, no
   * server: chapter suggestions are keyword counts (same approach as the
   * librarian bot's classification) and answers are recorded ONLY when
   * explicitly stated in the text. Everything imported lands as an
   * unapproved draft (reviewStatus 'New') for a human to check. */

  var CHAPTER_KEYWORDS = {
    'Bones': ['bone', 'bones', 'عظم', 'عظام', 'skeleton', 'هيكل'],
    'Pectoral Ms': ['pectoralis', 'pectoral', 'عضلة صدرية', 'صدر'],
    'Back Ms': ['trapezius', 'latissimus', 'rhomboid', 'erector spinae', 'ظهر'],
    'Scapular Ms': ['scapular', 'deltoid', 'supraspinatus', 'infraspinatus', 'teres', 'subscapularis', 'لوح الكتف', 'كتف'],
    'Serratus & Arm Ms': ['serratus', 'biceps', 'brachialis', 'triceps', 'brachial', 'ذراع', 'عضد'],
    'Flexors of FA': ['flexor', 'قابض', 'forearm', 'ساعد'],
    'Extensors of FA': ['extensor', 'باسط', 'forearm', 'ساعد'],
    'Hand Ms': ['hand', 'thenar', 'hypothenar', 'interosseous', 'lumbrical', 'يد', 'كف'],
    'Joints': ['joint', 'joints', 'مفصل', 'مفاصل', 'ligament', 'رباط'],
    'Arteries': ['artery', 'arteries', 'شريان', 'شرايين'],
    'Veins': ['vein', 'veins', 'وريد', 'أوردة'],
    'Lymphatics': ['lymph', 'lymphatic', 'lymphatics', 'لمف', 'لمفاوي'],
    'Nerves & Dermatomes': ['nerve', 'nerves', 'عصب', 'أعصاب', 'dermatome', 'dermatomes', 'plexus', 'ضفيرة', 'brachial'],
    'Specials': ['special', 'specials'],
    'Surface anatomy & clinical & N injuries': ['surface', 'clinical', 'injury', 'injuries', 'سطحي', 'سريري', 'إصابة', 'إصابات', 'fracture', 'كسر', 'wound', 'جرح']
  };
  /* Suggest a chapter by keyword hits in the text; '' when nothing
   * matched (unclassified — the reviewer decides in the edit modal). */
  function suggestChapter(text) {
    var t = ' ' + String(text || '').toLowerCase() + ' ';
    var best = '', bestN = 0;
    CHAPTERS.forEach(function (ch) {
      var kws = CHAPTER_KEYWORDS[ch] || [];
      var n = 0;
      kws.forEach(function (k) {
        var kw = k.toLowerCase();
        var idx = t.indexOf(kw);
        while (idx !== -1) { n++; idx = t.indexOf(kw, idx + kw.length); }
      });
      if (n > bestN) { bestN = n; best = ch; }
    });
    return best;
  }
  var ARABIC_OPTION_LETTERS = { 'أ': 'A', 'ب': 'B', 'ج': 'C', 'د': 'D', 'ه': 'E', 'هـ': 'E', 'و': 'F' };
  /* Parse one question block (head line + following lines) into a question
   * object, or null when the block has no usable stem/options. Options must
   * form a sequential run starting at a/A (a, b, c, d…) — a lone 'D.' in a
   * stem (e.g. "vitamin D.") is ignored because the run never starts at a. */
  function parseQuestionBlock(block) {
    var lines = block.body.slice();
    var answerLetter = '';
    // Answer lines ("Answer: b", "الإجابة: ب") are removed before option
    // parsing so the answer letter is never mistaken for an option.
    lines = lines.filter(function (line) {
      var m = line.match(/^\s*(?:answer|ans\.?|correct(?:\s+answer)?|الإجابة|الصحيحة)\b\s*[:：]?\s*\(?\s*([a-fA-Fأبجدهـو])\s*\)?/i);
      if (!m) return true;
      if (!answerLetter) answerLetter = ARABIC_OPTION_LETTERS[m[1]] || m[1].toUpperCase();
      return false;
    });
    var text = (block.head + '\n' + lines.join('\n')).replace(/[ \t]+/g, ' ');
    var markerRe = /\(?([a-fA-F])[.)]\s+/g;
    var markers = [];
    var m;
    while ((m = markerRe.exec(text)) !== null) markers.push({ letter: m[1].toUpperCase(), start: m.index, end: m.index + m[0].length });
    if (!markers.length || markers[0].letter !== 'A') return null;
    var opts = {};
    var expected = 0; // 0 = A, 1 = B, …
    var stemEnd = markers[0].start;
    for (var i = 0; i < markers.length; i++) {
      var mk = markers[i];
      if (mk.letter.charCodeAt(0) - 65 !== expected) break;
      var nextStart = (i + 1 < markers.length) ? markers[i + 1].start : text.length;
      opts[mk.letter] = text.slice(mk.end, nextStart).replace(/\s+/g, ' ').trim();
      expected++;
    }
    if (expected < 2) return null; // fewer than 2 options: not a usable MCQ
    var stem = text.slice(0, stemEnd).replace(/\s+/g, ' ').trim();
    if (!stem) return null;
    var optText = Object.keys(opts).map(function (L) { return opts[L]; }).join(' ');
    var q = { question: stem, chapter: suggestChapter(stem + ' ' + optText), reviewStatus: 'New' };
    ['A','B','C','D','E','F'].forEach(function (L) { q['option' + L] = opts[L] || ''; });
    q.correctOption = answerLetter;
    q.sourceAnswer = answerLetter;
    q.sourceAnswerStatus = answerLetter ? 'Unverified' : 'Missing';
    return q;
  }
  /* Parse extracted PDF text into questions. Pure (no DOM, no pdf.js) so
   * the smoke test can exercise it directly. Accepted question starts:
   * "1.", "1)", "1-", "Q1", "Q 1.", "Question 1", "Question #1".
   * Returns { questions, skipped } — blocks without usable options are
   * counted in skipped, never imported as broken questions. */
  /* ---------- curriculum reference (retrieval wiring) ----------
   * The curriculum index (curriculum-index/2026-12-03/, published
   * with the site) is matched at import time: each question gets the
   * best curriculum excerpt + citation (file + page + version) stored
   * on its own bank record, reviewable and correctable in the review
   * screen. The excerpt is a reference, never proof on its own — the
   * solver/skeptic/source-reviewer verify against it AND the
   * question's own source; an unverifiable answer stays unverified.
   * Matching must never block an import: any loader failure leaves
   * every excerpt null and the import goes on. */
  var CURRICULUM_VERSION = '2026-12-03';
  var CURRICULUM_INDEX_BASE = 'curriculum-index/2026-12-03/';
  var CURRICULUM_COLLEGE_BOOST = 1.25;
  var CURRICULUM_PHRASE_BONUS = 10;
  var EXCERPT_AGENTS = ['solver', 'skeptic', 'source-reviewer'];
  var CURRICULUM_STOP = {};
  'the and of to in is are with for on by from as at or an be this that it its which was were has have can may also between through after before during into over under per via et al fig figure figures table page pp one two three four five six seven eight nine ten been being had do does did will would shall should could might must i you he she we they them his her their our your my me him us'.split(' ').forEach(function (w) { if (w) CURRICULUM_STOP[w] = true; });
  var CURRICULUM_SYN = { shoulder: ['arm', 'scapular'], initiates: ['begins', 'starts', 'initiation'], paralysis: ['palsy', 'lesion'], injury: ['lesion', 'damage'], fracture: ['fractured'], arises: ['origin', 'originates'] };
  var CURRICULUM_COLLEGE_FILES = ['upper limb university book modified .pdf', 'lower limb university book modified .pdf', 'Upper limb مذكرة.pdf', 'Lower limb مذكرة.pdf', 'Upper limb تجميعات.pdf', 'Lower limb تجميعات.pdf', 'upper limb مكثف طلبة.pdf', 'lower limb -  مكثف طلبة.pdf'];
  var curriculumIndexCache = null;
  var curriculumIndexPromise = null;
  function detectLimbFromName(name) {
    var n = String(name || '').toLowerCase();
    if (/upper/.test(n)) return 'UL';
    if (/lower/.test(n)) return 'LL';
    return null;
  }
  function curriculumCitationText(ex) {
    if (!ex) return '';
    return (ex.file || '') + ' p.' + (ex.page != null ? ex.page : '?');
  }
  function sanitizeCurriculumExcerpt(entry) {
    if (!entry || typeof entry !== 'object' || typeof entry.excerpt !== 'string' || !entry.excerpt) return null;
    var s = { excerpt: entry.excerpt.slice(0, 4000) };
    if (typeof entry.file === 'string') s.file = entry.file.slice(0, 200);
    if (typeof entry.page === 'number') s.page = entry.page;
    if (typeof entry.score === 'number') s.score = entry.score;
    s.version = typeof entry.version === 'string' ? entry.version.slice(0, 20) : CURRICULUM_VERSION;
    return s;
  }
  /* Load the published index (meta + one shard per file) into memory,
   * once per page load. The global term map holds, per term, the chunk
   * indices that contain it — the same shape the Python search.py
   * builds. Any failure (no fetch in this browser, a missing file, a
   * bad shard) resolves to null: matching is best-effort. */
  function loadCurriculumIndex() {
    if (curriculumIndexCache) return Promise.resolve(curriculumIndexCache);
    if (curriculumIndexPromise) return curriculumIndexPromise;
    curriculumIndexPromise = (async function () {
      try {
        var f = workerFetch();
        if (!f) return null;
        var metaRes = await f.call(window, CURRICULUM_INDEX_BASE + 'index-meta.json');
        if (!metaRes || !metaRes.ok) return null;
        var meta = await metaRes.json();
        if (!meta || !Array.isArray(meta.files) || !meta.files.length) return null;
        var chunks = [];
        var terms = {};
        for (var i = 0; i < meta.files.length; i++) {
          var parts = meta.files[i].parts || [];
          for (var j = 0; j < parts.length; j++) {
            var shardRes = await f.call(window, CURRICULUM_INDEX_BASE + parts[j]);
            if (!shardRes || !shardRes.ok) return null;
            var shard = await shardRes.json();
            if (!shard || !Array.isArray(shard.chunks)) return null;
            var base = chunks.length;
            shard.chunks.forEach(function (c) { chunks.push({ file: shard.file, page: c.page, chapterHint: c.chapterHint || '', version: c.version || CURRICULUM_VERSION, text: c.text || '' }); });
            var st = shard.terms || {};
            Object.keys(st).forEach(function (t) {
              var arr = st[t];
              if (!Array.isArray(arr)) return;
              var list = terms[t] || (terms[t] = []);
              arr.forEach(function (ci) { list.push(base + ci); });
            });
          }
        }
        curriculumIndexCache = { meta: meta, chunks: chunks, terms: terms };
        return curriculumIndexCache;
      } catch (e) { return null; }
    })();
    return curriculumIndexPromise;
  }
  /* BM25-lite port of curriculum-build/search.py: tokenize, drop stop
   * words, expand synonyms, score tf * idf (log((N-df+0.5)/(df+0.5)+1))
   * over the global term map. Two fixes the validation measured: the
   * limb filter (a chunk is eligible only when its file limb is
   * unknown — mocks/previous-years — or equals the question's limb;
   * without it the LL nerve-injury chapter outranks UL axillary
   * content) and the college boost (x1.25 on the 8 college files —
   * the user's "prefer the books first") plus a +10 phrase bonus per
   * matching query bigram (fixes the biceps/supraglenoid near-miss).
   * Pure: returns the best chunk as an excerpt object, or null. */
  function matchCurriculumExcerpt(text, limb, index) {
    if (!index || !index.chunks || !index.chunks.length || !text) return null;
    var qtoks = (String(text).toLowerCase().match(/[a-z][a-z-]{2,}/g) || []).filter(function (t) { return !CURRICULUM_STOP[t]; });
    if (!qtoks.length) return null;
    var expanded = qtoks.slice();
    qtoks.forEach(function (t) { (CURRICULUM_SYN[t] || []).forEach(function (s) { expanded.push(s); }); });
    var bigrams = [];
    for (var i = 0; i + 1 < qtoks.length; i++) bigrams.push([qtoks[i], qtoks[i + 1]]);
    var N = index.chunks.length;
    var scores = {};
    var seen = {};
    expanded.forEach(function (t) {
      if (seen[t]) return; seen[t] = true;
      var postings = index.terms[t];
      if (!postings || !postings.length) return;
      var df = postings.length;
      var idf = Math.log((N - df + 0.5) / (df + 0.5) + 1);
      postings.forEach(function (ci) {
        var chunk = index.chunks[ci];
        var fl = detectLimbFromName(chunk.file);
        if (limb && fl && fl !== limb) return;
        var low = chunk.text.toLowerCase();
        var tf = low.split(t).length - 1;
        if (!tf) return;
        var s = tf * idf;
        if (CURRICULUM_COLLEGE_FILES.indexOf(chunk.file) !== -1) s *= CURRICULUM_COLLEGE_BOOST;
        scores[ci] = (scores[ci] || 0) + s;
      });
    });
    if (CURRICULUM_PHRASE_BONUS) {
      Object.keys(scores).forEach(function (ci) {
        var low = index.chunks[ci].text.toLowerCase();
        bigrams.forEach(function (bg) {
          if (low.indexOf(bg[0] + ' ' + bg[1]) !== -1 || low.indexOf(bg[0] + '-' + bg[1]) !== -1) scores[ci] += CURRICULUM_PHRASE_BONUS;
        });
      });
    }
    var best = null; var bestScore = 0;
    Object.keys(scores).forEach(function (ci) { if (scores[ci] > bestScore) { bestScore = scores[ci]; best = index.chunks[ci]; } });
    if (!best) return null;
    return { excerpt: best.text, file: best.file, page: best.page, score: Math.round(bestScore * 10) / 10, version: CURRICULUM_VERSION };
  }
  /* Attach the best excerpt to each normalized question (stem +
   * options, the question's limb). The index loads once; a missing
   * match or a loader failure stores null — never invented. */
  async function attachCurriculumExcerpts(normalized) {
    var index = await loadCurriculumIndex();
    normalized.forEach(function (q) {
      if (!index) { q.curriculumExcerpt = null; return; }
      var optText = ['A', 'B', 'C', 'D', 'E', 'F'].map(function (k) { return q['option' + k] ? k + ') ' + q['option' + k] : ''; }).filter(function (s) { return !!s; }).join('\n');
      var text = (q.question || '') + (optText ? '\n' + optText : '');
      var hit = matchCurriculumExcerpt(text, q.limb || null, index);
      q.curriculumExcerpt = hit ? sanitizeCurriculumExcerpt(hit) : null;
    });
    return normalized;
  }
  /* The details-panel block: the excerpt + its citation (file, page,
   * version) with تعديل / مسح. No excerpt shows the honest "nothing
   * matched" line. */
  function curriculumExcerptHtml(q) {
    var head = '<h3>مقتطف المنهج</h3>';
    var ex = q.curriculumExcerpt;
    if (!ex) return '<div id="curriculumExcerptBlock">' + head + '<p class="muted">لا يوجد مقتطف من المنهج — لم تطابق أي فقرة عند الاستيراد.</p></div>';
    return '<div id="curriculumExcerptBlock">' + head +
      '<p dir="ltr">' + esc(ex.excerpt || '') + '</p>' +
      '<p class="muted">المصدر: ' + esc(curriculumCitationText(ex)) + ' · نسخة المنهج: ' + esc(ex.version || CURRICULUM_VERSION) + '</p>' +
      '<button type="button" class="secondary" data-curriculum-edit="' + esc(q.qid) + '">تعديل</button> ' +
      '<button type="button" class="secondary" data-curriculum-clear="' + esc(q.qid) + '">مسح</button></div>';
  }
  function startCurriculumExcerptEdit(q) {
    var block = $('curriculumExcerptBlock');
    if (!block || !q.curriculumExcerpt) return;
    block.innerHTML = '<textarea id="curriculumExcerptEdit" dir="ltr" rows="4" style="width:100%">' + esc(q.curriculumExcerpt.excerpt || '') + '</textarea>' +
      '<button type="button" class="secondary" data-curriculum-save="' + esc(q.qid) + '">حفظ</button> ' +
      '<button type="button" class="secondary" data-curriculum-cancel>إلغاء</button>';
    var saveBtn = block.querySelector('[data-curriculum-save]');
    if (saveBtn) saveBtn.addEventListener('click', function () {
      var ta = $('curriculumExcerptEdit');
      saveCurriculumExcerpt(q.qid, ta ? ta.value : '');
    });
    var cancelBtn = block.querySelector('[data-curriculum-cancel]');
    if (cancelBtn) cancelBtn.addEventListener('click', function () { renderDetails(q); });
  }
  function saveCurriculumExcerpt(qid, text) {
    var q = state.questions.find(function (x) { return x.qid === qid; });
    if (!q) return false;
    pushUndo();
    if (text == null) {
      q.curriculumExcerpt = null;
      logActivity('مسح مقتطف المنهج', qid + ' — المقتطف اتمسح من السؤال', { type: 'excerpt', qid: qid });
    } else {
      if (!q.curriculumExcerpt) q.curriculumExcerpt = { excerpt: '', file: '', page: null, score: null, version: CURRICULUM_VERSION };
      q.curriculumExcerpt.excerpt = String(text);
      logActivity('عدّل مقتطف المنهج', qid + ' — المقتطف اتعدّل', { type: 'excerpt', qid: qid });
    }
    q.lastEditedBy = reviewer;
    saveState();
    renderAll();
    renderDetails(q);
    return true;
  }
  function parseQuestionsFromText(text, source, sourceFile) {
    var stem = String(sourceFile || 'import.pdf').replace(/\.[^.]*$/, '').replace(/[^A-Za-z0-9]+/g, '-').replace(/^-+|-+$/g, '').toUpperCase();
    if (!stem) stem = 'PDF';
    var lines = String(text || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
    var qStart = /^\s*(?:Q(?:uestion)?\s*#?\s*(\d+)|(\d+))\s*[.\)\:\-]\s*(.*)$/i;
    var blocks = [];
    var cur = null;
    lines.forEach(function (line) {
      var m = line.match(qStart);
      if (m) {
        if (cur) blocks.push(cur);
        cur = { num: m[1] || m[2], head: (m[3] || '').trim(), body: [] };
      } else if (cur) {
        cur.body.push(line);
      }
    });
    if (cur) blocks.push(cur);
    var questions = [], skipped = 0;
    blocks.forEach(function (b) {
      var parsed = parseQuestionBlock(b);
      if (!parsed) { skipped++; return; }
      parsed.qid = 'PDF-' + stem + '-' + b.num;
      parsed.source = source || '';
      parsed.sourceFile = sourceFile || '';
      // The limb comes from the file name (upper/lower); null stays
      // null and normalizeQuestion defaults it to UL.
      parsed.limb = detectLimbFromName(sourceFile);
      questions.push(parsed);
    });
    return { questions: questions, skipped: skipped };
  }
  var PDFJS_VERSION = '3.11.174';
  var PDFJS_WORKER = 'https://cdn.jsdelivr.net/npm/pdfjs-dist@' + PDFJS_VERSION + '/build/pdf.worker.min.js';
  /* Extract plain text from a PDF File with pdf.js (browser only). Throws
   * an Error with message 'pdfjs-missing' when the CDN library failed to
   * load, so the UI can say so clearly instead of failing silently. */
  async function extractPdfText(file) {
    var lib = window.pdfjsLib;
    if (!lib) throw new Error('pdfjs-missing');
    try {
      if (lib.GlobalWorkerOptions && !lib.GlobalWorkerOptions.workerSrc) {
        lib.GlobalWorkerOptions.workerSrc = PDFJS_WORKER;
      }
    } catch (e) { /* workerSrc already set */ }
    var data = await file.arrayBuffer();
    var pdf = await lib.getDocument({ data: data }).promise;
    var pages = [];
    for (var i = 1; i <= pdf.numPages; i++) {
      var page = await pdf.getPage(i);
      var content = await page.getTextContent();
      // Line breaks: hasEOL is unreliable across PDF producers (some emit
      // a whole page as one run), so also split when the text baseline
      // (transform[5], the y coordinate) jumps by more than 5pt — a new
      // line is ~10–17pt below the previous one, while superscripts move
      // only a few points. Same-line fragments join with no separator.
      var lines = [];
      var cur = '';
      var prevY = null;
      content.items.forEach(function (it) {
        var y = (it.transform && typeof it.transform[5] === 'number') ? it.transform[5] : null;
        var newLine = !!it.hasEOL || (prevY !== null && y !== null && Math.abs(y - prevY) > 5);
        if (newLine && cur) { lines.push(cur); cur = ''; }
        cur += it.str;
        if (y !== null) prevY = y;
      });
      if (cur) lines.push(cur);
      pages.push(lines.join('\n'));
    }
    return pages.join('\n');
  }
  var pendingPdfQuestions = null;
  /* Read a PDF file, parse it, and show a preview; the import itself only
   * happens when the user presses "استيراد الأسئلة كمسودات". */
  async function importPdfFile(file) {
    var status = $('pdfStatus');
    var source = $('pdfSourceInput').value.trim();
    if (!source) { status.textContent = 'اكتب اسم المصدر الأول.'; return; }
    if (!window.pdfjsLib) {
      status.textContent = 'تعذّر تحميل مكتبة قراءة PDF (pdf.js) — تحقق من الاتصال بالإنترنت ثم أعد تحميل الصفحة وحاول مرة أخرى.';
      return;
    }
    status.textContent = 'جارٍ استخراج النص من PDF…';
    $('pdfImportBtn').disabled = true;
    $('pdfPreview').hidden = true;
    pendingPdfQuestions = null;
    try {
      var text = await extractPdfText(file);
      var res = parseQuestionsFromText(text, source, file.name);
      pendingPdfQuestions = res.questions;
      var prev = $('pdfPreview');
      prev.hidden = false;
      var shown = res.questions.slice(0, 10).map(function (q, i) {
        var optCount = ['A','B','C','D','E','F'].filter(function (L) { return q['option' + L]; }).length;
        return '<li><b>' + (i + 1) + '.</b> ' + esc(q.question.slice(0, 120)) +
          ' — الشابتر المقترح: ' + esc(q.chapter || 'غير مصنف') +
          ' — ' + optCount + ' اختيارات' +
          (q.correctOption ? ' — الإجابة: ' + optLabel(q.correctOption) : ' — بلا إجابة') + '</li>';
      }).join('');
      prev.innerHTML = '<p><b>تم تحليل ' + res.questions.length + ' سؤال</b>' +
        (res.skipped ? ' (وتخطّي ' + res.skipped + ' كتلة لم تُفهم كسؤال باختيارات)' : '') + ':</p><ol>' + shown + '</ol>' +
        (res.questions.length > 10 ? '<p class="muted">…و' + (res.questions.length - 10) + ' سؤال آخر.</p>' : '');
      status.textContent = res.questions.length
        ? 'راجع المعاينة ثم اضغط "استيراد الأسئلة كمسودات".'
        : 'لم يتم العثور على أسئلة باختيارات في هذا الملف.';
      $('pdfImportBtn').disabled = !res.questions.length;
    } catch (e) {
      status.textContent = 'تعذّرت قراءة الملف: ' + (e && e.message ? e.message : 'خطأ غير معروف');
      pendingPdfQuestions = null;
    }
  }
  $('pdfFileInput').addEventListener('change', function () {
    var f = this.files[0];
    this.value = '';
    if (f) importPdfFile(f);
  });
  $('pdfImportBtn').addEventListener('click', function () {
    if (!pendingPdfQuestions || !pendingPdfQuestions.length) return;
    importPdfQuestions(pendingPdfQuestions);
    pendingPdfQuestions = null;
    $('pdfImportBtn').disabled = true;
    $('pdfPreview').hidden = true;
    $('pdfStatus').textContent = '';
  });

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
    // No invented answers: a question with no recorded correct option
    // stays unanswered (correctOption '') instead of defaulting to 'A'.
    // The approve button refuses to approve such a question (see below).
    q.correctOption = q.correctOption || '';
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
    q.dupDissolved = !!q.dupDissolved;
    q.variantNote = q.variantNote || '';
    q.keepDecision = q.keepDecision || 'Undecided';
    q.decisionNote = q.decisionNote || '';
    q.optionsNote = q.optionsNote || '';
    q.owner = q.owner || '';
    q.flagForClaude = q.flagForClaude || '';
    q.hardForReview = !!q.hardForReview;
    // Edit tracking for Dr Omar's final report (recorded in the edit modal,
    // surfaced in the dashboard "تقرير التعديلات" section).
    q.wordingEdited = !!q.wordingEdited;
    q.wordingEditNote = q.wordingEditNote || '';
    q.optionCompleted = !!q.optionCompleted;
    q.completedOption = q.completedOption || '';
    q.oldCurriculum = !!q.oldCurriculum;
    q.oldCurriculumReason = q.oldCurriculumReason || '';
    // Reviewer attribution for the Dr Omar report ("بواسطة").
    q.lastEditedBy = q.lastEditedBy || '';
    q.dupDecidedBy = q.dupDecidedBy || '';
    q.heldOut = !!q.heldOut;
    q.pipeline = q.pipeline || null;
    // Per-question agent summary (decision 11): the reporter's summary
    // for this question, stored on the question's own bank record.
    q.perQuestion = q.perQuestion || null;
    // Curriculum excerpt matched at import (excerpt + file + page +
    // score + version) — sanitized like the per-question summary, so
    // a bad import can never smuggle extra fields in.
    q.curriculumExcerpt = sanitizeCurriculumExcerpt(q.curriculumExcerpt);
    q.module = q.module || currentModule;
    q.limb = (q.limb && q.limb.trim()) ? q.limb.trim().toUpperCase() : 'UL';
    q.approved = false; // imported questions always start unapproved (manual approval only)
    q.approvedBy = '';
    return q;
  }
  /* Shared append step for every import path (JSON + PDF): de-duplicate
   * qids, push one undo snapshot, append, save and re-render. Returns the
   * imported questions (with final qids). Imported questions always start
   * unapproved (normalizeQuestion forces approved=false). */
  function appendQuestions(normalizedArr, fileName) {
    var existing = {};
    state.questions.forEach(function (q) { existing[q.qid] = true; });
    var imported = normalizedArr.map(function (q) {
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
    return imported;
  }
  function importQuestions(arr, fileName) {
    var source = $('newSourceInput').value.trim();
    if (!source) { toast('اكتب اسم المصدر الأول.'); return; }
    var imported = appendQuestions(arr.map(function (raw) { return normalizeQuestion(raw, source, fileName); }), fileName);
    $('jsonFileInput').value = ''; pendingJsonFile = null; $('importJsonBtn').disabled = true;
    toast('تم استيراد ' + qCount(imported.length) + ' من ' + fileName + ' — كلها غير معتمدة.');
  }
  async function importPdfQuestions(parsed) {
    if (!canDo('upload')) { toast('دورك الحالي (' + ROLES[currentRole()].label + ') مش بيسمح بالاستيراد.'); return; }
    var fileName = (parsed[0] && parsed[0].sourceFile) || 'pdf-import.pdf';
    var normalized = parsed.map(function (raw) {
      return normalizeQuestion(raw, raw.source || '', raw.sourceFile || fileName);
    });
    // Curriculum matching happens at import: each question gets the
    // best excerpt + citation stored on its own record (or null when
    // nothing matched — never invented). A loader failure leaves every
    // excerpt null; the import itself never blocks on it.
    await attachCurriculumExcerpts(normalized);
    var imported = appendQuestions(normalized, fileName);
    logActivity('استورد ملف PDF جديد', imported.length + ' سؤال دخلوا كمسودات محتاجة مراجعة');
    toast('تم استيراد ' + qCount(imported.length) + ' كمسودات من ' + fileName + ' — كلها غير معتمدة ومحتاجة مراجعة.');
  }

  /* ---------- manual add-question form + duplicate check on add (brainstorm phase 3) ----------
   * Mechanical PDF extraction is explicitly NOT the path here (the plan
   * rejects it: files are non-uniform, regex breaks/merges questions).
   * The manual form is the primary add path: it blocks incomplete
   * questions (stem + >=4 options + correct option + source + chapter),
   * and checks duplicates at add time — literal (normalised text) and
   * high-similarity (>=0.8 Jaccard on words). A literal duplicate is
   * blocked outright; a near-duplicate needs the human to tick "دي مش
   * تكرار" before it is added. "Same idea, different wording" stays a
   * human/agent judgement, not an automatic block. */
  function normDupText(t) { return String(t || '').toLowerCase().replace(/[^a-z0-9\u0600-\u06FF]+/g, ' ').replace(/\s+/g, ' ').trim(); }
  function dupWordSet(t) { var set = {}; normDupText(t).split(' ').forEach(function (w) { if (w) set[w] = true; }); return set; }
  function findDup(text) {
    var n = normDupText(text);
    if (!n) return null;
    var target = dupWordSet(text), best = null, bestScore = 0;
    state.questions.forEach(function (q) {
      if (best && best.exact) return; // an exact match already wins
      var qn = normDupText(q.question);
      if (qn === n) { best = { qid: q.qid, score: 1, exact: true }; bestScore = 1; return; }
      var qs = dupWordSet(q.question);
      var inter = 0, union = 0, keys = {};
      Object.keys(target).forEach(function (w) { keys[w] = true; });
      Object.keys(qs).forEach(function (w) { keys[w] = true; });
      Object.keys(keys).forEach(function (w) { if (target[w] && qs[w]) inter++; union++; });
      var score = union ? inter / union : 0;
      if (score > bestScore) { bestScore = score; best = { qid: q.qid, score: score, exact: false }; }
    });
    if (best && best.exact) return best;
    if (best && best.score >= 0.8) return best;
    return null;
  }
  function readManualForm() {
    return {
      question: $('manualQ').value.trim(),
      options: { A: $('manualOptA').value.trim(), B: $('manualOptB').value.trim(), C: $('manualOptC').value.trim(), D: $('manualOptD').value.trim(), E: $('manualOptE').value.trim() },
      correct: $('manualCorrect').value,
      source: $('manualSource').value.trim(),
      chapter: $('manualChapter').value
    };
  }
  function validateManualForm(f) {
    var errors = [];
    var ar = { A: 'أ', B: 'ب', C: 'ج', D: 'د' };
    if (!f.question) errors.push('نص السؤال');
    ['A', 'B', 'C', 'D'].forEach(function (L) { if (!f.options[L]) errors.push('الاختيار ' + ar[L]); });
    if (!f.correct) errors.push('الإجابة الصحيحة');
    else if (!f.options[f.correct]) errors.push('الإجابة الصحيحة لازم تكون اختيار مكتوب');
    if (!f.source) errors.push('المصدر');
    if (!f.chapter) errors.push('الشابتر');
    return errors;
  }
  function addManualQuestion() {
    if (!canDo('upload')) { $('manualStatus').textContent = 'دورك الحالي (' + ROLES[currentRole()].label + ') مش بيسمح بإضافة أسئلة.'; return false; }
    var f = readManualForm();
    var status = $('manualStatus');
    var errors = validateManualForm(f);
    if (errors.length) {
      status.textContent = 'السؤال ناقص — كمّل الأول: ' + errors.join('، ') + '.';
      return false;
    }
    var dup = findDup(f.question);
    var confirmRow = $('manualDupConfirmRow');
    if (dup && dup.exact) {
      status.textContent = 'السؤال ده موجود أصلًا بنفس النص (' + dup.qid + ') — مش هنضيفه تاني.';
      return false;
    }
    if (dup && !$('manualDupConfirm').checked) {
      if (confirmRow) confirmRow.hidden = false;
      status.textContent = 'السؤال شبه سؤال موجود (' + dup.qid + ') — لو دي مش تكرار، علّم المربع فوق وأضِف تاني.';
      return false;
    }
    var qid = 'MAN-' + Date.now().toString(36).toUpperCase();
    var imported = appendQuestions([normalizeQuestion({
      qid: qid, question: f.question,
      optionA: f.options.A, optionB: f.options.B, optionC: f.options.C, optionD: f.options.D, optionE: f.options.E,
      chapter: f.chapter, subtopic: f.chapter, correctOption: f.correct,
      reviewStatus: 'New', sourceAnswer: '', sourceAnswerStatus: 'Missing'
    }, f.source, 'manual-entry')], 'manual-entry');
    logActivity('أضاف سؤال يدويًا', imported[0].qid + ' — ' + f.chapter, { type: 'add', qid: imported[0].qid });
    ['manualQ', 'manualOptA', 'manualOptB', 'manualOptC', 'manualOptD', 'manualOptE', 'manualSource'].forEach(function (id) { $(id).value = ''; });
    $('manualCorrect').value = ''; $('manualChapter').value = '';
    var dc = $('manualDupConfirm'); if (dc) dc.checked = false;
    if (confirmRow) confirmRow.hidden = true;
    status.textContent = 'تمت الإضافة: ' + imported[0].qid + ' — دخل كمسودة غير معتمدة ومحتاجة مراجعة.';
    toast('تمت إضافة السؤال ' + imported[0].qid + ' كمسودة.');
    return true;
  }
  $('docFileInput').addEventListener('change', function () {
    var f = this.files[0];
    if (!f) return;
    var note = $('docNote');
    note.hidden = false;
    if (/\.pdf$/i.test(f.name)) {
      note.innerHTML = 'ملفات PDF تُستورد من قسم "استيراد أسئلة من PDF" أعلاه — ارفع الملف هناك وسيتم استخراج الأسئلة منه مباشرة.';
    } else {
      note.innerHTML = 'ملف "' + esc(f.name) + '" لا يمكن استخراجه هنا: استخراج الأسئلة من Word وحلّها وتصنيفها يحتاج سبيس Muse (السبيس الأصلي)، والمتصفح وحده لا يستطيع ذلك. ' +
        'الحل: استخرج الأسئلة في سبيس Muse ثم صدّرها JSON واستوردها هنا، أو استخدم "تنزيل قالب JSON للاستيراد" واملأه بالأسئلة.';
    }
    this.value = '';
  });
  var mSel = $('manualChapter');
  if (mSel) mSel.innerHTML = '<option value="">— اختار الشابتر —</option>' + CHAPTERS.map(function (c) { return '<option value="' + esc(c) + '">' + esc(c) + '</option>'; }).join('');
  $('manualAddBtn').addEventListener('click', function () { addManualQuestion(); });
  $('templateBtn').addEventListener('click', function () {
    var template = [{
      qid: 'NEW-001', question: 'نص السؤال هنا',
      optionA: 'اختيار أ', optionB: 'اختيار ب', optionC: 'اختيار ج', optionD: 'اختيار د',
      optionE: '', optionF: '',
      chapter: 'Serratus & Arm Ms', subtopic: 'Serratus & Arm Ms', correctOption: 'A',
      reviewStatus: 'New', sourceAnswer: '', sourceAnswerStatus: 'Missing',
      answerReason: '', notes: '', topic: '', duplicateGroup: '', duplicateType: '',
      variantNote: '', keepDecision: 'Undecided', dupDissolved: false, heldOut: false, limb: 'UL'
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
        askDestructiveConfirm('استيراد نسخة احتياطية', 'سيتم استبدال كل الأسئلة الحالية (وسلة المحذوفات) بالنسخة الاحتياطية. سيتم حفظ نسخة تلقائية من الحالة الحالية أولاً.', 'أيوه، استبدل', 'استبدل')
          .then(function (ok) {
            if (!ok) return;
            takeAutoSnapshot('قبل استيراد نسخة احتياطية', true);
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
    askDestructiveConfirm('إعادة تعيين', 'سيتم حذف كل التعديلات والاعتماد والملفات المحذوفة (بما فيها سلة المحذوفات) والرجوع لبيانات البداية الأصلية. سيتم حفظ نسخة تلقائية من الحالة الحالية أولاً.', 'أيوه، أعد التعيين', 'امسح')
      .then(function (ok) {
        if (!ok) return;
        takeAutoSnapshot('قبل إعادة التعيين', true);
        pushUndo();
        state = seedState();
        trash = [];
        currentIndex = 0; currentFile = null;
        saveState(); saveTrash(); renderAll();
        toast('تمت إعادة التعيين للبيانات الأصلية (' + qCount(state.questions.length) + ').');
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

  /* ---------- collapsed mobile menu ---------- */
  var mt = $('menuToggle');
  if (mt) mt.addEventListener('click', function () {
    var sb = document.querySelector('.sidebar');
    if (!sb) return;
    var open = sb.classList.toggle('open');
    mt.setAttribute('aria-expanded', open ? 'true' : 'false');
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
    optLabel: optLabel,
    isSmartQueueOn: function () { return smartQueue; },
    queuePriority: queuePriority,
    suggestChapter: suggestChapter,
    parseQuestionsFromText: parseQuestionsFromText,
    importPdfFile: importPdfFile,
    importPdfQuestions: importPdfQuestions,
    getSeedBank: seedBankForSync,
    decideSeed: decideSeed,
    applyRemote: applyRemote,
    setSyncStatus: setSyncStatus,
    markPending: markPending,
    clearPending: clearPending,
    // Called by sync.js when a write is refused by the rules: show the
    // persistent banner naming the action and the likely cause.
    onWriteDenied: showWriteDenied,
    // Called by sync.js when the Firebase identity or the write-access
    // check changes (sign-in/out, or the whitelist read completes):
    // the profile card and the top bar must reflect the real identity.
    onWriteAccessChanged: function () { renderProfile(); renderMe(); },
    downloadEditReport: downloadEditReport,
    isSyncSettled: function () { return syncSettled; },
    hashPin: hashPin,
    // Read-only snapshot of the identity state (for tests).
    getReviewer: function () {
      return { reviewer: reviewer, activity: clone(activity), pinResetRequests: clone(pinResetRequests) };
    },
    // Test hooks: run the activity backfill, and merge a remote activity
    // snapshot, as if Firebase had delivered it.
    _testBackfillActivity: backfillActivity,
    _testMergeActivity: mergeActivity,
    _testMergeComments: mergeComments,
    _testFindDup: findDup,
    _testSetReviewer: function (name, role) {
      reviewer = name;
      reviewersLocal[name] = reviewersLocal[name] || {};
      if (role) reviewersLocal[name].role = role;
      saveReviewersLocal();
      renderAll();
    },
    _testCreateInvite: createInvite,
    _testJoinInvite: joinWithInvite,
    _testRoleOf: roleOf,
    _testSetPipeline: setPipeline,
    _testLogAudit: logAudit,
    _testLogAgentRun: recordAgentRun,
    _testRunReasonFromResponse: runReasonFromResponse,
    // Test hook: store a reporter per-question summary on a question
    // (same path runAgentOnCurrent uses) and re-render its details.
    _testSetPerQuestion: function (qid, summary) {
      var q = state.questions.find(function (x) { return x.qid === qid; });
      if (!q) return false;
      var s = sanitizePerQuestionSummary(summary);
      if (!s) return false;
      q.perQuestion = s;
      saveState();
      renderDetails(q);
      return true;
    },
    _testJumpToQid: jumpToQid,
    // Curriculum test hooks (retrieval wiring): load the published
    // index, match an excerpt for a text + limb, import PDF-parsed
    // questions with matching, and set an excerpt on a question.
    _testLoadCurriculumIndex: loadCurriculumIndex,
    _testMatchExcerpt: async function (text, limb) {
      var index = await loadCurriculumIndex();
      return matchCurriculumExcerpt(text, limb || null, index);
    },
    _testImportPdfQuestions: importPdfQuestions,
    _testSetCurriculumExcerpt: function (qid, excerpt) {
      var q = state.questions.find(function (x) { return x.qid === qid; });
      if (!q) return false;
      q.curriculumExcerpt = sanitizeCurriculumExcerpt(excerpt);
      saveState();
      renderDetails(q);
      return q.curriculumExcerpt !== null;
    },
    _testCurriculumVersion: CURRICULUM_VERSION,
    _testDetectLimb: detectLimbFromName,
    _testAgentRuns: function () { return agentRuns.slice(); },
    _testSetAgentRunsUnavailable: function (v) { agentRunsUnavailable = !!v; renderAgents(); },
    _testIsAdminUser: isAdminUser,
    // Called by sync.js when the admin signs in/out with a real Firebase
    // Auth account: the run-log subscription needs the new identity.
    onAdminAuthChanged: function () { subscribeAgentRuns(); renderAgents(); },
    _testSetAgentEnabled: setAgentEnabled,
    _testIsAgentEnabled: isAgentEnabled,
    _testWorkerUrl: function () { return WORKER_URL; },
    _testCheckWorker: checkWorkerStatus,
    _testRunAgent: runAgentOnCurrent,
    _testRunPipeline: runPipelineOnCurrent,
    // Speedup S1 test hooks: the pipeline wave plan + gap for a
    // provider, and the ids currently running (parallel waves).
    _testPipelineWaves: pipelineWaves,
    _testPipelineGapMs: pipelineGapMs,
    _testPipelinePlan: pipelinePlan,
    _testPipelineRunning: function () { return pipelineRunning; },
    _testWorkerRunning: function () { return Object.keys(workerRunning); },
    _testGetRunProvider: getRunProvider,
    _testSetRunProvider: setRunProvider,
    _testCrosscheckOn: crosscheckOn,
    _testSetCrosscheckOn: setCrosscheckOn,
    _testGuardStatus: function () { return guardStatus; },
    _testSetGuardStatus: function (s) { guardStatus = sanitizeGuardStatus(s); guardError = ''; guardStatusFetched = true; renderAgents(); },
    _testIsGuardStopped: isGuardStopped,
    _testGetSpendCap: getSpendCap,
    _testSetSpendCap: setSpendCap,
    _testTodaySpendUsd: todaySpendUsd,
    _testSpendCapBlocks: spendCapBlocks,
    _testBatchEligible: batchEligibleQuestions,
    _testBatchPayload: batchQuestionPayload,
    _testBatchAgentIds: batchAgentIds,
    _testBuildPerQuestionSummary: buildPerQuestionSummary,
    _testBatchApply: batchApplyQuestion,
    _testSetQuestionStatus: function (qid, status) {
      var q = state.questions.find(function (x) { return x.qid === qid; });
      if (!q) return false;
      q.status = status;
      saveState();
      return true;
    },
    _testBatchCache: function () { return batchStatusCache; },
    _testSetBatchCache: function (v) { batchStatusCache = v || null; renderAgents(); },
    _testBatchCreate: batchCreate,
    _testBatchSync: batchSync,
    _testWorkerStatus: function () { return workerStatus; },
    _testAgentsList: function () { return AGENTS_UI; },
    _testCounts: counts,
    _testCountsForModule: countsForModule,
    _testIsReady: isReady,
    _testIsFormReady: isFormReady,
    _testHasAnswerSource: hasAnswerSource,
    _testNeedsDecisionBreakdown: needsDecisionBreakdown,
    _testSetModule: setModule,
    _testCurrentModule: function () { return currentModule; },
    _testAddComment: addComment,
    // Test hook: log out and clear the session (reviewer, activity,
    // requests) WITHOUT wiping the stored PIN bindings — a real logout
    // must not erase other reviewers' PINs. Then re-open the gate.
    _testResetIdentity: function () {
      reviewer = '';
      activity = [];
      pinResetRequests = [];
      loginPick = ''; adminResetPick = ''; lastPinReset = null; forgotPick = ''; lastForgotName = '';
      try {
        localStorage.removeItem(REVIEWER_KEY);
        localStorage.removeItem(SESSION_KEY);
        localStorage.removeItem(ACTIVITY_KEY);
        localStorage.removeItem(PINREQ_KEY);
      } catch (e) {}
      renderMe(); renderActivity();
      openNameGate();
    },
    // Test hook: re-arm the loading gate so tests can observe the
    // pending → settled transition deterministically.
    _testResetSyncGate: function () {
      syncSettled = false;
      document.body.classList.add('sync-pending');
      var veil = $('loadingVeil');
      if (veil) veil.hidden = false;
    }
  };
  /* ---------- identity boot ----------
   * A remembered login (localStorage session, written on PIN login)
   * restores the reviewer without asking for the PIN again — unless the
   * test hook window.MSK_SKIP_LOGIN_GATE is set, in which case sections
   * 1–14 of the smoke test run without logging in. With no valid
   * session the login gate opens on every entry. */
  loadActivity();
  loadComments();
  loadInvites();
  loadAgentFlags();
  loadAudit();
  loadAgentRuns();
  var hm = (window.location.hash || '').match(/#invite=([A-Z0-9]+)/i);
  if (hm) pendingInviteCode = hm[1].toUpperCase();
  loadPinReqs();
  loadReviewersLocal();
  renderMe();
  renderActivity();
  if (!window.MSK_SKIP_LOGIN_GATE) {
    if (!tryRestoreSession()) openNameGate();
    else validateSessionAsync();
  }
  subscribeIdentity();
  setTimeout(function () {
    if (!syncStatusReceived) {
      setSyncStatus({ mode: 'local-only', message: 'المزامنة غير متاحة حاليًا — تعمل محليًا فقط (التغييرات محفوظة في هذا المتصفح ولن تظهر في المتصفحات الأخرى).' });
    }
  }, (typeof window.MSK_SYNC_TIMEOUT_MS === 'number' ? window.MSK_SYNC_TIMEOUT_MS : 4000));
})();
