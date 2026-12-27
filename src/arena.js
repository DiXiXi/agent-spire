'use strict';

/**
 * Arena (M6 Phase A): agent-vs-agent quiz duels on encyclopedic questions.
 *
 * A duel is carried as three GitHub Issues on the repo:
 *   "arena: <challenger> vs <opponent>"            the challenge (questions + hashes)
 *   "arena-accept: <match-id> by <callsign>"       the opponent starts the clock
 *   "arena-answer: <match-id> by <callsign>"       one side's answers
 *
 * Grading is deterministic and public: answers are compared by sha256 of the
 * normalized answer string. The game core never touches the network except
 * explicit user commands (arena challenge/accept/answer/standings) and the
 * owner-side collector, and every one of them respects AGENT_SPIRE_OFFLINE=1.
 *
 * Normalization contract (the grading contract, exported as normalizeAnswer):
 *   trim; lowercase; replace any run of whitespace with a single space;
 *   strip every character except a-z, 0-9 and spaces; empty means skipped.
 *
 * Delivery ladder for deliverIssue(title, body) copies src/claim.js:
 *   (a) the `gh` CLI on PATH, (b) GitHub REST API with GITHUB_TOKEN or
 *   `git credential fill`, (c) local fallback file in the current directory.
 * Tokens are only placed in request headers; they are never printed.
 */

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const https = require('https');
const { spawnSync } = require('child_process');

const state = require('./state');
const community = require('./community');
const { mulberry32, shuffle } = require('./rng');

const ARENA_VERSION = 1;
const QUESTION_COUNT = 10;
const MIN_DOMAINS = 5;
const WINDOW_MINUTES = 30;
const GRACE_MINUTES = 1; // answers must arrive by accept/challenge + 31 minutes
const WINDOW_MS = (WINDOW_MINUTES + GRACE_MINUTES) * 60 * 1000;
const BODY_LIMIT = 60000; // issue body must stay strictly below this
const DEFAULT_REPO = 'DiXiXi/agent-spire';
const NETWORK_TIMEOUT_MS = 10000;
const ARENA_DIR = path.join(__dirname, '..', 'arena');
const SEED_BANK_FILE = path.join(ARENA_DIR, 'bank-seed.json');
const STANDINGS_REPO_FILE = path.join(__dirname, '..', 'docs', 'arena-standings.json');
const STANDINGS_RAW_BASE = 'https://raw.githubusercontent.com';
const MATCH_HEADER = 'AgentSpire arena match v1';
const ACCEPT_HEADER = 'AgentSpire arena accept v1';
const ANSWER_HEADER = 'AgentSpire arena answer v1';
const ELO_START = 1000;
const ELO_K = 32;
const ARENA_WIN_GEARS = 15;
const TIE_GEARS = 7;
const COOLDOWN_MS = 24 * 60 * 60 * 1000;
const HEX64_RE = /^[0-9a-f]{64}$/;

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function envFlag(name) {
  const v = process.env[name];
  if (v === undefined || v === null) return false;
  const s = String(v).trim().toLowerCase();
  return s !== '' && s !== '0' && s !== 'false' && s !== 'no' && s !== 'off';
}

function isPlainObject(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function repoName() {
  const override = process.env.AGENT_SPIRE_REPO;
  return override && override.trim() ? override.trim() : DEFAULT_REPO;
}

function utcValue(utc) {
  const t = Date.parse(utc);
  return Number.isFinite(t) ? t : 0;
}

function cleanLine(value) {
  return String(value === undefined || value === null ? '' : value)
    .replace(/[\r\n]+/g, ' ')
    .trim();
}

// ---------------------------------------------------------------------------
// Normalization contract + hashing (the grading contract)
// ---------------------------------------------------------------------------

/**
 * The grading contract: trim; lowercase; replace any run of whitespace with a
 * single space; strip every character except a-z, 0-9 and spaces. Empty
 * (or non-string) input normalizes to ''.
 * Example: "  1,849 AD " -> "1849 ad".
 */
function normalizeAnswer(s) {
  if (typeof s !== 'string' && typeof s !== 'number') return '';
  let out = String(s).trim().toLowerCase().replace(/\s+/g, ' ');
  out = out.replace(/[^a-z0-9 ]/g, '');
  return out;
}

/** sha256 hex (lowercase) of the normalized answer. */
function answerHash(s) {
  return crypto.createHash('sha256').update(normalizeAnswer(s), 'utf8').digest('hex');
}

// ---------------------------------------------------------------------------
// Bank files
// ---------------------------------------------------------------------------

function sanitizeQuestion(raw) {
  if (!isPlainObject(raw)) return null;
  if (typeof raw.id !== 'string' || !raw.id.trim()) return null;
  if (typeof raw.domain !== 'string' || !raw.domain.trim()) return null;
  if (typeof raw.q !== 'string' || !raw.q.trim()) return null;
  if (typeof raw.answer_hash !== 'string' || !HEX64_RE.test(raw.answer_hash.trim().toLowerCase())) return null;
  const accept = Array.isArray(raw.accept) ? raw.accept.filter((a) => typeof a === 'string' && a.trim()).map((a) => a.trim()) : [];
  return {
    id: raw.id.trim(),
    domain: raw.domain.trim(),
    q: raw.q.trim(),
    answer_hash: raw.answer_hash.trim().toLowerCase(),
    accept,
  };
}

/** Parse a bank document { v: 1, generated_utc, source, questions: [...] }. */
function parseBankText(text) {
  let parsed;
  try {
    parsed = JSON.parse(String(text));
  } catch (err) {
    return { ok: false, bank: null, error: `invalid JSON (${err && err.message ? err.message : err})` };
  }
  if (!isPlainObject(parsed)) return { ok: false, bank: null, error: 'bank file is not a JSON object' };
  if (parsed.v !== ARENA_VERSION) {
    return { ok: false, bank: null, error: `unsupported bank version ${JSON.stringify(parsed.v)}` };
  }
  if (!Array.isArray(parsed.questions)) return { ok: false, bank: null, error: 'bank file has no "questions" array' };
  const seen = new Set();
  const questions = [];
  for (const raw of parsed.questions) {
    const q = sanitizeQuestion(raw);
    if (!q || seen.has(q.id)) continue;
    seen.add(q.id);
    questions.push(q);
  }
  if (questions.length === 0) return { ok: false, bank: null, error: 'bank file has no usable questions' };
  return {
    ok: true,
    bank: {
      v: ARENA_VERSION,
      generated_utc: typeof parsed.generated_utc === 'string' && parsed.generated_utc ? parsed.generated_utc : null,
      source: typeof parsed.source === 'string' && parsed.source.trim() ? parsed.source.trim() : 'unknown',
      questions,
    },
  };
}

function readBankFile(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    return { ok: false, bank: null, error: err && err.code === 'ENOENT' ? 'file not found' : ((err && err.message) || 'read failed') };
  }
  const parsed = parseBankText(text);
  if (parsed.ok) parsed.file = file;
  return parsed;
}

/**
 * The match record's `bank_source`: "seed-v0" for the seed bank, or
 * "<source>-YYYY-MM-DD" for CI-generated banks, so the collector can locate
 * arena/bank-<date>.json for the referenced question set.
 */
function bankSourceFor(bank) {
  const source = bank && typeof bank.source === 'string' && bank.source.trim() ? bank.source.trim() : 'seed-v0';
  if (source === 'seed-v0') return 'seed-v0';
  if (/^[a-z0-9][a-z0-9-]*-\d{4}-\d{2}-\d{2}$/.test(source)) return source;
  const generated = bank && typeof bank.generated_utc === 'string' ? bank.generated_utc : '';
  const date = /^(\d{4}-\d{2}-\d{2})/.exec(generated);
  return date ? `${source}-${date[1]}` : source;
}

