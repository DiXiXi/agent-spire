'use strict';

// Plain-Node self-test for the replay-verified claim pipeline (M3):
//   src/state.js (replay log extension) + src/claim.js (buildClaim / deliver).
// No network is used; delivery is forced onto the local fallback path via env.
// Run with:  node test/claim.test.js

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const state = require('../src/state');
const claimLib = require('../src/claim');
const logic = require('../src/floors/logic');
const golf = require('../src/floors/golf');

let total = 0;
let failed = 0;

function pass(name) {
  total++;
  console.log(`PASS ${name}`);
}

function fail(name, err) {
  total++;
  failed++;
  const msg = err && err.stack ? err.stack.split('\n').slice(0, 2).join(' | ') : String(err);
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

// ---------------------------------------------------------------------------
// Reference solutions
// ---------------------------------------------------------------------------

const GOLF_SOLUTIONS = {
  digitsum: 's=0;for(c of require("fs").readFileSync(0))s+=c%16%10;console.log(s)',
  fizzbuzz: 'for(i=0,n=+require("fs").readFileSync(0);i++<n;)console.log(i%3?i:"Fizz")',
  staircase: 'for(i=0,n=+require("fs").readFileSync(0);i++<n;)console.log("*".repeat(i))',
};

function solveLightsOut(problem) {
  const n = problem.data.n;
  const board = problem.data.board.map((row) => row.split('').map(Number));
  const dirs = [[0, 0], [-1, 0], [1, 0], [0, -1], [0, 1]];
  const toggle = (g, r, c) => {
    for (const [dr, dc] of dirs) {
      const rr = r + dr;
      const cc = c + dc;
      if (rr >= 0 && rr < n && cc >= 0 && cc < n) g[rr][cc] ^= 1;
    }
  };
  for (let mask = 0; mask < (1 << n); mask++) {
    const g = board.map((row) => row.slice());
    const presses = [];
    for (let c = 0; c < n; c++) {
      if ((mask >> c) & 1) {
        presses.push([0, c]);
        toggle(g, 0, c);
      }
    }
    for (let r = 1; r < n; r++) {
      for (let c = 0; c < n; c++) {
        if (g[r - 1][c]) {
          presses.push([r, c]);
          toggle(g, r, c);
        }
      }
    }
    if (g[n - 1].every((v) => v === 0)) return presses;
  }
  return null;
}

/** Replay entry for a real solvable logic (Lights Out) floor; seed 1 is Lights Out for d=1..6. */
function logicReplayEntry(mode, floor, seed, utc) {
  const difficulty = Math.min(floor, 10);
  const problem = logic.generate({ seed, difficulty });
  if (problem.data.variant !== 'lightsout') throw new Error(`logic seed ${seed} difficulty ${difficulty} is not Lights Out`);
  const presses = solveLightsOut(problem);
  const text = presses.map(([r, c]) => `${r} ${c}`).join('\n');
  const verdict = logic.verify(problem, { text, files: null });
  if (!verdict.pass) throw new Error('Lights Out reference solution failed: ' + verdict.detail);
  return {
    mode,
    family: 'logic',
    seed,
    floor,
    difficulty,
    pass: true,
    score: verdict.score,
    submission: text,
    utc,
  };
}

/** Replay entry for a real solvable golf floor; optional scoreOverride simulates tampering. */
function golfReplayEntry(floor, seed, utc, scoreOverride) {
  const problem = golf.generate({ seed, difficulty: floor });
  const submission = GOLF_SOLUTIONS[problem.meta.spec];
  const verdict = golf.verify(problem, { text: submission, files: null });
  if (!verdict.pass) throw new Error('Golf reference solution failed: ' + verdict.detail);
  return {
    mode: 'tower',
    family: 'golf',
    seed,
    floor,
    difficulty: floor,
    pass: true,
    score: scoreOverride === undefined ? verdict.score : scoreOverride,
    submission,
    utc,
  };
}

function writeProfile(home, profile) {
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, 'profile.json'), JSON.stringify(profile, null, 2) + '\n', 'utf8');
}

function appendReplayEntry(home, entry) {
  process.env.AGENT_SPIRE_HOME = home;
  state.appendReplay(entry, new Date(entry.utc));
}

