# MSK Review — Static Website

A static (HTML/CSS/JS, no build step, no server) replica of the **MSK Review**
Space (slug `msk-review`) for reviewing Musculoskeletal (MSK) questions,
one question at a time.

## How to use

- Open `index.html` directly, or serve the folder:
  `python3 -m http.server` then open `http://localhost:8000`
- Or publish on GitHub Pages (branch `main`, folder `/ (root)`).
- **Repo URL:** https://github.com/AhmedHussien123/msk-review
- **Live site URL:** https://ahmedhussien123.github.io/msk-review/ (after GitHub Pages is enabled on branch `main`)

## Seeded data

15 questions, `ARM-001` … `ARM-015`, source **Anatomy MSK Atlas**,
source file `Anatomy_Quiz__Arm.pdf`, in `data.js` (exported from the Space
2026-11-30). All 15 start **approved** in this seed, because the team had
approved all 15 in the Space by then. Review status is `New` except
`ARM-003` and `ARM-011` = `Needs Review`.

Chapter classification is the **Space's own** (Muscles 6, Blood Supply 2,
Nerves & Dermatomes 3, Specials 4) — deliberately NOT reclassified to match
the verified Excel classification (Muscles 5 / Nerves 4 / Surface 3 / Bones 1).

## Curriculum reference

The MSK curriculum files (the answer source for verification) live in Google
Drive, folder **MSK Data** — 81 PDFs, ~870 MB, snapshot received 2026-12-03:
UL + LL anatomy books, slides and handouts, plus mock exams, previous-years
exams and answer files.

- **Drive folder:** https://drive.google.com/drive/folders/1dtzu395Qj3RbFC8EnOv_0IFjdBONebQs
- **Version note:** these files may change with batch 2031 (they were already
  modified this term). Any verification done against them must record the
  version/date used; re-run curriculum-dependent checks if a new version arrives.
- The files are NOT stored in this repo: GitHub rejects files over 100 MB,
  and 870 MB of PDFs does not belong in git.

## Features replicated from the Space

- One-question-at-a-time vertical card, RTL Arabic UI, no left-right scrolling.
- Header with progress bar and dashboard counts (total, approved, needs
  decision, needs review, disputed, duplicate groups, unclassified, held out),
  plus per-chapter counters (total + approved per chapter and sub-chapter)
  hidden until tapped.
- Source, Chapter (+ subtopic), Source Answer and its Status always visible;
  Answer_Reason and all other long details hidden behind a button.
- Correct option marked with ✓ (never red in the review card — red is only
  for the Answers Word file).
- Navigation: previous/next buttons, keyboard arrows (← = next, → = previous
  in RTL), Ctrl+Z / Cmd+Z for Undo. Filters: all / needs decision / disputed /
  needs review / duplicates / held out / approved / flagged / wrong source /
  unclassified, plus search box, chapter filter and file filter.
- Manual approval only: big Approve toggle per question; every change
  (approval, edit, file delete) is recorded in an undo stack; Undo button in
  the header restores the exact previous state.
- Edit question: stem, options A–F (4–6 options; saving with fewer than 4
  non-empty options is rejected), chapter/sub-chapter, correct option, review
  status, keep decision, notes, owner, flag.
- Duplicate group `DG-BICEPS-ORIGIN` (ARM-001 + ARM-009) side by side with
  duplicate type "Same fact, different angle", variant notes and keep/drop
  controls.
- Files section ("الملفات اللي في السبيس"), hidden by default behind a toggle;
  prominent red delete button per file with confirmation first
  ("متأكد من حذف الملف؟" → "أيوه، احذف"), soft delete restorable via Undo
  with approvals preserved; source + question count + approved count under
  each file; tapping a file filters to its questions only (banner +
  "عرض كل الملفات" to clear; tapping the same file again also clears).
  There is **no "clear all questions" button**.
