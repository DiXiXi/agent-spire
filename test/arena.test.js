'use strict';

// Plain-Node self-test for M6 Phase A — THE ARENA:
//   src/arena.js (normalization contract, hashes, drawQuestions, gradeAnswers,
//     elo, challenge/accept/answer issue build+parse, deliver ladder fallback,
//     bank + standings fetch, collector grading/standings),
//   arena/bank-seed.json (60 curated questions, 6 domains x 10, hash integrity),
//   src/state.js (profile.arena legacy-tolerant normalization),
//   scripts/collect.js (arena report formatting),
//   src/cli.js (arena challenge / accept / answer / standings offline).
// No network is used: fixtures are injected and AGENT_SPIRE_OFFLINE=1 is forced
// for every network-capable path.
// Run with:  node test/arena.test.js

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const BIN = path.join(ROOT, 'bin', 'tower.js');

const arena = require('../src/arena');
const state = require('../src/state');
const collect = require('../scripts/collect');

let total = 0;
let failed = 0;

function pass(name) {
  total++;
  console.log(`PASS ${name}`);
}

function fail(name, err) {
  total++;
  failed++;
  const msg = err && err.stack ? err.stack.split('\n').map((l) => (l.length > 300 ? l.slice(0, 300) + '...' : l)).join(' | ') : String(err);
  console.log(`FAIL ${name} -- ${msg}`);
}

async function test(name, fn) {
  try {
    await fn();
    pass(name);
  } catch (err) {
    fail(name, err);
  }
}

