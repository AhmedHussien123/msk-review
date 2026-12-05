// Agent-company registry + decision-memory validation (no dependencies).
// Run by `npm test` after the smoke test. Fails loudly on any drift
// between the registry, the decision memory and the worker skeleton.
const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

const root = path.join(__dirname, '..');
let fails = 0;
function check(name, ok, extra) {
  if (ok) console.log('PASS — ' + name);
  else { fails++; console.log('FAIL — ' + name + (extra ? ' (' + extra + ')' : '')); }
}

const agents = JSON.parse(fs.readFileSync(path.join(root, 'agents', 'agents.json'), 'utf8'));
const memory = JSON.parse(fs.readFileSync(path.join(root, 'agents', 'decision-memory.json'), 'utf8'));
const workerSrc = fs.readFileSync(path.join(root, 'worker', 'src', 'index.js'), 'utf8');

// Registry shape: 7 active agents, stages 1-7 in order, one per stage.
check('registry has 7 active agents', Array.isArray(agents.agents) && agents.agents.length === 7, String(agents.agents && agents.agents.length));
const stages = agents.agents.map((a) => a.stage).sort((a, b) => a - b);
check('agent stages are 1..7 in order', JSON.stringify(stages) === '[1,2,3,4,5,6,7]', stages.join(','));
const ids = agents.agents.map((a) => a.id);
check('pipeline order: extractor, classifier, source-reviewer, solver, skeptic, general-reviewer, reporter',
  JSON.stringify(ids) === JSON.stringify(['extractor', 'classifier', 'source-reviewer', 'solver', 'skeptic', 'general-reviewer', 'reporter']), ids.join(','));
// Every agent: confidence threshold 0-100, a permission that is never approve/delete.
agents.agents.forEach((a) => {
  check('agent ' + a.id + ' has a confidence threshold 0-100', typeof a.confidenceThreshold === 'number' && a.confidenceThreshold >= 0 && a.confidenceThreshold <= 100, String(a.confidenceThreshold));
  check('agent ' + a.id + ' can never approve or delete', ['read-only', 'suggest', 'edit', 'recommend-approve'].indexOf(a.permissions) !== -1, a.permissions);
  check('agent ' + a.id + ' has a one-sentence job', typeof a.job === 'string' && a.job.length > 10);
});
// Skeptic sits between Solver and General Reviewer.
check('skeptic is stage 5, after solver (4) and before general-reviewer (6)',
  agents.agents.find((a) => a.id === 'skeptic').stage === 5 &&
  agents.agents.find((a) => a.id === 'solver').stage === 4 &&
  agents.agents.find((a) => a.id === 'general-reviewer').stage === 6);
// General Reviewer is Muse / زعتر.
check('general-reviewer model is Muse', agents.agents.find((a) => a.id === 'general-reviewer').model === 'Muse');
// Deferred agents: exactly the 3 the user deferred, each with an unblock condition.
check('3 deferred agents', Array.isArray(agents.deferred) && agents.deferred.length === 3, String(agents.deferred && agents.deferred.length));
agents.deferred.forEach((d) => {
  check('deferred agent ' + d.id + ' has an unblock condition', typeof d.blockedBy === 'string' && d.blockedBy.length > 5, d.blockedBy);
});
check('deferred agents are reviewer-agent, terminology, difficulty',
  JSON.stringify(agents.deferred.map((d) => d.id).sort()) === JSON.stringify(['difficulty', 'reviewer-agent', 'terminology']));