- Word section of its own with two side-by-side buttons: "معاينة ملفات الوورد"
  (in-site preview, Questions and Answers versions) and "تنزيل ملفات الوورد"
  (real downloads), from **ready-to-export questions only** — approved AND
  with no open issue (not Needs Review/Disputed, no undecided duplicate
  decision, not held out) — grouped by chapter/sub-chapter, numbering
  restarting at 1 per chapter group, source under each question, correct
  option red **only** in the Answers version. Approving a question that has
  open issues is blocked (with a message naming the issues); already-approved
  questions with open issues are NOT silently un-approved, they surface as
  "معتمدة لكن فيها مشاكل مفتوحة" in the dashboard and the card, and are
  listed in the Word preview as a warning instead of entering the files.
  **Limb-aware:** one Questions file and one Answers file per limb that has
  ready questions — `MSK_UL_Questions.docx` / `MSK_UL_Answers.docx`,
  `MSK_LL_Questions.docx` / `MSK_LL_Answers.docx` (current data is UL only,
  so 2 files). The preview shows the limb and file name of each file.
  Downloads use the `docx` library from a CDN
  (`https://cdn.jsdelivr.net/npm/docx@8.5.0/build/index.umd.js`); if the
  CDN/library is unavailable, the site falls back to a Word-compatible `.doc`
  (HTML) download and says so — it never fails silently.
- **Keep/Remove affects Word export:** a duplicate-group question whose keep
  decision is `Remove` is EXCLUDED from Word preview and downloads (both
  versions) even if it is approved. `Keep` and `Undecided` are included if
  ready. The preview lists the excluded approved-but-Removed questions
  with their qids. The decision can be set from the duplicate-group view
  (Keep / Remove / Undecided buttons) or from the edit modal.
- **Trash / سلة المحذوفات:** deleting a file moves its questions (with
  approvals) into a trash stored in `localStorage` under
  `msk-review-trash-v1`, with the deletion date. The trash section lists
  trashed files with a "استرجاع" (restore) button per file; restoring puts
  the file back with questions and approvals intact — even after a reload.
  Undo (Ctrl+Z) still works in-session as before. The JSON backup also
  includes the trash; Reset clears it too.
- **Source answer editing:** the edit modal has "إجابة المصدر" (letter A–F
  or empty) and "حالة إجابة المصدر" (Missing / Correct / Wrong / Unverified).
  The card always shows Source Answer + Status. The "إجابة المصدر غلط"
  filter matches questions whose status is Wrong. No source answers are
  invented: the 15 Arm questions stay empty/Missing because the Arm file
  is unsolved in the source.
- **Dashboard definitions (same as the Space):** the headline number is
  "جاهز للتصدير" — approved AND with no open issue (reviewStatus is not
  "Needs Review"/"Disputed" AND no undecided duplicate keep decision AND
  not held out). "المعتمدة" is printed next to it, plus an explicit count
  of "معتمدة لكن فيها مشاكل مفتوحة", so the counters can no longer
  contradict each other (85/85 approved with 8 still Needs Review used to
  read as a contradiction). "محتاجة قرار" = unapproved + Disputed +
  Needs Review + undecided duplicate groups. The dashboard lists the
  remaining open issues by qid under the counters, including the
  approved-but-not-ready ones, so it can never show 100% while issues
  remain. With the current seed: 11/85 ready (13%) — ARM-003 and ARM-011
  need review, and DG-BICEPS-ORIGIN (ARM-001 + ARM-009) is still undecided.
- Arabic plural counts (1 سؤال، 2 سؤالان، 3+ أسئلة); the chapter filter
  shows only chapters that have questions; filter labels are Arabic;
  the toast sits at the top and never blocks clicks; the header follows
  the theme (light in light mode, dark in dark mode).
- Typo fixes in the seed data (originals recorded in each question's
  notes): INCORRET → INCORRECT (ARM-003), elbowjoint → elbow joint and
  intermuscularseptum → intermuscular septum (ARM-011), theforearm →
  the forearm (ARM-012), line connections → line connecting (ARM-013).
- "أضف ملف" upload: JSON import (same shape as `data.js`; imported questions
  start unapproved, source name taken from the input field).