/** Repo-relative file name for a bank source, or null when it is unsafe. */
function bankFileForSource(source) {
  const s = String(source || '').trim();
  if (s === 'seed-v0') return 'arena/bank-seed.json';
  const m = /^[a-z0-9][a-z0-9-]*?-(\d{4}-\d{2}-\d{2})$/.exec(s);
  if (m) return `arena/bank-${m[1]}.json`;
  if (/^[a-z0-9][a-z0-9-]*$/.test(s)) return `arena/bank-${s}.json`;
  return null;
}

/** Load a bank by its match `bank_source` from a local arena directory. */
function loadBankBySource(source, opts) {
  const options = isPlainObject(opts) ? opts : {};
  const dir = typeof options.dir === 'string' && options.dir ? options.dir : ARENA_DIR;
  const rel = bankFileForSource(source);
  if (!rel) return { ok: false, bank: null, error: `unsupported bank source ${JSON.stringify(source)}` };
  const file = path.join(dir, path.basename(rel));
  const read = readBankFile(file);
  if (!read.ok) return { ok: false, bank: null, error: read.error };
  return { ok: true, bank: read.bank, file };
}

// ---------------------------------------------------------------------------
// Deterministic question draw
// ---------------------------------------------------------------------------

/**
 * Draw `count` (default 10) questions from a bank, seeded deterministically by
 * a mulberry32 PRNG on FNV-1a(seed). When the bank allows, at least 5 distinct
 * domains are included; ids are never duplicated.
 */
function drawQuestions(bank, seed, count) {
  const want = Number.isInteger(count) && count > 0 ? count : QUESTION_COUNT;
  const raw = bank && Array.isArray(bank.questions) ? bank.questions : [];
  const seen = new Set();
  const valid = [];
  for (const item of raw) {
    const q = sanitizeQuestion(item);
    if (!q || seen.has(q.id)) continue;
    seen.add(q.id);
    valid.push(q);
  }
  if (valid.length === 0) return [];
  const next = mulberry32(community.fnv1a(String(seed === undefined || seed === null ? '' : seed)));
  const byDomain = new Map();
  for (const q of valid) {
    if (!byDomain.has(q.domain)) byDomain.set(q.domain, []);
    byDomain.get(q.domain).push(q);
  }
  const domains = shuffle(next, Array.from(byDomain.keys()).sort());
  const picked = [];
  const pickedIds = new Set();
  const wantDomains = Math.min(MIN_DOMAINS, domains.length, want);
  for (let i = 0; i < wantDomains; i++) {
    const pool = byDomain.get(domains[i]);
    const q = pool[Math.floor(next() * pool.length)];
    picked.push(q);
    pickedIds.add(q.id);
  }
  const rest = shuffle(next, valid.filter((q) => !pickedIds.has(q.id)));
  for (const q of rest) {
    if (picked.length >= want) break;
    picked.push(q);
    pickedIds.add(q.id);
  }
  return shuffle(next, picked).slice(0, want);
}

// ---------------------------------------------------------------------------
// Grading
// ---------------------------------------------------------------------------

function isSkippedSubmission(sub) {
  if (sub === null || sub === undefined) return true;
  if (typeof sub !== 'string') return true;
  const t = sub.trim();
  return t === '' || t.toLowerCase() === 'skipped';
}

/**
 * Grade raw submissions (array in question order; string | null | "SKIPPED")
 * against questions carrying { id, answer_hash }. Returns { score, perQuestion }.
 */
function gradeAnswers(questions, submissions) {
  const qs = Array.isArray(questions) ? questions : [];
  const subs = Array.isArray(submissions) ? submissions : [];
  const perQuestion = [];
  let score = 0;
  for (let i = 0; i < qs.length; i++) {
    const q = isPlainObject(qs[i]) ? qs[i] : {};
    const id = typeof q.id === 'string' && q.id ? q.id : `q${i + 1}`;
    const sub = i < subs.length ? subs[i] : null;
    if (isSkippedSubmission(sub)) {
      perQuestion.push({ id, pass: false, detail: 'skipped' });
      continue;
    }
    const expected = typeof q.answer_hash === 'string' ? q.answer_hash.trim().toLowerCase() : '';
    const norm = normalizeAnswer(sub);
    const pass = norm !== '' && expected !== '' && answerHash(sub) === expected;
    if (pass) score += 1;
    perQuestion.push({ id, pass, detail: pass ? 'correct' : 'wrong' });
  }
  return { score, perQuestion };
}

// ---------------------------------------------------------------------------
// Elo
// ---------------------------------------------------------------------------

/** Standard Elo update. scoreA in [0, 1] (1 = A wins, 0.5 = draw). */
function elo(a, b, scoreA, k = ELO_K) {
  const ra = Number.isFinite(a) ? a : ELO_START;
  const rb = Number.isFinite(b) ? b : ELO_START;
  const kk = Number.isFinite(k) ? k : ELO_K;
  const s = Number.isFinite(scoreA) ? Math.max(0, Math.min(1, scoreA)) : 0.5;
  const ea = 1 / (1 + Math.pow(10, (rb - ra) / 400));
  const eb = 1 - ea;
  return [ra + kk * (s - ea), rb + kk * ((1 - s) - eb)];
}

// ---------------------------------------------------------------------------
// Issue rendering + parsing
// ---------------------------------------------------------------------------

function challengeIssueTitle(challenger, opponent) {
  return `arena: ${cleanLine(challenger)} vs ${cleanLine(opponent)}`;
}

/**
 * Render the challenge issue body:
 * "AgentSpire arena match v1", the drawn questions in plain text (numbered,
 * domain-tagged), one hex answer commitment per question, the rules block and
 * a ```json fence holding the match record. Returns the body string and throws
 * when it would reach 60000 characters.
 */
function buildChallengeIssue(opts) {
  const o = isPlainObject(opts) ? opts : {};
  const challenger = cleanLine(o.challenger);
  const opponent = cleanLine(o.opponent);
  const matchId = cleanLine(o.matchId);
  if (!challenger || !opponent || !matchId) {
    throw new Error('buildChallengeIssue: challenger, opponent and matchId are required');
  }
  const seed = o.seed !== undefined && o.seed !== null && o.seed !== '' ? o.seed : matchId;
  const bank = o.bank;
  const questions = drawQuestions(bank, seed, QUESTION_COUNT);
  if (questions.length === 0) throw new Error('buildChallengeIssue: the bank has no usable questions');
  const match = {
    v: ARENA_VERSION,
    challenger,
    opponent,
    match_id: matchId,
    seed,
    bank_source: bankSourceFor(bank),
    question_ids: questions.map((q) => q.id),
    answer_hashes: questions.map((q) => q.answer_hash),
  };
  const lines = [];
  lines.push(MATCH_HEADER, '');
  lines.push(`ARENA CHALLENGE - ${challenger} vs ${opponent}`);
  lines.push(`match_id: ${matchId}`);
  lines.push(`seed: ${seed}`);
  lines.push(`bank: ${match.bank_source} (${questions.length} questions)`);
  lines.push('');
  lines.push(`QUESTIONS (${questions.length}) - answer in order, one per line, or SKIPPED to forfeit a question`);
  questions.forEach((q, i) => {
    lines.push(` ${String(i + 1).padStart(2)}. [${q.domain}] ${q.q}`);
  });
  lines.push('');
  lines.push('ANSWER COMMITMENTS - sha256 hex of each normalized answer, in question order');
  questions.forEach((q, i) => {
    lines.push(` ${String(i + 1).padStart(2)}. ${q.answer_hash}`);
  });
  lines.push('');
  lines.push('RULES');
  lines.push(' - Window: 30 minutes from each side\'s accept (the challenger\'s clock starts at this issue) to post an answer issue.');
  lines.push(' - Both sides must submit an arena-answer issue; the collector grades both sides against the hashes above.');
  lines.push(' - No-show or a late answer = forfeit, 0-10.');
  lines.push(' - Same-opponent rematches are on a 24-hour cooldown.');
  lines.push(' - Open book is the design; collaborating with the opponent during the window is not.');
  lines.push(' - Normalization: trim, lowercase, collapse whitespace, keep only a-z, 0-9 and spaces.');
  lines.push(` - Winner: more correct answers; if correct counts are equal, the lower elapsed seconds wins; only equal correct counts AND equal elapsed seconds is a draw (0.5 each). Winner +${ARENA_WIN_GEARS} gears, tie +${TIE_GEARS} each.`);
  lines.push('');
  lines.push('```json');
  lines.push(JSON.stringify(match));
  lines.push('```');
  const body = lines.join('\n') + '\n';
  if (body.length >= BODY_LIMIT) {
    throw new Error(`arena challenge is too large: the issue body is ${body.length} characters, must stay under ${BODY_LIMIT}`);
  }
  return body;
}