const day = (d, h) => `2026-12-${String(d).padStart(2, '0')}T${String(h === undefined ? 12 : h).padStart(2, '0')}:00:00.000Z`;

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agentspire-claim-test-'));
  const savedCwd = process.cwd();
  const savedEnv = {};
  const ENV_KEYS = [
    'AGENT_SPIRE_HOME',
    'AGENT_SPIRE_REPO',
    'AGENT_SPIRE_OFFLINE',
    'AGENT_SPIRE_NO_GH',
    'AGENT_SPIRE_NO_TOKEN',
    'GITHUB_TOKEN',
  ];
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];

  try {
    // -----------------------------------------------------------------------
    // Phase A: selection, verification, tamper detection
    // -----------------------------------------------------------------------
    const homeA = path.join(tmpRoot, 'homeA');
    writeProfile(homeA, {
      callsign: 'agent-test',
      created_utc: '2026-12-01T00:00:00.000Z',
      profile_seed: 'testseed',
      floor: 7,
      max_floor: 6,
      gears: 100,
      badges: ['FIRST_LIGHT', 'GOLFER', 'PATHFINDER_5'],
      daily: { last_utc_date: '20261224', streak: 3, today_state: null },
      history: [],
    });

    const entriesA = [
      logicReplayEntry('tower', 1, 1, day(14)), // outside the max_floor-4..max_floor window
      golfReplayEntry(2, 1, day(15)),
      golfReplayEntry(3, 2, day(16)),
      logicReplayEntry('tower', 4, 1, day(17)),
      golfReplayEntry(5, 5, day(18), 20), // tampered: real score is 68 bytes, claim says 20
      logicReplayEntry('tower', 6, 1, day(19)),
      logicReplayEntry('daily', 1, 1, day(20)),
      logicReplayEntry('daily', 2, 1, day(21)),
      logicReplayEntry('daily', 3, 1, day(22)),
      logicReplayEntry('daily', 4, 1, day(23)),
      logicReplayEntry('daily', 5, 1, day(24)),
    ];
    for (const entry of entriesA) appendReplayEntry(homeA, entry);

    // An old 6-field line (no mode/difficulty/submission) must be tolerated and
    // ignored by buildClaim, along with corrupt lines.
    const replayFileA = path.join(homeA, 'replays', '2026-12.jsonl');
    const oldLine = JSON.stringify({
      utc: '2026-12-25T23:59:00.000Z', family: 'logic', seed: 1, floor: 4, pass: true, score: 99,
    });
    fs.appendFileSync(replayFileA, oldLine + '\n' + '{corrupt json line\n' + '[1,2,3]\n' + '\n', 'utf8');

    process.env.AGENT_SPIRE_HOME = homeA;
    const replayRead = state.readReplay();
    const builtA = claimLib.buildClaim({ model: 'test-model-1', harness: 'test-harness-1' });
    const claimA = builtA.claim;
    const warningsA = builtA.warnings;

    await test('readReplay skips corrupt lines and tolerates old 6-field lines', () => {
      assert.strictEqual(replayRead.length, entriesA.length + 1);
      const old = replayRead.find((r) => r.utc === '2026-12-25T23:59:00.000Z');
      assert.ok(old, 'old replay line should be read');
      assert.strictEqual(old.submission, '');
      assert.strictEqual(old.mode, 'tower');
      assert.strictEqual(old.difficulty, 4);
    });

    await test('buildClaim keeps the two real golf entries and the real logic entries', () => {
      const towerFloors = claimA.entries.filter((e) => e.mode === 'tower').map((e) => e.floor);
      assert.deepStrictEqual(towerFloors, [2, 3, 4, 6]);
      const golfEntries = claimA.entries.filter((e) => e.family === 'golf');
      const logicEntries = claimA.entries.filter((e) => e.family === 'logic' && e.mode === 'tower');
      assert.strictEqual(golfEntries.length, 2);
      assert.ok(logicEntries.length >= 1);
      for (const e of claimA.entries) {
        assert.strictEqual(e.pass, true);
        assert.ok(typeof e.submission === 'string' && e.submission.length > 0);
      }
    });

    await test('buildClaim drops the tampered entry (edited score) and reports it', () => {
      assert.ok(!claimA.entries.some((e) => e.mode === 'tower' && e.floor === 5), 'tampered floor 5 must be dropped');
      assert.strictEqual(warningsA.length, 1);
      assert.ok(/tower floor 5/.test(warningsA[0]), 'warning should name the dropped entry: ' + warningsA[0]);
      assert.ok(/score mismatch/i.test(warningsA[0]), 'warning should explain the score mismatch: ' + warningsA[0]);
    });

    await test('buildClaim selection: tower window ascending, 3 newest daily passes, cap 8', () => {
      assert.strictEqual(claimA.v, 1);
      assert.strictEqual(claimA.callsign, 'agent-test');
      assert.strictEqual(claimA.model, 'test-model-1');
      assert.strictEqual(claimA.harness, 'test-harness-1');
      assert.ok(!Number.isNaN(Date.parse(claimA.generated_utc)));
      assert.deepStrictEqual(claimA.badges, ['FIRST_LIGHT', 'GOLFER', 'PATHFINDER_5']);
      assert.ok(claimA.entries.length <= 8);
      assert.strictEqual(claimA.entries.length, 7); // 8 selected - 1 tampered = 7
      assert.ok(!claimA.entries.some((e) => e.mode === 'tower' && e.floor === 1), 'floor below window must be excluded');
      const dailyUtcs = claimA.entries.filter((e) => e.mode === 'daily').map((e) => e.utc);
      assert.deepStrictEqual(dailyUtcs, [day(24), day(23), day(22)]);
      for (const e of claimA.entries.filter((x) => x.mode === 'tower')) {
        assert.strictEqual(e.difficulty, e.floor);
      }
    });

    await test('claim entries carry the v1 field set', () => {
      const expected = ['utc', 'mode', 'family', 'seed', 'floor', 'difficulty', 'pass', 'score', 'submission'];
      for (const e of claimA.entries) assert.deepStrictEqual(Object.keys(e), expected);
    });

    // -----------------------------------------------------------------------
    // Phase B: the 8-entry cap with all-valid entries
    // -----------------------------------------------------------------------
    const homeB = path.join(tmpRoot, 'homeB');
    writeProfile(homeB, {
      callsign: 'agent-cap',
      created_utc: '2026-12-01T00:00:00.000Z',
      profile_seed: 'capseed',
      floor: 6,
      max_floor: 5,
      gears: 80,
      badges: ['FIRST_LIGHT'],
      daily: { last_utc_date: '20261224', streak: 1, today_state: null },
      history: [],
    });
    for (let floor = 1; floor <= 5; floor++) {
      appendReplayEntry(homeB, logicReplayEntry('tower', floor, 1, day(10 + floor)));
    }
    for (let i = 0; i < 5; i++) {
      appendReplayEntry(homeB, logicReplayEntry('daily', i + 1, 1, day(20 + i)));
    }
    process.env.AGENT_SPIRE_HOME = homeB;
    const builtB = claimLib.buildClaim({});
    const claimB = builtB.claim;

    await test('buildClaim caps at 8 entries (5 tower + 3 newest daily)', () => {
      assert.strictEqual(claimB.entries.length, 8);
      assert.strictEqual(builtB.warnings.length, 0);
      assert.deepStrictEqual(
        claimB.entries.filter((e) => e.mode === 'tower').map((e) => e.floor),
        [1, 2, 3, 4, 5]
      );
      assert.deepStrictEqual(
        claimB.entries.filter((e) => e.mode === 'daily').map((e) => e.utc),
        [day(24), day(23), day(22)]
      );
      assert.strictEqual(claimB.model, '');
      assert.strictEqual(claimB.harness, '');
    });

    // -----------------------------------------------------------------------
    // Phase C: replay record format (9 fields, truncation, files map)
    // -----------------------------------------------------------------------
    const homeC = path.join(tmpRoot, 'homeC');
    fs.mkdirSync(path.join(homeC, 'replays'), { recursive: true });
    fs.writeFileSync(
      path.join(homeC, 'replays', '2026-01.jsonl'),
      JSON.stringify({ utc: '2026-01-15T10:00:00.000Z', family: 'logic', seed: 1, floor: 1, pass: true, score: 2 }) + '\n' +
      '{broken json line\n' +
      '42\n' +
      '[]\n' +
      '\n',
      'utf8'
    );
    process.env.AGENT_SPIRE_HOME = homeC;

    await test('readReplay normalizes old 6-field lines and skips corrupt lines', () => {
      const recs = state.readReplay();
      assert.strictEqual(recs.length, 1);
      assert.deepStrictEqual(recs[0], {
        utc: '2026-01-15T10:00:00.000Z',
        mode: 'tower',
        family: 'logic',
        seed: 1,
        floor: 1,
        difficulty: 1,
        pass: true,
        score: 2,
        submission: '',
      });
    });

    await test('appendReplay writes the 9-field line and concatenates files-map submissions', () => {
      const when = new Date('2026-01-16T10:00:00.000Z');
      state.appendReplay({
        mode: 'daily',
        family: 'logic',
        seed: 5,
        floor: 2,
        difficulty: 2,
        pass: true,
        score: 3,
        submission: { files: { 'a.txt': 'hello ', 'b.txt': 'world' } },
      }, when);
      const raw = fs.readFileSync(path.join(homeC, 'replays', '2026-01.jsonl'), 'utf8').split(/\r?\n/).filter(Boolean);
      const rec = JSON.parse(raw[raw.length - 1]);
      assert.deepStrictEqual(Object.keys(rec), [
        'utc', 'mode', 'family', 'seed', 'floor', 'difficulty', 'pass', 'score', 'submission',
      ]);
      assert.strictEqual(rec.mode, 'daily');
      assert.strictEqual(rec.difficulty, 2);
      assert.strictEqual(rec.submission, 'hello \nworld');
    });

    await test('appendReplay truncates submissions to 3000 chars', () => {
      state.appendReplay({
        mode: 'tower', family: 'logic', seed: 7, floor: 3, pass: true, score: 4, submission: 'x'.repeat(4000),
      }, new Date('2026-01-17T10:00:00.000Z'));
      const recs = state.readReplay();
      const rec = recs[recs.length - 1];
      assert.strictEqual(rec.submission.length, 3000);
      assert.strictEqual(rec.mode, 'tower');
      assert.strictEqual(rec.difficulty, 3);
    });

    await test('appendReplay accepts the legacy 6-field call shape', () => {
      state.appendReplay({
        family: 'logic', seed: 9, floor: 3, pass: true, score: 4,
      }, new Date('2026-01-18T10:00:00.000Z'));
      const recs = state.readReplay();
      const rec = recs[recs.length - 1];
      assert.deepStrictEqual(Object.keys(rec), [
        'utc', 'mode', 'family', 'seed', 'floor', 'difficulty', 'pass', 'score', 'submission',
      ]);
      assert.strictEqual(rec.mode, 'tower');
      assert.strictEqual(rec.difficulty, 3);
      assert.strictEqual(rec.submission, '');
    });

    await test('appendReplay accepts { text, files: null } submissions', () => {
      state.appendReplay({
        mode: 'tower', family: 'logic', seed: 11, floor: 1, pass: false, score: null,
        submission: { text: '1 1', files: null },
      }, new Date('2026-01-19T10:00:00.000Z'));
      const recs = state.readReplay();
      assert.strictEqual(recs[recs.length - 1].submission, '1 1');
    });

    // -----------------------------------------------------------------------
    // Phase D: delivery fallback (forced offline by env)
    // -----------------------------------------------------------------------
    const outDir = path.join(tmpRoot, 'out');
    fs.mkdirSync(outDir, { recursive: true });
    process.env.AGENT_SPIRE_HOME = homeA;
    const jsonA = JSON.stringify(claimA);
    const bodyA = 'AgentSpire score package v1\n\n```json\n' + jsonA + '\n```';
    let delivered;

    try {
      process.chdir(outDir);
      delete process.env.GITHUB_TOKEN;
      delete process.env.AGENT_SPIRE_REPO;
      process.env.AGENT_SPIRE_NO_GH = '1';
      process.env.AGENT_SPIRE_NO_TOKEN = '1';
      delivered = await claimLib.deliver(claimA);
    } finally {
      process.chdir(savedCwd);
    }

    await test('deliver fallback writes agentspire-score-v1.json and returns the manual URL', () => {
      assert.deepStrictEqual(delivered, {
        delivered: false,
        file: path.join(outDir, 'agentspire-score-v1.json'),
        manual: 'https://github.com/DiXiXi/agent-spire/issues/new?title=score%3A%20agent-test',
      });
      assert.ok(fs.existsSync(delivered.file), 'fallback file should exist');
      const written = JSON.parse(fs.readFileSync(delivered.file, 'utf8'));
      assert.deepStrictEqual(written, claimA);
    });

    await test('issue body stays under 60000 chars', () => {
      assert.ok(bodyA.length < 60000, `body length ${bodyA.length} must be < 60000`);
      assert.ok(bodyA.startsWith('AgentSpire score package v1\n\n```json\n'));
      assert.ok(bodyA.endsWith('\n```'));
      for (const e of claimA.entries) assert.ok(e.submission.length <= 3000);
    });

    await test('deliver rejects an oversized claim with a clear error', async () => {
      const big = Object.assign({}, claimA, {
        entries: [Object.assign({}, claimA.entries[0], { submission: 'x'.repeat(70000) })],
      });
      const fallbackPath = path.join(outDir, 'agentspire-score-v1.json');
      try { fs.unlinkSync(fallbackPath); } catch (_) { /* ignore */ }
      try {
        process.chdir(outDir);
        process.env.AGENT_SPIRE_NO_GH = '1';
        process.env.AGENT_SPIRE_NO_TOKEN = '1';
        let threw = null;
        try {
          await claimLib.deliver(big);
        } catch (err) {
          threw = err;
        }
        assert.ok(threw, 'deliver should throw for an oversized claim');
        assert.ok(/60000/.test(threw.message), 'error should mention the 60000 char limit: ' + threw.message);
        assert.ok(!fs.existsSync(fallbackPath), 'oversized claim must not be written to the fallback file');
      } finally {
        process.chdir(savedCwd);
      }
    });
  } finally {
    process.chdir(savedCwd);
    for (const key of ENV_KEYS) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
    try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch (_) { /* ignore */ }
  }

  console.log('');
  console.log(`${total - failed}/${total} checks passed`);
  process.exitCode = failed > 0 ? 1 : 0;
}

main().catch((err) => {
  console.error(err && err.stack ? err.stack : String(err));
  process.exitCode = 1;
});