- Share button: copies the site link (`location.href`).
- Unclassified bucket: a question with an empty/unknown chapter goes to
  "غير مصنف", with a chapter filter for it.
- Export/Import JSON backup buttons and a "reset to seeded data" button
  (with confirmation). Reset overwrites the **shared** bank with the seed
  (it never deletes it — the database rules forbid deletes).
- **Shared bank with live sync (Firebase).** See below.

## ✅ Shared bank — how sync works (read this first)

The question bank is **shared and live-synced** via Firebase Realtime
Database (project `msk-review-52ea4`, Spark free plan, no billing):

- **Data model:** one object at path `/bank`: `{ questions, trash,
  updatedAt, updatedBy }`. Every edit, approval, import, delete (to
  trash) and reset writes the whole bank there; every open browser
  listens to `/bank` and re-renders within seconds — no reload needed.
  Your current question and filters are preserved when a remote update
  arrives (the page never jumps to the top).
- **Rules** (saved in the Firebase console, not in this repo):
  `{"rules": {".read": true, ".write": "auth != null && newData.exists()"}}`
  — anyone with the link can **read**; only signed-in users can
  **write**; a write of `null` (a real delete) is **rejected**. That is
  why "delete" in the app always means "move to trash" (restorable),
  never a real delete.
- **Sign-in:** anonymous auth (`signInAnonymously`) — no accounts, no
  names, no passwords. Collaborators are anonymous; the bank records
  only an anonymous uid in `updatedBy`. If anonymous sign-in is not
  enabled in Firebase Console > Authentication > Sign-in method, the
  site shows a clear error telling you to enable it.
- **Seeding:** if `/bank` is empty on first load, it is seeded **once**
  from `data.js` (the 15 Arm questions) via a transaction, so two
  browsers opening at the same time cannot double-seed or overwrite
  each other. An existing bank is **never** overwritten by the seed.
- **Offline:** `localStorage` (`msk-review-v1` / `msk-review-trash-v1`)
  is the offline cache. The page loads from cache instantly; edits made
  offline are queued by the Firebase SDK and sent on reconnect, and the
  status line says "غير متصل — التغييرات محفوظة محليًا وستتزامن عند
  عودة الاتصال". If the Firebase CDN is unreachable, the site works on
  the cache only and shows "المزامنة غير متاحة حاليًا — تعمل محليًا
  فقط" — it never pretends to sync.
- **Presence:** a small "متصل الآن: N متصفح" count (RTDB presence,
  best-effort, one node per open tab with a 15-second heartbeat; only
  entries fresher than 60 seconds count, so stale entries from closed
  tabs are ignored). It does **not** show who is editing which question.
- **Limits, stated honestly:** writes are last-writer-wins on the whole
  bank (no per-field merge), so two people editing the *same* question
  at the *same* moment can overwrite each other; and Undo is in-session
  only — a remote update clears your local undo stack, because undoing
  a teammate's change would overwrite their work.

## What could NOT be replicated in a static site (and why)

1. **User accounts / names.** There are no accounts here — collaborators
   sign in anonymously, so the site cannot show *who* approved or edited
   a question, only that the bank changed. The Space (inside Muse) knows
   who is who; the static site does not.
2. **PDF/Word extraction, solving and classification.** In the Space, an
   uploaded PDF/DOCX is parsed, solved and classified by the Muse server.
   A browser cannot do that reliably (no PDF text/layout extraction, no
   anatomy solving, no server). The site therefore **refuses to pretend**:
   uploading a PDF/DOCX shows a clear note that extraction/solving needs
   the Muse Space, and offers a JSON import template instead.
3. **"Add file" for PDF/Word end-to-end.** Same reason as (2): only JSON
   import works in the browser.
4. **Server-side Word generation.** The Space generates `.docx` on the
   server. Here it is done client-side with the `docx` CDN library, with a
   `.doc` (HTML) fallback when the CDN is unreachable — the files are
   equivalent in content, but the generation path is different and needs
   internet for the `.docx` format.