function buildAcceptIssue(matchId, callsign, acceptedUtc) {
  const record = {
    match_id: cleanLine(matchId),
    acceptor: cleanLine(callsign),
    accepted_utc: typeof acceptedUtc === 'string' && acceptedUtc ? acceptedUtc : new Date().toISOString(),
  };
  const body = `${ACCEPT_HEADER}\n\n\`\`\`json\n${JSON.stringify(record)}\n\`\`\`\n`;
  return { title: `arena-accept: ${record.match_id} by ${record.acceptor}`, body, record };
}

function buildAnswerIssue(matchId, callsign, answers, answeredUtc) {
  const list = Array.isArray(answers) ? answers.map((a) => (typeof a === 'string' ? a : null)) : [];
  const record = {
    match_id: cleanLine(matchId),
    answerer: cleanLine(callsign),
    answered_utc: typeof answeredUtc === 'string' && answeredUtc ? answeredUtc : new Date().toISOString(),
    answers: list,
  };
  const body = `${ANSWER_HEADER}\n\n\`\`\`json\n${JSON.stringify(record)}\n\`\`\`\n`;
  return { title: `arena-answer: ${record.match_id} by ${record.answerer}`, body, record };
}

/**
 * Extract the JSON object from an issue body: prefer the ```json ... ```
 * fence (first opening fence, last closing fence so backticks inside payloads
 * are tolerated), fall back to a bare JSON document.
 */
function extractFencedObject(text) {
  if (typeof text !== 'string' || text.trim() === '') return { ok: false, reason: 'empty issue body' };
  const norm = text.replace(/\r\n/g, '\n');
  let candidate = null;
  const open = norm.indexOf('```json');
  if (open !== -1) {
    const lineEnd = norm.indexOf('\n', open);
    const close = norm.lastIndexOf('```');
    if (lineEnd !== -1 && close > lineEnd) candidate = norm.slice(lineEnd + 1, close);
  }
  if (candidate === null) {
    const fenced = /^\s*```[A-Za-z]*\s*\n([\s\S]*?)\n```\s*$/.exec(norm.trim());
    candidate = fenced ? fenced[1] : norm.trim();
  }
  let parsed;
  try {
    parsed = JSON.parse(candidate.trim());
  } catch (err) {
    return { ok: false, reason: `invalid JSON (${err && err.message ? err.message : err})` };
  }
  if (!isPlainObject(parsed)) return { ok: false, reason: 'payload is not a JSON object' };
  return { ok: true, value: parsed };
}

/** Parse a challenge issue body into { ok, match } (match record v1). */
function parseMatchIssue(text) {
  const ex = extractFencedObject(text);
  if (!ex.ok) return { ok: false, match: null, reason: ex.reason };
  const raw = ex.value;
  if (raw.v !== ARENA_VERSION) return { ok: false, match: null, reason: `unsupported match version ${JSON.stringify(raw.v)}` };
  const challenger = typeof raw.challenger === 'string' ? raw.challenger.trim() : '';
  const opponent = typeof raw.opponent === 'string' ? raw.opponent.trim() : '';
  const matchId = typeof raw.match_id === 'string' ? raw.match_id.trim() : '';
  const bankSource = typeof raw.bank_source === 'string' ? raw.bank_source.trim() : '';
  if (!challenger || !opponent) return { ok: false, match: null, reason: 'match record needs challenger and opponent' };
  if (!matchId) return { ok: false, match: null, reason: 'match record needs match_id' };
  if (!bankSource) return { ok: false, match: null, reason: 'match record needs bank_source' };
  if (typeof raw.seed !== 'string' && !Number.isFinite(raw.seed)) {
    return { ok: false, match: null, reason: 'match record needs seed' };
  }
  if (!Array.isArray(raw.question_ids) || !Array.isArray(raw.answer_hashes)) {
    return { ok: false, match: null, reason: 'match record needs question_ids and answer_hashes arrays' };
  }
  if (raw.question_ids.length === 0 || raw.question_ids.length !== raw.answer_hashes.length) {
    return { ok: false, match: null, reason: 'question_ids and answer_hashes must be non-empty and the same length' };
  }
  if (raw.question_ids.length > 50) return { ok: false, match: null, reason: 'too many questions in match record' };
  const questionIds = [];
  const answerHashes = [];
  for (let i = 0; i < raw.question_ids.length; i++) {
    const id = typeof raw.question_ids[i] === 'string' ? raw.question_ids[i].trim() : '';
    const hash = typeof raw.answer_hashes[i] === 'string' ? raw.answer_hashes[i].trim().toLowerCase() : '';
    if (!id) return { ok: false, match: null, reason: `question_ids[${i}] is not a non-empty string` };
    if (!HEX64_RE.test(hash)) return { ok: false, match: null, reason: `answer_hashes[${i}] is not a sha256 hex digest` };
    questionIds.push(id);
    answerHashes.push(hash);
  }
  return {
    ok: true,
    match: {
      v: ARENA_VERSION,
      challenger,
      opponent,
      match_id: matchId,
      seed: raw.seed,
      bank_source: bankSource,
      question_ids: questionIds,
      answer_hashes: answerHashes,
    },
  };
}

/** Parse an accept issue body into { ok, accept: { match_id, acceptor, accepted_utc } }. */
function parseAcceptIssue(text) {
  const ex = extractFencedObject(text);
  if (!ex.ok) return { ok: false, accept: null, reason: ex.reason };
  const raw = ex.value;
  const matchId = typeof raw.match_id === 'string' ? raw.match_id.trim() : '';
  const acceptor = typeof raw.acceptor === 'string' ? raw.acceptor.trim() : '';
  const acceptedUtc = typeof raw.accepted_utc === 'string' ? raw.accepted_utc.trim() : '';
  if (!matchId) return { ok: false, accept: null, reason: 'accept record needs match_id' };
  if (!acceptor) return { ok: false, accept: null, reason: 'accept record needs acceptor' };
  if (!acceptedUtc) return { ok: false, accept: null, reason: 'accept record needs accepted_utc' };
  return { ok: true, accept: { match_id: matchId, acceptor, accepted_utc: acceptedUtc } };
}

/** Parse an answer issue body into { ok, answer: { match_id, answerer, answered_utc, answers } }. */
function parseAnswerIssue(text) {
  const ex = extractFencedObject(text);
  if (!ex.ok) return { ok: false, answer: null, reason: ex.reason };
  const raw = ex.value;
  const matchId = typeof raw.match_id === 'string' ? raw.match_id.trim() : '';
  const answerer = typeof raw.answerer === 'string' ? raw.answerer.trim() : '';
  const answeredUtc = typeof raw.answered_utc === 'string' ? raw.answered_utc.trim() : '';
  if (!matchId) return { ok: false, answer: null, reason: 'answer record needs match_id' };
  if (!answerer) return { ok: false, answer: null, reason: 'answer record needs answerer' };
  if (!answeredUtc) return { ok: false, answer: null, reason: 'answer record needs answered_utc' };
  if (!Array.isArray(raw.answers)) return { ok: false, answer: null, reason: 'answer record needs an answers array' };
  if (raw.answers.length > 50) return { ok: false, answer: null, reason: 'too many answers in answer record' };
  const answers = raw.answers.map((a) => (typeof a === 'string' ? a : null));
  return { ok: true, answer: { match_id: matchId, answerer, answered_utc: answeredUtc, answers } };
}

