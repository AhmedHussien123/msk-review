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
  (real downloads), from **approved questions only**, grouped by
  chapter/sub-chapter, numbering restarting at 1 per chapter group, source
  under each question, correct option red **only** in the Answers version.
  **Limb-aware:** one Questions file and one Answers file per limb that has
  approved questions — `MSK_UL_Questions.docx` / `MSK_UL_Answers.docx`,
  `MSK_LL_Questions.docx` / `MSK_LL_Answers.docx` (current data is UL only,
  so 2 files). The preview shows the limb and file name of each file.
  Downloads use the `docx` library from a CDN
  (`https://cdn.jsdelivr.net/npm/docx@8.5.0/build/index.umd.js`); if the
  CDN/library is unavailable, the site falls back to a Word-compatible `.doc`
  (HTML) download and says so — it never fails silently.
- **Keep/Remove affects Word export:** a duplicate-group question whose keep
  decision is `Remove` is EXCLUDED from Word preview and downloads (both
  versions) even if it is approved. `Keep` and `Undecided` are included if
  approved. The preview lists the excluded approved-but-Removed questions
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
- **Dashboard definitions (same as the Space):** progress % is the share of
  questions with NO open issue — approved AND reviewStatus is not
  "Needs Review"/"Disputed" AND no undecided duplicate keep decision AND
  not held out. "محتاجة قرار" = unapproved + Disputed + Needs Review +
  undecided duplicate groups. The dashboard lists the remaining open
  issues by qid under the counters, so it can never show 100% while
  issues remain. With the current seed: 11/15 done (73%) — ARM-003 and
  ARM-011 need review, and DG-BICEPS-ORIGIN (ARM-001 + ARM-009) is still
  undecided.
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
  (with confirmation).
- No cloud sync of the question bank anywhere.

## ⚠️ Biggest difference from the Space — read this first

**Data is stored per browser, in `localStorage` (key `msk-review-v1`).**
Each visitor has their own copy. Approvals, edits and deletes made by Ahmed
in his browser do **NOT** appear in Abdelrahman's browser, and vice versa.
Only **code** changes (via GitHub) are shared between the team.

If you need one shared question bank that the whole team edits together and
sees live, use the original MSK Review Space in Muse — a static site cannot
do that without a server/database.

## What could NOT be replicated in a static site (and why)

1. **Shared, server-side data / live collaboration.** The Space stores
   questions in a server database, so the whole team sees the same bank and
   the same approvals. A static site has no server, so storage moved to
   `localStorage` — per browser, no sync, no presence ("who is editing
   what"). This is the fundamental limitation, stated in the app itself.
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
   questions themselves persist in `localStorage`).
6. **Team presence / shared Space link.** The Space is shared inside Muse
   with team members who have Muse. The static site has a public link anyone
   can open, but each opener gets an independent copy (see above).

## Running the tests

```bash
npm install
npm test
```

The smoke test (`tests/smoke.test.js`, jsdom) starts its own local server,
loads the page, and checks: rendering, dark default, confirm modal
Escape/backdrop/cancel, approve → undo, edit rejecting <4 options,
Keep/Remove excluding a question from the Word preview, delete → reload →
restore from trash, and the source-answer (Wrong) filter.

## Files

| File | Purpose |
| --- | --- |
| `index.html` | Page structure (RTL Arabic UI) |
| `styles.css` | All styling (system fonts only) |
| `app.js` | All logic: review, filters, approval, undo, edit, files, Word export |
| `data.js` | Seeded question bank (15 Arm questions) |
| `tests/` | jsdom smoke test + `package.json` (devDependency: jsdom only) |
| `README.md` | This file |
| `.nojekyll` | Lets GitHub Pages serve files as-is |

## Privacy

All data stays in the visitor's own browser (`localStorage`). Nothing is
sent to any server by this site (the only network request is loading the
`docx` library from the jsDelivr CDN, used only for `.docx` downloads).
