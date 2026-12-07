/* MSK Review — Firebase Realtime Database sync (shared question bank).
 * Static no-build-step site: the Firebase modular SDK (v10.12.2) is loaded
 * from the Google CDN via dynamic import. This module is optional: if the
 * CDN is unreachable, anonymous auth is not enabled, or anything else
 * fails, the site keeps working on its localStorage cache only and tells
 * the user so (app.js shows the local-only banner after a timeout).
 *
 * Data model in RTDB, path /bank:
 *   { questions: [...], trash: [...], updatedAt: <ms>, updatedBy: <anon uid> }
 * Reviewer identity lives in SIBLING nodes (never inside /bank, which
 * pushBank whole-replaces):
 *   /reviewers/{name}: { pinHash: <SHA-256 hex of the 4-digit PIN>, updatedAt }
 *   /activity/{pushKey}: { by, what, detail, time, ts, type, qid }
 *   /pinResetRequests/{pushKey}: { name, time, ts, resolved }
 *   /agent-runs/{pushKey}: { time, ts, agent, qid, decision, confidence,
 *     reason, provider, model, serverMs, usage } — admin-only by the
 *     rules (admin UID in /admins); never any key or token.
 *   /bankWriters/{uid}: true — admin-only whitelist of Firebase UIDs
 *     allowed to write /bank (created from the console, never by the
 *     client). The client only READS it, after sign-in, to show the
 *     reviewer whether this session can write yet.
 * Google sign-in (reviewers): signInWithPopup replaces the anonymous
 * session with the Google user — the session IS the Google identity,
 * never both at once. The admin keeps email sign-in; a Google sign-in
 * with the same email would create a different UID.
 * Rules (saved in the Firebase console, NOT in this repo):
 *   {".read": true, ".write": "auth != null && newData.exists()"}
 * — anyone can read; only signed-in (anonymous) users can write; a write
 * of null (a delete) is rejected, so "delete" in the app always means
 * "move to trash", never a real delete.
 * The run log is the exception: /agent-runs is readable/writable only
 * when auth != null && root.child('admins').child(auth.uid).exists()
 * (rules applied in the console; the /admins node itself is closed to
 * client reads/writes). The admin signs in below with a real Firebase
 * Auth account (email/password) so auth.uid is that stable UID — the
 * anonymous sign-in gives every visitor an auth, so it cannot tell
 * the admin apart.
 *
 * Writes are last-writer-wins on the whole /bank object. The Firebase SDK
 * queues writes made while offline and sends them on reconnect.
 * Test hook: if window.MSK_DISABLE_SYNC is truthy (used by the jsdom
 * smoke test, which has no network), this module does nothing at all and
 * the site stays in local-only mode. */