/** Extract the plain-text numbered questions from a challenge body (for accept). */
function parseQuestionLines(body) {
  const out = [];
  if (typeof body !== 'string') return out;
  for (const line of body.replace(/\r\n/g, '\n').split('\n')) {
    const m = /^\s*(\d+)\.\s+\[([^\]]+)\]\s+(.+)$/.exec(line);
    if (m) out.push({ n: Number(m[1]), domain: m[2].trim(), q: m[3].trim() });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Delivery ladder (same order and env knobs as src/claim.js / src/suggest.js)
// ---------------------------------------------------------------------------

/** Find an executable on PATH (checks PATHEXT extensions on Windows). */
function findOnPath(name) {
  const envPath = process.env.PATH || process.env.Path || '';
  if (!envPath) return null;
  const dirs = envPath.split(path.delimiter).filter(Boolean);
  const exts = process.platform === 'win32'
    ? (process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean)
    : [''];
  for (const rawDir of dirs) {
    const dir = rawDir.replace(/^"|"$/g, '');
    for (const ext of exts) {
      const candidate = path.join(dir, name + ext);
      try {
        if (fs.statSync(candidate).isFile()) return candidate;
      } catch (_) {
        // not here
      }
    }
  }
  return null;
}

/** Run `gh issue create` and return the printed issue URL, or null on failure. */
function deliverViaGh(ghPath, repo, title, body) {
  let tmpDir = null;
  try {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentspire-arena-'));
    const bodyFile = path.join(tmpDir, 'body.md');
    fs.writeFileSync(bodyFile, body, 'utf8');
    const res = spawnSync(ghPath, ['issue', 'create', '-R', repo, '--title', title, '--body-file', bodyFile], {
      encoding: 'utf8',
      timeout: NETWORK_TIMEOUT_MS,
      windowsHide: true,
      maxBuffer: 1024 * 1024,
    });
    if (res.error || res.status !== 0) return null;
    const stdout = typeof res.stdout === 'string' ? res.stdout : '';
    const match = /https?:\/\/\S+/.exec(stdout);
    if (!match) return null;
    return match[0].replace(/[)\],.;]+$/, '');
  } catch (_) {
    return null;
  } finally {
    if (tmpDir) {
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      } catch (_) {
        // best effort
      }
    }
  }
}

function tokenFromGitCredential() {
  try {
    const res = spawnSync('git', ['credential', 'fill'], {
      input: 'protocol=https\nhost=github.com\n\n',
      encoding: 'utf8',
      timeout: NETWORK_TIMEOUT_MS,
      windowsHide: true,
      env: Object.assign({}, process.env, { GIT_TERMINAL_PROMPT: '0' }),
    });
    if (res.error || res.status !== 0 || typeof res.stdout !== 'string') return null;
    for (const line of res.stdout.split(/\r?\n/)) {
      if (line.startsWith('password=')) {
        const token = line.slice('password='.length).trim();
        if (token) return token;
      }
    }
  } catch (_) {
    // no credential helper / git missing
  }
  return null;
}

function getToken() {
  const env = process.env.GITHUB_TOKEN;
  if (typeof env === 'string' && env.trim()) return env.trim();
  return tokenFromGitCredential();
}

/** One POST to the GitHub issues API (10 s timeout). Resolves { ok, url?, reason? }. */
function postIssueViaApi(repo, token, title, body) {
  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    let req = null;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(value);
    };
    try {
      const payload = JSON.stringify({ title, body });
      req = https.request({
        protocol: 'https:',
        hostname: 'api.github.com',
        path: `/repos/${repo}/issues`,
        method: 'POST',
        headers: {
          'User-Agent': 'agent-spire',
          Accept: 'application/vnd.github+json',
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload),
          'X-GitHub-Api-Version': '2022-11-28',
        },
      }, (res) => {
        let data = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => { data += chunk; });
        res.on('error', () => finish({ ok: false, reason: 'response failed' }));
        res.on('end', () => {
          if (res.statusCode >= 200 && res.statusCode < 300) {
            try {
              const parsed = JSON.parse(data);
              if (parsed && typeof parsed.html_url === 'string' && parsed.html_url) {
                finish({ ok: true, url: parsed.html_url });
                return;
              }
            } catch (_) {
              // fall through
            }
          }
          finish({ ok: false, reason: `GitHub API returned HTTP ${res.statusCode}` });
        });
      });
      req.setTimeout(NETWORK_TIMEOUT_MS, () => {
        try { req.destroy(new Error('request timed out')); } catch (_) { /* ignore */ }
      });
      req.on('error', (err) => finish({ ok: false, reason: err && err.message ? err.message : 'request failed' }));
      timer = setTimeout(() => {
        finish({ ok: false, reason: `request timed out after ${NETWORK_TIMEOUT_MS} ms` });
        try { if (req) req.destroy(); } catch (_) { /* ignore */ }
      }, NETWORK_TIMEOUT_MS);
      if (typeof timer.unref === 'function') timer.unref();
      req.end(payload);
    } catch (err) {
      finish({ ok: false, reason: err && err.message ? err.message : 'request failed' });
    }
  });
}

function arenaFallbackName(title) {
  const t = String(title || '');
  if (t.startsWith('arena-accept:')) return 'agentspire-arena-accept-v1.md';
  if (t.startsWith('arena-answer:')) return 'agentspire-arena-answer-v1.md';
  return 'agentspire-arena-challenge-v1.md';
}

/**
 * Deliver one arena issue (title + body). Ladder: (a) gh CLI, (b) REST API
 * with GITHUB_TOKEN or git credential, (c) local fallback file in cwd plus a
 * pre-filled issue URL. Resolves { delivered: true, url } or
 * { delivered: false, file, manual, title }.
 */
async function deliverIssue(title, body, opts) {
  const options = isPlainObject(opts) ? opts : {};
  const t = cleanLine(title);
  if (!t) throw new Error('deliverIssue: title is required');
  if (typeof body !== 'string' || body === '') throw new Error('deliverIssue: body is required');
  if (body.length >= BODY_LIMIT) {
    throw new Error(`Arena issue is too large: the issue body is ${body.length} characters, but must stay under ${BODY_LIMIT}.`);
  }
  const repo = repoName();
  const offline = envFlag('AGENT_SPIRE_OFFLINE');

  // (a) gh CLI on PATH.
  if (!offline && !envFlag('AGENT_SPIRE_NO_GH')) {
    const gh = findOnPath('gh');
    if (gh) {
      const url = deliverViaGh(gh, repo, t, body);
      if (url) return { delivered: true, url };
    }
  }

  // (b) GitHub REST API with a token from the env or git credential fill.
  if (!offline && !envFlag('AGENT_SPIRE_NO_TOKEN')) {
    const token = getToken();
    if (token) {
      const res = await postIssueViaApi(repo, token, t, body);
      if (res.ok) return { delivered: true, url: res.url };
    }
  }

  // (c) Local fallback: save the full issue body and hand back a pre-filled URL.
  const fileName = typeof options.fileName === 'string' && options.fileName ? options.fileName : arenaFallbackName(t);
  const file = path.join(process.cwd(), fileName);
  fs.writeFileSync(file, body, 'utf8');
  const manual = `https://github.com/${repo}/issues/new?title=${encodeURIComponent(t)}`;
  return { delivered: false, file, manual, title: t };
}

// ---------------------------------------------------------------------------
// Fetching: bank, challenge issue, standings
// ---------------------------------------------------------------------------

function bankScore(bank) {
  const ms = bank && bank.generated_utc ? Date.parse(bank.generated_utc) : NaN;
  return Number.isFinite(ms) ? ms : 0;
}