5. **Undo across browser sessions.** The undo stack is kept in memory for
   the current page session; closing/reloading the page clears it (the
   questions themselves persist in the shared bank).
6. **Per-question presence ("who is editing what").** The site shows only
   how many browsers are online, not who is looking at which question.

## Running the tests

```bash
npm install
npm test
```

The smoke test (`tests/smoke.test.js`, jsdom) starts its own local server,
loads the page, and checks: rendering, dark default, confirm modal
Escape/backdrop/cancel, approve → undo, edit rejecting <4 options,
Keep/Remove excluding a question from the Word preview, delete → reload →
restore from trash, and the source-answer (Wrong) filter. It also checks
the Firebase plumbing **offline** (the test disables sync via
`window.MSK_DISABLE_SYNC`, so no test ever touches the real database):
the public Firebase config is present, the offline fallback banner
appears ("تعمل محليًا فقط"), `decideSeed` seeds only an empty bank and
never overwrites an existing one, `setSyncStatus` renders the online
state with the online count, and `applyRemote` replaces the bank while
keeping the user on the same question. Live two-browser sync cannot be
tested in jsdom — test it on the live site with two browsers.

## Files

| File | Purpose |
| --- | --- |
| `index.html` | Page structure (RTL Arabic UI) |
| `styles.css` | All styling (system fonts only) |
| `app.js` | All logic: review, filters, approval, undo, edit, files, Word export |
| `data.js` | Seeded question bank (15 Arm questions) |
| `firebase-config.js` | Public Firebase client config (project msk-review-52ea4) |
| `sync.js` | Firebase sync: anonymous auth, seed-once, live listener, presence |
| `tests/` | jsdom smoke test + `package.json` (devDependency: jsdom only) |
| `README.md` | This file |
| `.nojekyll` | Lets GitHub Pages serve files as-is |

## Privacy

The question bank syncs through Firebase Realtime Database (project
`msk-review-52ea4`, `https://msk-review-52ea4-default-rtdb.firebaseio.com`).
Anyone with the link can **read** the bank; writes need anonymous
sign-in (no name, no email, no password — the bank records only an
anonymous uid). `localStorage` holds only the offline cache. The only
other network requests are the `docx` library (jsDelivr CDN, used only
for `.docx` downloads) and the Firebase SDK (Google CDN). The Firebase
config in `firebase-config.js` is public client configuration, not a
secret; access is controlled by the database rules in the console.

## What changed in Dec 2026 (brainstorm plan)

- **Smart review queue + مرور list** on the dashboard; **in-question
  comments** (with a recorded final decision) and **per-reviewer progress
  per chapter**.
- **Manual add-question form** on the import view (blocks incomplete
  questions; literal/high-similarity duplicates blocked or confirmed by a
  human). Mechanical PDF extraction is intentionally not built — see
  `agents/decision-memory.json` rule DM-004.
- **Team roles** (`docs/roles.md`): Admin, Approver (Dr Omar), Reviewer,
  Uploader, Viewer — enforced in the UI and in the actions; **invite by
  link** from the profile (one-time code, no Firebase Console).
- **Agent company** (`docs/agents.md`, `agents/agents.json`,
  `agents/decision-memory.json`, `worker/`): 7 agents in pipeline order
  (Extractor → Classifier → Source/Duplicate reviewer → Solver →
  Skeptic → General Reviewer = Muse → Reporter), each with a confidence
  threshold, an audit log with reasons, a per-agent emergency stop, and a
  pipeline dashboard. The Cloudflare Worker skeleton is in `worker/`;
  deploying it needs a Cloudflare account + a Gemini key per batch
  (human steps — no keys in this repo).
- **Module template** (`modules.json`): one bank, one module filter. MSK
  is active; **EGU is a placeholder** (chapters/team/reference unknown,
  nothing invented) until MSK stabilises.
- **Shared ownership** (`docs/shared-ownership-proposal.md`): proposal
  only, not executed — moving the repo to a GitHub org and Firebase to a
  shared account needs Ahmed + Abdullrhman to decide.