function sha256(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

const TOGGLED_KEYS = [
  'AGENT_SPIRE_HOME',
  'AGENT_SPIRE_REPO',
  'AGENT_SPIRE_OFFLINE',
  'AGENT_SPIRE_NO_GH',
  'AGENT_SPIRE_NO_TOKEN',
  'AGENT_SPIRE_ISSUE_FILE',
  'GITHUB_TOKEN',
];

function saveEnv() {
  const saved = {};
  for (const k of TOGGLED_KEYS) saved[k] = process.env[k];
  return saved;
}

function restoreEnv(saved) {
  for (const k of TOGGLED_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
}

function clearGameEnv() {
  for (const k of TOGGLED_KEYS) delete process.env[k];
}

function makeEnv(extra) {
  const env = Object.assign({}, process.env);
  for (const k of TOGGLED_KEYS) delete env[k];
  return Object.assign(env, extra || {});
}

function runCli(args, opts) {
  const options = opts || {};
  const res = spawnSync(process.execPath, [BIN].concat(args), {
    cwd: options.cwd || ROOT,
    env: makeEnv(options.env),
    input: options.input === undefined ? '' : options.input,
    encoding: 'utf8',
    timeout: 60000,
    windowsHide: true,
  });
  return { status: res.status, stdout: res.stdout || '', stderr: res.stderr || '' };
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n', 'utf8');
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function legacyProfile(callsign, profileSeed) {
  return {
    callsign,
    created_utc: '2026-12-01T00:00:00.000Z',
    profile_seed: profileSeed || 'arenaseed',
    floor: 1,
    max_floor: 0,
    gears: 0,
    badges: [],
    daily: { last_utc_date: null, streak: 0, today_state: null },
    history: [],
  };
}

/** Small deterministic 10-question bank (answers ans1..ans10) for grading tests. */
function makeTestBank() {
  const domains = ['history', 'geography', 'science', 'literature', 'sports', 'culture'];
  const questions = [];
  for (let i = 1; i <= 10; i++) {
    questions.push({
      id: `t-${String(i).padStart(2, '0')}`,
      domain: domains[(i - 1) % domains.length],
      q: `Test question ${i}? Answer with the word only.`,
      answer_hash: arena.answerHash(`ans${i}`),
      accept: ['word'],
    });
  }
  return { v: 1, generated_utc: null, source: 'seed-v0', questions };
}

function answerForId(id) {
  const n = Number(String(id).replace(/^t-/, ''));
  return `ans${n}`;
}

/** Build the three fabricated issues for one match; answer lists are in drawn order. */
function fabricateMatch(opts) {
  const o = opts || {};
  const bank = o.bank || makeTestBank();
  const challenger = o.challenger || 'alice';
  const opponent = o.opponent || 'bob';
  const matchId = o.matchId || `m-${challenger}-${opponent}`;
  const challengeCreated = o.challengeCreated || '2026-12-27T10:00:00.000Z';
  const acceptCreated = o.acceptCreated === undefined ? '2026-12-27T10:02:00.000Z' : o.acceptCreated;
  const challengeBody = arena.buildChallengeIssue({ challenger, opponent, matchId, bank, seed: matchId });
  const issues = [{
    number: o.baseNumber || 1,
    title: `arena: ${challenger} vs ${opponent}`,
    body: challengeBody,
    created_at: challengeCreated,
  }];
  let n = (o.baseNumber || 1) + 1;
  if (acceptCreated !== null) {
    issues.push({
      number: n++,
      title: `arena-accept: ${matchId} by ${opponent}`,
      body: arena.buildAcceptIssue(matchId, opponent, acceptCreated).body,
      created_at: acceptCreated,
    });
  }
  const drawn = arena.drawQuestions(bank, matchId, 10);
  const lookup = typeof o.answerFor === 'function' ? o.answerFor : (q) => answerForId(q.id);
  const correctList = () => drawn.map(lookup);
  if (o.challengerAnswers) {
    const created = o.challengerAnswerCreated || '2026-12-27T10:20:00.000Z';
    issues.push({
      number: n++,
      title: `arena-answer: ${matchId} by ${challenger}`,
      body: arena.buildAnswerIssue(matchId, challenger, o.challengerAnswers(correctList()), created).body,
      created_at: created,
    });
  }
  if (o.opponentAnswers) {
    const created = o.opponentAnswerCreated || '2026-12-27T10:25:00.000Z';
    issues.push({
      number: n++,
      title: `arena-answer: ${matchId} by ${opponent}`,
      body: arena.buildAnswerIssue(matchId, opponent, o.opponentAnswers(correctList()), created).body,
      created_at: created,
    });
  }
  return { issues, drawn, matchId, challenger, opponent };
}

async function main() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agentspire-arena-test-'));
  const savedEnv = saveEnv();
  const savedCwd = process.cwd();

  try {
    // -----------------------------------------------------------------------
    // A. Normalization contract + hashing
    // -----------------------------------------------------------------------
    await test('normalizeAnswer: contract table (trim, lowercase, whitespace, strip)', () => {
      const cases = [
        ['  1,849 AD ', '1849 ad'],
        ['Washington!', 'washington'],
        ['  Paris  ', 'paris'],
        ['H2O', 'h2o'],
        ['  h2o  ', 'h2o'],
        ['Au', 'au'],
        ['Saint-Exupery', 'saintexupery'],
        ['  New   York  ', 'new york'],
        ['a\tb\nc', 'a b c'],
        ['\uff21\uff22', ''],
        ['???', ''],
        ['', ''],
        ['   ', ''],
      ];
      for (const [input, expected] of cases) {
        assert.strictEqual(arena.normalizeAnswer(input), expected, `normalize(${JSON.stringify(input)})`);
      }
      assert.strictEqual(arena.normalizeAnswer(null), '');
      assert.strictEqual(arena.normalizeAnswer(undefined), '');
      assert.strictEqual(arena.normalizeAnswer({}), '');
      assert.strictEqual(arena.normalizeAnswer(147), '147');
      // The contract example from the spec, verbatim.
      assert.strictEqual(arena.normalizeAnswer('  1,849 AD '), '1849 ad');
    });

    await test('answerHash: sha256 of the normalized answer, deterministic', () => {
      assert.strictEqual(arena.answerHash('1879'), sha256('1879'));
      assert.strictEqual(arena.answerHash('  1,879!  '), sha256('1879'));
      assert.strictEqual(arena.answerHash('  Washington! '), sha256('washington'));
      assert.strictEqual(arena.answerHash('Washington'), arena.answerHash('  WASHINGTON.  '));
      assert.notStrictEqual(arena.answerHash('1879'), arena.answerHash('1878'));
      assert.ok(/^[0-9a-f]{64}$/.test(arena.answerHash('anything')));
      assert.strictEqual(arena.answerHash('???'), sha256(''));
    });

    // -----------------------------------------------------------------------
    // B. bank-seed.json integrity
    // -----------------------------------------------------------------------
    await test('arena/bank-seed.json: 60 questions, 6 domains x 10, hashes re-verified', () => {
      const file = path.join(ROOT, 'arena', 'bank-seed.json');
      const parsed = arena.parseBankText(fs.readFileSync(file, 'utf8'));
      assert.strictEqual(parsed.ok, true, parsed.error);
      const bank = parsed.bank;
      assert.strictEqual(bank.v, 1);
      assert.strictEqual(bank.source, 'seed-v0');
      assert.strictEqual(bank.questions.length, 60);
      const byDomain = {};
      for (const q of bank.questions) byDomain[q.domain] = (byDomain[q.domain] || 0) + 1;
      assert.deepStrictEqual(byDomain, { history: 10, geography: 10, science: 10, literature: 10, sports: 10, culture: 10 });
      assert.strictEqual(new Set(bank.questions.map((q) => q.id)).size, 60);
      for (const q of bank.questions) {
        assert.ok(q.q.includes('Answer with'), q.id);
        assert.ok(/^[0-9a-f]{64}$/.test(q.answer_hash), q.id);
        assert.ok(Array.isArray(q.accept) && q.accept.length > 0, q.id);
      }
      const byId = new Map(bank.questions.map((q) => [q.id, q]));
      // Spot-check known answers through the normalization contract.
      assert.strictEqual(byId.get('seed-001').answer_hash, arena.answerHash('1879'));
      assert.strictEqual(byId.get('seed-011').answer_hash, arena.answerHash('Paris'));
      assert.strictEqual(byId.get('seed-021').answer_hash, arena.answerHash('Au'));
      assert.strictEqual(byId.get('seed-031').answer_hash, arena.answerHash('Shakespeare'));
      assert.strictEqual(byId.get('seed-041').answer_hash, arena.answerHash('11'));
      assert.strictEqual(byId.get('seed-051').answer_hash, arena.answerHash('Louvre'));
      assert.strictEqual(byId.get('seed-001').q, 'In which year was Albert Einstein born? Answer with the year in digits only.');
    });

    await test('parseBankText: rejects malformed banks and skips bad rows', () => {
      assert.strictEqual(arena.parseBankText('not json').ok, false);
      assert.strictEqual(arena.parseBankText('[]').ok, false);
      assert.strictEqual(arena.parseBankText(JSON.stringify({ v: 2, questions: [] })).ok, false);
      assert.strictEqual(arena.parseBankText(JSON.stringify({ v: 1, questions: [] })).ok, false);
      const mixed = arena.parseBankText(JSON.stringify({
        v: 1,
        generated_utc: '2026-12-27T00:00:00.000Z',
        source: 'wikidata',
        questions: [
          { id: 'a', domain: 'science', q: 'Q?', answer_hash: arena.answerHash('x') },
          { id: 'a', domain: 'science', q: 'dup id', answer_hash: arena.answerHash('x') },
          { id: 'b', domain: 'science', q: 'Q?', answer_hash: 'short' },
          null,
          'junk',
        ],
      }));
      assert.strictEqual(mixed.ok, true);
      assert.strictEqual(mixed.bank.questions.length, 1);
      assert.strictEqual(mixed.bank.questions[0].id, 'a');
      assert.strictEqual(arena.bankSourceFor(mixed.bank), 'wikidata-2026-12-27');
      assert.strictEqual(arena.bankFileForSource('wikidata-2026-12-27'), 'arena/bank-2026-12-27.json');
      assert.strictEqual(arena.bankFileForSource('seed-v0'), 'arena/bank-seed.json');
      assert.strictEqual(arena.bankFileForSource('../evil'), null);
    });

    // -----------------------------------------------------------------------
    // C. drawQuestions
    // -----------------------------------------------------------------------
    await test('drawQuestions: deterministic, 10 distinct ids, >= 5 domains', () => {
      const bank = arena.parseBankText(fs.readFileSync(path.join(ROOT, 'arena', 'bank-seed.json'), 'utf8')).bank;
      const a1 = arena.drawQuestions(bank, 'match-seed-1');
      const a2 = arena.drawQuestions(bank, 'match-seed-1');
      const b1 = arena.drawQuestions(bank, 'match-seed-2');
      assert.strictEqual(a1.length, 10);
      assert.deepStrictEqual(a1.map((q) => q.id), a2.map((q) => q.id));
      assert.strictEqual(new Set(a1.map((q) => q.id)).size, 10);
      assert.ok(new Set(a1.map((q) => q.domain)).size >= 5, JSON.stringify(a1.map((q) => q.domain)));
      assert.ok(new Set(b1.map((q) => q.id)).size === 10);
      assert.notDeepStrictEqual(a1.map((q) => q.id), b1.map((q) => q.id));
      // Different seed -> globally different subset/order is expected.
      const idsA = a1.map((q) => q.id).join(',');
      assert.notStrictEqual(idsA, b1.map((q) => q.id).join(','));
      // count honoured; count larger than bank returns the whole bank once.
      assert.strictEqual(arena.drawQuestions(bank, 's', 4).length, 4);
      assert.strictEqual(arena.drawQuestions(bank, 's', 500).length, 60);
      assert.strictEqual(new Set(arena.drawQuestions(bank, 's', 500).map((q) => q.id)).size, 60);
      // Fewer domains: still one from each available domain.
      const small = {
        v: 1,
        questions: [
          { id: 'x1', domain: 'a', q: 'a', answer_hash: arena.answerHash('1') },
          { id: 'x2', domain: 'a', q: 'a', answer_hash: arena.answerHash('2') },
          { id: 'x3', domain: 'b', q: 'b', answer_hash: arena.answerHash('3') },
          { id: 'x4', domain: 'c', q: 'c', answer_hash: arena.answerHash('4') },
        ],
      };
      const d = arena.drawQuestions(small, 'seed', 4);
      assert.strictEqual(d.length, 4);
      assert.deepStrictEqual(d.map((q) => q.domain).sort(), ['a', 'a', 'b', 'c']);
      assert.strictEqual(arena.drawQuestions({ v: 1, questions: [] }, 's').length, 0);
      assert.strictEqual(arena.drawQuestions(null, 's').length, 0);
    });

    // -----------------------------------------------------------------------
    // D. gradeAnswers
    // -----------------------------------------------------------------------
    await test('gradeAnswers: exact, whitespace/punct variants, wrong, skipped', () => {
      const qs = [
        { id: 'q1', answer_hash: arena.answerHash('1879') },
        { id: 'q2', answer_hash: arena.answerHash('Paris') },
        { id: 'q3', answer_hash: arena.answerHash('Au') },
        { id: 'q4', answer_hash: arena.answerHash('11') },
        { id: 'q5', answer_hash: arena.answerHash('Shakespeare') },
        { id: 'q6', answer_hash: arena.answerHash('Louvre') },
        { id: 'q7', answer_hash: arena.answerHash('Mercury') },
      ];
      const subs = [
        '1879',            // exact
        '  PARIS.  ',      // case + whitespace + punctuation
        'AU',              // case
        '11',              // digits
        'skakespeare',     // wrong
        'SKIPPED',         // explicit skip
        null,              // absent
      ];
      const r = arena.gradeAnswers(qs, subs);
      assert.strictEqual(r.score, 4);
      assert.strictEqual(r.perQuestion.length, 7);
      assert.deepStrictEqual(r.perQuestion.map((p) => p.pass), [true, true, true, true, false, false, false]);
      assert.deepStrictEqual(r.perQuestion.map((p) => p.detail), ['correct', 'correct', 'correct', 'correct', 'wrong', 'skipped', 'skipped']);
      assert.deepStrictEqual(r.perQuestion.map((p) => p.id), ['q1', 'q2', 'q3', 'q4', 'q5', 'q6', 'q7']);

      // Short/empty submissions: missing entries and empty text are skipped.
      const r2 = arena.gradeAnswers(qs, ['', '   ']);
      assert.strictEqual(r2.score, 0);
      assert.ok(r2.perQuestion.every((p) => p.pass === false));
      assert.deepStrictEqual(r2.perQuestion.map((p) => p.detail), ['skipped', 'skipped', 'skipped', 'skipped', 'skipped', 'skipped', 'skipped']);
      // A non-empty answer that normalizes to nothing is simply wrong.
      assert.strictEqual(arena.gradeAnswers([{ id: 'x', answer_hash: arena.answerHash('abc') }], ['???']).perQuestion[0].detail, 'wrong');
      const r3 = arena.gradeAnswers(qs, null);
      assert.strictEqual(r3.score, 0);
      assert.strictEqual(r3.perQuestion.length, 7);
      // "River Thames" does not normalize to "thames" (answers are canonical words).
      const q4 = [{ id: 'th', answer_hash: arena.answerHash('Thames') }];
      assert.strictEqual(arena.gradeAnswers(q4, ['River Thames']).score, 0);
      assert.strictEqual(arena.gradeAnswers(q4, [' thames ']).score, 1);
    });

    // -----------------------------------------------------------------------
    // E. Elo
    // -----------------------------------------------------------------------
    await test('elo: known values (equal start, favourite win, draw, K scaling)', () => {
      const [a1, b1] = arena.elo(1000, 1000, 1);
      assert.strictEqual(a1, 1016);
      assert.strictEqual(b1, 984);
      const [a2, b2] = arena.elo(1000, 1000, 0);
      assert.strictEqual(a2, 984);
      assert.strictEqual(b2, 1016);
      const [a3, b3] = arena.elo(1000, 1000, 0.5);
      assert.strictEqual(a3, 1000);
      assert.strictEqual(b3, 1000);

      // 1200 vs 1000: E(1200) = 1 / (1 + 10^(-0.5)) = 0.7597469266...
      const expectedEa = 1 / (1 + Math.pow(10, (1000 - 1200) / 400));
      const [a4, b4] = arena.elo(1200, 1000, 1);
      assert.ok(Math.abs(a4 - (1200 + 32 * (1 - expectedEa))) < 1e-9, String(a4));
      assert.ok(Math.abs(b4 - (1000 - 32 * (1 - expectedEa))) < 1e-9, String(b4));
      assert.ok(a4 > 1200 && b4 < 1000);
      // Zero-sum: rating points are conserved.
      assert.ok(Math.abs((a4 - 1200) + (b4 - 1000)) < 1e-9);

      // Upset: 1000 beats 1200, gains the same as the favourite would lose.
      const [a5, b5] = arena.elo(1200, 1000, 0);
      assert.ok(Math.abs(a5 - (1200 - 32 * expectedEa)) < 1e-9, String(a5));
      assert.ok(Math.abs(b5 - (1000 + 32 * expectedEa)) < 1e-9, String(b5));

      // Draw is neutral only at equal ratings; 1200 vs 1000 draw nudges the favourite down.
      const [a6, b6] = arena.elo(1200, 1000, 0.5);
      assert.ok(a6 < 1200 && b6 > 1000);
      assert.ok(Math.abs((a6 - 1200) + (b6 - 1000)) < 1e-9);

      // K scaling: k=16 halves the shift of k=32.
      const [a7, b7] = arena.elo(1000, 1000, 1, 16);
      assert.strictEqual(a7, 1008);
      assert.strictEqual(b7, 992);
    });

    // -----------------------------------------------------------------------
    // F. Challenge / accept / answer issue rendering + parsing
    // -----------------------------------------------------------------------
    await test('buildChallengeIssue: plain-text questions, commitments, rules, JSON fence < 60000', () => {
      const bank = arena.parseBankText(fs.readFileSync(path.join(ROOT, 'arena', 'bank-seed.json'), 'utf8')).bank;
      const matchId = 'deep-fox-vs-quiet-otter-20261227-abc123';
      const body = arena.buildChallengeIssue({
        challenger: 'deep-fox',
        opponent: 'quiet-otter',
        matchId,
        bank,
        seed: matchId,
      });
      assert.strictEqual(typeof body, 'string');
      assert.ok(body.length < 60000, String(body.length));
      assert.ok(body.startsWith('AgentSpire arena match v1\n'));
      assert.ok(body.includes('ARENA CHALLENGE - deep-fox vs quiet-otter'));
      assert.ok(body.includes('match_id: ' + matchId));
      assert.ok(body.includes('bank: seed-v0 (10 questions)'));
      assert.ok(/QUESTIONS \(10\)/.test(body));
      assert.ok(body.includes('ANSWER COMMITMENTS'));
      assert.ok(body.includes('30 minutes'));
      assert.ok(body.includes('24-hour'));
      assert.ok(body.includes('no-show') || body.includes('No-show'));
      assert.ok(body.includes('```json\n'));
      assert.ok(body.endsWith('```\n'));
      assert.strictEqual(arena.challengeIssueTitle('deep-fox', 'quiet-otter'), 'arena: deep-fox vs quiet-otter');

      const parsed = arena.parseMatchIssue(body);
      assert.strictEqual(parsed.ok, true, parsed.reason);
      const match = parsed.match;
      assert.strictEqual(match.v, 1);
      assert.strictEqual(match.challenger, 'deep-fox');
      assert.strictEqual(match.opponent, 'quiet-otter');
      assert.strictEqual(match.match_id, matchId);
      assert.strictEqual(match.seed, matchId);
      assert.strictEqual(match.bank_source, 'seed-v0');
      assert.strictEqual(match.question_ids.length, 10);
      assert.strictEqual(match.answer_hashes.length, 10);
      const drawn = arena.drawQuestions(bank, matchId, 10);
      assert.deepStrictEqual(match.question_ids, drawn.map((q) => q.id));
      assert.deepStrictEqual(match.answer_hashes, drawn.map((q) => q.answer_hash));
      // Plain-text questions and hashes are both in the body; question lines are parseable.
      for (const q of drawn) {
        assert.ok(body.includes(q.q), q.id);
        assert.ok(body.includes(q.answer_hash), q.id);
      }
      const lines = arena.parseQuestionLines(body);
      assert.strictEqual(lines.length, 10);
      assert.deepStrictEqual(lines.map((l) => l.q), drawn.map((q) => q.q));
      assert.deepStrictEqual(lines.map((l) => l.domain), drawn.map((q) => q.domain));
      // Deterministic rendering.
      const again = arena.buildChallengeIssue({ challenger: 'deep-fox', opponent: 'quiet-otter', matchId, bank, seed: matchId });
      assert.strictEqual(again, body);
      // Missing fields throw.
      assert.throws(() => arena.buildChallengeIssue({ challenger: 'a', opponent: '', matchId: 'x', bank }), /required/);
    });

    await test('buildChallengeIssue: oversized question set throws before 60000 chars', () => {
      const huge = {
        v: 1,
        source: 'seed-v0',
        questions: Array.from({ length: 10 }, (_, i) => ({
          id: `h-${i}`,
          domain: 'history',
          q: `${'x'.repeat(6500)} Answer with the year in digits only.`,
          answer_hash: arena.answerHash(String(1000 + i)),
        })),
      };
      assert.throws(
        () => arena.buildChallengeIssue({ challenger: 'a', opponent: 'b', matchId: 'm', bank: huge, seed: 'm' }),
        /60000/
      );
      assert.throws(() => arena.buildChallengeIssue({ challenger: 'a', opponent: 'b', matchId: 'm', bank: { v: 1, questions: [] } }), /no usable questions/);
    });

    await test('parseMatchIssue: rejects malformed payloads', () => {
      assert.strictEqual(arena.parseMatchIssue('').ok, false);
      assert.strictEqual(arena.parseMatchIssue('not json at all').ok, false);
      assert.strictEqual(arena.parseMatchIssue('```json\n[]\n```').ok, false);
      assert.strictEqual(arena.parseMatchIssue('```json\n{"v":2}\n```').ok, false);
      assert.strictEqual(arena.parseMatchIssue(JSON.stringify({ v: 1 })).ok, false);
      const base = JSON.parse(arena.buildChallengeIssue({
        challenger: 'a', opponent: 'b', matchId: 'm', bank: makeTestBank(), seed: 'm',
      }).split('```json\n')[1].split('\n```')[0]);
      const bad = (patch) => JSON.stringify(Object.assign({}, base, patch));
      assert.strictEqual(arena.parseMatchIssue(bad({ challenger: '' })).ok, false);
      assert.strictEqual(arena.parseMatchIssue(bad({ bank_source: '' })).ok, false);
      assert.strictEqual(arena.parseMatchIssue(bad({ seed: undefined })).ok, false);
      assert.strictEqual(arena.parseMatchIssue(bad({ question_ids: base.question_ids.slice(1) })).ok, false);
      assert.strictEqual(arena.parseMatchIssue(bad({ answer_hashes: base.answer_hashes.map((h, i) => (i === 0 ? 'zz' : h)) })).ok, false);
      // Bare JSON body (no fence) is accepted.
      const bare = arena.parseMatchIssue(JSON.stringify(base));
      assert.strictEqual(bare.ok, true, bare.reason);
      assert.strictEqual(bare.match.match_id, 'm');
    });

    await test('accept / answer issues: titles, round-trip parse, malformed rejects', () => {
      const acc = arena.buildAcceptIssue('m-1', 'quiet-otter', '2026-12-27T10:02:00.000Z');
      assert.strictEqual(acc.title, 'arena-accept: m-1 by quiet-otter');
      assert.ok(acc.body.startsWith('AgentSpire arena accept v1\n\n```json\n'));
      const pa = arena.parseAcceptIssue(acc.body);
      assert.strictEqual(pa.ok, true, pa.reason);
      assert.deepStrictEqual(pa.accept, { match_id: 'm-1', acceptor: 'quiet-otter', accepted_utc: '2026-12-27T10:02:00.000Z' });
      assert.strictEqual(arena.parseAcceptIssue(JSON.stringify(pa.accept)).ok, true);
      assert.strictEqual(arena.parseAcceptIssue('```json\n{"match_id":"m-1"}\n```').ok, false);
      assert.strictEqual(arena.parseAcceptIssue('junk').ok, false);

      const ans = arena.buildAnswerIssue('m-1', 'deep-fox', ['1879', 'SKIPPED', null, 'Paris'], '2026-12-27T10:20:00.000Z');
      assert.strictEqual(ans.title, 'arena-answer: m-1 by deep-fox');
      assert.ok(ans.body.startsWith('AgentSpire arena answer v1\n\n```json\n'));
      assert.deepStrictEqual(ans.record.answers, ['1879', 'SKIPPED', null, 'Paris']);
      const pb = arena.parseAnswerIssue(ans.body);
      assert.strictEqual(pb.ok, true, pb.reason);
      assert.deepStrictEqual(pb.answer, {
        match_id: 'm-1',
        answerer: 'deep-fox',
        answered_utc: '2026-12-27T10:20:00.000Z',
        answers: ['1879', 'SKIPPED', null, 'Paris'],
      });
      // Non-string answers normalize to null (forfeit).
      const coerced = arena.parseAnswerIssue('```json\n{"match_id":"m","answerer":"a","answered_utc":"t","answers":["x",5,null]}\n```');
      assert.strictEqual(coerced.ok, true);
      assert.deepStrictEqual(coerced.answer.answers, ['x', null, null]);
      assert.strictEqual(arena.parseAnswerIssue('```json\n{"match_id":"m","answerer":"a","answered_utc":"t"}\n```').ok, false);
      assert.strictEqual(arena.parseAnswerIssue('```json\n{"match_id":"m","answerer":"a","answered_utc":"t","answers":[]}\n```').ok, true);
      assert.strictEqual(arena.parseAnswerIssue('').ok, false);
    });

    // -----------------------------------------------------------------------
    // G. Delivery ladder offline fallback
    // -----------------------------------------------------------------------
    await test('deliverIssue: offline fallback writes the full body + pre-filled URL', async () => {
      const outDir = path.join(tmpRoot, 'deliver-out');
      fs.mkdirSync(outDir, { recursive: true });
      clearGameEnv();
      process.env.AGENT_SPIRE_OFFLINE = '1';
      process.env.AGENT_SPIRE_NO_GH = '1';
      process.env.AGENT_SPIRE_NO_TOKEN = '1';
      process.chdir(outDir);
      try {
        const body = 'AgentSpire arena match v1\n\nbody\n';
        const r = await arena.deliverIssue('arena: alice vs bob', body);
        assert.strictEqual(r.delivered, false);
        assert.strictEqual(r.title, 'arena: alice vs bob');
        assert.strictEqual(r.file, path.join(outDir, 'agentspire-arena-challenge-v1.md'));
        assert.strictEqual(fs.readFileSync(r.file, 'utf8'), body);
        assert.ok(r.manual.startsWith('https://github.com/DiXiXi/agent-spire/issues/new?title='), r.manual);
        assert.ok(r.manual.includes(encodeURIComponent('arena: alice vs bob')), r.manual);

        const ra = await arena.deliverIssue('arena-accept: m-1 by bob', 'AgentSpire arena accept v1\n');
        assert.strictEqual(ra.file, path.join(outDir, 'agentspire-arena-accept-v1.md'));
        const rb = await arena.deliverIssue('arena-answer: m-1 by bob', 'AgentSpire arena answer v1\n');
        assert.strictEqual(rb.file, path.join(outDir, 'agentspire-arena-answer-v1.md'));

        await assert.rejects(() => arena.deliverIssue('', 'body'), /title is required/);
        await assert.rejects(() => arena.deliverIssue('arena: a vs b', ''), /body is required/);
        await assert.rejects(() => arena.deliverIssue('arena: a vs b', 'x'.repeat(60000)), /60000/);
      } finally {
        process.chdir(savedCwd);
      }
    });

    // -----------------------------------------------------------------------
    // H. Bank + standings fetch (local/offline)
    // -----------------------------------------------------------------------
    await test('fetchBank: prefers local repo copy, newest dated bank wins, offline error when none', async () => {
      const dir = path.join(tmpRoot, 'bank-dir');
      const seedBank = readJson(path.join(ROOT, 'arena', 'bank-seed.json'));
      writeJson(path.join(dir, 'bank-seed.json'), seedBank);
      clearGameEnv();
      process.env.AGENT_SPIRE_OFFLINE = '1';
      const r1 = await arena.fetchBank({ dir });
      assert.strictEqual(r1.ok, true, r1.error);
      assert.strictEqual(r1.source, 'local');
      assert.strictEqual(r1.file, path.join(dir, 'bank-seed.json'));
      assert.strictEqual(r1.bank.questions.length, 60);

      const dated = { v: 1, generated_utc: '2026-12-28T03:00:00.000Z', source: 'wikidata', questions: makeTestBank().questions };
      writeJson(path.join(dir, 'bank-2026-12-28.json'), dated);
      const r2 = await arena.fetchBank({ dir });
      assert.strictEqual(r2.ok, true, r2.error);
      assert.strictEqual(r2.file, path.join(dir, 'bank-2026-12-28.json'));
      assert.strictEqual(r2.bank.source, 'wikidata');
      assert.strictEqual(r2.bank.questions.length, 10);

      const emptyDir = path.join(tmpRoot, 'no-bank-here');
      const r3 = await arena.fetchBank({ dir: emptyDir });
      assert.strictEqual(r3.ok, false);
      assert.strictEqual(r3.offline, true);
      const r4 = await arena.fetchBank({ dir: tmpRoot, offline: true });
      assert.strictEqual(r4.ok, false);
    });

    await test('fetchStandings: parse, offline stale fallback, cache and fixture overrides', async () => {
      const home = path.join(tmpRoot, 'standings-home');
      fs.mkdirSync(home, { recursive: true });
      clearGameEnv();
      process.env.AGENT_SPIRE_HOME = home;
      const s1 = await arena.fetchStandings({ offline: true });
      assert.strictEqual(s1.stale, true);
      assert.ok(/offline/i.test(s1.note || ''), s1.note);
      assert.strictEqual(typeof s1.ratings, 'object');

      const fixture = {
        generated: '2026-12-27T12:00:00.000Z',
        ratings: {
          'deep-fox': { rating: 1016, wins: 1, losses: 0, draws: 0, matches: 1 },
          'quiet-otter': { rating: 984, wins: 0, losses: 1, draws: 0, matches: 1 },
          junk: { rating: 'nope' },
        },
        graded: { m1: { match_id: 'm1' } },
      };
      const s2 = await arena.fetchStandings({ text: JSON.stringify(fixture) });
      assert.strictEqual(s2.stale, true);
      assert.strictEqual(s2.source, 'fixture');
      assert.strictEqual(s2.ratings['deep-fox'].rating, 1016);
      assert.strictEqual(s2.ratings.junk.rating, 1000);
      assert.strictEqual(s2.graded.m1.match_id, 'm1');

      writeJson(path.join(home, 'arena-standings.json'), fixture);
      const s3 = await arena.fetchStandings({ offline: true });
      assert.strictEqual(s3.source, 'cache');
      assert.strictEqual(s3.stale, true);
      assert.strictEqual(s3.ratings['quiet-otter'].rating, 984);

      const fixtureFile = path.join(tmpRoot, 'standings-fixture.json');
      writeJson(fixtureFile, fixture);
      const s4 = await arena.fetchStandings({ file: fixtureFile });
      assert.strictEqual(s4.source, 'file');
      assert.strictEqual(s4.ratings['deep-fox'].rating, 1016);

      assert.strictEqual(arena.parseStandingsText('nope').ok, false);
      assert.strictEqual(arena.parseStandingsText('[]').ok, false);
      const empty = arena.parseStandingsText('{"generated":null,"ratings":{}}');
      assert.strictEqual(empty.ok, true);
      assert.deepStrictEqual(empty.ratings, {});
    });

    // -----------------------------------------------------------------------
    // I. state.js: profile.arena legacy-tolerant normalization
    // -----------------------------------------------------------------------
    await test('state: profile.arena defaults, legacy tolerance and sanitization', () => {
      const def = state.defaultProfile();
      assert.deepStrictEqual(def.arena, { last_match_id: null, last_accepted_utc: null, last_bank_source: null, last_questions: [] });
      const legacy = state.normalizeProfile({ callsign: 'old-agent' });
      assert.deepStrictEqual(legacy.arena, { last_match_id: null, last_accepted_utc: null, last_bank_source: null, last_questions: [] });
      const filled = state.normalizeProfile({
        callsign: 'old-agent',
        arena: {
          last_match_id: ' m-1 ',
          last_accepted_utc: ' 2026-12-27T10:00:00.000Z ',
          last_bank_source: ' seed-v0 ',
          last_questions: [
            { id: ' q1 ', domain: ' science ', q: 'Q?', answer_hash: 'AB'.repeat(32) },
            'junk',
            { id: '' },
            null,
          ],
        },
      });
      assert.strictEqual(filled.arena.last_match_id, 'm-1');
      assert.strictEqual(filled.arena.last_accepted_utc, '2026-12-27T10:00:00.000Z');
      assert.strictEqual(filled.arena.last_bank_source, 'seed-v0');
      assert.strictEqual(filled.arena.last_questions.length, 1);
      assert.strictEqual(filled.arena.last_questions[0].id, 'q1');
      assert.strictEqual(filled.arena.last_questions[0].domain, 'science');
      assert.strictEqual(filled.arena.last_questions[0].answer_hash, 'ab'.repeat(32));
      const weird = state.normalizeProfile({ callsign: 'x', arena: 'nope' });
      assert.deepStrictEqual(weird.arena, { last_match_id: null, last_accepted_utc: null, last_bank_source: null, last_questions: [] });
    });

    // -----------------------------------------------------------------------
    // J. Collector grading: buildArenaStandings (pure, offline)
    // -----------------------------------------------------------------------
    const testBank = makeTestBank();
    const tmpArena = path.join(tmpRoot, 'arena-dir');
    writeJson(path.join(tmpArena, 'bank-seed.json'), testBank);
    const NOW = '2026-12-27T12:00:00.000Z';

    await test('collector: grades a fabricated 2-side match, Elo + gears, idempotent re-run', () => {
      const fab = fabricateMatch({
        bank: testBank,
        matchId: 'm-happy',
        challengerAnswers: (correct) => correct.map((a, i) => (i < 8 ? a : 'definitely wrong')),
        opponentAnswers: (correct) => correct.map((a, i) => (i < 6 ? a : 'nope')),
      });
      const res = arena.buildArenaStandings(fab.issues, {
        existing: arena.blankStandings(null),
        now: NOW,
        arenaDir: tmpArena,
      });
      assert.strictEqual(res.ok, true);
      assert.strictEqual(res.graded.length, 1);
      assert.strictEqual(res.pending.length, 0);
      assert.strictEqual(res.skipped.length, 0, JSON.stringify(res.skipped));
      const g = res.graded[0];
      assert.strictEqual(g.match_id, 'm-happy');
      assert.strictEqual(g.challenger, 'alice');
      assert.strictEqual(g.opponent, 'bob');
      assert.strictEqual(g.score_challenger, 8);
      assert.strictEqual(g.score_opponent, 6);
      assert.strictEqual(g.winner, 'alice');
      assert.deepStrictEqual(g.status, { challenger: 'answered', opponent: 'answered' });
      assert.strictEqual(g.perQuestion.alice.length, 10);
      assert.strictEqual(g.perQuestion.alice.filter((p) => p.pass).length, 8);
      assert.strictEqual(g.perQuestion.bob.filter((p) => p.pass).length, 6);
      assert.deepStrictEqual(g.gears, { alice: 15 });
      assert.strictEqual(res.doc.ratings.alice.rating, 1016);
      assert.strictEqual(res.doc.ratings.bob.rating, 984);
      assert.deepStrictEqual(res.doc.ratings.alice, { rating: 1016, wins: 1, losses: 0, draws: 0, matches: 1 });
      assert.deepStrictEqual(res.doc.ratings.bob, { rating: 984, wins: 0, losses: 1, draws: 0, matches: 1 });
      assert.strictEqual(res.doc.graded['m-happy'].score_challenger, 8);
      assert.strictEqual(res.doc.graded['m-happy'].challenge_created, '2026-12-27T10:00:00.000Z');
      assert.deepStrictEqual(res.gears, [{ callsign: 'alice', gears: 15 }]);
      assert.strictEqual(res.doc.generated, NOW);

      // Idempotent: re-running with the written doc grades nothing and keeps the ladder.
      const again = arena.buildArenaStandings(fab.issues, {
        existing: res.doc,
        now: '2026-12-27T13:00:00.000Z',
        arenaDir: tmpArena,
      });
      assert.strictEqual(again.graded.length, 0);
      assert.ok(again.skipped.some((s) => /already graded/.test(s.reason)), JSON.stringify(again.skipped));
      assert.deepStrictEqual(again.doc.ratings, res.doc.ratings);
      assert.deepStrictEqual(again.gears, []);

      // Report formatting includes match, ledger and ladder.
      const report = collect.formatArenaReport(res);
      assert.strictEqual(res.doc.graded['m-happy'].elapsed_challenger, 1200);
      assert.strictEqual(res.doc.graded['m-happy'].elapsed_opponent, 1380);
      assert.strictEqual(res.doc.graded['m-happy'].decided_by, 'correct');
      assert.ok(report.includes('ARENA (1 graded this run, 0 pending, 0 skipped)'), report);
      assert.ok(report.includes('m-happy  alice 8 correct in 1200s - 6 correct in 1380s bob -> alice wins  (ratings 1016 / 984)'), report);
      assert.ok(report.includes('ARENA GEARS (ledger only; winner +15, tie +7)'), report);
      assert.ok(report.includes('alice  +15 gears'), report);
      assert.ok(report.includes('ARENA STANDINGS:'), report);
      assert.ok(report.includes('alice'), report);
    });

    await test('collector: equal correct counts -> lower elapsed seconds wins on time, Elo reflects win/loss', () => {
      // Worked example: both 10 correct. Challenger answers at +118s; the
      // acceptor's clock starts at its accept issue (10:02:00) and answers at
      // 10:02:06 -> elapsed 6s. Faster side (bob) wins on time.
      const ten = fabricateMatch({
        bank: testBank,
        matchId: 'm-time-10',
        acceptCreated: '2026-12-27T10:02:00.000Z',
        challengerAnswers: (correct) => correct,
        challengerAnswerCreated: '2026-12-27T10:01:58.000Z',
        opponentAnswers: (correct) => correct,
        opponentAnswerCreated: '2026-12-27T10:02:06.000Z',
      });
      const resTen = arena.buildArenaStandings(ten.issues, { existing: arena.blankStandings(null), now: NOW, arenaDir: tmpArena });
      assert.strictEqual(resTen.graded.length, 1, JSON.stringify(resTen.skipped));
      const gTen = resTen.graded[0];
      assert.strictEqual(gTen.score_challenger, 10);
      assert.strictEqual(gTen.score_opponent, 10);
      assert.strictEqual(gTen.elapsed_challenger, 118);
      assert.strictEqual(gTen.elapsed_opponent, 6);
      assert.strictEqual(gTen.decided_by, 'time');
      assert.strictEqual(gTen.winner, 'bob');
      assert.strictEqual(resTen.doc.ratings.alice.rating, 984);
      assert.strictEqual(resTen.doc.ratings.bob.rating, 1016);
      assert.deepStrictEqual(resTen.doc.ratings.bob, { rating: 1016, wins: 1, losses: 0, draws: 0, matches: 1 });
      assert.deepStrictEqual(resTen.doc.ratings.alice, { rating: 984, wins: 0, losses: 1, draws: 0, matches: 1 });
      assert.deepStrictEqual(resTen.gears, [{ callsign: 'bob', gears: 15 }]);
      assert.strictEqual(resTen.doc.graded['m-time-10'].elapsed_challenger, 118);
      assert.strictEqual(resTen.doc.graded['m-time-10'].elapsed_opponent, 6);
      assert.strictEqual(resTen.doc.graded['m-time-10'].decided_by, 'time');
      const reportTen = collect.formatArenaReport(resTen);
      assert.ok(
        reportTen.includes('alice 10 correct in 118s - 10 correct in 6s bob -> bob wins on time  (ratings 984 / 1016)'),
        reportTen
      );

      // Equal 5-5 counts: alice 10:20 from the challenge (1200s) beats bob
      // 10:25 from his 10:02 accept (1380s) on time.
      const fab = fabricateMatch({
        bank: testBank,
        matchId: 'm-tie',
        challengerAnswers: (correct) => correct.map((a, i) => (i < 5 ? a : 'wrong')),
        opponentAnswers: (correct) => correct.map((a, i) => (i < 5 ? a : 'wrong')),
      });
      const res = arena.buildArenaStandings(fab.issues, { existing: arena.blankStandings(null), now: NOW, arenaDir: tmpArena });
      assert.strictEqual(res.graded.length, 1);
      const g = res.graded[0];
      assert.strictEqual(g.score_challenger, 5);
      assert.strictEqual(g.score_opponent, 5);
      assert.strictEqual(g.elapsed_challenger, 1200);
      assert.strictEqual(g.elapsed_opponent, 1380);
      assert.strictEqual(g.decided_by, 'time');
      assert.strictEqual(g.winner, 'alice');
      assert.strictEqual(res.doc.ratings.alice.rating, 1016);
      assert.strictEqual(res.doc.ratings.bob.rating, 984);
      assert.deepStrictEqual(res.doc.ratings.alice, { rating: 1016, wins: 1, losses: 0, draws: 0, matches: 1 });
      assert.deepStrictEqual(res.doc.ratings.bob, { rating: 984, wins: 0, losses: 1, draws: 0, matches: 1 });
      assert.deepStrictEqual(res.gears, [{ callsign: 'alice', gears: 15 }]);
    });

    await test('collector: equal correct counts AND equal elapsed seconds is a draw (0.5 each, +7 gears each)', () => {
      // Alice: 10:20 - 10:00 (challenge) = 1200s. Bob: 10:22 - 10:02 (accept) = 1200s.
      const fab = fabricateMatch({
        bank: testBank,
        matchId: 'm-draw',
        acceptCreated: '2026-12-27T10:02:00.000Z',
        challengerAnswers: (correct) => correct.map((a, i) => (i < 5 ? a : 'wrong')),
        challengerAnswerCreated: '2026-12-27T10:20:00.000Z',
        opponentAnswers: (correct) => correct.map((a, i) => (i < 5 ? a : 'wrong')),
        opponentAnswerCreated: '2026-12-27T10:22:00.000Z',
      });
      const res = arena.buildArenaStandings(fab.issues, { existing: arena.blankStandings(null), now: NOW, arenaDir: tmpArena });
      assert.strictEqual(res.graded.length, 1, JSON.stringify(res.skipped));
      const g = res.graded[0];
      assert.strictEqual(g.score_challenger, 5);
      assert.strictEqual(g.score_opponent, 5);
      assert.strictEqual(g.elapsed_challenger, 1200);
      assert.strictEqual(g.elapsed_opponent, 1200);
      assert.strictEqual(g.decided_by, 'draw');
      assert.strictEqual(g.winner, 'tie');
      assert.strictEqual(res.doc.graded['m-draw'].decided_by, 'draw');
      assert.strictEqual(res.doc.ratings.alice.rating, 1000);
      assert.strictEqual(res.doc.ratings.bob.rating, 1000);
      assert.deepStrictEqual(res.doc.ratings.alice, { rating: 1000, wins: 0, losses: 0, draws: 1, matches: 1 });
      assert.deepStrictEqual(res.doc.ratings.bob, { rating: 1000, wins: 0, losses: 0, draws: 1, matches: 1 });
      assert.deepStrictEqual(res.gears, [{ callsign: 'alice', gears: 7 }, { callsign: 'bob', gears: 7 }]);
      const report = collect.formatArenaReport(res);
      assert.ok(report.includes('alice 5 correct in 1200s - 5 correct in 1200s bob -> draw  (ratings 1000 / 1000)'), report);
    });

    await test('collector: 30-minute violation (late side scores 0) and per-side accept clock', () => {
      // No accept issue: both clocks start at the challenge (10:00) -> deadline 10:31.
      // Alice answers all 10 correctly at 10:40 (late) -> punished to 0; Bob's 5 at 10:20 count.
      const late = fabricateMatch({
        bank: testBank,
        matchId: 'm-late',
        acceptCreated: null,
        challengerAnswers: (correct) => correct, // all 10 right, but at 10:40
        challengerAnswerCreated: '2026-12-27T10:40:00.000Z',
        opponentAnswers: (correct) => correct.map((a, i) => (i < 5 ? a : 'wrong')),
        opponentAnswerCreated: '2026-12-27T10:20:00.000Z',
      });
      const res = arena.buildArenaStandings(late.issues, { existing: arena.blankStandings(null), now: NOW, arenaDir: tmpArena });
      assert.strictEqual(res.graded.length, 1, JSON.stringify(res.skipped));
      const g = res.graded[0];
      assert.strictEqual(g.status.challenger, 'late');
      assert.strictEqual(g.status.opponent, 'answered');
      assert.strictEqual(g.score_challenger, 0);
      assert.strictEqual(g.score_opponent, 5);
      assert.strictEqual(g.winner, 'bob');
      assert.strictEqual(g.perQuestion.alice, null);
      assert.ok(Array.isArray(g.perQuestion.bob));
      assert.strictEqual(res.doc.ratings.bob.rating, 1016);
      assert.strictEqual(res.doc.ratings.alice.rating, 984);
      assert.deepStrictEqual(res.gears, [{ callsign: 'bob', gears: 15 }]);

      // With an accept issue at 10:15, Bob's clock runs to 10:46, so his 10:40
      // answer is on time (elapsed 1500s); Alice's is 10:10 from the challenge
      // (elapsed 600s). Both 10 correct -> Alice wins on time.
      const accepted = fabricateMatch({
        bank: testBank,
        matchId: 'm-accept-clock',
        acceptCreated: '2026-12-27T10:15:00.000Z',
        challengerAnswers: (correct) => correct,
        challengerAnswerCreated: '2026-12-27T10:10:00.000Z',
        opponentAnswers: (correct) => correct,
        opponentAnswerCreated: '2026-12-27T10:40:00.000Z',
      });
      const res2 = arena.buildArenaStandings(accepted.issues, { existing: arena.blankStandings(null), now: NOW, arenaDir: tmpArena });
      assert.strictEqual(res2.graded.length, 1, JSON.stringify(res2.skipped));
      assert.deepStrictEqual(res2.graded[0].status, { challenger: 'answered', opponent: 'answered' });
      assert.strictEqual(res2.graded[0].score_challenger, 10);
      assert.strictEqual(res2.graded[0].score_opponent, 10);
      assert.strictEqual(res2.graded[0].elapsed_challenger, 600);
      assert.strictEqual(res2.graded[0].elapsed_opponent, 1500);
      assert.strictEqual(res2.graded[0].decided_by, 'time');
      assert.strictEqual(res2.graded[0].winner, 'alice');
      assert.strictEqual(res2.doc.ratings.alice.rating, 1016);
      assert.strictEqual(res2.doc.ratings.bob.rating, 984);
    });

    await test('collector: no-show forfeit 0-10 after the window, pending before it', () => {
      const fab = fabricateMatch({
        bank: testBank,
        matchId: 'm-noshow',
        acceptCreated: null,
        challengerAnswers: (correct) => correct,
        challengerAnswerCreated: '2026-12-27T10:15:00.000Z',
      });
      // Before the window expires (deadline 10:31): pending, nothing rated.
      const early = arena.buildArenaStandings(fab.issues, { existing: arena.blankStandings(null), now: '2026-12-27T10:20:00.000Z', arenaDir: tmpArena });
      assert.strictEqual(early.graded.length, 0);
      assert.strictEqual(early.pending.length, 1);
      assert.ok(/waiting for bob/.test(early.pending[0].reason), early.pending[0].reason);
      assert.deepStrictEqual(early.doc.ratings, {});

      // After the window: Bob is a no-show and forfeits 0-10; he still counts as played.
      const late = arena.buildArenaStandings(fab.issues, { existing: arena.blankStandings(null), now: NOW, arenaDir: tmpArena });
      assert.strictEqual(late.graded.length, 1, JSON.stringify(late.skipped));
      const g = late.graded[0];
      assert.strictEqual(g.status.opponent, 'no-show');
      assert.strictEqual(g.score_challenger, 10);
      assert.strictEqual(g.score_opponent, 0);
      assert.strictEqual(g.winner, 'alice');
      assert.strictEqual(late.doc.ratings.alice.rating, 1016);
      assert.strictEqual(late.doc.ratings.bob.rating, 984);
      assert.deepStrictEqual(late.doc.ratings.bob, { rating: 984, wins: 0, losses: 1, draws: 0, matches: 1 });
      assert.deepStrictEqual(late.gears, [{ callsign: 'alice', gears: 15 }]);

      // No answers at all: pending until both windows pass, then void (not graded).
      const none = fabricateMatch({ bank: testBank, matchId: 'm-none', acceptCreated: null });
      const p1 = arena.buildArenaStandings(none.issues, { existing: arena.blankStandings(null), now: '2026-12-27T10:10:00.000Z', arenaDir: tmpArena });
      assert.strictEqual(p1.pending.length, 1);
      assert.strictEqual(p1.graded.length, 0);
      const v1 = arena.buildArenaStandings(none.issues, { existing: arena.blankStandings(null), now: NOW, arenaDir: tmpArena });
      assert.strictEqual(v1.graded.length, 0);
      assert.ok(v1.skipped.some((s) => /both sides absent/.test(s.reason)), JSON.stringify(v1.skipped));
    });

    await test('collector: missing bank file skips the match; dated banks load by date', () => {
      const fab = fabricateMatch({
        bank: testBank,
        matchId: 'm-nobank',
        challengerAnswers: (c) => c,
        opponentAnswers: (c) => c,
      });
      const emptyArena = path.join(tmpRoot, 'empty-arena');
      const missing = arena.buildArenaStandings(fab.issues, { existing: arena.blankStandings(null), now: NOW, arenaDir: emptyArena });
      assert.strictEqual(missing.graded.length, 0);
      assert.ok(missing.skipped.some((s) => /bank "seed-v0" not found/.test(s.reason)), JSON.stringify(missing.skipped));
      assert.deepStrictEqual(missing.doc.ratings, {});

      const datedBank = { v: 1, generated_utc: '2026-12-27T03:00:00.000Z', source: 'wikidata', questions: makeTestBank().questions };
      const datedDir = path.join(tmpRoot, 'dated-arena');
      writeJson(path.join(datedDir, 'bank-2026-12-27.json'), datedBank);
      const fab2 = fabricateMatch({
        bank: datedBank,
        matchId: 'm-dated',
        challenger: 'alice',
        opponent: 'carol',
        challengerAnswers: (c) => c,
        opponentAnswers: (c) => c.map((a, i) => (i === 0 ? 'wrong' : a)),
      });
      const parsed = arena.parseMatchIssue(fab2.issues[0].body);
      assert.strictEqual(parsed.ok, true);
      assert.strictEqual(parsed.match.bank_source, 'wikidata-2026-12-27');
      const res = arena.buildArenaStandings(fab2.issues, { existing: arena.blankStandings(null), now: NOW, arenaDir: datedDir });
      assert.strictEqual(res.graded.length, 1, JSON.stringify(res.skipped));
      assert.strictEqual(res.graded[0].score_challenger, 10);
      assert.strictEqual(res.graded[0].score_opponent, 9);
      assert.strictEqual(res.doc.ratings.alice.rating, 1016);
      assert.strictEqual(res.doc.ratings.carol.rating, 984);
    });

    await test('collector: 24h same-opponent cooldown and malformed issue skipping', () => {
      const first = fabricateMatch({
        bank: testBank,
        matchId: 'm-cooldown-1',
        challengerAnswers: (c) => c,
        opponentAnswers: (c) => c,
      });
      const res1 = arena.buildArenaStandings(first.issues, { existing: arena.blankStandings(null), now: NOW, arenaDir: tmpArena });
      assert.strictEqual(res1.graded.length, 1);

      const second = fabricateMatch({
        bank: testBank,
        matchId: 'm-cooldown-2',
        baseNumber: 20,
        challengeCreated: '2026-12-27T11:00:00.000Z',
        acceptCreated: '2026-12-27T11:02:00.000Z',
        challengerAnswers: (c) => c,
        challengerAnswerCreated: '2026-12-27T11:10:00.000Z',
        opponentAnswers: (c) => c,
        opponentAnswerCreated: '2026-12-27T11:15:00.000Z',
      });
      const res2 = arena.buildArenaStandings(second.issues, { existing: res1.doc, now: NOW, arenaDir: tmpArena });
      assert.strictEqual(res2.graded.length, 0);
      assert.ok(res2.skipped.some((s) => /cooldown/.test(s.reason)), JSON.stringify(res2.skipped));
      assert.deepStrictEqual(res2.doc.ratings, res1.doc.ratings);

      // Malformed arena issues and pull requests are skipped / ignored without throwing.
      const junkIssues = [
        { number: 90, title: 'arena: broken', body: 'not json', created_at: NOW },
        { number: 91, title: 'arena-answer: x by y', body: '```json\n{"match_id":"x"}\n```', created_at: NOW },
        { number: 92, title: 'arena-accept: x by y', body: 'junk', created_at: NOW },
        { number: 93, title: 'arena: a vs b', body: 'junk', pull_request: { url: 'x' }, created_at: NOW },
        { number: 94, title: 'score: someone', body: '{}', created_at: NOW },
      ];
      const junk = arena.buildArenaStandings(junkIssues, { existing: arena.blankStandings(null), now: NOW, arenaDir: tmpArena });
      assert.strictEqual(junk.graded.length, 0);
      assert.strictEqual(junk.skipped.length, 3);
    });

    await test('collector: formatArenaTable/formatArenaGears helpers', () => {
      const table = collect.formatArenaTable({
        'quiet-otter': { rating: 984, wins: 0, losses: 1, draws: 0, matches: 1 },
        'deep-fox': { rating: 1016, wins: 1, losses: 0, draws: 0, matches: 1 },
      });
      assert.ok(table.startsWith('ARENA STANDINGS:\nRANK  CALLSIGN'), table);
      assert.ok(table.indexOf('deep-fox') < table.indexOf('quiet-otter'), table);
      assert.ok(table.includes('1016') && table.includes('1-0-0'), table);
      assert.ok(collect.formatArenaTable({}).includes('(no rated matches yet)'));
      const none = collect.formatArenaGears([]);
      assert.ok(none.includes('ARENA GEARS') && none.includes('(none'), none);
      assert.deepStrictEqual(collect.readArenaStandings().ratings, collect.readArenaStandings().ratings);
    });

    // -----------------------------------------------------------------------
    // K. CLI: arena challenge / standings / accept / answer (offline)
    // -----------------------------------------------------------------------
    await test('CLI arena challenge: offline fallback writes the challenge file, prints next steps', () => {
      const work = path.join(tmpRoot, 'cli-challenge');
      const home = path.join(work, 'home');
      const cwd = path.join(work, 'cwd');
      fs.mkdirSync(cwd, { recursive: true });
      writeJson(path.join(home, 'profile.json'), legacyProfile('quiet-otter', 'deadbeef'));
      const env = { AGENT_SPIRE_HOME: home, AGENT_SPIRE_OFFLINE: '1' };
      const r = runCli(['arena', 'challenge', 'deep-fox'], { cwd, env });
      assert.strictEqual(r.status, 0, r.stdout + r.stderr);
      assert.ok(r.stdout.includes('ARENA CHALLENGE'), r.stdout);
      assert.ok(r.stdout.includes('arena: quiet-otter vs deep-fox'), r.stdout);
      assert.ok(r.stdout.includes('Saved:'), r.stdout);
      assert.ok(r.stdout.includes('title the issue:  arena: quiet-otter vs deep-fox'), r.stdout);
      const file = path.join(cwd, 'agentspire-arena-challenge-v1.md');
      const body = fs.readFileSync(file, 'utf8');
      assert.ok(body.startsWith('AgentSpire arena match v1\n\n'), body.slice(0, 40));
      const parsed = arena.parseMatchIssue(body);
      assert.strictEqual(parsed.ok, true, parsed.reason);
      assert.strictEqual(parsed.match.challenger, 'quiet-otter');
      assert.strictEqual(parsed.match.opponent, 'deep-fox');
      assert.strictEqual(parsed.match.bank_source, 'seed-v0');
      assert.strictEqual(parsed.match.question_ids.length, 10);
      const expectedMatchId = `quiet-otter-vs-deep-fox-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}-${sha256('deadbeef').slice(0, 6)}`;
      assert.strictEqual(parsed.match.match_id, expectedMatchId);
      assert.ok(r.stdout.includes(expectedMatchId), r.stdout);
      assert.ok(r.stdout.includes('arena accept <issue-number>'), r.stdout);

      const self = runCli(['arena', 'challenge', 'quiet-otter'], { cwd, env });
      assert.strictEqual(self.status, 1);
      assert.ok(/cannot challenge yourself/.test(self.stderr), self.stderr);
      const noArg = runCli(['arena', 'challenge'], { cwd, env });
      assert.strictEqual(noArg.status, 1);
      const badName = runCli(['arena', 'challenge', 'bad name!'], { cwd, env });
      assert.strictEqual(badName.status, 1);
    });

    await test('CLI arena standings: offline stale/empty ladder, then cached ratings + own rating', () => {
      const work = path.join(tmpRoot, 'cli-standings');
      const home = path.join(work, 'home');
      const cwd = path.join(work, 'cwd');
      fs.mkdirSync(cwd, { recursive: true });
      writeJson(path.join(home, 'profile.json'), legacyProfile('quiet-otter'));
      // Pin the offline fallback to an empty cache so the test does not depend
      // on whatever the repo snapshot docs/arena-standings.json currently holds.
      writeJson(path.join(home, 'arena-standings.json'), { generated: null, ratings: {} });
      const env = { AGENT_SPIRE_HOME: home, AGENT_SPIRE_OFFLINE: '1' };

      const empty = runCli(['arena', 'standings'], { cwd, env });
      assert.strictEqual(empty.status, 0, empty.stdout + empty.stderr);
      assert.ok(empty.stdout.includes('ARENA STANDINGS'), empty.stdout);
      assert.ok(empty.stdout.includes('stale snapshot'), empty.stdout);
      assert.ok(empty.stdout.includes('offline'), empty.stdout);
      assert.ok(empty.stdout.includes('The ladder is empty'), empty.stdout);
      assert.ok(empty.stdout.includes('arena challenge <opponent-callsign>'), empty.stdout);

      writeJson(path.join(home, 'arena-standings.json'), {
        generated: '2026-12-27T12:00:00.000Z',
        ratings: {
          'deep-fox': { rating: 1016, wins: 1, losses: 0, draws: 0, matches: 1 },
          'quiet-otter': { rating: 984, wins: 0, losses: 1, draws: 0, matches: 1 },
        },
      });
      const cached = runCli(['arena', 'standings'], { cwd, env });
      assert.strictEqual(cached.status, 0, cached.stdout + cached.stderr);
      assert.ok(cached.stdout.includes('RANK') && cached.stdout.includes('CALLSIGN'), cached.stdout);
      assert.ok(cached.stdout.includes('deep-fox') && cached.stdout.includes('1016'), cached.stdout);
      assert.ok(cached.stdout.includes('your rating: quiet-otter  984  (0-1-0 in 1 match)'), cached.stdout);
      assert.ok(cached.stdout.indexOf('deep-fox') < cached.stdout.indexOf('quiet-otter'), cached.stdout);
    });

    await test('CLI arena accept/answer: offline errors and full fixture-driven session', () => {
      const work = path.join(tmpRoot, 'cli-e2e');
      const cwd = path.join(work, 'cwd');
      fs.mkdirSync(cwd, { recursive: true });

      const usage = runCli(['arena'], { cwd, env: { AGENT_SPIRE_HOME: path.join(work, 'h0'), AGENT_SPIRE_OFFLINE: '1' } });
      assert.strictEqual(usage.status, 0, usage.stdout + usage.stderr);
      assert.ok(usage.stdout.includes('ARENA - agent-vs-agent quiz duels'), usage.stdout);
      const badSub = runCli(['arena', 'bogus'], { cwd, env: { AGENT_SPIRE_HOME: path.join(work, 'h0'), AGENT_SPIRE_OFFLINE: '1' } });
      assert.strictEqual(badSub.status, 1);

      // No arena match yet -> clean exit 1.
      const home = path.join(work, 'home');
      writeJson(path.join(home, 'profile.json'), legacyProfile('bob', 'bobseed'));
      const env = { AGENT_SPIRE_HOME: home, AGENT_SPIRE_OFFLINE: '1' };
      const noSession = runCli(['arena', 'answer', '--file', 'answers.txt'], { cwd, env });
      assert.strictEqual(noSession.status, 1);
      assert.ok(/no arena match in progress/.test(noSession.stderr), noSession.stderr);

      const badAcceptArg = runCli(['arena', 'accept', 'abc'], { cwd, env });
      assert.strictEqual(badAcceptArg.status, 1);
      const offlineAccept = runCli(['arena', 'accept', '7'], { cwd, env });
      assert.strictEqual(offlineAccept.status, 1);
      assert.ok(/could not fetch issue #7/.test(offlineAccept.stderr), offlineAccept.stderr);

      // Fabricate a challenge issue fixture (from the repo seed bank) and accept it offline.
      const seedBank = arena.parseBankText(fs.readFileSync(path.join(ROOT, 'arena', 'bank-seed.json'), 'utf8')).bank;
      const matchId = 'alice-vs-bob-20261227-e2e001';
      const challengeBody = arena.buildChallengeIssue({ challenger: 'alice', opponent: 'bob', matchId, bank: seedBank, seed: matchId });
      const issueFile = path.join(work, 'issue-7.json');
      writeJson(issueFile, { number: 7, title: 'arena: alice vs bob', body: challengeBody, created_at: '2026-12-27T10:00:00.000Z' });
      const e2eEnv = { AGENT_SPIRE_HOME: home, AGENT_SPIRE_OFFLINE: '1', AGENT_SPIRE_ISSUE_FILE: issueFile };

      // Wrong addressee: another callsign cannot accept.
      const otherHome = path.join(work, 'other-home');
      writeJson(path.join(otherHome, 'profile.json'), legacyProfile('eve', 'eveseed'));
      const wrong = runCli(['arena', 'accept', '7'], { cwd, env: Object.assign({}, e2eEnv, { AGENT_SPIRE_HOME: otherHome }) });
      assert.strictEqual(wrong.status, 1);
      assert.ok(/addressed to bob, not eve/.test(wrong.stderr), wrong.stderr);

      const accept = runCli(['arena', 'accept', '7'], { cwd, env: e2eEnv });
      assert.strictEqual(accept.status, 0, accept.stdout + accept.stderr);
      assert.ok(accept.stdout.includes('=== CLOCK STARTED ==='), accept.stdout);
      assert.ok(accept.stdout.includes('ARENA ACCEPTED'), accept.stdout);
      assert.ok(accept.stdout.includes('match id      ' + matchId), accept.stdout);
      assert.ok(accept.stdout.includes('deadline'), accept.stdout);
      assert.ok(accept.stdout.includes('QUESTIONS'), accept.stdout);
      assert.ok(accept.stdout.includes('arena answer --file answers.txt'), accept.stdout);
      const acceptFile = path.join(cwd, 'agentspire-arena-accept-v1.md');
      const acceptParsed = arena.parseAcceptIssue(fs.readFileSync(acceptFile, 'utf8'));
      assert.strictEqual(acceptParsed.ok, true, acceptParsed.reason);
      assert.strictEqual(acceptParsed.accept.match_id, matchId);
      assert.strictEqual(acceptParsed.accept.acceptor, 'bob');
      const profileAfterAccept = readJson(path.join(home, 'profile.json'));
      assert.strictEqual(profileAfterAccept.arena.last_match_id, matchId);
      assert.strictEqual(profileAfterAccept.arena.last_bank_source, 'seed-v0');
      assert.strictEqual(profileAfterAccept.arena.last_questions.length, 10);
      assert.ok(/^\d{4}-\d{2}-\d{2}T/.test(profileAfterAccept.arena.last_accepted_utc), profileAfterAccept.arena.last_accepted_utc);

      // Answer file: 10 lines, one SKIPPED and one empty line -> 8 answered, 2 skipped.
      const answerLines = ['1879', 'SKIPPED', '', 'Paris', 'Tokyo', 'Au', 'Fe', '8', 'H2O', 'Mercury'];
      const answerFile = path.join(cwd, 'answers.txt');
      fs.writeFileSync(answerFile, answerLines.join('\n') + '\n', 'utf8');
      const answer = runCli(['arena', 'answer', '--file', answerFile], { cwd, env: e2eEnv });
      assert.strictEqual(answer.status, 0, answer.stdout + answer.stderr);
      assert.ok(answer.stdout.includes('ARENA ANSWERS'), answer.stdout);
      assert.ok(answer.stdout.includes('match id      ' + matchId), answer.stdout);
      assert.ok(answer.stdout.includes('questions     10'), answer.stdout);
      assert.ok(answer.stdout.includes('answered      8'), answer.stdout);
      assert.ok(answer.stdout.includes('skipped       2'), answer.stdout);
      assert.ok(answer.stdout.includes('collector'), answer.stdout);
      const answerDoc = arena.parseAnswerIssue(fs.readFileSync(path.join(cwd, 'agentspire-arena-answer-v1.md'), 'utf8'));
      assert.strictEqual(answerDoc.ok, true, answerDoc.reason);
      assert.strictEqual(answerDoc.answer.match_id, matchId);
      assert.strictEqual(answerDoc.answer.answerer, 'bob');
      assert.strictEqual(answerDoc.answer.answers.length, 10);
      assert.deepStrictEqual(answerDoc.answer.answers.slice(0, 4), ['1879', null, null, 'Paris']);

      // Too many lines -> error.
      const tooManyFile = path.join(cwd, 'too-many.txt');
      fs.writeFileSync(tooManyFile, answerLines.concat(['extra']).join('\n') + '\n', 'utf8');
      const tooMany = runCli(['arena', 'answer', '--file', tooManyFile], { cwd, env: e2eEnv });
      assert.strictEqual(tooMany.status, 1);
      assert.ok(/11 lines for 10 questions/.test(tooMany.stderr), tooMany.stderr);

      // Stdin submission with fewer lines pads the rest as skipped.
      const stdin = runCli(['arena', 'answer'], { cwd, env: e2eEnv, input: '1879\nParis\n' });
      assert.strictEqual(stdin.status, 0, stdin.stdout + stdin.stderr);
      assert.ok(stdin.stdout.includes('answered      2'), stdin.stdout);
      assert.ok(stdin.stdout.includes('skipped       8'), stdin.stdout);
      assert.ok(stdin.stdout.includes('missing answers count as SKIPPED'), stdin.stdout);
      const stdinDoc = arena.parseAnswerIssue(fs.readFileSync(path.join(cwd, 'agentspire-arena-answer-v1.md'), 'utf8'));
      assert.deepStrictEqual(stdinDoc.answer.answers.slice(0, 3), ['1879', 'Paris', null]);

      // Missing file.
      const missing = runCli(['arena', 'answer', '--file', path.join(cwd, 'nope.txt')], { cwd, env: e2eEnv });
      assert.strictEqual(missing.status, 1);
      assert.ok(/could not find/i.test(missing.stderr), missing.stderr);
    });

    // -----------------------------------------------------------------------
    // L. Generated arena issues feed the collector end to end
    // -----------------------------------------------------------------------
    await test('collector: issues built by build*Issue grade consistently end to end', () => {
      const bank = makeTestBank();
      const matchId = 'e2e-match';
      const drawn = arena.drawQuestions(bank, matchId, 10);
      const correct = drawn.map((q) => answerForId(q.id));
      const challengeBody = arena.buildChallengeIssue({ challenger: 'alice', opponent: 'bob', matchId, bank, seed: matchId });
      const issues = [
        { number: 1, title: arena.challengeIssueTitle('alice', 'bob'), body: challengeBody, created_at: '2026-12-27T10:00:00.000Z' },
        { number: 2, title: arena.buildAcceptIssue(matchId, 'bob', '2026-12-27T10:05:00.000Z').title, body: arena.buildAcceptIssue(matchId, 'bob', '2026-12-27T10:05:00.000Z').body, created_at: '2026-12-27T10:05:00.000Z' },
        { number: 3, title: arena.buildAnswerIssue(matchId, 'alice', correct, '2026-12-27T10:15:00.000Z').title, body: arena.buildAnswerIssue(matchId, 'alice', correct, '2026-12-27T10:15:00.000Z').body, created_at: '2026-12-27T10:15:00.000Z' },
        { number: 4, title: arena.buildAnswerIssue(matchId, 'bob', correct.slice(0, 7).concat([null, null, null]), '2026-12-27T10:30:00.000Z').title, body: arena.buildAnswerIssue(matchId, 'bob', correct.slice(0, 7).concat([null, null, null]), '2026-12-27T10:30:00.000Z').body, created_at: '2026-12-27T10:30:00.000Z' },
      ];
      const res = arena.buildArenaStandings(issues, { existing: arena.blankStandings(null), now: NOW, arenaDir: tmpArena });
      assert.strictEqual(res.graded.length, 1, JSON.stringify(res.skipped));
      assert.strictEqual(res.graded[0].score_challenger, 10);
      assert.strictEqual(res.graded[0].score_opponent, 7);
      assert.strictEqual(res.graded[0].winner, 'alice');
      assert.strictEqual(res.doc.ratings.alice.rating, 1016);
      assert.strictEqual(res.doc.ratings.bob.rating, 984);
      const bobDetail = res.graded[0].perQuestion.bob;
      assert.deepStrictEqual(bobDetail.map((p) => p.detail), ['correct', 'correct', 'correct', 'correct', 'correct', 'correct', 'correct', 'skipped', 'skipped', 'skipped']);
    });

  } catch (err) {
    console.error(err && err.stack ? err.stack : String(err));
    failed++;
  } finally {
    process.chdir(savedCwd);
    restoreEnv(savedEnv);
  }

  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch (_) { /* ignore */ }

  console.log('');
  console.log(`${total - failed}/${total} checks passed`);
  process.exitCode = failed > 0 ? 1 : 0;
}

main().catch((err) => {
  console.error(err && err.stack ? err.stack : String(err));
  process.exitCode = 1;
});