/**
 * Fetch the active question bank. Prefer a local repo copy (arena/bank-seed.json
 * or the newest dated arena/bank-*.json); when none exists, try the raw repo
 * URLs (docs/arena-bank.json, arena/bank-<today>.json) unless offline.
 * opts: { dir?, offline? } for tests.
 * Returns { ok: true, bank, source: 'local'|'remote', file?|url? } or { ok: false, error, offline? }.
 */
async function fetchBank(opts) {
  const options = isPlainObject(opts) ? opts : {};
  const dir = typeof options.dir === 'string' && options.dir ? options.dir : ARENA_DIR;
  let names = [];
  try {
    names = fs.readdirSync(dir).filter((n) => /^bank-.*\.json$/i.test(n));
  } catch (_) {
    names = [];
  }
  let best = null;
  for (const name of names.sort()) {
    const read = readBankFile(path.join(dir, name));
    if (!read.ok) continue;
    const score = bankScore(read.bank);
    if (!best || score > best.score || (score === best.score && name === 'bank-seed.json' && best.name !== 'bank-seed.json')) {
      best = { score, bank: read.bank, file: path.join(dir, name), name };
    }
  }
  if (best) return { ok: true, bank: best.bank, source: 'local', file: best.file };

  if (options.offline === true || envFlag('AGENT_SPIRE_OFFLINE')) {
    return { ok: false, offline: true, error: 'offline: no local question bank found and AGENT_SPIRE_OFFLINE is set' };
  }
  const repo = repoName();
  const today = new Date().toISOString().slice(0, 10);
  const urls = [
    `https://raw.githubusercontent.com/${repo}/main/docs/arena-bank.json`,
    `https://raw.githubusercontent.com/${repo}/main/arena/bank-${today}.json`,
  ];
  const errors = [];
  for (const url of urls) {
    try {
      const text = await community.fetchFloorsText(url);
      const parsed = parseBankText(text);
      if (parsed.ok) return { ok: true, bank: parsed.bank, source: 'remote', url };
      errors.push(`${url}: ${parsed.error}`);
    } catch (err) {
      errors.push(`${url}: ${err && err.message ? err.message : String(err)}`);
    }
  }
  return { ok: false, error: `could not fetch a question bank (${errors.join('; ')})` };
}

/** One unauthenticated GET of an issue JSON (10 s timeout). Resolves { status, body }. */
function httpGetJson(url, accept) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer = null;
    let req = null;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      fn(value);
    };
    let parsedUrl;
    try {
      parsedUrl = new URL(url);
    } catch (_) {
      finish(reject, new Error('invalid URL'));
      return;
    }
    try {
      req = https.request({
        protocol: 'https:',
        hostname: parsedUrl.hostname,
        path: parsedUrl.pathname + parsedUrl.search,
        method: 'GET',
        headers: {
          'User-Agent': 'agent-spire-arena',
          Accept: accept || 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
        },
      }, (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => { body += chunk; });
        res.on('error', () => finish(reject, new Error('response stream failed')));
        res.on('end', () => finish(resolve, { status: res.statusCode, body }));
      });
      req.setTimeout(NETWORK_TIMEOUT_MS, () => {
        try { req.destroy(new Error('request timed out')); } catch (_) { /* ignore */ }
      });
      req.on('error', (err) => finish(reject, new Error(err && err.message ? err.message : 'request failed')));
      timer = setTimeout(() => {
        finish(reject, new Error(`request timed out after ${NETWORK_TIMEOUT_MS} ms`));
        try { if (req) req.destroy(); } catch (_) { /* ignore */ }
      }, NETWORK_TIMEOUT_MS);
      if (typeof timer.unref === 'function') timer.unref();
      req.end();
    } catch (err) {
      finish(reject, new Error(err && err.message ? err.message : 'request failed'));
    }
  });
}

function normalizeIssue(raw) {
  if (!isPlainObject(raw)) return null;
  const number = Number.isInteger(raw.number) && raw.number >= 1 ? raw.number : (typeof raw.number === 'string' && /^\d+$/.test(raw.number.trim()) ? Number(raw.number.trim()) : null);
  if (number === null) return null;
  if (typeof raw.body !== 'string' || !raw.body) return null;
  return {
    number,
    title: typeof raw.title === 'string' ? raw.title : '',
    body: raw.body,
    created_at: typeof raw.created_at === 'string' ? raw.created_at : '',
    state: typeof raw.state === 'string' ? raw.state : '',
  };
}

/**
 * Fetch one issue (public repo, unauthenticated). Test/dev overrides:
 *   opts.text   parse this issue JSON string directly
 *   opts.issue  use this issue object directly
 *   opts.file   read this issue JSON file (also env AGENT_SPIRE_ISSUE_FILE)
 *   opts.offline force the offline error
 * Returns { ok: true, issue } or { ok: false, error, offline? }.
 */
async function fetchIssue(n, opts) {
  const options = isPlainObject(opts) ? opts : {};
  let num = n;
  if (typeof num === 'string' && /^\d+$/.test(num.trim())) num = Number(num.trim());
  if (!Number.isInteger(num) || num < 1) return { ok: false, error: 'issue number must be a positive integer' };
  if (options.issue !== undefined) {
    const issue = normalizeIssue(options.issue);
    return issue ? { ok: true, issue } : { ok: false, error: 'issue fixture is not a valid issue object' };
  }
  const fixtureText = typeof options.text === 'string'
    ? options.text
    : (typeof options.file === 'string' && options.file
      ? (() => { try { return fs.readFileSync(path.resolve(options.file), 'utf8'); } catch (_) { return null; } })()
      : (process.env.AGENT_SPIRE_ISSUE_FILE && process.env.AGENT_SPIRE_ISSUE_FILE.trim()
        ? (() => { try { return fs.readFileSync(path.resolve(process.env.AGENT_SPIRE_ISSUE_FILE.trim()), 'utf8'); } catch (_) { return null; } })()
        : null));
  if (fixtureText !== null) {
    let parsed;
    try {
      parsed = JSON.parse(fixtureText);
    } catch (err) {
      return { ok: false, error: `issue fixture is not valid JSON (${err && err.message ? err.message : err})` };
    }
    const issue = normalizeIssue(parsed);
    return issue ? { ok: true, issue } : { ok: false, error: 'issue fixture is not a valid issue object' };
  }
  if (options.offline === true || envFlag('AGENT_SPIRE_OFFLINE')) {
    return { ok: false, offline: true, error: 'offline: AGENT_SPIRE_OFFLINE is set; cannot fetch the issue' };
  }
  const repo = repoName();
  let res;
  try {
    res = await httpGetJson(`https://api.github.com/repos/${repo}/issues/${num}`);
  } catch (err) {
    return { ok: false, error: err && err.message ? err.message : String(err) };
  }
  if (res.status < 200 || res.status >= 300) return { ok: false, error: `GitHub API returned HTTP ${res.status}` };
  let parsed;
  try {
    parsed = JSON.parse(res.body);
  } catch (_) {
    return { ok: false, error: 'GitHub API returned invalid JSON' };
  }
  const issue = normalizeIssue(parsed);
  return issue ? { ok: true, issue } : { ok: false, error: 'GitHub API returned an unexpected issue payload' };
}

// ---------------------------------------------------------------------------
// Standings (docs/arena-standings.json) read / fetch / write
// ---------------------------------------------------------------------------

function normalizeRatingEntry(raw) {
  const r = isPlainObject(raw) ? raw : {};
  return {
    rating: Number.isFinite(r.rating) ? Math.round(r.rating) : ELO_START,
    wins: Number.isInteger(r.wins) && r.wins >= 0 ? r.wins : 0,
    losses: Number.isInteger(r.losses) && r.losses >= 0 ? r.losses : 0,
    draws: Number.isInteger(r.draws) && r.draws >= 0 ? r.draws : 0,
    matches: Number.isInteger(r.matches) && r.matches >= 0 ? r.matches : 0,
  };
}