// No API keys anywhere in the registry.
check('registry contains no API key', !JSON.stringify(agents).toLowerCase().includes('api_key') || !/api[_-]?key["']?\s*:\s*"[^"]+"/i.test(JSON.stringify(agents)), '');
// Decision memory: every rule has an id, a source, a date and a reason.
check('decision memory has rules', Array.isArray(memory.rules) && memory.rules.length >= 1, String(memory.rules && memory.rules.length));
memory.rules.forEach((r) => {
  check('rule ' + r.id + ' has rule text + source + date + reason',
    typeof r.rule === 'string' && r.rule.length > 10 && typeof r.source === 'string' && r.source.length > 0 &&
    /^\d{4}-\d{2}-\d{2}$/.test(r.date || '') && typeof r.reason === 'string' && r.reason.length > 5, r.id);
  check('rule ' + r.id + ' applies to known agents only',
    Array.isArray(r.appliesTo) && r.appliesTo.every((x) => ids.indexOf(x) !== -1), (r.appliesTo || []).join(','));
});
check('decision memory records the mechanical-extraction rejection',
  memory.rules.some((r) => r.rule.indexOf('Mechanical PDF extraction') !== -1 || r.rule.indexOf('regex') !== -1));
check('decision memory records that final approval is human',
  memory.rules.some((r) => r.rule.indexOf('Final approval') !== -1 && r.rule.indexOf('human') !== -1));
// Worker skeleton: parses, mentions the first 3 agents, enforces the
// confidence rule and the emergency stop, and never contains a key.
try {
  execSync('node --check ' + path.join(root, 'worker', 'src', 'index.js'), { stdio: 'pipe' });
  check('worker/src/index.js parses', true);
} catch (e) {
  check('worker/src/index.js parses', false, String(e.message).slice(0, 120));
}
check('worker handles all 7 agents', ['extractor', 'classifier', 'source-reviewer', 'solver', 'skeptic', 'general-reviewer', 'reporter'].every((id) => workerSrc.includes("'" + id + "'") || workerSrc.includes('"' + id + '"') || workerSrc.includes(id)));
check('worker has no NOT_IMPLEMENTED_YET gate left', !workerSrc.includes('NOT_IMPLEMENTED_YET'));
check('worker routes the general-reviewer brief to Muse (no model call)', workerSrc.includes('General Reviewer is Muse') && workerSrc.includes('general-reviewer'));
check('worker enforces the confidence rule', workerSrc.includes('applyConfidenceRule') && workerSrc.includes('confidenceThreshold'));
check('worker reads the GEMINI_API_KEY secret from env (fetch takes env)', workerSrc.includes('async fetch(request, env)') && workerSrc.includes("GEMINI_KEY_ENVS = keyEnvNames('GEMINI_API_KEY')") && workerSrc.includes('env[names[i]]'));
check('worker supports the x-gemini-key header', workerSrc.includes("x-gemini-key"));
check('worker calls gemini-3.6-flash, never the retired gemini-2.0-flash', workerSrc.includes("GEMINI_MODEL = 'gemini-3.6-flash'") && !/GEMINI_(FALLBACK_)?MODEL = 'gemini-2\.0-flash'/.test(workerSrc));
check('worker retries a 404 model with gemini-3.5-flash-lite', workerSrc.includes('gemini-3.5-flash-lite') && workerSrc.indexOf('HTTP 404') !== -1);
check('worker MODEL_ERROR carries the full Gemini error body', workerSrc.includes('bodyText') && workerSrc.indexOf('Gemini request failed with HTTP') !== -1);
check('worker /run response carries provider, model, serverMs and usage', workerSrc.includes('provider:') && workerSrc.includes('serverMs') && workerSrc.includes('usageMetadata') && workerSrc.includes('promptTokenCount') && workerSrc.includes('candidatesTokenCount') && workerSrc.includes('thoughtsTokenCount') && workerSrc.includes('cachedContentTokenCount'));
check('worker general-reviewer trace has no model call: model null, usage null', workerSrc.includes('model: null') && workerSrc.includes('usage: null'));
check('worker requires the shared run token on /run (fail closed)', workerSrc.includes('WORKER_TOKEN') && workerSrc.includes('x-worker-token') && workerSrc.includes('WORKER_TOKEN_NOT_SET'));
check('worker also accepts a second run token (WORKER_TOKEN_2)', workerSrc.includes('WORKER_TOKEN_2'));
check('worker rate-limits /run per IP', workerSrc.includes('RATE_LIMITED') && workerSrc.includes('RATE_LIMIT_PER_MINUTE'));
check('worker preflight allows the x-worker-token header', workerSrc.includes('x-worker-token') && workerSrc.indexOf('Access-Control-Allow-Headers') !== -1);
const appSrc = fs.readFileSync(path.join(root, 'app.js'), 'utf8');
check('site sends the worker token header on /run', appSrc.includes("'x-worker-token'"));
check('site keeps the worker token in localStorage, never hardcoded', appSrc.includes('msk-review-worker-token-v1') && !/WORKER_TOKEN\s*=\s*['"][^'"]+['"]/.test(appSrc));
check('worker answers CORS preflight (OPTIONS) for the site origin', workerSrc.includes("request.method === 'OPTIONS'") && workerSrc.includes('Access-Control-Allow-Origin'));
check('worker CORS is restricted to the site origin, never *', workerSrc.includes('https://ahmedhussien123.github.io') && workerSrc.indexOf("'Access-Control-Allow-Origin': '*'") === -1 && workerSrc.indexOf('"Access-Control-Allow-Origin": "*"') === -1);
check('worker enforces the emergency stop', workerSrc.includes('agentStopped') && workerSrc.includes('disabledAgents'));
check('worker validates audit entries (reason required)', workerSrc.includes('validateAuditEntry') && workerSrc.includes('reason is required'));
check('worker contains no API key literal', !/sk-[A-Za-z0-9]{10,}|AIza[0-9A-Za-z_-]{10,}/.test(workerSrc));

// Module template (phase 7): modules.json.
const modules = JSON.parse(fs.readFileSync(path.join(root, 'modules.json'), 'utf8'));
check('modules.json has MSK + EGU', Array.isArray(modules.modules) && modules.modules.length === 2, String(modules.modules && modules.modules.length));
const msk = modules.modules.find((m) => m.id === 'MSK');
const egu = modules.modules.find((m) => m.id === 'EGU');
check('MSK module is active with Dr Omar 15 chapters in order',
  msk && msk.status === 'active' && JSON.stringify(msk.chapters) === JSON.stringify(['Bones', 'Pectoral Ms', 'Back Ms', 'Scapular Ms', 'Serratus & Arm Ms', 'Flexors of FA', 'Extensors of FA', 'Hand Ms', 'Joints', 'Arteries', 'Veins', 'Lymphatics', 'Nerves & Dermatomes', 'Specials', 'Surface anatomy & clinical & N injuries']));
check('EGU module is a placeholder: planned, no invented chapters', egu && egu.status === 'planned' && Array.isArray(egu.chapters) && egu.chapters.length === 0, egu ? egu.status : 'missing');
check('EGU placeholder says what is unknown', egu && typeof egu.note === 'string' && egu.note.length > 10);
check('MSK module records the open items (LL list, embryology, reference)',
  msk && typeof msk.note === 'string' && msk.note.indexOf('LL') !== -1);

// Phase 1 part 2 (site): admin gating, agent run log, admin Auth.
const syncSrc = fs.readFileSync(path.join(root, 'sync.js'), 'utf8');
const htmlSrc = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
check('agents nav is hidden for non-admins (applyAgentGating)', appSrc.includes('applyAgentGating') && appSrc.includes('[data-view="agents"]') && appSrc.includes('hidden = !show'));
check('showView redirects non-admins away from the agents view', appSrc.includes("view === 'agents'") && appSrc.includes("canDo('agents')"));
check('run log lives in /agent-runs with a local mirror capped at 100', appSrc.includes('agent-runs') && appSrc.includes('msk-review-agent-runs-v1') && appSrc.includes('AGENT_RUNS_MAX = 100'));
check('run log records provider, model, serverMs and full usage incl. thoughts', appSrc.includes('thoughts') && appSrc.includes('serverMs') && appSrc.includes('cached'));
check('failed runs are logged too (decision error)', appSrc.includes("decision: 'error'"));
check('agent-runs subscription is admin-only and handles PERMISSION_DENIED', appSrc.includes('subscribeAgentRuns') && appSrc.includes('agentRunsUnavailable') && syncSrc.includes('onAgentRuns') && syncSrc.includes('onError'));
check('sync pushes run entries to /agent-runs', syncSrc.includes('pushAgentRun') && syncSrc.includes("'agent-runs'"));
check('admin signs in with real Firebase Auth (email/password)', syncSrc.includes('signInWithEmailAndPassword') && syncSrc.includes('signInAdmin'));
check('admin sign-out restores anonymous sign-in', syncSrc.includes('signOutAdmin') && syncSrc.includes('signInAnonymously'));
check('persisted admin session is not clobbered by anonymous sign-in', syncSrc.includes('onAuthStateChanged'));
check('agents view has a run history with expandable rows', htmlSrc.includes('agentRunsLog') && appSrc.includes('<details'));
check('agents view has an admin sign-in card', htmlSrc.includes('adminEmailInput') && htmlSrc.includes('adminSignInBtn') && htmlSrc.includes('adminAuthStatus'));
check('run log copy never presents model agreement as proof of correctness', htmlSrc.includes('مش دليل صحة'));
// The run-log entry builder only copies response fields — it never
// touches the worker token.
const recStart = appSrc.indexOf('function recordAgentRun');
const recEnd = appSrc.indexOf('\n  function ', recStart + 10);
const recBody = recStart !== -1 ? appSrc.slice(recStart, recEnd === -1 ? recStart + 2000 : recEnd) : '';
check('run log entry builder never touches the worker token', recBody.length > 100 && recBody.indexOf('getWorkerToken') === -1 && recBody.indexOf('WORKER_TOKEN') === -1, String(recBody.length));

// Agents redesign (charcoal + teal): the approved preview, ported as design.
const stylesSrc = fs.readFileSync(path.join(root, 'styles.css'), 'utf8');
check('agents page has a token panel (x-worker-token, admin-only, state badge)', htmlSrc.includes('workerTokenInput') && htmlSrc.includes('x-worker-token') && htmlSrc.includes('tokenState') && appSrc.includes('data-worker-token-clear'));
check('run log shows provider, model, tokens and cost columns', htmlSrc.includes('run-head') && htmlSrc.includes('التكلفة') && htmlSrc.includes('المزوّد') && htmlSrc.includes('النموذج') && appSrc.includes('runCostText'));
check('run cost is recorded per run and shown with 4 decimals ($0.0000 free plan)', appSrc.includes('costUsd') && appSrc.includes("toFixed(4)") && appSrc.includes("'$' + runCostUsd(r)"));
check('agents page has the error-states panel (401 / 503 / network / loading)', htmlSrc.includes('WORKER_TOKEN_NOT_SET') && htmlSrc.includes('NO_API_KEY') && htmlSrc.includes('UNAUTHORIZED') && htmlSrc.includes('NETWORK / CORS') && htmlSrc.includes('RUNNING'));
// Phase 2 site: the Worker cost guard replaces the site-side stop
// (PR #40's /guard/* endpoints are the enforcement now).
check('Worker cost guard replaces the site-side stop (stop/start/cap/status via the Worker)', appSrc.includes('fetchGuardStatus') && appSrc.includes("'/guard/stop'") && appSrc.includes("'/guard/start'") && appSrc.includes("'/guard/cap'") && appSrc.includes("'/guard/status'") && appSrc.includes('data-guard-toggle') && appSrc.includes('data-guard-cap-save') && appSrc.includes('isGuardStopped') && !appSrc.includes('isProviderStopped') && !appSrc.includes('PROVIDER_STOP_KEY') && !appSrc.includes('data-provider-toggle'));
check('a stopped forced provider blocks the run site-side (Auto lets the Worker fail over)', appSrc.includes("selProvider !== 'auto' && isGuardStopped(selProvider)"));
check('daily spend cap exists and gates runs site-side', appSrc.includes('getSpendCap') && appSrc.includes('setSpendCap') && appSrc.includes('spendCapBlocks') && appSrc.includes('todaySpendUsd') && appSrc.includes('data-spend-cap-save') && appSrc.includes('SPEND_CAP_KEY'));
check('spaced pipeline runner exists (13s gaps, respects the 5/min limit)', appSrc.includes('runPipelineOnCurrent') && appSrc.includes('13000') && appSrc.includes('data-pipeline-run') && appSrc.includes('pipelineRunning'));
check('stat band carries the honest red 0-source line next to the approved count', appSrc.includes('ليهم مصدر إجابة مسجل') && appSrc.includes('renderAgentsStats'));
check('agents grid is 2 columns with a full-width Phase 2 placeholder', stylesSrc.includes('#view-agents .agents') && stylesSrc.includes('repeat(2,minmax(0,1fr))') && stylesSrc.includes('grid-column:1/-1'));
check('collapsed mobile menu exists (menu button + hidden nav until opened)', htmlSrc.includes('menuToggle') && stylesSrc.includes('.menu-toggle') && stylesSrc.includes('.sidebar:not(.open)') && appSrc.includes("classList.toggle('open')"));
check('full shortcuts: T deletes in review, / focuses log search, Esc clears log filters', appSrc.includes("act === 't'") && appSrc.includes("clickBtn('delBtn')") && appSrc.includes("e.key === '/'") && appSrc.includes('clearLogFilters') && htmlSrc.includes('<kbd>Del</kbd><kbd>T</kbd>'));
check('theme toggle has no keyboard shortcut any more (T is delete)', !appSrc.includes("act === 't') { e.preventDefault(); $('themeBtn')"));
check('guide no longer lists T as the theme toggle', !htmlSrc.includes('الوضع الليلي / الفاتح'));
check('no preview chrome ships (no design-preview bar, no non-admin simulate button)', !htmlSrc.includes('gateBtn') && !htmlSrc.includes('معاينة تصميم') && !htmlSrc.includes('محاكاة: شوفها كغير أدمن'));
check('no preview demo data ships (no Ibrahim IBR- questions in the bank)', !htmlSrc.includes('IBR-') && !appSrc.includes('IBR-'));
check('agents page has live stat band, pipeline panel, health aside, 429 alert and log filters', htmlSrc.includes('agentsStats') && htmlSrc.includes('agentsPipeline') && htmlSrc.includes('agentsHealth') && htmlSrc.includes('agentsAlert429') && htmlSrc.includes('logSearch') && htmlSrc.includes('logFoot') && htmlSrc.includes('pipelineRunBtn'));
check('charcoal + teal theme is in place (dark bg #0F1113, teal accents)', stylesSrc.includes('--bg:#0F1113') && stylesSrc.includes('#2FE0C5') && stylesSrc.includes('#15C2A8'));
check('pinned test theme values are untouched (dark --card, --text, --topbar-bg; light --topbar-bg)', stylesSrc.includes('--card:#1a212a') && stylesSrc.includes('--text:#e9eef3') && stylesSrc.includes('--topbar-bg:#0b1a26') && stylesSrc.includes('--topbar-bg:#dbe9f3'));

// Phase 2 site (section 37): provider picker, cross-check display,
// daily usage vs caps, guard controls (admin + token gated).
check('provider picker exists with Auto default (Gemini, then Groq, then OpenRouter)', htmlSrc.includes('runProviderSelect') && htmlSrc.includes('value="auto"') && htmlSrc.includes('value="gemini"') && htmlSrc.includes('value="groq"') && htmlSrc.includes('value="openrouter"') && htmlSrc.includes('تلقائي — Gemini ثم Groq ثم OpenRouter') && appSrc.includes('RUN_PROVIDER_KEY') && appSrc.includes("RUN_PROVIDERS = ['auto', 'gemini', 'groq', 'openrouter']"));
check('run body sends the picked provider and the cross-check flag', appSrc.includes('runBody.provider = selProvider') && appSrc.includes('runBody.crosscheck = true') && appSrc.includes('body: JSON.stringify(runBody)'));
check('cross-check toggle exists and is stored per device', htmlSrc.includes('runCrosscheck') && htmlSrc.includes('مقارنة بين مزودين') && appSrc.includes('RUN_CROSSCHECK_KEY') && appSrc.includes('function crosscheckOn()'));
check('cross-check display shows both legs, agreement and the honesty line', appSrc.includes('sanitizeCrosscheck') && appSrc.includes('crosscheckHtml') && appSrc.includes('agreementNote') && appSrc.includes('CROSSCHECK_HONESTY_AR') && appSrc.includes('متفقان') && appSrc.includes('مختلفان') && appSrc.includes('مش قابل للمقارنة'));
check('usage summary shows the three daily caps (Gemini 20, Groq 1000, OpenRouter 50)', appSrc.includes('GUARD_DEFAULT_CAPS = { gemini: 20, groq: 1000, openrouter: 50 }') && appSrc.includes('طلب اليوم'));
check('run log keeps all 10 columns', htmlSrc.includes('run-head') && ['الوقت', 'الوكيل', 'السؤال', 'الحالة', 'الثقة', 'الزمن', 'المزوّد', 'النموذج', 'التوكنز', 'التكلفة'].every((h) => htmlSrc.includes(h)));
check('guard error text covers the missing KV binding', appSrc.includes('GUARD_STORE_UNAVAILABLE') && appSrc.includes('MSK_GUARD_KV'));
check('cross-check runs are recorded with their legs in the log entry', appSrc.includes('crosscheck: crosscheck') && appSrc.includes('crosscheck: sanitizeCrosscheck'));
// Guard stop/cap bodies must be admin-gated and token-gated.
const gsStart = appSrc.indexOf('function setGuardStopped');
const gsEnd = appSrc.indexOf('\n  function ', gsStart + 10);
const gsBody = gsStart !== -1 ? appSrc.slice(gsStart, gsEnd === -1 ? gsStart + 1500 : gsEnd) : '';
const gcStart = appSrc.indexOf('function setGuardCap');
const gcEnd = appSrc.indexOf('\n  function ', gcStart + 10);
const gcBody = gcStart !== -1 ? appSrc.slice(gcStart, gcEnd === -1 ? gcStart + 1500 : gcEnd) : '';
check('guard stop/cap are admin-gated and token-gated', gsBody.indexOf("canDo('agents')") !== -1 && gcBody.indexOf("canDo('agents')") !== -1 && gsBody.indexOf('getWorkerToken()') !== -1 && gcBody.indexOf('getWorkerToken()') !== -1, String(gsBody.length + '/' + gcBody.length));
const grStart = appSrc.indexOf('function guardRowsHtml');
const grEnd = appSrc.indexOf('\n  function ', grStart + 10);
const grBody = grStart !== -1 ? appSrc.slice(grStart, grEnd === -1 ? grStart + 3000 : grEnd) : '';
check('guard buttons render disabled without admin or loaded status', grBody.length > 500 && grBody.indexOf('canAct') !== -1 && grBody.indexOf('disabled') !== -1, String(grBody.length));

// Run-log reason (section 38): the expanded row shows the agent's
// decision text — top-level reason, else the Reporter's report,
// else the Skeptic's break proofs. Runs with no reason text (the
// Extractor, and runs recorded before this change) keep the note.
check('run reason helper prefers reason, then report, then break proofs', appSrc.includes('function runReasonFromResponse') && appSrc.includes('data.reason') && appSrc.includes('res.report') && appSrc.includes('res.breaks') && appSrc.includes('proofs.join'));
check('run completion passes the Worker result through', appSrc.includes('result: data && data.result'));
check('run log entry stores the derived reason', appSrc.includes('reason: runReasonFromResponse(outcome)'));
check('run log entry stores no raw result object (sanitized details only)', recBody.indexOf('result:') === -1 && recBody.indexOf('details: sanitizeRunDetails(outcome)') !== -1, String(recBody.length));
check('cross-check legs derive their reason the same way', appSrc.includes('clean.reason = runReasonFromResponse(leg)'));
check('expanded row still escapes the reason and keeps the old note fallback', appSrc.includes("esc(r.reason || 'من غير سبب مكتوب')"));

// Approved agent prompts (section 39): the draft prompts are wired
// into the Worker verbatim with the shared block + decision memory,
// the new output fields are stored and displayed, the review gate is
// enforced in code, and per-question summaries live on the question.
check('shared block opens every prompt (11 rules, advise-only)', workerSrc.includes('You ADVISE ONLY') && workerSrc.includes('never approve,') && workerSrc.includes('never invent a reference') && workerSrc.includes('Agreement between two models is agreement') && workerSrc.includes('consult the decision-memory rules') && (workerSrc.match(/buildPrompt\('/g) || []).length === 6);
check('decision-memory rules are injected into the prompts (DM-001–DM-007)', workerSrc.includes('DECISION_MEMORY') && workerSrc.includes('DM-001') && workerSrc.includes('DM-007') && workerSrc.includes('dmRulesText') && workerSrc.includes('NOT trusted') && workerSrc.includes('Mechanical PDF extraction with regex is REJECTED'));
check('extractor prompt is the approved draft (text + filename, extracted-raw)', workerSrc.includes('extracted-raw') && workerSrc.includes("input.originalFile || 'unknown'") && workerSrc.includes('missing-option') && workerSrc.includes('cut by the question text itself'));
check('classifier prompt is the approved draft (identified, candidate chapters, UL chapters)', workerSrc.includes('candidateChapters') && workerSrc.includes('identified') && workerSrc.includes('Nerve injuries go in the last chapter') && workerSrc.includes('Embryology has NO separate chapter'));
check('source-reviewer prompt is the approved draft (original file, unverified notes)', workerSrc.includes('unverifiedNotes') && workerSrc.includes('"originalFile"') && workerSrc.includes('never invent a file'));
check('solver prompt is the approved draft (verification, untrusted key, changes)', workerSrc.includes('"verification"') && workerSrc.includes('curriculumRef') && workerSrc.includes('"source-key"') && workerSrc.includes('UNTRUSTED') && workerSrc.includes('Never guess'));
check('skeptic prompt is the approved draft (breaks the solution, solutionVerified)', workerSrc.includes('unsupported-or-wrong-answer') && workerSrc.includes('unverified-solution') && workerSrc.includes('solutionVerified') && workerSrc.includes('re-solve it yourself'));
check('reporter prompt is the approved draft (perQuestion + overall report)', workerSrc.includes('perQuestion') && workerSrc.includes('finalStatus') && workerSrc.includes('final report needs'));
check('unverified or broken questions route to a human (decision 12)', workerSrc.includes('parsed.verified === false') && workerSrc.includes('parsed.solutionVerified === false') && workerSrc.includes("parsed.verdict === 'break'"));
check('general-reviewer brief carries the decision-memory rules', workerSrc.includes('decisionMemoryRules: DECISION_MEMORY.map'));
check('site passes original file + source type with every question (decision 6)', appSrc.includes('input.originalFile = q.sourceFile') && appSrc.includes('input.sourceType = q.sourceType'));
check('run log stores the sanitized details and merges/backfills them', appSrc.includes('details: sanitizeRunDetails(outcome)') && appSrc.includes('details: sanitizeRunDetails(e)') && appSrc.includes('details: r.details || null'));
check('expanded run row shows the status, what was verified and whether the solution was confirmed', appSrc.includes('runDetailsHtml(r.details)') && appSrc.includes('الحالة: ') && appSrc.includes('تم التحقق من: ') && appSrc.includes('الحل مؤكد: ') && appSrc.includes('التعديلات: '));
check('review gate blocks reported/done without review + human approval (decision 10)', appSrc.includes('function reviewGateAllows') && appSrc.includes("stage !== 'reported' && stage !== 'done'") && appSrc.includes('if (!q.approved) return false') && appSrc.includes('if (!reviewGateAllows(q, stage)) return false'));
check('reporter per-question summary is stored on the question record (decision 11)', appSrc.includes('function storePerQuestionSummary') && appSrc.includes('q.perQuestion = summary') && appSrc.includes('storePerQuestionSummary(q, data.result)') && appSrc.includes('q.perQuestion = q.perQuestion || null'));
check('review screen shows the per-question summary in the details panel', appSrc.includes('perQuestionSummaryHtml(q.perQuestion)') && appSrc.includes('ملخص الوكلاء للسؤال'));
const regExt = (agents.agents || []).find((a) => a.id === 'extractor');
check('registry extractor input is text + original filename (decision 9)', !!regExt && regExt.input.indexOf('Text + original filename') !== -1);

// 40. Retrieval wiring: the curriculum index is published with the
// site, the matcher + loader live in app.js, excerpts travel to the
// three verifying agents only, and the Worker appends the reference
// block to those three prompts.
const idxDir = path.join(root, 'curriculum-index', '2026-12-03');
const idxMeta = JSON.parse(fs.readFileSync(path.join(idxDir, 'index-meta.json'), 'utf8'));
check('curriculum index meta: 16 files, 1603 chunks, version 2026-12-03', idxMeta.totals.files === 16 && idxMeta.totals.chunks === 1603 && idxMeta.version === '2026-12-03', JSON.stringify(idxMeta.totals));
const idxFiles = fs.readdirSync(idxDir).filter((f) => f !== 'index-meta.json');
check('curriculum index has 16 shards + meta (17 files)', idxFiles.length === 16, String(idxFiles.length));
let idxTerms = {};
let idxChunks = 0;
idxFiles.forEach((f) => {
  const shard = JSON.parse(fs.readFileSync(path.join(idxDir, f), 'utf8'));
  idxChunks += (shard.chunks || []).length;
  Object.keys(shard.terms || {}).forEach((t) => { idxTerms[t] = true; });
});
check('curriculum index shards hold 1603 chunks and 4591 terms', idxChunks === 1603 && Object.keys(idxTerms).length === 4591, idxChunks + ' chunks, ' + Object.keys(idxTerms).length + ' terms');
check('curriculum index shards are small enough for one lookup each', idxFiles.every((f) => fs.statSync(path.join(idxDir, f)).size <= 300 * 1024), '');
check('site has the curriculum loader + matcher + limb filter', appSrc.includes('function loadCurriculumIndex') && appSrc.includes('function matchCurriculumExcerpt') && appSrc.includes('function detectLimbFromName') && appSrc.includes('CURRICULUM_INDEX_BASE') && appSrc.includes("CURRICULUM_VERSION = '2026-12-03'"));
check('matcher has the college boost and the phrase bonus', appSrc.includes('CURRICULUM_COLLEGE_BOOST') && appSrc.includes('CURRICULUM_PHRASE_BONUS') && appSrc.includes('1.25') && appSrc.includes('10'));
check('import attaches excerpts and normalize sanitizes them', appSrc.includes('function attachCurriculumExcerpts') && appSrc.includes('await attachCurriculumExcerpts(normalized)') && appSrc.includes('q.curriculumExcerpt = sanitizeCurriculumExcerpt(q.curriculumExcerpt)'));
check('run sends the excerpt only to solver/skeptic/source-reviewer', appSrc.includes("var EXCERPT_AGENTS = ['solver', 'skeptic', 'source-reviewer']") && appSrc.includes('input.curriculumExcerpt = q.curriculumExcerpt.excerpt') && appSrc.includes('input.curriculumExcerptMissing = true') && appSrc.includes('input.curriculumVersion = CURRICULUM_VERSION'));
check('run log stores the curriculum version + excerpt use + citation', appSrc.includes('curriculumVersion: (outcome && outcome.curriculumVersion) || null') && appSrc.includes('curriculumExcerptUsed: outcome && outcome.curriculumExcerptUsed === true') && appSrc.includes('curriculumVersion: e.curriculumVersion || null') && appSrc.includes('curriculumVersion: r.curriculumVersion || null'));
check('expanded run row shows the excerpt line', appSrc.includes('function runExcerptLine') && appSrc.includes('مقتطف المنهج: مستخدم') && appSrc.includes('مقتطف المنهج: غير موجود') && appSrc.includes('مقتطف المنهج: غير مطلوب لهذا الوكيل'));
check('details panel shows the excerpt with edit + two-click clear', appSrc.includes('function curriculumExcerptHtml') && appSrc.includes('لا يوجد مقتطف من المنهج') && appSrc.includes('function saveCurriculumExcerpt') && appSrc.includes('تأكيد المسح؟') && !appSrc.includes('confirm('));
check('worker appends the curriculum reference block to exactly the 3 verifying agents', (workerSrc.match(/\+ curriculumReferenceBlock\(input\)/g) || []).length === 3 && workerSrc.includes("var CURRICULUM_VERSION = '2026-12-03'") && workerSrc.includes('Curriculum reference: none attached'));
check('worker echoes the curriculum version on run responses', workerSrc.includes('out.curriculumVersion = (body && body.input && body.input.curriculumVersion) || CURRICULUM_VERSION'));
const regSolver = (agents.agents || []).find((a) => a.id === 'solver');
const regSkeptic = (agents.agents || []).find((a) => a.id === 'skeptic');
const regSrcRev = (agents.agents || []).find((a) => a.id === 'source-reviewer');
check('registry solver/skeptic/source-reviewer inputs mention the curriculum excerpt', !!regSolver && !!regSkeptic && !!regSrcRev && regSolver.input.indexOf('curriculum excerpt') !== -1 && regSkeptic.input.indexOf('curriculum excerpt') !== -1 && regSrcRev.input.indexOf('curriculum excerpt') !== -1);
check('registry classifier input does not mention the curriculum excerpt', (agents.agents || []).find((a) => a.id === 'classifier').input.indexOf('curriculum excerpt') === -1);

// 41. Batch runner: one Worker cron tick per agent step; the site
//     creates, monitors and applies; the Worker never writes to
//     Firebase; no question is auto-approved.
const batch = agents.batch || {};
check('registry has a batch object with the cron + tick', !!batch && batch.cron === '* * * * *' && batch.tick === 'one agent step per invocation' && batch.driver && batch.driver.indexOf('Cron Trigger') !== -1, JSON.stringify(batch && { cron: batch.cron, tick: batch.tick }));
check('batch agents are the 5 per-question agents in stage order, no crosscheck (extractor excluded — it runs at import, Speedup S1; reporter excluded — it runs once per batch, Speedup S2)', JSON.stringify(batch.agents || []) === JSON.stringify(['classifier', 'source-reviewer', 'solver', 'skeptic', 'general-reviewer']) && batch.crosscheck === false && typeof batch.agentsNote === 'string' && batch.agentsNote.indexOf('extractor') !== -1 && batch.agentsNote.indexOf('reporter') !== -1 && typeof batch.reporter === 'string' && batch.reporter.indexOf('once per batch') !== -1, JSON.stringify(batch.agents));
check('batch eligibility excludes approved/removed/needs-human/held-out/review-stage', typeof batch.eligibility === 'string' && batch.eligibility.indexOf('not approved') !== -1 && batch.eligibility.indexOf('not removed') !== -1 && batch.eligibility.indexOf('not needs-human') !== -1 && batch.eligibility.indexOf('not held-out') !== -1 && batch.eligibility.indexOf("before 'review'") !== -1, String(batch.eligibility));
check('batch review gate: no reported/done without human approval', typeof batch.reviewGate === 'string' && batch.reviewGate.indexOf('without human approval') !== -1 && batch.reviewGate.indexOf('never auto-approved') !== -1, String(batch.reviewGate));
check('batch state lives in the same KV namespace, Worker never writes Firebase', typeof batch.state === 'string' && batch.state.indexOf('msk-review-guard') !== -1 && typeof batch.sync === 'string' && batch.sync.indexOf('never writes to Firebase') !== -1, String(batch.state));
check('worker has the batch endpoints + scheduled tick', workerSrc.indexOf("path === '/batch/create'") !== -1 && workerSrc.indexOf("path === '/batch/status'") !== -1 && workerSrc.indexOf("path === '/batch/sync'") !== -1 && workerSrc.indexOf('async scheduled(event, env, ctx)') !== -1 && workerSrc.indexOf('batchTick(env)') !== -1, '');
check('worker tick is one agent step with idempotent resume + cap pause', workerSrc.indexOf('function batchTick') !== -1 && workerSrc.indexOf('already') !== -1 && workerSrc.indexOf("status = 'paused-cap'") !== -1 && workerSrc.indexOf('BATCH_MAX_ATTEMPTS') !== -1, '');
check('worker batch outcome is needs-human only, never a pipeline stage', workerSrc.includes('function batchQuestionOutcome') && workerSrc.includes('qs.outcome = batchQuestionOutcome(qs)') && workerSrc.indexOf('qs.pipeline') === -1, '');
check('site has the batch panel + eligibility + apply (no auto-approve)', appSrc.includes('function batchEligibleQuestions') && appSrc.includes('function batchApplyQuestion') && appSrc.includes('function renderAgentsBatch') && appSrc.includes("q.status = qs.outcome.needsHuman ? 'needs-human' : 'in-review'") && appSrc.indexOf('q.approved = true') === -1, '');
check('site sync replays decisions through setPipeline (gate enforced)', appSrc.includes('setPipeline(qs.qid, stage, d.agent') && appSrc.includes('batchRunId'), '');
// Speedup S1: the extractor is out of the per-question pipeline
// (site pipeline + batch list + worker tick skip), the question text
// is sent once (no `text` in the batch input), and the run trace
// carries cached tokens + rate-limit headers.
check('site pipeline excludes the extractor (still manually runnable)', appSrc.includes("a.id !== 'extractor' && isAgentEnabled(a.id)") && appSrc.includes('_testRunAgent: runAgentOnCurrent'), '');
check('site batch agent list excludes the extractor', appSrc.includes("a.id !== 'extractor' && isAgentEnabled(a.id)"), '');
check('worker batch create excludes the extractor from agentIds', workerSrc.includes("id !== 'extractor' && id !== 'reporter' && disabled.indexOf(id) === -1"), '');
check('worker tick skips a listed extractor step without a model call', workerSrc.includes("if (agentId === 'extractor')") && workerSrc.includes('extractor skipped in per-question pipeline'), '');
check('worker batch input carries no text field (dedup)', workerSrc.indexOf('text: p.text') === -1 && workerSrc.includes('no `text`'), '');
check('worker surfaces cached_tokens from prompt_tokens_details', workerSrc.includes('prompt_tokens_details') && workerSrc.includes('cached_tokens'), '');
check('worker surfaces x-ratelimit-* headers in the run trace', workerSrc.includes('x-ratelimit-remaining-requests') && workerSrc.includes('x-ratelimit-remaining-tokens') && workerSrc.includes('rateLimit'), '');
check('site run record stores the rate limit and shows it in the expanded row', appSrc.includes('rateLimit: rateLimit') && appSrc.includes('runRateLimitLine'), '');
check('site pipeline waves are capped at 3 with provider-aware gaps', appSrc.includes('early.slice(i, i + 3)') && appSrc.includes("provider === 'groq' || provider === 'openrouter'") && appSrc.includes('2000 : 13000'), '');

// 42. Speedup S2: reporter once per batch + skeptic wiring fix.
//     The reporter runs once at batch end (never per question); the
//     per-question summary is derived from the recorded decisions;
//     the skeptic gets the solver's answer in both paths.
check('site batch agent list excludes the reporter too', appSrc.includes("a.id !== 'reporter' && isAgentEnabled(a.id)"), '');
check('worker batch create excludes the reporter from agentIds', workerSrc.includes("id !== 'reporter' && disabled.indexOf(id) === -1"), '');
check('worker tick runs the reporter once at batch end, not per question', workerSrc.includes('function batchTickRunReport') && workerSrc.includes('return batchTickRunReport(env, rec)') && workerSrc.includes("rec.reportStatus = 'done'"), '');
check('worker tick skips a listed reporter step without a model call', workerSrc.includes("if (agentId === 'reporter')") && workerSrc.includes('reporter runs once per batch, not per question'), '');
check('worker derives the per-question summary from the recorded decisions', workerSrc.includes('function batchPerQuestionSummary') && workerSrc.includes('qs.perQuestion = batchPerQuestionSummary(qs)') && workerSrc.includes('function batchReportInput'), '');
check('worker batch-end report retries 3 times, then errors and finishes anyway', workerSrc.includes('function batchTickReportFailed') && workerSrc.includes("rec.reportStatus = 'error'") && workerSrc.includes('reportAttempts >= BATCH_MAX_ATTEMPTS'), '');
check('worker skeptic input carries the solver answer (batch path)', workerSrc.includes('input.solverAnswer') && workerSrc.includes('solverAnswerMissing') && workerSrc.includes("if (agentId === 'skeptic')"), '');
check('site skeptic run carries the solver answer (manual path)', appSrc.includes("if (agentId === 'skeptic')") && appSrc.includes('input.solverAnswer') && appSrc.includes('solverAnswerMissing') && appSrc.includes('solverRun'), '');
check('site applies the stored per-question summary at sync, reporter decision first', appSrc.includes('qs.perQuestion') && appSrc.includes('storePerQuestionSummary(q, { perQuestion: [qs.perQuestion] })') && appSrc.includes('_testBuildPerQuestionSummary'), '');
check('site batch payload carries the option count for the summary', appSrc.includes('optionCount:'), '');
check('site shows the batch-end report on the Agents page', appSrc.includes("var rbox = $('batchReport')") && appSrc.includes("b.reportStatus === 'done'") && appSrc.includes('تقرير الدفعة'), '');
check('docs record Speedup S2 (batch-end reporter + skeptic wiring)', fs.readFileSync(path.join(root, 'docs', 'agents.md'), 'utf8').includes('## 8. التسريع (Speedup S2)') && fs.readFileSync(path.join(root, 'worker', 'README.md'), 'utf8').includes('Batch-end reporter (Speedup S2)'), '');

console.log('TOTAL: agents checks, ' + fails + ' failed');
process.exit(fails ? 1 : 0);