(function () {
  'use strict';

  var FB_VERSION = '10.12.2';
  var FB_BASE = 'https://www.gstatic.com/firebasejs/' + FB_VERSION + '/';
  var BANK_PATH = 'bank';
  var PRESENCE_PATH = 'presence';

  function app() { return window.MSK_APP || null; }

  function setStatus(status) {
    var a = app();
    if (a && a.setSyncStatus) a.setSyncStatus(status);
  }

  function waitForApp(timeoutMs) {
    return new Promise(function (resolve) {
      var start = Date.now();
      (function poll() {
        if (window.MSK_APP) return resolve(window.MSK_APP);
        if (Date.now() - start > timeoutMs) return resolve(null);
        setTimeout(poll, 100);
      })();
    });
  }

  async function main() {
    var a = await waitForApp(10000);
    if (!a) return; // app.js never loaded; its fallback timer handles the banner.
    if (window.MSK_DISABLE_SYNC) {
      setStatus({ mode: 'local-only', message: 'المزامنة معطّلة في هذه الصفحة — تعمل محليًا فقط.' });
      return;
    }
    var config = window.MSK_FIREBASE_CONFIG;
    if (!config || !config.databaseURL) {
      setStatus({ mode: 'local-only', message: 'المزامنة غير متاحة حاليًا — تعمل محليًا فقط (لا يوجد إعداد Firebase).' });
      return;
    }

    var fbApp, fbAuth, fbDb;
    try {
      var appMod = await import(FB_BASE + 'firebase-app.js');
      var authMod = await import(FB_BASE + 'firebase-auth.js');
      var dbMod = await import(FB_BASE + 'firebase-database.js');
      fbApp = appMod.initializeApp(config);
      fbAuth = authMod;
      fbDb = dbMod;
    } catch (e) {
      // CDN unreachable (offline / blocked): stay local-only, say so.
      setStatus({ mode: 'local-only', message: 'تعذر تحميل مكتبة Firebase (لا يوجد اتصال بالإنترنت؟) — تعمل محليًا فقط، والتغييرات محفوظة في هذا المتصفح.' });
      return;
    }

    setStatus({ mode: 'connecting', message: 'جارٍ الاتصال بالمزامنة…' });

    var auth, db;
    try {
      auth = fbAuth.getAuth(fbApp);
      db = fbDb.getDatabase(fbApp, config.databaseURL);
    } catch (e) {
      setStatus({ mode: 'local-only', message: 'تعذر تهيئة Firebase — تعمل محليًا فقط.' });
      return;
    }

    // --- sign-in: keep a persisted real (email) admin session if there
    // is one; otherwise sign in anonymously (required for writes by the
    // RTDB rules). Signing in anonymously unconditionally would clobber
    // a persisted admin session on every reload and the stable admin
    // UID would be lost, so wait for the first auth-state event (with
    // a short timeout) before deciding. ---
    var user = null;
    try {
      user = await new Promise(function (resolve) {
        var done = false;
        var unsub = null;
        try {
          unsub = fbAuth.onAuthStateChanged(auth, function (u) {
            if (done) return; done = true;
            try { if (unsub) unsub(); } catch (e) {}
            resolve(u);
          });
        } catch (e) { resolve(auth.currentUser || null); return; }
        setTimeout(function () {
          if (done) return; done = true;
          try { if (unsub) unsub(); } catch (e) {}
          resolve(auth.currentUser || null);
        }, 2000);
      });
    } catch (e) { user = auth.currentUser || null; }
    if (!user) {
      try {
        var cred = await fbAuth.signInAnonymously(auth);
        user = cred.user;
      } catch (e) {
        var code = (e && e.code) || '';
        if (code === 'auth/operation-not-allowed' || code === 'auth/admin-restricted-operation') {
          setStatus({
            mode: 'error',
            message: 'تسجيل الدخول المجهول (Anonymous) غير مفعّل في Firebase — فعّله من Firebase Console > Authentication > Sign-in method > Anonymous، ثم أعد تحميل الصفحة. حتى ذلك الحين، التغييرات محفوظة محليًا فقط.'
          });
        } else {
          setStatus({ mode: 'local-only', message: 'تعذر تسجيل الدخول للمزامنة (' + code + ') — تعمل محليًا فقط.' });
        }
        return;
      }
    }

    var uid = user.uid;
    // A Google session is NOT an admin session: Firebase reports a
    // Google user as non-anonymous too, so adminAuth must check the
    // provider, not just isAnonymous — otherwise a reviewer who signed
    // in with Google would wrongly get the admin UI (agent-runs).
    function isGoogleUser(u) {
      return !!(u && u.providerData && u.providerData.some(function (p) { return p && p.providerId === 'google.com'; }));
    }
    function isPasswordUser(u) {
      return !!(u && u.providerData && u.providerData.some(function (p) { return p && p.providerId === 'password'; }));
    }
    var googleAuth = isGoogleUser(user);
    var googleEmail = googleAuth ? (user.email || null) : null;
    var adminAuth = isPasswordUser(user);
    var adminEmail = adminAuth ? (user.email || null) : null;
    var bankRef = fbDb.ref(db, BANK_PATH);

    // --- write access: who can write /bank? ---
    // After auth settles (and after every sign-in/out), read the two
    // whitelist nodes and compute whether THIS session may write.
    // /bankWriters does not exist yet (created later from the console),
    // so a missing node reads as "cannot write yet" and never throws.
    // The client only READS /bankWriters — it never writes it.
    // Statuses: 'anonymous' (no real identity), 'unauthorized' (signed
    // in with Google but the UID is not in the write list yet), 'writer'
    // (UID in /bankWriters), 'admin' (UID in /admins).
    var writeStatus = 'anonymous';
    var canWrite = false;
    function refreshWriteAccess() {
      var myUid = uid;
      var s = window.MSK_SYNC;
      function apply(isAdmin, isWriter) {
        var st = (isAdmin || adminAuth) ? 'admin' : (isWriter ? 'writer' : (googleAuth ? 'unauthorized' : 'anonymous'));
        writeStatus = st;
        canWrite = isAdmin || adminAuth || isWriter;
        if (s) { s.canWrite = canWrite; s.writeStatus = writeStatus; }
        var a = app();
        if (a && typeof a.onWriteAccessChanged === 'function') { try { a.onWriteAccessChanged(); } catch (e) {} }
        return canWrite;
      }
      try {
        return Promise.all([
          fbDb.get(fbDb.ref(db, 'admins/' + myUid)).then(function (snap) { return snap.exists(); }).catch(function () { return false; }),
          fbDb.get(fbDb.ref(db, 'bankWriters/' + myUid)).then(function (snap) { return snap.exists(); }).catch(function () { return false; })
        ]).then(function (res) { return apply(res[0], res[1]); }).catch(function () { return apply(false, false); });
      } catch (e) {
        return Promise.resolve(apply(false, false));
      }
    }
    function notifyAuthChanged() {
      var a = app();
      if (a && typeof a.onAdminAuthChanged === 'function') { try { a.onAdminAuthChanged(); } catch (e) {} }
      if (a && typeof a.onWriteAccessChanged === 'function') { try { a.onWriteAccessChanged(); } catch (e) {} }
    }
    // One refresh after auth settles: identity first, then access.
    function refreshIdentity() {
      return refreshWriteAccess().then(function () { notifyAuthChanged(); return true; });
    }

    // --- PERMISSION_DENIED surfacing ---
    // A rules denial used to fail silently: the call sites swallow the
    // rejection and the local UI looks fine while nothing syncs. Now
    // every write reports a denial twice: the sync-status line (as
    // before) AND the app's persistent banner via onWriteDenied, which
    // names the failed action and the likely cause (not signed in with
    // Google, or the UID is not in the write list yet).
    function isDenied(err) { return !!(err && err.code === 'PERMISSION_DENIED'); }
    function reportWriteDenied(action) {
      setStatus({ mode: 'error', message: 'اترفضت الكتابة (' + action + ') — غالبًا لأن الجلسة مجهولة، أو لأنك مش مسجّل دخول بجوجل، أو الـ UID بتاعك لسه مش في قايمة الكتابة. سجّل دخول بجوجل من البروفايل وابعت الـ UID للأدمن.' });
      var a = app();
      if (a && typeof a.onWriteDenied === 'function') { try { a.onWriteDenied(action); } catch (e) {} }
    }

    // Expose the push hook app.js calls (debounced) after every local change.
    window.MSK_SYNC = {
      uid: uid,
      ready: true,
      // Admin identity: true only when signed in with a real Firebase
      // Auth account (email/password) via signInAdmin() below — the
      // anonymous sign-in above gives every visitor an auth, so it
      // cannot identify the admin. Updated on sign-in/sign-out.
      adminAuth: adminAuth,
      adminEmail: adminEmail,
      // Google identity (reviewers): true only when the current Firebase
      // session is a Google user. Write access, computed by
      // refreshWriteAccess() after auth settles and after every
      // sign-in/out: 'anonymous' | 'unauthorized' | 'writer' | 'admin'.
      googleAuth: googleAuth,
      googleEmail: googleEmail,
      canWrite: canWrite,
      writeStatus: writeStatus,
      refreshWriteAccess: refreshWriteAccess,
      pushBank: function (bank) {
        var payload = {
          questions: bank.questions || [],
          trash: bank.trash || [],
          updatedAt: Date.now(),
          updatedBy: uid
        };
        window.MSK_APP && window.MSK_APP.markPending && window.MSK_APP.markPending(true);
        return fbDb.set(bankRef, payload).catch(function (err) {
          // Permission denied (rules) or network error: the SDK retries
          // network failures itself; surface a rules error clearly.
          // A denial is terminal (no echo will ever clear the pending
          // flag), so drop the pending count too.
          if (isDenied(err)) {
            reportWriteDenied('حفظ البنك');
            var a = app();
            if (a && typeof a.clearPending === 'function') { try { a.clearPending(); } catch (e) {} }
          }
        });
      },
      // --- reviewer identity (piece 3): sibling nodes, never /bank ---
      // PINs are SHA-256 hashes (see app.js hashPin). Writes are per
      // item (push/set), never whole-node replace, so one reviewer's
      // login never overwrites another's. Resolving a request marks it
      // resolved (never a delete — the rules forbid deletes).
      getReviewerHash: function (name) {
        return fbDb.get(fbDb.ref(db, 'reviewers/' + encodeURIComponent(name))).then(function (snap) {
          var v = snap.val();
          return v ? v.pinHash : null;
        });
      },
      setReviewerHash: function (name, hash) {
        return fbDb.set(fbDb.ref(db, 'reviewers/' + encodeURIComponent(name)), { pinHash: hash, updatedAt: fbDb.serverTimestamp() }).catch(function (err) { if (isDenied(err)) reportWriteDenied('حفظ هاش الـ PIN'); throw err; });
      },
      pushActivity: function (entry) {
        var r = fbDb.push(fbDb.ref(db, 'activity'));
        /* Modular SDK: a pushed ref has no .set() method (that is the v8
         * API) — calling .set() on the ref throws "r.set is not a
         * function" and the activity never reaches Firebase.
         * Use fbDb.set(ref, value). */
        return fbDb.set(r, entry).then(function () { return r.key; }).catch(function (err) { if (isDenied(err)) reportWriteDenied('تسجيل النشاط'); throw err; });
      },
      pushComment: function (entry) {
        var r = fbDb.push(fbDb.ref(db, 'comments'));
        return fbDb.set(r, entry).then(function () { return r.key; }).catch(function (err) { if (isDenied(err)) reportWriteDenied('إضافة تعليق'); throw err; });
      },
      onComments: function (cb) {
        fbDb.onValue(fbDb.query(fbDb.ref(db, 'comments'), fbDb.limitToLast(500)), function (snap) {
          var val = snap.val() || {};
          cb(Object.keys(val).map(function (k) {
            var e = val[k] || {};
            e.id = k;
            return e;
          }));
        });
      },
      pushRole: function (name, role) {
        return fbDb.set(fbDb.ref(db, 'roles/' + encodeURIComponent(name)), { role: role, updatedAt: fbDb.serverTimestamp() }).catch(function (err) { if (isDenied(err)) reportWriteDenied('تعيين دور'); throw err; });
      },
      onRoles: function (cb) {
        fbDb.onValue(fbDb.ref(db, 'roles'), function (snap) {
          var val = snap.val() || {};
          cb(Object.keys(val).map(function (k) { return { name: decodeURIComponent(k), role: (val[k] || {}).role }; }));
        });
      },
      pushInvite: function (entry) {
        var r = fbDb.push(fbDb.ref(db, 'invites'));
        return fbDb.set(r, entry).then(function () { return r.key; }).catch(function (err) { if (isDenied(err)) reportWriteDenied('إنشاء دعوة'); throw err; });
      },
      onInvites: function (cb) {
        fbDb.onValue(fbDb.query(fbDb.ref(db, 'invites'), fbDb.limitToLast(100)), function (snap) {
          var val = snap.val() || {};
          cb(Object.keys(val).map(function (k) {
            var e = val[k] || {};
            e.id = k;
            return e;
          }));
        });
      },
      pushAgentFlag: function (id, enabled) {
        return fbDb.set(fbDb.ref(db, 'agentFlags/' + encodeURIComponent(id)), { enabled: !!enabled, updatedAt: fbDb.serverTimestamp() }).catch(function (err) { if (isDenied(err)) reportWriteDenied('تبديل وكيل'); throw err; });
      },
      onAgentFlags: function (cb) {
        fbDb.onValue(fbDb.ref(db, 'agentFlags'), function (snap) {
          var val = snap.val() || {};
          cb(Object.keys(val).map(function (k) { return { id: decodeURIComponent(k), enabled: !!(val[k] || {}).enabled }; }));
        });
      },
      pushAudit: function (entry) {
        var r = fbDb.push(fbDb.ref(db, 'audit'));
        return fbDb.set(r, entry).then(function () { return r.key; }).catch(function (err) { if (isDenied(err)) reportWriteDenied('تسجيل التدقيق'); throw err; });
      },
      onAudit: function (cb) {
        fbDb.onValue(fbDb.query(fbDb.ref(db, 'audit'), fbDb.limitToLast(200)), function (snap) {
          var val = snap.val() || {};
          cb(Object.keys(val).map(function (k) {
            var e = val[k] || {};
            e.id = k;
            return e;
          }));
        });
      },
      onActivity: function (cb) {
        fbDb.onValue(fbDb.query(fbDb.ref(db, 'activity'), fbDb.limitToLast(200)), function (snap) {
          var val = snap.val() || {};
          cb(Object.keys(val).map(function (k) {
            var e = val[k] || {};
            e.id = k;
            return e;
          }));
        });
      },
      pushPinRequest: function (req) {
        var r = fbDb.push(fbDb.ref(db, 'pinResetRequests'));
        /* Same modular-SDK rule as pushActivity: fbDb.set(ref, value),
         * never .set() on the ref — the old form threw and PIN-reset
         * requests never reached Firebase either. */
        return fbDb.set(r, req).then(function () { return r.key; }).catch(function (err) { if (isDenied(err)) reportWriteDenied('طلب إعادة تعيين PIN'); throw err; });
      },
      onPinRequests: function (cb) {
        fbDb.onValue(fbDb.ref(db, 'pinResetRequests'), function (snap) {
          var val = snap.val() || {};
          cb(Object.keys(val).map(function (k) {
            var e = val[k] || {};
            e.key = k;
            return e;
          }));
        });
      },
      resolvePinRequest: function (key) {
        return fbDb.update(fbDb.ref(db, 'pinResetRequests/' + key), { resolved: true }).catch(function (err) { if (isDenied(err)) reportWriteDenied('حل طلب إعادة تعيين'); throw err; });
      },
      // --- agent run log (Phase 1): admin-only by the rules ---
      // pushAgentRun writes one run entry (never any key or token —
      // app.js only passes response fields). onAgentRuns subscribes
      // (limit 100); a denied read surfaces PERMISSION_DENIED to the
      // error callback instead of breaking the page.
      pushAgentRun: function (entry) {
        var r = fbDb.push(fbDb.ref(db, 'agent-runs'));
        return fbDb.set(r, entry).then(function () { return r.key; }).catch(function (err) { if (isDenied(err)) reportWriteDenied('تسجيل تشغيل وكيل'); throw err; });
      },
      onAgentRuns: function (cb, onError) {
        fbDb.onValue(fbDb.query(fbDb.ref(db, 'agent-runs'), fbDb.limitToLast(100)), function (snap) {
          var val = snap.val() || {};
          cb(Object.keys(val).map(function (k) {
            var e = val[k] || {};
            e.id = k;
            return e;
          }));
        }, function (err) { if (typeof onError === 'function') onError(err); });
      },
      // Admin sign-in with a real Firebase Auth account (email +
      // password): auth.uid becomes the stable UID the /agent-runs
      // rules check against /admins. The anonymous session is replaced
      // (its UID was ephemeral). The app is notified via
      // onAdminAuthChanged so it can (re-)subscribe to /agent-runs.
      signInAdmin: function (email, password) {
        return fbAuth.signInWithEmailAndPassword(auth, email, password).then(function (cred) {
          uid = cred.user.uid;
          googleAuth = false;
          googleEmail = null;
          adminAuth = true;
          adminEmail = cred.user.email || email;
          window.MSK_SYNC.uid = uid;
          window.MSK_SYNC.googleAuth = false;
          window.MSK_SYNC.googleEmail = null;
          window.MSK_SYNC.adminAuth = true;
          window.MSK_SYNC.adminEmail = adminEmail;
          return refreshIdentity();
        });
      },
      // Google sign-in (reviewers): signInWithPopup REPLACES the
      // anonymous session — the Firebase session becomes the Google
      // user (its UID is the stable identity the future /bankWriters
      // rules check). It is NOT an admin session: adminAuth stays
      // false and the admin keeps email sign-in (a Google sign-in with
      // the same email would create a different UID).
      signInWithGoogle: function () {
        return fbAuth.signInWithPopup(auth, new fbAuth.GoogleAuthProvider()).then(function (cred) {
          uid = cred.user.uid;
          googleAuth = true;
          googleEmail = cred.user.email || null;
          adminAuth = false;
          adminEmail = null;
          window.MSK_SYNC.uid = uid;
          window.MSK_SYNC.googleAuth = true;
          window.MSK_SYNC.googleEmail = googleEmail;
          window.MSK_SYNC.adminAuth = false;
          window.MSK_SYNC.adminEmail = null;
          return refreshIdentity();
        });
      },
      // Sign out of the Google account and back to anonymous sign-in,
      // so normal reviewing keeps working with a fresh anonymous UID.
      signOutGoogle: function () {
        return fbAuth.signOut(auth).then(function () {
          return fbAuth.signInAnonymously(auth);
        }).then(function (cred) {
          uid = cred.user.uid;
          googleAuth = false;
          googleEmail = null;
          adminAuth = false;
          adminEmail = null;
          window.MSK_SYNC.uid = uid;
          window.MSK_SYNC.googleAuth = false;
          window.MSK_SYNC.googleEmail = null;
          window.MSK_SYNC.adminAuth = false;
          window.MSK_SYNC.adminEmail = null;
          return refreshIdentity();
        });
      },
      // Sign out of the admin account and back to anonymous sign-in,
      // so normal reviewing keeps working with a fresh anonymous UID.
      signOutAdmin: function () {
        return fbAuth.signOut(auth).then(function () {
          return fbAuth.signInAnonymously(auth);
        }).then(function (cred) {
          uid = cred.user.uid;
          googleAuth = false;
          googleEmail = null;
          adminAuth = false;
          adminEmail = null;
          window.MSK_SYNC.uid = uid;
          window.MSK_SYNC.googleAuth = false;
          window.MSK_SYNC.googleEmail = null;
          window.MSK_SYNC.adminAuth = false;
          window.MSK_SYNC.adminEmail = null;
          return refreshIdentity();
        });
      }
    };

    // First write-access check now that the session identity is known
    // (anonymous, Google, or admin): the profile shows the status.
    refreshWriteAccess();

    // --- connectivity indicator (RTDB's special .info/connected) ---
    var connected = false;
    fbDb.onValue(fbDb.ref(db, '.info/connected'), function (snap) {
      connected = !!snap.val();
      setStatus(connected
        ? { mode: 'online', message: 'متصل — البيانات تتزامن لحظيًا بين كل المتصفحات المفتوحة.' }
        : { mode: 'offline', message: 'غير متصل — التغييرات محفوظة محليًا وستتزامن عند عودة الاتصال.' });
    });
    window.addEventListener('online', function () {
      setStatus({ mode: 'online', message: 'عاد الاتصال — جارٍ مزامنة التغييرات…' });
    });
    window.addEventListener('offline', function () {
      setStatus({ mode: 'offline', message: 'غير متصل — التغييرات محفوظة محليًا وستتزامن عند عودة الاتصال.' });
    });

    // --- presence: one node per TAB (not per browser) ---
    // The anonymous auth uid is shared by all tabs in the same browser,
    // so keying by uid made two tabs count as one. A tab id lives in
    // sessionStorage (unique per tab) instead. Entries are heartbeat-stamped
    // and only fresh ones (< 60s) count, so stale entries from crashed
    // tabs (which the no-delete rules forbid us from removing) are ignored.
    try {
      var tabId = null;
      try {
        tabId = window.sessionStorage.getItem('msk-tab-id');
        if (!tabId) {
          tabId = 'tab-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
          window.sessionStorage.setItem('msk-tab-id', tabId);
        }
      } catch (e) {
        tabId = 'tab-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
      }
      var myPresence = fbDb.ref(db, PRESENCE_PATH + '/' + tabId);
      fbDb.onDisconnect(myPresence).remove();
      var heartbeat = function () {
        fbDb.set(myPresence, { online: true, ts: fbDb.serverTimestamp(), uid: uid });
      };
      heartbeat();
      window.setInterval(heartbeat, 15000);
      fbDb.onValue(fbDb.ref(db, PRESENCE_PATH), function (snap) {
        var val = snap.val() || {};
        var now = Date.now();
        var n = 0;
        Object.keys(val).forEach(function (k) {
          var ts = val[k] && val[k].ts;
          if (typeof ts === 'number' && now - ts < 60000) n++;
        });
        setStatus({ mode: connected ? 'online' : 'offline', onlineCount: n });
      });
    } catch (e) {
      // Presence is best-effort: if it fails, sync still works without it.
    }

    // --- seed once if /bank is empty, then listen live ---
    try {
      var snap = await fbDb.get(bankRef);
      if (!snap.exists()) {
        var decision = a.decideSeed(null);
        if (decision.seed) {
          var res = await fbDb.runTransaction(bankRef, function (current) {
            // Pure: return the seed only when the bank is still empty.
            // If another browser seeded first, current is non-null and
            // the transaction returns it unchanged (no overwrite).
            if (current == null) return decision.bank;
            return current;
          });
          if (!res.committed) {
            // Another writer won the race; the listener below will deliver it.
          }
        }
      }
    } catch (e) {
      setStatus({ mode: 'local-only', message: 'تعذر قراءة البنك المشترك — تعمل محليًا فقط.' });
      return;
    }

    // --- live sync: every change to /bank re-renders this browser ---
    fbDb.onValue(bankRef, function (snap) {
      var val = snap.val();
      if (!val) return; // bank deleted (rules forbid it) — ignore.
      a.applyRemote(val);
    });
  }

  main().catch(function () {
    setStatus({ mode: 'local-only', message: 'المزامنة غير متاحة حاليًا — تعمل محليًا فقط.' });
  });
})();