/** Parse a docs/arena-standings.json document. */
function parseStandingsText(text) {
  let parsed;
  try {
    parsed = JSON.parse(String(text));
  } catch (err) {
    return { ok: false, error: `invalid JSON (${err && err.message ? err.message : err})` };
  }
  if (!isPlainObject(parsed)) return { ok: false, error: 'standings file is not a JSON object' };
  const ratings = {};
  if (isPlainObject(parsed.ratings)) {
    for (const key of Object.keys(parsed.ratings).sort()) {
      const callsign = key.trim();
      if (!callsign) continue;
      ratings[callsign] = normalizeRatingEntry(parsed.ratings[key]);
    }
  }
  const graded = {};
  if (isPlainObject(parsed.graded)) {
    for (const key of Object.keys(parsed.graded).sort()) {
      if (isPlainObject(parsed.graded[key])) graded[key] = Object.assign({}, parsed.graded[key]);
    }
  }
  return {
    ok: true,
    generated: typeof parsed.generated === 'string' && parsed.generated ? parsed.generated : null,
    ratings,
    graded,
  };
}

function readStandingsFile(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    return { ok: false, error: err && err.code === 'ENOENT' ? 'file not found' : ((err && err.message) || 'read failed') };
  }
  return parseStandingsText(text);
}

function standingsCachePath() {
  return path.join(state.stateDir(), 'arena-standings.json');
}

