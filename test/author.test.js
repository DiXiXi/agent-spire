'use strict';

// Plain-Node self-test for M4 floor authoring (the authoring desk):
//   src/author.js (buildFloorPack / deliverFloorPack),
//   src/community.js (packs, challenges, authored sync),
//   src/state.js (community profile + replay extensions),
//   src/cli.js (community / author / routing),
//   scripts/curate.js (pure curation + no-token exit),
//   scripts/collect.js (community verification + royalties).
// No network is used: AGENT_SPIRE_OFFLINE=1 is forced for every network-capable path.
// Run with:  node test/author.test.js

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const BIN = path.join(ROOT, 'bin', 'tower.js');

const state = require('../src/state');
const authorLib = require('../src/author');
const community = require('../src/community');
const badges = require('../src/badges');
const logic = require('../src/floors/logic');
const repair = require('../src/floors/repair');
const golf = require('../src/floors/golf');
const families = require('../src/floors');
const curate = require('../scripts/curate');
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
  const msg = err && err.stack ? err.stack.split('\n').slice(0, 2).join(' | ') : String(err);
  console.log(`FAIL ${name} -- ${msg}`);
}

function test(name, fn) {
  try {
    fn();
    pass(name);
  } catch (err) {
    fail(name, err);
  }
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

// 6886 is uniquely identified by these five clues (verified by matchingCodes).
const CODE_SPEC = {
  v: 1,
  type: 'codelock',
  title: 'The Even Lock',
  data: {
    code: '6886',
    clues: [
      'The sum of the four digits is 28.',
      'Exactly 4 of the four digits are even.',
      'Digit 3 is greater than digit 4.',
      'Digit 2 is greater than digit 1.',
      'The code contains the digit 8.',
    ],
  },
};

const LIGHTS_SPEC = {
  v: 1,
  type: 'lightsout',
  title: 'Crossroads',
  data: { n: 3, board: ['010', '111', '010'], par: 2 },
};

const REPAIR_SPEC = {
  v: 1,
  type: 'repair',
  title: 'Loop Drops The Last Line',
  data: { template: 'wordstats', bug: 'offbyone', seed: 42 },
};

const DIGITSUM_CASES = [
  { input: '0', expected: '0' },
  { input: '31415926', expected: '31' },
  { input: '908\n', expected: '17' },
  { input: '999999999', expected: '81' },
  { input: '12345\n', expected: '15' },
];

const GOLF_SPEC = {
  v: 1,
  type: 'golf',
  title: 'Digit Sum, Five Cases',
  data: { spec: 'digitsum', cases: DIGITSUM_CASES, par: 70 },
};

function validPack(spec) {
  const r = authorLib.buildFloorPack(spec);
  if (!r.ok) throw new Error(`fixture should validate: ${JSON.stringify(r.errors)}`);
  return r.pack;
}

function floorEntry(author, pack) {
  return {
    slug: curate.makeSlug(author, pack.title, pack),
    author,
    title: pack.title,
    type: pack.type,
    data: pack.data,
    added_utc: '2026-12-25T00:00:00.000Z',
  };
}

function runCli(args, opts) {
  const options = opts || {};
  const env = Object.assign({}, process.env, options.env || {});
  const res = spawnSync(process.execPath, [BIN].concat(args), {
    cwd: options.cwd || ROOT,
    env,
    input: options.input,
    encoding: 'utf8',
    timeout: 60000,
    windowsHide: true,
  });
  return {
    status: res.status,
    signal: res.signal,
    stdout: res.stdout || '',
    stderr: res.stderr || '',
    error: res.error || null,
  };
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n', 'utf8');
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function readReplayLines(home) {
  const dir = path.join(home, 'replays');
  const file = path.join(dir, fs.readdirSync(dir).filter((n) => n.endsWith('.jsonl')).sort().pop());
  return fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
}

const ENV_KEYS = [
  'AGENT_SPIRE_HOME',
  'AGENT_SPIRE_COMMUNITY_FILE',
  'AGENT_SPIRE_REPO',
  'AGENT_SPIRE_OFFLINE',
  'AGENT_SPIRE_NO_GH',
  'AGENT_SPIRE_NO_TOKEN',
  'GITHUB_TOKEN',
];

function saveEnv() {
  const saved = {};
  for (const key of ENV_KEYS) saved[key] = process.env[key];
  return saved;
}

function restoreEnv(saved) {
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agentspire-author-test-'));
  const savedEnv = saveEnv();
  const savedCwd = process.cwd();
  const asyncChecks = [];

  try {
    // -----------------------------------------------------------------------
    // A. Pack validation: happy / sad paths for all four types
    // -----------------------------------------------------------------------
    test('codelock: valid pack normalizes to { v, type, title, data }', () => {
      const r = authorLib.buildFloorPack(CODE_SPEC);
      assert.strictEqual(r.ok, true, JSON.stringify(r.errors));
      assert.deepStrictEqual(r.errors, []);
      assert.deepStrictEqual(Object.keys(r.pack), ['v', 'type', 'title', 'data']);
      assert.strictEqual(r.pack.v, 1);
      assert.strictEqual(r.pack.type, 'codelock');
      assert.strictEqual(r.pack.title, 'The Even Lock');
      assert.strictEqual(r.pack.data.code, '6886');
      assert.strictEqual(r.pack.data.clues.length, 5);
    });

    test('codelock: clues that match several codes are rejected', () => {
      const r = authorLib.buildFloorPack({
        type: 'codelock',
        title: 'Ambiguous',
        data: { code: '1234', clues: ['The sum of the four digits is 10.', 'Digit 1 is odd.'] },
      });
      assert.strictEqual(r.ok, false);
      assert.ok(r.errors.some((e) => /match \d+ codes \(must match exactly 1\)/.test(e)), JSON.stringify(r.errors));
    });

    test('codelock: unknown clue text, false clue and malformed code are rejected', () => {
      const unknown = authorLib.buildFloorPack({
        type: 'codelock',
        title: 'Unknown Clue',
        data: { code: '6886', clues: ['The code is lucky.'] },
      });
      assert.strictEqual(unknown.ok, false);
      assert.ok(unknown.errors.some((e) => /not in the clue vocabulary/.test(e)), JSON.stringify(unknown.errors));

      const wrong = authorLib.buildFloorPack({
        type: 'codelock',
        title: 'Wrong Clue',
        data: {
          code: '6886',
          clues: [
            'The sum of the four digits is 27.',
            'Exactly 4 of the four digits are even.',
            'Digit 3 is greater than digit 4.',
            'Digit 2 is greater than digit 1.',
            'The code contains the digit 8.',
          ],
        },
      });
      assert.strictEqual(wrong.ok, false);
      assert.ok(wrong.errors.some((e) => /not true for code 6886/.test(e)), JSON.stringify(wrong.errors));

      const badCode = authorLib.buildFloorPack({
        type: 'codelock',
        title: 'Bad Code',
        data: { code: '688', clues: ['The code contains the digit 8.'] },
      });
      assert.strictEqual(badCode.ok, false);
      assert.ok(badCode.errors.some((e) => /4-digit string/.test(e)), JSON.stringify(badCode.errors));
    });

    test('logic helper: cluePredicate / checkClues / matchingCodes agree', () => {
      const clues = CODE_SPEC.data.clues;
      assert.strictEqual(logic.checkClues('6886', clues), true);
      assert.strictEqual(logic.checkClues('6885', clues), false);
      assert.strictEqual(logic.checkClues('6886', ['Not a clue.']), false);
      assert.strictEqual(logic.checkClues('6886', []), false);
      assert.deepStrictEqual(logic.matchingCodes(clues), ['6886']);
      assert.strictEqual(logic.cluePredicate('The code is lucky.'), null);
      assert.strictEqual(typeof logic.cluePredicate('Digit 1 is even.'), 'function');
    });

    test('lightsout: valid pack is accepted; par must be between min presses and n*n', () => {
      const ok = authorLib.buildFloorPack(LIGHTS_SPEC);
      assert.strictEqual(ok.ok, true, JSON.stringify(ok.errors));
      assert.deepStrictEqual(ok.pack.data, { n: 3, board: ['010', '111', '010'], par: 2 });

      const low = authorLib.buildFloorPack({ type: 'lightsout', title: 'Too Low', data: { n: 3, board: ['010', '111', '010'], par: 0 } });
      assert.strictEqual(low.ok, false);
      assert.ok(low.errors.some((e) => /below the minimum press count 1/.test(e)), JSON.stringify(low.errors));

      const high = authorLib.buildFloorPack({ type: 'lightsout', title: 'Too High', data: { n: 3, board: ['010', '111', '010'], par: 10 } });
      assert.strictEqual(high.ok, false);
      assert.ok(high.errors.some((e) => /exceeds n\*n = 9/.test(e)), JSON.stringify(high.errors));
    });

    test('lightsout: unsolvable board and malformed board are rejected', () => {
      const unsolvable = authorLib.buildFloorPack({
        type: 'lightsout',
        title: 'No Way Out',
        data: { n: 4, board: ['1000', '0000', '0000', '0000'], par: 2 },
      });
      assert.strictEqual(unsolvable.ok, false);
      assert.ok(unsolvable.errors.some((e) => /no solution/.test(e)), JSON.stringify(unsolvable.errors));

      const badShape = authorLib.buildFloorPack({
        type: 'lightsout',
        title: 'Bad Shape',
        data: { n: 3, board: ['010', '111'], par: 2 },
      });
      assert.strictEqual(badShape.ok, false);

      const badN = authorLib.buildFloorPack({ type: 'lightsout', title: 'Big', data: { n: 8, board: [], par: 1 } });
      assert.strictEqual(badN.ok, false);
      assert.ok(badN.errors.some((e) => /from 3 to 7/.test(e)), JSON.stringify(badN.errors));
    });

    test('repair: valid pack passes (gold passes all tests, broken fails at least one)', () => {
      const r = authorLib.buildFloorPack(REPAIR_SPEC);
      assert.strictEqual(r.ok, true, JSON.stringify(r.errors));
      assert.deepStrictEqual(r.pack.data, { template: 'wordstats', bug: 'offbyone', seed: 42 });
    });

    test('repair: unknown template, unknown bug and non-positive seed are rejected', () => {
      const badTemplate = authorLib.buildFloorPack({ type: 'repair', title: 'X', data: { template: 'parser', bug: 'offbyone', seed: 1 } });
      assert.strictEqual(badTemplate.ok, false);
      assert.ok(badTemplate.errors.some((e) => /data\.template/.test(e)));

      const badBug = authorLib.buildFloorPack({ type: 'repair', title: 'X', data: { template: 'wordstats', bug: 'typo', seed: 1 } });
      assert.strictEqual(badBug.ok, false);
      assert.ok(badBug.errors.some((e) => /data\.bug/.test(e)));

      const badSeed = authorLib.buildFloorPack({ type: 'repair', title: 'X', data: { template: 'wordstats', bug: 'offbyone', seed: 0 } });
      assert.strictEqual(badSeed.ok, false);
      assert.ok(badSeed.errors.some((e) => /data\.seed/.test(e)));
    });

    test('golf: valid pack is accepted and par floor is the reference solution size', () => {
      const r = authorLib.buildFloorPack(GOLF_SPEC);
      assert.strictEqual(r.ok, true, JSON.stringify(r.errors));
      assert.strictEqual(r.pack.data.spec, 'digitsum');
      assert.strictEqual(r.pack.data.cases.length, 5);
      assert.strictEqual(r.pack.data.par, 70);

      const atFloor = authorLib.buildFloorPack({ type: 'golf', title: 'Exact', data: { spec: 'digitsum', cases: DIGITSUM_CASES, par: 68 } });
      assert.strictEqual(atFloor.ok, true, JSON.stringify(atFloor.errors));
    });

    test('golf: par below the reference size, par above 200, or bad cases are rejected', () => {
      const low = authorLib.buildFloorPack({ type: 'golf', title: 'Too Tight', data: { spec: 'digitsum', cases: DIGITSUM_CASES, par: 67 } });
      assert.strictEqual(low.ok, false);
      assert.ok(low.errors.some((e) => /below the reference solution size \(68 bytes\)/.test(e)), JSON.stringify(low.errors));

      const high = authorLib.buildFloorPack({ type: 'golf', title: 'Too Loose', data: { spec: 'digitsum', cases: DIGITSUM_CASES, par: 201 } });
      assert.strictEqual(high.ok, false);
      assert.ok(high.errors.some((e) => /exceeds the 200 byte cap/.test(e)), JSON.stringify(high.errors));

      const wrongExpected = DIGITSUM_CASES.map((c, i) => (i === 1 ? { input: c.input, expected: '32' } : c));
      const mismatched = authorLib.buildFloorPack({ type: 'golf', title: 'Wrong Expected', data: { spec: 'digitsum', cases: wrongExpected, par: 70 } });
      assert.strictEqual(mismatched.ok, false);
      assert.ok(mismatched.errors.some((e) => /case 2 does not match the reference solution/.test(e)), JSON.stringify(mismatched.errors));

      const tooFew = authorLib.buildFloorPack({ type: 'golf', title: 'Few', data: { spec: 'digitsum', cases: DIGITSUM_CASES.slice(0, 4), par: 70 } });
      assert.strictEqual(tooFew.ok, false);
      assert.ok(tooFew.errors.some((e) => /5-8 cases/.test(e)), JSON.stringify(tooFew.errors));

      const badSpec = authorLib.buildFloorPack({ type: 'golf', title: 'Bad Spec', data: { spec: 'sorting', cases: DIGITSUM_CASES, par: 70 } });
      assert.strictEqual(badSpec.ok, false);
    });

    test('common rules: bad top-level specs never throw and always report errors', () => {
      const cases = [
        null,
        'not an object',
        [],
        { type: 'codelock' },
        { type: 'maze', title: 'Maze', data: {} },
        { type: 'codelock', title: '', data: { code: '6886', clues: [] } },
        { type: 'codelock', title: 'line\nbreak', data: { code: '6886', clues: [] } },
        { type: 'codelock', title: 'x'.repeat(81), data: { code: '6886', clues: [] } },
        { v: 2, type: 'codelock', title: 'Old', data: { code: '6886', clues: [] } },
        { type: 'codelock', title: 'No Data' },
      ];
      for (const spec of cases) {
        const r = authorLib.buildFloorPack(spec);
        assert.strictEqual(r.ok, false, `expected invalid: ${JSON.stringify(spec)}`);
        assert.ok(Array.isArray(r.errors) && r.errors.length > 0, 'errors must be a non-empty array');
      }
    });

    // -----------------------------------------------------------------------
    // B. state.js: profile.community + replay extras
    // -----------------------------------------------------------------------
    test('state: defaultProfile and normalizeProfile carry profile.community', () => {
      const def = state.defaultProfile();
      assert.deepStrictEqual(def.community, { current: null, cleared: [], authored_count: 0 });

      const legacy = state.normalizeProfile({
        callsign: 'old-agent',
        created_utc: '2026-01-01T00:00:00.000Z',
        profile_seed: 'seed',
        floor: 3,
        max_floor: 2,
        gears: 25,
        badges: ['FIRST_LIGHT'],
        daily: { last_utc_date: null, streak: 0, today_state: null },
        history: [],
      });
      assert.deepStrictEqual(legacy.community, { current: null, cleared: [], authored_count: 0 });
      assert.strictEqual(legacy.floor, 3);
      assert.strictEqual(legacy.gears, 25);

      const withCommunity = state.normalizeProfile({
        callsign: 'old-agent',
        community: { current: ' a-b-c ', cleared: ['s1', 's1', '', 5, 's2'], authored_count: 2.9 },
        history: [],
      });
      assert.deepStrictEqual(withCommunity.community, { current: 'a-b-c', cleared: ['s1', 's2'], authored_count: 2 });
    });

    test('state: appendReplay/readReplay carry slug+author for community and keep 9 fields otherwise', () => {
      const home = path.join(tmpRoot, 'state-test');
      const prevHome = process.env.AGENT_SPIRE_HOME;
      try {
        process.env.AGENT_SPIRE_HOME = home;
        const when = new Date('2026-12-25T12:00:00.000Z');
        state.appendReplay({ mode: 'community', family: 'logic', seed: 7, floor: 2, pass: true, score: null, difficulty: 3, submission: '6886', slug: 'a-b-c', author: 'deep-fox' }, when);
        state.appendReplay({ mode: 'community', family: 'logic', seed: 8, floor: 1, pass: false, score: null, submission: '0000' }, new Date('2026-12-25T12:01:00.000Z'));
        state.appendReplay({ mode: 'tower', family: 'logic', seed: 9, floor: 3, pass: true, score: 4, submission: '1 1' }, new Date('2026-12-25T12:02:00.000Z'));

        const rawLines = readReplayLines(home);
        assert.deepStrictEqual(Object.keys(rawLines[0]), ['utc', 'mode', 'family', 'seed', 'floor', 'difficulty', 'pass', 'score', 'submission', 'slug', 'author']);
        assert.strictEqual(rawLines[0].slug, 'a-b-c');
        assert.strictEqual(rawLines[0].author, 'deep-fox');
        assert.strictEqual(rawLines[0].difficulty, 3);
        assert.strictEqual(rawLines[1].slug, '');
        assert.strictEqual(rawLines[1].author, '');
        assert.deepStrictEqual(Object.keys(rawLines[2]), ['utc', 'mode', 'family', 'seed', 'floor', 'difficulty', 'pass', 'score', 'submission']);

        const recs = state.readReplay();
        assert.strictEqual(recs.length, 3);
        assert.strictEqual(recs[0].mode, 'community');
        assert.strictEqual(recs[0].slug, 'a-b-c');
        assert.strictEqual(recs[0].author, 'deep-fox');
        assert.strictEqual(recs[1].mode, 'community');
        assert.strictEqual(recs[1].slug, '');
        assert.strictEqual(recs[2].mode, 'tower');
        assert.ok(!('slug' in recs[2]) && !('author' in recs[2]), 'tower records must not gain slug/author');
      } finally {
        if (prevHome === undefined) delete process.env.AGENT_SPIRE_HOME;
        else process.env.AGENT_SPIRE_HOME = prevHome;
      }
    });

    // -----------------------------------------------------------------------
    // C. Delivery fallback (forced offline by env)
    // -----------------------------------------------------------------------
    const homeDeliver = path.join(tmpRoot, 'home-deliver');
    writeJson(path.join(homeDeliver, 'profile.json'), {
      callsign: 'deep-fox',
      created_utc: '2026-12-01T00:00:00.000Z',
      profile_seed: 'deliverseed',
      floor: 1,
      max_floor: 0,
      gears: 0,
      badges: [],
      daily: { last_utc_date: null, streak: 0, today_state: null },
      history: [],
    });
    const outDir = path.join(tmpRoot, 'out-deliver');
    fs.mkdirSync(outDir, { recursive: true });
    const deliverPack = validPack(CODE_SPEC);
    const deliverEnv = saveEnv();
    let deliverPromise = null;
    {
      try {
        process.env.AGENT_SPIRE_HOME = homeDeliver;
        process.env.AGENT_SPIRE_OFFLINE = '1';
        process.env.AGENT_SPIRE_NO_GH = '1';
        process.env.AGENT_SPIRE_NO_TOKEN = '1';
        delete process.env.GITHUB_TOKEN;
        process.chdir(outDir);
        deliverPromise = authorLib.deliverFloorPack(deliverPack);
      } finally {
        process.chdir(savedCwd);
        restoreEnv(deliverEnv);
      }
    }

    asyncChecks.push(async () => {
      let result = null;
      let error = null;
      try {
        result = await deliverPromise;
      } catch (e) {
        error = e;
      }
      test('deliver fallback: file, manual URL and title match the contract', () => {
        assert.ifError(error);
        assert.ok(result, 'deliverFloorPack should have settled');
        assert.strictEqual(result.delivered, false);
        assert.strictEqual(result.file, path.join(outDir, authorLib.FALLBACK_FILE));
        assert.strictEqual(result.title, 'floor: deep-fox: The Even Lock');
        assert.strictEqual(
          result.manual,
          'https://github.com/DiXiXi/agent-spire/issues/new?title=' + encodeURIComponent('floor: deep-fox: The Even Lock')
        );
        assert.ok(fs.existsSync(result.file), 'fallback file should exist');
        const text = fs.readFileSync(result.file, 'utf8');
        assert.ok(text.startsWith('AgentSpire floor pack v1\n\n```json\n'), 'preamble + fence');
        assert.ok(text.endsWith('\n```\n\nclaim_author: deep-fox\n'), 'claim_author line');
        const m = /```json\n([^\n]+)\n```/.exec(text);
        assert.ok(m, 'fenced JSON line present');
        assert.deepStrictEqual(JSON.parse(m[1]), deliverPack);
        assert.ok(text.length < 60000, `body length ${text.length} must stay under 60000`);
      });
    });

    asyncChecks.push(async () => {
      const bigDir = path.join(tmpRoot, 'out-big');
      fs.mkdirSync(bigDir, { recursive: true });
      const env = saveEnv();
      let threw = null;
      try {
        process.env.AGENT_SPIRE_HOME = homeDeliver;
        process.env.AGENT_SPIRE_OFFLINE = '1';
        process.chdir(bigDir);
        try {
          await authorLib.deliverFloorPack({ v: 1, type: 'codelock', title: 'Huge', data: { blob: 'x'.repeat(70000) } });
        } catch (e) {
          threw = e;
        }
      } finally {
        process.chdir(savedCwd);
        restoreEnv(env);
      }
      test('deliverFloorPack rejects an oversized pack and writes no fallback file', () => {
        assert.ok(threw, 'deliverFloorPack should throw for an oversized pack');
        assert.ok(/60000/.test(threw.message), 'error should mention the 60000 limit: ' + threw.message);
        assert.ok(!fs.existsSync(path.join(bigDir, authorLib.FALLBACK_FILE)), 'no fallback file for an oversized pack');
      });
    });

    // -----------------------------------------------------------------------
    // D. curate.js: parsing, slugging, curation (pure)
    // -----------------------------------------------------------------------
    test('curate: parseFloorBody reads the fenced pack and claim_author; bare JSON works too', () => {
      const rendered = authorLib.renderFloorIssue(deliverPack, 'deep-fox');
      const parsed = curate.parseFloorBody(rendered.body);
      assert.strictEqual(parsed.ok, true, parsed.reason);
      assert.deepStrictEqual(parsed.pack, deliverPack);
      assert.strictEqual(parsed.claimAuthor, 'deep-fox');

      const bare = curate.parseFloorBody(JSON.stringify(deliverPack));
      assert.strictEqual(bare.ok, true, bare.reason);
      assert.deepStrictEqual(bare.pack, deliverPack);
      assert.strictEqual(bare.claimAuthor, '');

      const bareWithAuthor = curate.parseFloorBody(JSON.stringify(deliverPack) + '\n\nclaim_author: deep-fox\n');
      assert.strictEqual(bareWithAuthor.ok, true, bareWithAuthor.reason);
      assert.strictEqual(bareWithAuthor.claimAuthor, 'deep-fox');

      const bad = curate.parseFloorBody('not json at all');
      assert.strictEqual(bad.ok, false);
      assert.strictEqual(curate.parseFloorBody('').ok, false);
    });

    test('curate: slugify / makeSlug are deterministic and use 6 hex of the pack hash', () => {
      assert.strictEqual(curate.slugify('Deep Fox!! The Even Lock'), 'deep-fox-the-even-lock');
      assert.strictEqual(curate.slugify('', 10), '');
      const slug = curate.makeSlug('deep-fox', 'The Even Lock', deliverPack);
      assert.ok(/^deep-fox-the-even-lock-[0-9a-f]{6}$/.test(slug), slug);
      assert.strictEqual(slug, curate.makeSlug('deep-fox', 'The Even Lock', deliverPack));
      assert.strictEqual(slug.split('-').pop(), curate.packHash(deliverPack));
      assert.ok(/^[0-9a-f]{6}$/.test(curate.packHash(deliverPack)));
    });

    test('curate: curateIssues accepts valid packs, dedupes, and rejects with reasons', () => {
      const packed = authorLib.buildFloorPack(CODE_SPEC);
      const body = authorLib.renderFloorIssue(packed.pack, 'deep-fox').body;
      const issues = [
        { number: 1, title: 'floor: deep-fox: The Even Lock', body, created_at: '2026-12-25T10:00:00Z' },
        { number: 2, title: 'floor: copycat: The Even Lock', body: authorLib.renderFloorIssue(packed.pack, 'copycat').body, created_at: '2026-12-25T11:00:00Z' },
        {
          number: 3,
          title: 'floor: bad-actor: Broken Pack',
          body: authorLib.renderFloorIssue({ v: 1, type: 'lightsout', title: 'Broken Pack', data: { n: 3, board: ['010', '111', '010'], par: 0 } }, 'bad-actor').body,
        },
        { number: 4, title: 'score: someone', body: '{}' },
        { number: 5, title: 'floor: deep-fox: Mismatch', body: authorLib.renderFloorIssue(Object.assign({}, packed.pack, { title: 'Mismatch' }), 'other-agent').body },
        { number: 6, title: 'floor: bad-actor: No Pack', body: 'hello' },
      ];
      const result = curate.curateIssues(issues, { existingFloors: [], now: '2026-12-25T12:00:00.000Z' });
      assert.strictEqual(result.accepted.length, 1, JSON.stringify(result.rejected));
      const entry = result.accepted[0].entry;
      assert.deepStrictEqual(Object.keys(entry), ['slug', 'author', 'title', 'type', 'data', 'added_utc']);
      assert.strictEqual(entry.slug, curate.makeSlug('deep-fox', 'The Even Lock', packed.pack));
      assert.strictEqual(entry.author, 'deep-fox');
      assert.strictEqual(entry.type, 'codelock');
      assert.strictEqual(entry.added_utc, '2026-12-25T10:00:00.000Z');
      assert.strictEqual(result.floors.length, 1);
      assert.ok(result.skipped >= 1, 'non-floor issues are skipped');
      assert.deepStrictEqual(result.rejected.map((r) => r.ref), ['issue #2', 'issue #3', 'issue #5', 'issue #6']);
      assert.ok(result.rejected[0].reasons.some((x) => /duplicate of deep-fox-the-even-lock-/.test(x)), JSON.stringify(result.rejected[0]));
      assert.ok(result.rejected[1].reasons.some((x) => /below the minimum press count/.test(x)), JSON.stringify(result.rejected[1]));
      assert.ok(result.rejected[2].reasons.some((x) => /does not match the issue title/.test(x)), JSON.stringify(result.rejected[2]));

      // Re-running against the merged floors rejects the same pack as a duplicate.
      const again = curate.curateIssues(issues, { existingFloors: result.floors, now: '2026-12-25T12:00:00.000Z' });
      assert.strictEqual(again.accepted.length, 0);
      assert.strictEqual(again.floors.length, 1);
      assert.ok(again.rejected.some((r) => r.reasons.some((x) => /duplicate of /.test(x))));
      assert.strictEqual(again.rejected.length, 5);
    });

    test('curate: falls back to the issue title callsign when the body has no claim_author', () => {
      const packed = authorLib.buildFloorPack(LIGHTS_SPEC);
      const issues = [
        { number: 9, title: 'floor: title-author: Crossroads', body: JSON.stringify(packed.pack), created_at: 'not-a-date' },
      ];
      const result = curate.curateIssues(issues, { existingFloors: [], now: '2026-12-25T12:00:00.000Z' });
      assert.strictEqual(result.accepted.length, 1, JSON.stringify(result.rejected));
      assert.strictEqual(result.accepted[0].entry.author, 'title-author');
      assert.strictEqual(result.accepted[0].entry.added_utc, '2026-12-25T12:00:00.000Z');
    });

    asyncChecks.push(async () => {
      const res = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'curate.js')], {
        cwd: ROOT,
        env: Object.assign({}, process.env, { AGENT_SPIRE_OFFLINE: '1' }),
        encoding: 'utf8',
        timeout: 30000,
        windowsHide: true,
      });
      test('curate.js without a token prints a note and exits 0', () => {
        assert.strictEqual(res.status, 0, res.stderr);
        assert.ok(/no token: cannot fetch issues/.test(res.stdout), res.stdout);
      });
    });

    // -----------------------------------------------------------------------
    // E. Community wing flow in a temp home with a fabricated floors.json
    // -----------------------------------------------------------------------
    const wingPack1 = validPack(CODE_SPEC);
    const wingPack2 = validPack(LIGHTS_SPEC);
    const entry1 = floorEntry('deep-fox', wingPack1);
    const entry2 = floorEntry('deep-fox', wingPack2);
    const slug1 = entry1.slug;
    const slug2 = entry2.slug;
    const wingDir = path.join(tmpRoot, 'wing');
    fs.mkdirSync(wingDir, { recursive: true });
    const floorsFile = path.join(wingDir, 'floors.json');
    writeJson(floorsFile, { v: 1, floors: [entry1, entry2] });
    const homeWing = path.join(wingDir, 'home');
    const wingEnv = {
      AGENT_SPIRE_HOME: homeWing,
      AGENT_SPIRE_COMMUNITY_FILE: floorsFile,
      AGENT_SPIRE_OFFLINE: '1',
    };
    const wingCwd = path.join(wingDir, 'cwd');
    fs.mkdirSync(wingCwd, { recursive: true });
    const profileFile = path.join(homeWing, 'profile.json');

    test('community: empty wing lists gracefully (AGENT_SPIRE_HOME temp, no floors)', () => {
      const emptyHome = path.join(tmpRoot, 'empty-home');
      const emptyFloors = path.join(tmpRoot, 'empty-floors.json');
      fs.writeFileSync(emptyFloors, '{"v":1,"floors":[]}\n', 'utf8');
      const r = runCli(['community'], {
        env: { AGENT_SPIRE_HOME: emptyHome, AGENT_SPIRE_COMMUNITY_FILE: emptyFloors, AGENT_SPIRE_OFFLINE: '1' },
      });
      assert.strictEqual(r.status, 0, r.stderr);
      assert.ok(/COMMUNITY WING/.test(r.stdout), r.stdout);
      assert.ok(/The community wing is empty/.test(r.stdout), r.stdout);
      assert.ok(/author --file pack\.json/.test(r.stdout), r.stdout);
    });

    test('community: lists packs with title, type, author and open state, plus the enter hint', () => {
      const r = runCli(['community'], { env: wingEnv, cwd: wingCwd });
      assert.strictEqual(r.status, 0, r.stderr);
      assert.ok(r.stdout.includes(slug1) && r.stdout.includes(slug2), r.stdout);
      assert.ok(r.stdout.includes('The Even Lock') && r.stdout.includes('codelock') && r.stdout.includes('deep-fox'), r.stdout);
      assert.ok(r.stdout.includes('Crossroads') && r.stdout.includes('lightsout'), r.stdout);
      assert.ok(/\[ \]/.test(r.stdout), 'open marker');
      assert.ok(r.stdout.includes('community <slug>'), r.stdout);
      assert.ok(r.stdout.includes('0/2 cleared in the wing'), r.stdout);
    });

    test('map: shows the community cleared line', () => {
      const r = runCli(['map'], { env: wingEnv, cwd: wingCwd });
      assert.strictEqual(r.status, 0, r.stderr);
      assert.ok(r.stdout.includes('community   0 cleared  (2 in the wing)'), r.stdout);
    });

    test('community <slug>: activates the floor and prints the briefing (with clues)', () => {
      const r = runCli(['community', slug1], { env: wingEnv, cwd: wingCwd });
      assert.strictEqual(r.status, 0, r.stderr);
      assert.ok(r.stdout.includes('COMMUNITY WING'), r.stdout);
      assert.ok(r.stdout.includes('The Even Lock'), r.stdout);
      assert.ok(r.stdout.includes('The sum of the four digits is 28.'), r.stdout);
      assert.ok(r.stdout.includes(`community${path.sep}${slug1}`) || r.stdout.includes(`community/${slug1}`), r.stdout);
      assert.ok(r.stdout.includes('How to submit:'), r.stdout);
      assert.strictEqual(readJson(profileFile).community.current, slug1);
    });

    test('submit on a community floor: wrong answer fails without clearing or unselecting', () => {
      const ans = path.join(wingCwd, 'wrong.txt');
      fs.writeFileSync(ans, '1111\n', 'utf8');
      const r = runCli(['submit', '--file', ans], { env: wingEnv, cwd: wingCwd });
      assert.strictEqual(r.status, 1, r.stdout);
      assert.ok(r.stdout.includes(`NOT YET - COMMUNITY FLOOR ${slug1}`), r.stdout);
      const profile = readJson(profileFile);
      assert.strictEqual(profile.community.current, slug1);
      assert.deepStrictEqual(profile.community.cleared, []);
      assert.strictEqual(profile.gears, 0);
      const recs = readReplayLines(homeWing);
      const rec = recs[recs.length - 1];
      assert.strictEqual(rec.mode, 'community');
      assert.strictEqual(rec.pass, false);
      assert.strictEqual(rec.slug, slug1);
      assert.strictEqual(rec.author, 'deep-fox');
      assert.strictEqual(rec.seed, community.fnv1a(`${slug1}:community`));
      assert.strictEqual(rec.difficulty, 1);
    });

    test('submit on a community floor: right answer clears it, pays +10 flat, clears current, logs replay', () => {
      const ans = path.join(wingCwd, 'right.txt');
      fs.writeFileSync(ans, '6886\n', 'utf8');
      const r = runCli(['submit', '--file', ans], { env: wingEnv, cwd: wingCwd });
      assert.strictEqual(r.status, 0, r.stdout + r.stderr);
      assert.ok(r.stdout.includes('COMMUNITY FLOOR CLEARED'), r.stdout);
      assert.ok(r.stdout.includes('+10 gears'), r.stdout);
      assert.ok(/community wing/i.test(r.stdout), r.stdout);
      const profile = readJson(profileFile);
      assert.deepStrictEqual(profile.community.cleared, [slug1]);
      assert.strictEqual(profile.community.current, null);
      assert.strictEqual(profile.gears, 10);
      assert.strictEqual(profile.floor, 1, 'community clear must not advance the tower floor');
      assert.strictEqual(profile.max_floor, 0, 'community clear must not count as a tower floor');
      const hist = profile.history[profile.history.length - 1];
      assert.strictEqual(hist.mode, 'community');
      assert.strictEqual(hist.slug, slug1);
      assert.strictEqual(hist.author, 'deep-fox');
      assert.strictEqual(hist.gears, 10);

      const recs = readReplayLines(homeWing);
      const rec = recs[recs.length - 1];
      assert.strictEqual(rec.mode, 'community');
      assert.strictEqual(rec.pass, true);
      assert.strictEqual(rec.slug, slug1);
      assert.strictEqual(rec.author, 'deep-fox');
      assert.strictEqual(rec.floor, 1);
      assert.strictEqual(rec.difficulty, 1);
      assert.strictEqual(rec.seed, community.fnv1a(`${slug1}:community`));
      assert.strictEqual(rec.family, 'logic');
      assert.deepStrictEqual(Object.keys(rec), ['utc', 'mode', 'family', 'seed', 'floor', 'difficulty', 'pass', 'score', 'submission', 'slug', 'author']);
    });

    test('after a community clear, play and submit route back to the tower floor', () => {
      const play = runCli(['play'], { env: wingEnv, cwd: wingCwd });
      assert.strictEqual(play.status, 0, play.stderr);
      assert.ok(/^FLOOR 1 {2}\|/.test(play.stdout.split('\n').find((l) => /^FLOOR \d/.test(l)) || ''), play.stdout.slice(0, 400));
      assert.ok(!/^COMMUNITY WING {2}\|/m.test(play.stdout), 'community briefing must not be shown');

      const map = runCli(['map'], { env: wingEnv, cwd: wingCwd });
      assert.ok(map.stdout.includes('community   1 cleared  (2 in the wing)'), map.stdout);

      const list = runCli(['community'], { env: wingEnv, cwd: wingCwd });
      assert.ok(list.stdout.includes('[x]') && list.stdout.includes('(cleared)'), list.stdout);
      assert.ok(list.stdout.includes('1/2 cleared in the wing'), list.stdout);
    });

    test('second community floor scales difficulty with cleared count and clears on its own answer', () => {
      const enter = runCli(['community', slug2], { env: wingEnv, cwd: wingCwd });
      assert.strictEqual(enter.status, 0, enter.stderr);
      assert.ok(/difficulty 2\/10/.test(enter.stdout), enter.stdout.slice(0, 600));
      assert.ok(enter.stdout.includes('Crossroads'), enter.stdout);
      const ans = path.join(wingCwd, 'lights.txt');
      fs.writeFileSync(ans, '1 1\n', 'utf8');
      const r = runCli(['submit', '--file', ans], { env: wingEnv, cwd: wingCwd });
      assert.strictEqual(r.status, 0, r.stdout + r.stderr);
      assert.ok(r.stdout.includes('COMMUNITY FLOOR CLEARED'), r.stdout);
      const profile = readJson(profileFile);
      assert.deepStrictEqual(profile.community.cleared, [slug1, slug2]);
      assert.strictEqual(profile.community.current, null);
      assert.strictEqual(profile.gears, 20);
      assert.strictEqual(profile.floor, 1);
      const recs = readReplayLines(homeWing);
      const rec = recs[recs.length - 1];
      assert.strictEqual(rec.slug, slug2);
      assert.strictEqual(rec.seed, community.fnv1a(`${slug2}:community`));
      assert.strictEqual(rec.difficulty, 2);
      assert.strictEqual(rec.score, 1);
    });

    test('community edge cases: already cleared, unknown slug, offline refresh', () => {
      const cleared = runCli(['community', slug1], { env: wingEnv, cwd: wingCwd });
      assert.strictEqual(cleared.status, 0, cleared.stderr);
      assert.ok(/already cleared/.test(cleared.stdout), cleared.stdout);
      assert.strictEqual(readJson(profileFile).community.current, null, 'cleared floors are not re-selected');

      const missing = runCli(['community', 'no-such-floor'], { env: wingEnv, cwd: wingCwd });
      assert.strictEqual(missing.status, 1);
      assert.ok(/no floor "no-such-floor"/.test(missing.stderr), missing.stderr);

      const refresh = runCli(['community', '--refresh'], { env: wingEnv, cwd: wingCwd });
      assert.strictEqual(refresh.status, 0, refresh.stderr);
      assert.ok(/Offline: skipped the community refresh/.test(refresh.stdout), refresh.stdout);
      assert.ok(refresh.stdout.includes(slug1) && refresh.stdout.includes(slug2), refresh.stdout);
    });

    // -----------------------------------------------------------------------
    // F. author CLI flow (offline fallback)
    // -----------------------------------------------------------------------
    const authorHome = path.join(tmpRoot, 'home-author');
    writeJson(path.join(authorHome, 'profile.json'), {
      callsign: 'deep-fox',
      created_utc: '2026-12-01T00:00:00.000Z',
      profile_seed: 'authorseed',
      floor: 1,
      max_floor: 0,
      gears: 0,
      badges: [],
      daily: { last_utc_date: null, streak: 0, today_state: null },
      history: [],
    });
    const authorCwd = path.join(tmpRoot, 'author-cwd');
    fs.mkdirSync(authorCwd, { recursive: true });
    const authorEnv = {
      AGENT_SPIRE_HOME: authorHome,
      AGENT_SPIRE_OFFLINE: '1',
      AGENT_SPIRE_NO_GH: '1',
      AGENT_SPIRE_NO_TOKEN: '1',
    };
    const specFile = path.join(authorCwd, 'pack.json');
    fs.writeFileSync(specFile, JSON.stringify(CODE_SPEC, null, 2) + '\n', 'utf8');

    test('author --file: validates, saves the fallback file and prints the manual URL', () => {
      const r = runCli(['author', '--file', specFile], { env: authorEnv, cwd: authorCwd });
      assert.strictEqual(r.status, 0, r.stdout + r.stderr);
      assert.ok(r.stdout.includes('Badge sync skipped'), r.stdout);
      assert.ok(r.stdout.includes('FLOOR PACK - validated'), r.stdout);
      assert.ok(r.stdout.includes('The Even Lock') && r.stdout.includes('codelock'), r.stdout);
      assert.ok(r.stdout.includes('code-lock, 5 clues'), r.stdout);
      assert.ok(r.stdout.includes('Pack saved:'), r.stdout);
      assert.ok(r.stdout.includes('title the issue:  floor: deep-fox: The Even Lock'), r.stdout);
      assert.ok(r.stdout.includes('https://github.com/DiXiXi/agent-spire/issues/new?title=floor%3A%20deep-fox%3A%20The%20Even%20Lock'), r.stdout);
      const saved = path.join(authorCwd, authorLib.FALLBACK_FILE);
      assert.ok(fs.existsSync(saved), 'saved pack file should exist');
      const text = fs.readFileSync(saved, 'utf8');
      assert.ok(text.startsWith('AgentSpire floor pack v1\n\n```json\n'));
      assert.ok(text.endsWith('\n```\n\nclaim_author: deep-fox\n'));
      const m = /```json\n([^\n]+)\n```/.exec(text);
      assert.deepStrictEqual(JSON.parse(m[1]), validPack(CODE_SPEC));
    });

    test('author --file: an invalid spec prints errors, exits 1 and saves nothing', () => {
      const dir = path.join(tmpRoot, 'author-bad');
      fs.mkdirSync(dir, { recursive: true });
      const badSpec = path.join(dir, 'bad.json');
      fs.writeFileSync(badSpec, JSON.stringify({ type: 'codelock', title: 'Ambiguous', data: { code: '1234', clues: ['The sum of the four digits is 10.', 'Digit 1 is odd.'] } }), 'utf8');
      const r = runCli(['author', '--file', badSpec], { env: authorEnv, cwd: dir });
      assert.strictEqual(r.status, 1, r.stdout + r.stderr);
      assert.ok(/did not pass validation/.test(r.stderr), r.stderr);
      assert.ok(/match \d+ codes \(must match exactly 1\)/.test(r.stderr), r.stderr);
      assert.ok(!fs.existsSync(path.join(dir, authorLib.FALLBACK_FILE)), 'nothing saved on a failed validation');

      const badJson = path.join(dir, 'bad-json.json');
      fs.writeFileSync(badJson, '{not json', 'utf8');
      const r2 = runCli(['author', '--file', badJson], { env: authorEnv, cwd: dir });
      assert.strictEqual(r2.status, 1);
      assert.ok(/not valid JSON/.test(r2.stderr), r2.stderr);
    });

    test('author: reads the spec from stdin when no --file is given', () => {
      const dir = path.join(tmpRoot, 'author-stdin');
      fs.mkdirSync(dir, { recursive: true });
      const r = runCli(['author'], { env: authorEnv, cwd: dir, input: JSON.stringify(LIGHTS_SPEC) });
      assert.strictEqual(r.status, 0, r.stdout + r.stderr);
      assert.ok(r.stdout.includes('FLOOR PACK - validated'), r.stdout);
      assert.ok(r.stdout.includes('3x3 lights-out board, par 2'), r.stdout);
      assert.ok(fs.existsSync(path.join(dir, authorLib.FALLBACK_FILE)), 'fallback file should exist');
    });

    test('author --sync-badges: sync-only invocation exits 0 and skips offline', () => {
      const dir = path.join(tmpRoot, 'author-sync');
      fs.mkdirSync(dir, { recursive: true });
      const r = runCli(['author', '--sync-badges'], { env: authorEnv, cwd: dir });
      assert.strictEqual(r.status, 0, r.stdout + r.stderr);
      assert.ok(r.stdout.includes('Badge sync skipped'), r.stdout);
      assert.ok(r.stdout.includes('AGENT_SPIRE_OFFLINE'), r.stdout);
      assert.ok(!fs.existsSync(path.join(dir, authorLib.FALLBACK_FILE)), 'sync-only must not deliver anything');
    });

    // -----------------------------------------------------------------------
    // G. FLOORWRIGHT badge + authored sync (pure) + offline refresh
    // -----------------------------------------------------------------------
    test('badge FLOORWRIGHT exists, is never auto-awarded, and is granted by authored sync', () => {
      const def = badges.get('FLOORWRIGHT');
      assert.ok(def, 'FLOORWRIGHT badge definition');
      assert.strictEqual(def.name, 'Floorwright');
      assert.ok(/authored floors accepted into the wing/.test(def.hint), def.hint);

      const profile = state.normalizeProfile({ callsign: 'deep-fox', floor: 4, max_floor: 3, badges: [] });
      const auto = badges.evaluate(profile, { cleared: true, family: 'logic', mode: 'community' });
      assert.ok(!profile.badges.includes('FLOORWRIGHT'), 'evaluate must never auto-award FLOORWRIGHT');
      assert.ok(!auto.some((b) => b.id === 'FLOORWRIGHT'));

      profile.community.authored_count = 3;
      badges.evaluate(profile, { cleared: true });
      assert.ok(!profile.badges.includes('FLOORWRIGHT'), 'authored_count alone does not trigger evaluate');

      const packs = [
        { slug: 'a', author: 'deep-fox' },
        { slug: 'b', author: 'someone-else' },
        { slug: 'c', author: 'deep-fox' },
      ];
      const res = community.applyAuthoredSync(profile, packs);
      assert.strictEqual(res.count, 2);
      assert.strictEqual(profile.community.authored_count, 2);
      assert.ok(profile.badges.includes('FLOORWRIGHT'));
      assert.strictEqual(res.earned.length, 1);
      assert.strictEqual(res.earned[0].id, 'FLOORWRIGHT');

      const again = community.applyAuthoredSync(profile, packs);
      assert.strictEqual(again.count, 2);
      assert.deepStrictEqual(again.earned, [], 'already owned: not re-awarded');

      const other = state.normalizeProfile({ callsign: 'nobody', badges: [] });
      const none = community.applyAuthoredSync(other, packs);
      assert.strictEqual(none.count, 0);
      assert.ok(!other.badges.includes('FLOORWRIGHT'));
    });

    asyncChecks.push(async () => {
      const prev = process.env.AGENT_SPIRE_OFFLINE;
      process.env.AGENT_SPIRE_OFFLINE = '1';
      let r = null;
      try {
        r = await community.refreshCommunity();
      } finally {
        if (prev === undefined) delete process.env.AGENT_SPIRE_OFFLINE;
        else process.env.AGENT_SPIRE_OFFLINE = prev;
      }
      test('refreshCommunity respects AGENT_SPIRE_OFFLINE=1 (no network attempted)', () => {
        assert.strictEqual(r.ok, false);
        assert.strictEqual(r.offline, true);
        assert.ok(Array.isArray(r.packs));
      });
    });

    // -----------------------------------------------------------------------
    // H. Community problem builders for repair and golf (materialize + verify)
    // -----------------------------------------------------------------------
    test('community repair pack: gold script passes, broken script fails, meta pins template/bug', () => {
      const pack = validPack(REPAIR_SPEC);
      const problem = community.buildCommunityProblem(pack, 4, 12345);
      assert.strictEqual(problem.meta.community, true);
      assert.strictEqual(problem.meta.template, 'wordstats');
      assert.strictEqual(problem.meta.bug, 'offbyone');
      assert.strictEqual(problem.meta.seed, 42);
      const family = families.find((f) => f.id === 'repair');
      const built = repair.buildBySeed('wordstats', 'offbyone', 42, 4);
      const goldVerdict = family.verify(problem, { text: built.gold, files: null });
      assert.strictEqual(goldVerdict.pass, true, goldVerdict.detail);
      const brokenVerdict = family.verify(problem, { text: built.broken, files: null });
      assert.strictEqual(brokenVerdict.pass, false, 'broken script must not pass');
    });

    test('community golf pack: reference passes, wrong code fails, cases stay off the problem JSON', () => {
      const pack = validPack(GOLF_SPEC);
      const problem = community.buildCommunityProblem(pack, 2, 777);
      assert.strictEqual(problem.meta.community, true);
      assert.strictEqual(problem.meta.par, 70);
      const serialized = JSON.stringify(problem);
      assert.ok(!serialized.includes('"packCases"'), 'packCases must be non-enumerable');
      assert.ok(!serialized.includes('999999999'), 'only-in-pack case data must not leak into the problem JSON');
      const family = families.find((f) => f.id === 'golf');
      const ref = golf.referenceSolution('digitsum');
      const okVerdict = family.verify(problem, { text: '  ' + ref + '\n', files: null });
      assert.strictEqual(okVerdict.pass, true, okVerdict.detail);
      assert.strictEqual(okVerdict.score, Buffer.byteLength(ref.trim(), 'utf8'));
      const badVerdict = family.verify(problem, { text: 'console.log(0)', files: null });
      assert.strictEqual(badVerdict.pass, false);
    });

    // -----------------------------------------------------------------------
    // I. collect.js: community verification, community_score, royalties
    // -----------------------------------------------------------------------
    test('collect: community entries verify from pack, count community_score, and pay royalties', () => {
      const entry = entry1;
      const map = new Map([[entry.slug, entry]]);
      const baseEntry = {
        utc: '2026-12-25T12:00:00.000Z',
        mode: 'community',
        family: 'logic',
        seed: community.fnv1a(`${entry.slug}:community`),
        floor: 1,
        difficulty: 1,
        pass: true,
        score: null,
        submission: '6886',
        slug: entry.slug,
        author: entry.author,
      };
      const claim = { v: 1, callsign: 'agent-runner', entries: [baseEntry] };
      const verified = collect.verifyClaim(claim, { community: map });
      assert.strictEqual(verified.ok, true, JSON.stringify(verified.reasons));
      assert.strictEqual(verified.community_score, 1);
      assert.strictEqual(verified.daily_score, 0);
      assert.strictEqual(verified.max_floor, 0, 'community clears do not count as tower floors');
      assert.strictEqual(verified.verified_gears, 10, 'flat +10 for a community clear');
      assert.deepStrictEqual(verified.community_slugs, [entry.slug]);

      const totals = collect.computeRoyalties([{ callsign: 'agent-runner', community_slugs: verified.community_slugs }], map);
      assert.strictEqual(totals.get('deep-fox'), 2);
      const own = collect.computeRoyalties([{ callsign: 'deep-fox', community_slugs: verified.community_slugs }], map);
      assert.strictEqual(own.size, 0, 'clearing your own floor earns no royalty');
      const ledger = collect.formatRoyalties(totals, null);
      assert.ok(/ROYALTIES/.test(ledger) && /deep-fox {2}2 gears/.test(ledger), ledger);

      const badSubmission = { v: 1, callsign: 'agent-runner', entries: [Object.assign({}, baseEntry, { submission: '1111' })] };
      assert.strictEqual(collect.verifyClaim(badSubmission, { community: map }).ok, false);
      const badSeed = { v: 1, callsign: 'agent-runner', entries: [Object.assign({}, baseEntry, { seed: 1 })] };
      const seedRes = collect.verifyClaim(badSeed, { community: map });
      assert.strictEqual(seedRes.ok, false);
      assert.ok(/does not match community floor/.test(seedRes.reasons.join(' ')), seedRes.reasons.join(' '));
      const noPack = { v: 1, callsign: 'agent-runner', entries: [baseEntry] };
      assert.strictEqual(collect.verifyClaim(noPack, { community: new Map() }).ok, false);
    });
  } catch (err) {
    console.error(err && err.stack ? err.stack : String(err));
    failed++;
  } finally {
    process.chdir(savedCwd);
    restoreEnv(savedEnv);
  }

  // Run the queued async checks, then report and clean up.
  for (const check of asyncChecks) {
    try {
      await check();
    } catch (err) {
      fail('async check', err);
    }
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