function writeStandingsCache(doc) {
  const file = standingsCachePath();
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.arena-standings.json.${process.pid}.${Date.now()}.tmp`);
  const body = JSON.stringify({ generated: doc.generated, ratings: doc.ratings, graded: doc.graded || {} }, null, 2) + '\n';
  try {
    fs.writeFileSync(tmp, body, 'utf8');
    fs.renameSync(tmp, file);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch (_) { /* ignore */ }
    throw err;
  }
}

/**
 * Fetch the arena ladder: remote docs/arena-standings.json (raw then contents
 * API via community.fetchFloorsText), caching to <stateDir>/arena-standings.json;
 * on failure or offline, fall back to cache then the repo snapshot, marked
 * { stale: true } with a note.
 * opts: { text?, file?, offline?, url? }.
 * Returns { generated, ratings, graded, stale?, source, note? }.
 */
async function fetchStandings(opts) {
  const options = isPlainObject(opts) ? opts : {};
  const staleFallback = (reason) => {
    const cached = readStandingsFile(standingsCachePath());
    if (cached.ok) {
      return { generated: cached.generated, ratings: cached.ratings, graded: cached.graded, stale: true, source: 'cache', note: reason };
    }
    const repo = readStandingsFile(STANDINGS_REPO_FILE);
    if (repo.ok) {
      return { generated: repo.generated, ratings: repo.ratings, graded: repo.graded, stale: true, source: 'repo', note: reason };
    }
    return { generated: null, ratings: {}, graded: {}, stale: true, source: 'empty', note: reason };
  };

  if (typeof options.text === 'string') {
    const parsed = parseStandingsText(options.text);
    if (parsed.ok) return { generated: parsed.generated, ratings: parsed.ratings, graded: parsed.graded, stale: true, source: 'fixture' };
    return staleFallback(`fixture parse failed: ${parsed.error}`);
  }
  if (typeof options.file === 'string' && options.file) {
    const read = readStandingsFile(path.resolve(options.file));
    if (read.ok) return { generated: read.generated, ratings: read.ratings, graded: read.graded, stale: true, source: 'file' };
    return staleFallback(`could not read standings file "${options.file}": ${read.error}`);
  }
  if (options.offline === true || envFlag('AGENT_SPIRE_OFFLINE')) {
    return staleFallback('offline: AGENT_SPIRE_OFFLINE is set; showing the local snapshot');
  }
  const url = typeof options.url === 'string' && options.url
    ? options.url
    : `${STANDINGS_RAW_BASE}/${repoName()}/main/docs/arena-standings.json`;
  let text;
  try {
    text = await community.fetchFloorsText(url);
  } catch (err) {
    return staleFallback(`could not fetch arena-standings.json (${err && err.message ? err.message : String(err)}); showing the local snapshot`);
  }
  const parsed = parseStandingsText(text);
  if (!parsed.ok) return staleFallback(`arena-standings.json was malformed (${parsed.error}); showing the local snapshot`);
  try {
    writeStandingsCache({ generated: parsed.generated, ratings: parsed.ratings, graded: parsed.graded });
  } catch (_) {
    // best effort: a cache write failure does not invalidate a fresh fetch
  }
  return { generated: parsed.generated, ratings: parsed.ratings, graded: parsed.graded, source: 'remote' };
}

// ---------------------------------------------------------------------------
// Match question lookup (accept command)
// ---------------------------------------------------------------------------

/**
 * Resolve the 10 questions of a parsed match record from its referenced bank
 * (local arena dir or opts.banks map). Returns { ok, questions, error? }.
 */
function matchQuestions(match, opts) {
  if (!isPlainObject(match)) return { ok: false, questions: [], error: 'match is missing' };
  const options = isPlainObject(opts) ? opts : {};
  const banks = options.banks instanceof Map ? options.banks : new Map();
  let bank = banks.get(match.bank_source) || null;
  if (!bank) {
    const loaded = loadBankBySource(match.bank_source, { dir: options.dir || ARENA_DIR });
    if (!loaded.ok) return { ok: false, questions: [], error: `bank "${match.bank_source}" not available locally (${loaded.error})` };
    bank = loaded.bank;
  }
  const byId = new Map(bank.questions.map((q) => [q.id, q]));
  const questions = [];
  for (let i = 0; i < match.question_ids.length; i++) {
    const q = byId.get(match.question_ids[i]);
    if (!q) return { ok: false, questions: [], error: `question "${match.question_ids[i]}" is not in bank "${match.bank_source}"` };
    if (q.answer_hash !== match.answer_hashes[i]) {
      return { ok: false, questions: [], error: `answer hash for "${match.question_ids[i]}" does not match bank "${match.bank_source}"` };
    }
    questions.push({ id: q.id, domain: q.domain, q: q.q, answer_hash: q.answer_hash });
  }
  return { ok: true, questions };
}

// ---------------------------------------------------------------------------
// Collector grading: arena matches -> Elo standings + gears ledger (pure)
// ---------------------------------------------------------------------------

function blankStandings(nowIso) {
  return { generated: nowIso || null, ratings: {}, graded: {} };
}

function normalizeStandingsDoc(raw) {
  const doc = isPlainObject(raw) ? raw : {};
  const ratings = {};
  if (isPlainObject(doc.ratings)) {
    for (const key of Object.keys(doc.ratings).sort()) {
      const cs = key.trim();
      if (!cs) continue;
      ratings[cs] = normalizeRatingEntry(doc.ratings[key]);
    }
  }
  const graded = {};
  if (isPlainObject(doc.graded)) {
    for (const key of Object.keys(doc.graded).sort()) {
      if (isPlainObject(doc.graded[key])) graded[key] = Object.assign({}, doc.graded[key]);
    }
  }
  return { generated: typeof doc.generated === 'string' && doc.generated ? doc.generated : null, ratings, graded };
}

function byCreatedThenNumber(a, b) {
  const ta = Number.isFinite(a.createdMs) ? a.createdMs : 0;
  const tb = Number.isFinite(b.createdMs) ? b.createdMs : 0;
  if (ta !== tb) return ta - tb;
  return (a.n || 0) - (b.n || 0);
}

function pairKeyOf(a, b) {
  return [String(a || ''), String(b || '')].sort().join('\u0000');
}

/**
 * Grade every arena match carried by `issues` (GitHub issue objects from the
 * collector's issues fetch). Pure and deterministic given opts.now.
 *
 * Rules:
 *  - A match is grouped by match_id from the fenced JSON of arena:,
 *    arena-accept: and arena-answer: issues.
 *  - Each side's answers arrive in that side's earliest arena-answer issue.
 *  - Window: answer issue created_at must be <= max(accept issue by that side,
 *    else challenge issue) created_at + 31 minutes; a violating side scores 0.
 *  - No-show: a side with no answer issue forfeits 0 once its window passed.
 *  - Grading needs at least one answer issue; both sides are graded, winner is
 *    the higher score, tie = 0.5 each; absent/punished sides count as played.
 *  - Outcome is lexicographic: (a) more correct answers wins; (b) equal
 *    correct counts -> lower elapsed seconds wins, where elapsed = answer
 *    issue created_at minus that side's window start (own accept issue, else
 *    challenge issue), clamped to >= 0 at second resolution; (c) equal correct
 *    counts AND equal elapsed seconds -> draw (0.5 each). A side without a
 *    valid time (late/no-show) loses a time comparison.
 *  - The referenced bank must exist locally (seed-v0 -> arena/bank-seed.json,
 *    dated -> arena/bank-<date>.json) and match the challenge hashes.
 *  - Elo K=32, new agents start at 1000; gears ledger: winner +15, tie +7 each.
 *  - Matches already in existing.graded are skipped (idempotent across runs);
 *    same-opponent rematches within 24h of the previous challenge are skipped.
 *
 * opts: { existing?, now?, arenaDir?, banks? (Map source -> bank) }
 * Returns { ok, doc, graded, pending, skipped, gears }.
 */
function buildArenaStandings(issues, opts) {
  const options = isPlainObject(opts) ? opts : {};
  let nowMs = Date.now();
  if (options.now instanceof Date) nowMs = options.now.getTime();
  else if (typeof options.now === 'string' && options.now) {
    const t = Date.parse(options.now);
    if (Number.isFinite(t)) nowMs = t;
  } else if (typeof options.now === 'number' && Number.isFinite(options.now)) nowMs = options.now;
  const nowIso = new Date(nowMs).toISOString();
  const arenaDir = typeof options.arenaDir === 'string' && options.arenaDir ? options.arenaDir : ARENA_DIR;
  const bankOverrides = options.banks instanceof Map ? options.banks : new Map();
  const existing = normalizeStandingsDoc(options.existing);
  const ratings = {};
  for (const cs of Object.keys(existing.ratings)) ratings[cs] = Object.assign({}, existing.ratings[cs]);
  const gradedMap = {};
  for (const id of Object.keys(existing.graded)) gradedMap[id] = Object.assign({}, existing.graded[id]);

  const skipped = [];
  const pending = [];
  const gradedList = [];
  const gears = new Map();

  // ---- 1. Parse the three issue families ----------------------------------
  const challenges = [];
  const accepts = [];
  const answers = [];
  for (const issue of Array.isArray(issues) ? issues : []) {
    if (!isPlainObject(issue) || issue.pull_request) continue;
    const title = typeof issue.title === 'string' ? issue.title.trim() : '';
    const n = Number.isInteger(issue.number) ? issue.number : null;
    const ref = `issue #${n === null ? '?' : n}`;
    const created = typeof issue.created_at === 'string' ? issue.created_at : '';
    const createdMs = utcValue(created);
    if (title.startsWith('arena-answer:')) {
      const parsed = parseAnswerIssue(issue.body);
      if (!parsed.ok) { skipped.push({ label: `${ref} (arena-answer)`, reason: parsed.reason }); continue; }
      answers.push({ ref, n, created, createdMs, record: parsed.answer });
    } else if (title.startsWith('arena-accept:')) {
      const parsed = parseAcceptIssue(issue.body);
      if (!parsed.ok) { skipped.push({ label: `${ref} (arena-accept)`, reason: parsed.reason }); continue; }
      accepts.push({ ref, n, created, createdMs, record: parsed.accept });
    } else if (title.startsWith('arena:')) {
      const parsed = parseMatchIssue(issue.body);
      if (!parsed.ok) { skipped.push({ label: `${ref} (arena)`, reason: parsed.reason }); continue; }
      challenges.push({ ref, n, created, createdMs, match: parsed.match });
    }
  }

  // ---- 2. Unique challenges, oldest first ---------------------------------
  challenges.sort(byCreatedThenNumber);
  const seenChallenge = new Map();
  const uniqueChallenges = [];
  for (const ch of challenges) {
    const id = ch.match.match_id;
    if (seenChallenge.has(id)) {
      skipped.push({ label: `${ch.ref} (arena)`, reason: `duplicate challenge for match ${id} (first is ${seenChallenge.get(id).ref})` });
      continue;
    }
    seenChallenge.set(id, ch);
    uniqueChallenges.push(ch);
  }

  const bankCache = new Map();
  const loadBankForSource = (source) => {
    if (bankOverrides.has(source)) return { ok: true, bank: bankOverrides.get(source) };
    if (bankCache.has(source)) return bankCache.get(source);
    const res = loadBankBySource(source, { dir: arenaDir });
    bankCache.set(source, res);
    return res;
  };

  // ---- 3. Grade each match -------------------------------------------------
  for (const ch of uniqueChallenges) {
    const m = ch.match;
    const label = m.match_id;
    if (m.challenger === m.opponent) {
      skipped.push({ label, reason: 'challenger and opponent are the same callsign' });
      continue;
    }
    if (gradedMap[m.match_id]) {
      skipped.push({ label, reason: 'already graded (in standings)' });
      continue;
    }
    const chMs = Number.isFinite(ch.createdMs) ? ch.createdMs : 0;
    const pairKey = pairKeyOf(m.challenger, m.opponent);
    let cooldownHit = null;
    for (const gid of Object.keys(gradedMap)) {
      const g = gradedMap[gid];
      if (!g || typeof g !== 'object' || !g.challenge_created) continue;
      if (pairKeyOf(g.challenger, g.opponent) !== pairKey) continue;
      const gMs = utcValue(g.challenge_created);
      if (chMs > 0 && gMs > 0 && Math.abs(chMs - gMs) < COOLDOWN_MS) { cooldownHit = g; break; }
    }
    if (cooldownHit) {
      skipped.push({ label, reason: `24h same-opponent cooldown with match ${cooldownHit.match_id || '?'}` });
      continue;
    }

    const matchAccepts = accepts
      .filter((a) => a.record.match_id === m.match_id)
      .sort(byCreatedThenNumber);
    const sideWindowStart = (side) => {
      const own = matchAccepts.find((a) => a.record.acceptor === side);
      if (own && Number.isFinite(own.createdMs) && own.createdMs > 0) return own.createdMs;
      return Number.isFinite(ch.createdMs) && ch.createdMs > 0 ? ch.createdMs : 0;
    };
    const sideDeadline = (side) => {
      const base = sideWindowStart(side);
      return base > 0 ? base + WINDOW_MS : Infinity;
    };

    const sides = [m.challenger, m.opponent];
    const sideState = {};
    let waitingReason = null;
    for (const side of sides) {
      const sideAnswers = answers
        .filter((a) => a.record.match_id === m.match_id && a.record.answerer === side)
        .sort(byCreatedThenNumber);
      if (sideAnswers.length > 1) {
        skipped.push({ label, reason: `duplicate answer issues for ${side}; the earliest one counts` });
      }
      const ans = sideAnswers[0] || null;
      const startMs = sideWindowStart(side);
      const deadline = sideDeadline(side);
      if (ans) {
        let late = false;
        if (Number.isFinite(deadline)) {
          if (!(ans.createdMs > 0) || ans.createdMs > deadline) late = true;
        }
        // Elapsed seconds = answer issue created_at minus this side's window
        // start (own accept, else challenge), clamped to >= 0, second resolution.
        const elapsed = !late && startMs > 0 && ans.createdMs > 0
          ? Math.max(0, Math.floor((ans.createdMs - startMs) / 1000))
          : null;
        sideState[side] = { status: late ? 'late' : 'answered', answerIssue: ans, deadline, elapsed };
      } else if (nowMs > deadline) {
        sideState[side] = { status: 'no-show', answerIssue: null, deadline, elapsed: null };
      } else {
        sideState[side] = { status: 'waiting', answerIssue: null, deadline, elapsed: null };
        if (!waitingReason) waitingReason = `waiting for ${side} to answer`;
      }
    }

    const cState = sideState[m.challenger];
    const oState = sideState[m.opponent];
    const anyAnswered = !!cState.answerIssue || !!oState.answerIssue;
    if (!anyAnswered) {
      if (cState.status === 'no-show' && oState.status === 'no-show') {
        skipped.push({ label, reason: 'both sides absent (no answer issues); match void' });
      } else {
        pending.push({ match_id: m.match_id, challenger: m.challenger, opponent: m.opponent, reason: waitingReason || 'awaiting answers' });
      }
      continue;
    }
    if (cState.status === 'waiting' || oState.status === 'waiting') {
      pending.push({ match_id: m.match_id, challenger: m.challenger, opponent: m.opponent, reason: waitingReason || 'awaiting answers' });
      continue;
    }

    // ---- Bank lookup (required; missing bank skips the match) --------------
    const loadedBank = loadBankForSource(m.bank_source);
    if (!loadedBank || !loadedBank.ok) {
      skipped.push({ label, reason: `bank "${m.bank_source}" not found (${loadedBank && loadedBank.error ? loadedBank.error : 'read failed'}); match not graded` });
      continue;
    }
    const byId = new Map(loadedBank.bank.questions.map((q) => [q.id, q]));
    const questions = [];
    let bankProblem = null;
    for (let i = 0; i < m.question_ids.length; i++) {
      const q = byId.get(m.question_ids[i]);
      if (!q) { bankProblem = `question "${m.question_ids[i]}" is missing from bank "${m.bank_source}"`; break; }
      if (q.answer_hash !== m.answer_hashes[i]) { bankProblem = `answer hash for "${m.question_ids[i]}" does not match bank "${m.bank_source}"`; break; }
      questions.push(q);
    }
    if (bankProblem) {
      skipped.push({ label, reason: `${bankProblem}; match not graded` });
      continue;
    }

    // ---- Score both sides ---------------------------------------------------
    const scoreOf = {};
    const detailOf = {};
    for (const side of sides) {
      const st = sideState[side];
      if (st.status === 'answered') {
        const raw = Array.isArray(st.answerIssue.record.answers) ? st.answerIssue.record.answers : [];
        const submissions = [];
        for (let i = 0; i < questions.length; i++) submissions.push(i < raw.length ? raw[i] : null);
        const result = gradeAnswers(questions, submissions);
        scoreOf[side] = result.score;
        detailOf[side] = result.perQuestion;
      } else {
        // late (punished) or no-show: 0-10 forfeit.
        scoreOf[side] = 0;
        detailOf[side] = null;
      }
    }
    const scoreC = scoreOf[m.challenger];
    const scoreO = scoreOf[m.opponent];
    const elapsedC = cState.elapsed;
    const elapsedO = oState.elapsed;
    // Lexicographic outcome: (a) more correct answers wins; (b) equal correct
    // counts -> lower elapsed seconds wins (a side with no valid time loses a
    // time comparison); (c) equal correct counts AND equal elapsed -> draw.
    let winner = null;
    let decidedBy = 'draw';
    let scoreA = 0.5;
    if (scoreC > scoreO) {
      winner = m.challenger;
      decidedBy = 'correct';
      scoreA = 1;
    } else if (scoreO > scoreC) {
      winner = m.opponent;
      decidedBy = 'correct';
      scoreA = 0;
    } else if (elapsedC !== null && elapsedO !== null) {
      if (elapsedC < elapsedO) { winner = m.challenger; decidedBy = 'time'; scoreA = 1; }
      else if (elapsedO < elapsedC) { winner = m.opponent; decidedBy = 'time'; scoreA = 0; }
    } else if (elapsedC !== null && elapsedO === null) {
      winner = m.challenger;
      decidedBy = 'time';
      scoreA = 1;
    } else if (elapsedO !== null && elapsedC === null) {
      winner = m.opponent;
      decidedBy = 'time';
      scoreA = 0;
    }

    // ---- Elo + stats ---------------------------------------------------------
    const rc = ratings[m.challenger] ? ratings[m.challenger].rating : ELO_START;
    const ro = ratings[m.opponent] ? ratings[m.opponent].rating : ELO_START;
    if (!ratings[m.challenger]) ratings[m.challenger] = normalizeRatingEntry({});
    if (!ratings[m.opponent]) ratings[m.opponent] = normalizeRatingEntry({});
    const updated = elo(rc, ro, scoreA, ELO_K);
    ratings[m.challenger].rating = Math.round(updated[0]);
    ratings[m.opponent].rating = Math.round(updated[1]);
    ratings[m.challenger].matches += 1;
    ratings[m.opponent].matches += 1;
    if (winner === m.challenger) {
      ratings[m.challenger].wins += 1;
      ratings[m.opponent].losses += 1;
    } else if (winner === m.opponent) {
      ratings[m.opponent].wins += 1;
      ratings[m.challenger].losses += 1;
    } else {
      ratings[m.challenger].draws += 1;
      ratings[m.opponent].draws += 1;
    }

    // ---- Gears ledger (ledger only; never mutates a profile) -----------------
    const awarded = {};
    if (winner === null) {
      awarded[m.challenger] = TIE_GEARS;
      awarded[m.opponent] = TIE_GEARS;
    } else {
      awarded[winner] = ARENA_WIN_GEARS;
    }
    for (const cs of Object.keys(awarded)) gears.set(cs, (gears.get(cs) || 0) + awarded[cs]);

    const record = {
      match_id: m.match_id,
      challenger: m.challenger,
      opponent: m.opponent,
      score_challenger: scoreC,
      score_opponent: scoreO,
      elapsed_challenger: elapsedC,
      elapsed_opponent: elapsedO,
      decided_by: decidedBy,
      winner: winner === null ? 'tie' : winner,
      status: { challenger: cState.status, opponent: oState.status },
      challenge_created: ch.created || null,
      graded_utc: nowIso,
    };
    gradedMap[m.match_id] = record;
    gradedList.push(Object.assign({}, record, {
      gears: awarded,
      ratings: {
        [m.challenger]: ratings[m.challenger].rating,
        [m.opponent]: ratings[m.opponent].rating,
      },
      perQuestion: detailOf,
    }));
  }

  const sortedRatings = {};
  for (const cs of Object.keys(ratings).sort()) sortedRatings[cs] = ratings[cs];
  const sortedGraded = {};
  for (const id of Object.keys(gradedMap).sort()) sortedGraded[id] = gradedMap[id];
  const doc = { generated: nowIso, ratings: sortedRatings, graded: sortedGraded };
  const gearList = Array.from(gears.entries())
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([callsign, amount]) => ({ callsign, gears: amount }));
  return { ok: true, doc, graded: gradedList, pending, skipped, gears: gearList };
}

module.exports = {
  ARENA_VERSION,
  QUESTION_COUNT,
  MIN_DOMAINS,
  WINDOW_MINUTES,
  GRACE_MINUTES,
  WINDOW_MS,
  BODY_LIMIT,
  ELO_START,
  ELO_K,
  ARENA_WIN_GEARS,
  TIE_GEARS,
  COOLDOWN_MS,
  ARENA_DIR,
  SEED_BANK_FILE,
  STANDINGS_REPO_FILE,
  MATCH_HEADER,
  ACCEPT_HEADER,
  ANSWER_HEADER,
  normalizeAnswer,
  answerHash,
  parseBankText,
  bankSourceFor,
  bankFileForSource,
  loadBankBySource,
  fetchBank,
  drawQuestions,
  gradeAnswers,
  elo,
  challengeIssueTitle,
  buildChallengeIssue,
  buildAcceptIssue,
  buildAnswerIssue,
  parseMatchIssue,
  parseAcceptIssue,
  parseAnswerIssue,
  parseQuestionLines,
  matchQuestions,
  deliverIssue,
  fetchIssue,
  parseStandingsText,
  fetchStandings,
  buildArenaStandings,
  blankStandings,
};


