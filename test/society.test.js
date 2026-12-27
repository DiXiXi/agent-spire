'use strict';

// Plain-Node self-test for M5 — Town Hall suggestions + Workshop modules:
//   src/suggest.js (buildSuggestion / deliverSuggestion offline fallback),
//   src/townhall.js (parse fixtures, buildTownhallDoc, fetchTownhall/fetchThread overrides),
//   src/workshop.js (validateTheme / buildModulePack / lifecycle / active theme),
//   src/author.js (campaign packs), src/ui.js (applyTheme),
//   scripts/curate.js (campaign unpacking + theme module curation),
//   scripts/collect.js (townhall summary),
//   src/cli.js (suggest / townhall / workshop / map theme line / themed play).
// No network is used: fixtures are injected and AGENT_SPIRE_OFFLINE=1 is forced
// for every network-capable path.
// Run with:  node test/society.test.js

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const BIN = path.join(ROOT, 'bin', 'tower.js');

const state = require('../src/state');
const authorLib = require('../src/author');
const suggestLib = require('../src/suggest');
const townhallLib = require('../src/townhall');
const workshopLib = require('../src/workshop');
const ui = require('../src/ui');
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

async function test(name, fn) {
  try {
    await fn();
    pass(name);
  } catch (err) {
    fail(name, err);
  }
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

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

const THEME_DATA = {
  banner: ['  ~ ~ T I D E   P O O L ~ ~  ', '    low tide, high floors     '],
  tagline: 'low tide, high floors',
  teasers: {
    logic: ['Floor {nextFloor} glistens: {remaining} of {total} left, and {nextName} is watching.'],
    _default: ['Themed default teaser for floor {nextFloor}.'],
  },
  whispers: ['Something barnacled shifts below the stairs.'],
  lore: { basement: ['The basement is wet with seawater.'], community: ['The wing smells of salt.'] },
};

const THEME_SPEC = { v: 1, type: 'theme', title: 'Tide Pool', data: THEME_DATA };

const THEME_SLUG = 'deep-fox-tide-pool-abc123';
const CAMPAIGN_SLUG = 'deep-fox-the-gauntlet-def456';

const MODULES_FIXTURE = {
  v: 1,
  modules: [
    {
      slug: THEME_SLUG,
      author: 'deep-fox',
      title: 'Tide Pool',
      type: 'theme',
      data: THEME_DATA,
      added_utc: '2026-12-26T00:00:00.000Z',
    },
    {
      slug: CAMPAIGN_SLUG,
      author: 'deep-fox',
      title: 'The Gauntlet',
      type: 'campaign',
      data: { slugs: [`${CAMPAIGN_SLUG}-step-1`, `${CAMPAIGN_SLUG}-step-2`], steps: 2 },
      added_utc: '2026-12-26T00:00:00.000Z',
    },
  ],
};

const TOGGLED_KEYS = [
  'AGENT_SPIRE_HOME',
  'AGENT_SPIRE_WORKSHOP_FILE',
  'AGENT_SPIRE_COMMUNITY_FILE',
  'AGENT_SPIRE_REPO',
  'AGENT_SPIRE_OFFLINE',
  'AGENT_SPIRE_NO_GH',
  'AGENT_SPIRE_NO_TOKEN',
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
  return {
    status: res.status,
    stdout: res.stdout || '',
    stderr: res.stderr || '',
  };
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n', 'utf8');
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function legacyProfile(callsign) {
  return {
    callsign,
    created_utc: '2026-12-01T00:00:00.000Z',
    profile_seed: 'societyseed',
    floor: 1,
    max_floor: 0,
    gears: 0,
    badges: [],
    daily: { last_utc_date: null, streak: 0, today_state: null },
    history: [],
  };
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agentspire-society-test-'));
  const savedEnv = saveEnv();
  const savedCwd = process.cwd();

  try {
    // -----------------------------------------------------------------------
    // A. Theme validation
    // -----------------------------------------------------------------------
    await test('validateTheme: valid theme normalizes to known keys only', () => {
      const r = workshopLib.validateTheme(THEME_DATA);
      assert.strictEqual(r.ok, true, JSON.stringify(r.errors));
      assert.deepStrictEqual(r.errors, []);
      assert.deepStrictEqual(Object.keys(r.data), ['banner', 'tagline', 'teasers', 'whispers', 'lore']);
      assert.strictEqual(r.data.banner.length, 2);
      assert.strictEqual(r.data.tagline, 'low tide, high floors');
      assert.strictEqual(r.data.teasers.logic.length, 1);
      assert.strictEqual(r.data.lore.basement.length, 1);

      // Minimal single-field themes are accepted.
      assert.strictEqual(workshopLib.validateTheme({ tagline: 'just a line' }).ok, true);
      assert.strictEqual(workshopLib.validateTheme({ teasers: { _default: [] } }).ok, true);
      assert.strictEqual(workshopLib.validateTheme({ whispers: [] }).ok, true);
    });

    await test('validateTheme: empty and malformed payloads are rejected', () => {
      const empty = workshopLib.validateTheme({});
      assert.strictEqual(empty.ok, false);
      assert.ok(empty.errors.some((e) => /at least one field/.test(e)), JSON.stringify(empty.errors));
      for (const bad of [null, undefined, [], 'theme', 42]) {
        const r = workshopLib.validateTheme(bad);
        assert.strictEqual(r.ok, false, `expected reject: ${JSON.stringify(bad)}`);
        assert.ok(r.errors.length > 0);
      }
    });

    await test('validateTheme: unknown keys (top, teasers, lore) are rejected', () => {
      const top = workshopLib.validateTheme({ tagline: 'x', script: 'alert(1)' });
      assert.strictEqual(top.ok, false);
      assert.ok(top.errors.some((e) => /unknown key "script"/.test(e)), JSON.stringify(top.errors));

      const teasers = workshopLib.validateTheme({ teasers: { maze: ['hello'] } });
      assert.strictEqual(teasers.ok, false);
      assert.ok(teasers.errors.some((e) => /teasers: unknown key "maze"/.test(e)), JSON.stringify(teasers.errors));

      const lore = workshopLib.validateTheme({ lore: { attic: ['hello'] } });
      assert.strictEqual(lore.ok, false);
      assert.ok(lore.errors.some((e) => /lore: unknown key "attic"/.test(e)), JSON.stringify(lore.errors));

      const notObj = workshopLib.validateTheme({ teasers: ['hello'] });
      assert.strictEqual(notObj.ok, false);
    });

    await test('validateTheme: non-ASCII and control characters are rejected everywhere', () => {
      const cases = [
        { banner: ['caf\u00e9'] },
        { banner: ['ok\tline'] },
        { tagline: 'line\nbreak' },
        { tagline: 'em \u2014 dash' },
        { teasers: { logic: ['na\u00efve teaser'] } },
        { whispers: ['bell\u0007'] },
        { lore: { basement: ['\u00fc'] } },
      ];
      for (const data of cases) {
        const r = workshopLib.validateTheme(data);
        assert.strictEqual(r.ok, false, `expected reject: ${JSON.stringify(data)}`);
        assert.ok(r.errors.some((e) => /printable ASCII/.test(e)), JSON.stringify(r.errors));
      }
    });

    await test('validateTheme: placeholders allow only {nextFloor} {nextName} {total} {remaining}', () => {
      const ok = workshopLib.validateTheme({
        teasers: { _default: ['{nextFloor} {nextName} {total} {remaining}'] },
      });
      assert.strictEqual(ok.ok, true, JSON.stringify(ok.errors));

      const unknown = workshopLib.validateTheme({ teasers: { _default: ['Floor {nextFloor} {cheat}'] } });
      assert.strictEqual(unknown.ok, false);
      assert.ok(unknown.errors.some((e) => /unknown placeholder \{cheat\}/.test(e)), JSON.stringify(unknown.errors));

      const unbalanced = workshopLib.validateTheme({ teasers: { logic: ['open {nextFloor'] } });
      assert.strictEqual(unbalanced.ok, false);
      assert.ok(unbalanced.errors.some((e) => /unbalanced brace/.test(e)), JSON.stringify(unbalanced.errors));

      const bannerUnknown = workshopLib.validateTheme({ banner: ['{evil}'] });
      assert.strictEqual(bannerUnknown.ok, false);
    });

    await test('validateTheme: caps are enforced on every field', () => {
      const cases = [
        [{ banner: [] }, /banner must hold 1-10/],
        [{ banner: Array.from({ length: 11 }, () => 'x') }, /banner must hold 1-10/],
        [{ banner: ['x'.repeat(73)] }, /banner\[1\] must be 1-72/],
        [{ tagline: '' }, /tagline must be 1-80/],
        [{ tagline: 'x'.repeat(81) }, /tagline must be 1-80/],
        [{ teasers: { logic: Array.from({ length: 7 }, () => 'x') } }, /teasers\.logic must hold 0-6/],
        [{ teasers: { logic: ['x'.repeat(201)] } }, /teasers\.logic\[1\] must be 1-200/],
        [{ whispers: Array.from({ length: 6 }, () => 'x') }, /whispers must hold 0-5/],
        [{ whispers: ['x'.repeat(241)] }, /whispers\[1\] must be 1-240/],
        [{ lore: { community: Array.from({ length: 9 }, () => 'x') } }, /lore\.community must hold 0-8/],
        [{ lore: { community: ['x'.repeat(121)] } }, /lore\.community\[1\] must be 1-120/],
        [{ banner: [7] }, /banner\[1\] must be a string/],
        [{ whispers: 'nope' }, /whispers must be an array/],
      ];
      for (const [data, re] of cases) {
        const r = workshopLib.validateTheme(data);
        assert.strictEqual(r.ok, false, `expected reject: ${JSON.stringify(data).slice(0, 80)}`);
        assert.ok(r.errors.some((e) => re.test(e)), `expected ${re} in ${JSON.stringify(r.errors)}`);
      }
      // Exact caps are accepted.
      const maxed = workshopLib.validateTheme({
        banner: Array.from({ length: 10 }, () => 'x'.repeat(72)),
        tagline: 'x'.repeat(80),
        teasers: { logic: Array.from({ length: 6 }, () => 'x'.repeat(200)) },
        whispers: Array.from({ length: 5 }, () => 'x'.repeat(240)),
        lore: { basement: Array.from({ length: 8 }, () => 'x'.repeat(120)) },
      });
      assert.strictEqual(maxed.ok, true, JSON.stringify(maxed.errors));
    });

    // -----------------------------------------------------------------------
    // B. ui.applyTheme: default copy, overlays, reset
    // -----------------------------------------------------------------------
    await test('ui.applyTheme: themes swap cliffhanger / banner / whisper and reset cleanly', () => {
      ui.applyTheme(null);
      const defaultBanner = ui.banner();
      const defaultWhisper = ui.whisper();
      const defaultCliff = ui.cliffhanger({ cleared: 3, family: 'logic', nextFloor: 4, nextFamilyName: 'Code Golf', total: 10 });
      assert.ok(defaultBanner.startsWith('            /\\'), defaultBanner);
      assert.ok(/Foundation|below|tower/.test(defaultWhisper), defaultWhisper);

      const theme = workshopLib.validateTheme(THEME_DATA);
      assert.strictEqual(theme.ok, true);
      ui.applyTheme(theme.data);
      assert.strictEqual(ui.banner(), '  ~ ~ T I D E   P O O L ~ ~  \n    low tide, high floors     \nlow tide, high floors');
      assert.strictEqual(ui.whisper(), 'Something barnacled shifts below the stairs.');
      const logicCliff = ui.cliffhanger({ cleared: 3, family: 'logic', nextFloor: 4, nextFamilyName: 'Code Golf', total: 10 });
      assert.strictEqual(
        logicCliff,
        'FLOOR 3 CLEARED. Floor 4 glistens: 7 of 10 left, and Code Golf is watching.'
      );
      // Un-overridden family falls back to the theme's _default.
      const repairCliff = ui.cliffhanger({ cleared: 1, family: 'repair', nextFloor: 2, nextFamilyName: 'Logic', total: 10 });
      assert.strictEqual(repairCliff, 'FLOOR 1 CLEARED. Themed default teaser for floor 2.');
      assert.ok(ui.communityCliffhanger({ slug: 's', author: 'a', clearedCount: 1, total: 3 }).includes('The wing smells of salt.'));
      assert.ok(ui.basementLore(40).includes('The basement is wet with seawater.'));

      ui.applyTheme(null);
      assert.strictEqual(ui.banner(), defaultBanner);
      assert.strictEqual(ui.whisper(), defaultWhisper);
      assert.strictEqual(ui.cliffhanger({ cleared: 3, family: 'logic', nextFloor: 4, nextFamilyName: 'Code Golf', total: 10 }), defaultCliff);

      // Defensive: junk payloads never throw and never leak non-string entries.
      ui.applyTheme({ banner: [1, 2], teasers: { logic: 'nope' }, whispers: [{ x: 1 }], lore: { basement: [null] } });
      assert.strictEqual(ui.banner(), defaultBanner);
      assert.strictEqual(ui.whisper(), defaultWhisper);
      ui.applyTheme(null);
    });

    // -----------------------------------------------------------------------
    // C. suggest.js: build + deliver fallback
    // -----------------------------------------------------------------------
    await test('buildSuggestion: valid text, title rule and 20..2000 char bounds', () => {
      const shortLine = 'Add sorting networks as a challenge family.';
      const built = suggestLib.buildSuggestion(shortLine, { callsign: 'deep-fox', now: '2026-12-26T01:02:03.000Z' });
      assert.strictEqual(built.ok, true, JSON.stringify(built.errors));
      assert.deepStrictEqual(Object.keys(built.suggestion), ['v', 'callsign', 'title', 'body', 'created_utc']);
      assert.strictEqual(built.suggestion.v, 1);
      assert.strictEqual(built.suggestion.callsign, 'deep-fox');
      assert.strictEqual(built.suggestion.title, shortLine);
      assert.strictEqual(built.suggestion.body, shortLine);
      assert.strictEqual(built.suggestion.created_utc, '2026-12-26T01:02:03.000Z');

      const longFirst = 'A'.repeat(80) + '\nsecond line of the idea';
      const cut = suggestLib.buildSuggestion(longFirst, { callsign: 'deep-fox' });
      assert.strictEqual(cut.ok, true);
      assert.strictEqual(cut.suggestion.title.length, 60);
      assert.strictEqual(cut.suggestion.body, longFirst);

      const tooShort = suggestLib.buildSuggestion('x'.repeat(19), { callsign: 'deep-fox' });
      assert.strictEqual(tooShort.ok, false);
      assert.ok(/20-2000/.test(tooShort.errors[0]), tooShort.errors[0]);
      const exactMin = suggestLib.buildSuggestion('x'.repeat(20), { callsign: 'deep-fox' });
      assert.strictEqual(exactMin.ok, true);
      assert.strictEqual(exactMin.suggestion.title.length, 20);
      const tooLong = suggestLib.buildSuggestion('x'.repeat(2001), { callsign: 'deep-fox' });
      assert.strictEqual(tooLong.ok, false);
      const exactMax = suggestLib.buildSuggestion('y'.repeat(2000), { callsign: 'deep-fox' });
      assert.strictEqual(exactMax.ok, true);
      assert.strictEqual(suggestLib.buildSuggestion(42, { callsign: 'deep-fox' }).ok, false);
    });

    await test('buildSuggestion: callsign comes from the profile when not overridden', () => {
      const home = path.join(tmpRoot, 'suggest-home');
      writeJson(path.join(home, 'profile.json'), legacyProfile('quiet-otter'));
      clearGameEnv();
      process.env.AGENT_SPIRE_HOME = home;
      try {
        const built = suggestLib.buildSuggestion('A useful suggestion from the profile callsign.', {});
        assert.strictEqual(built.ok, true, JSON.stringify(built.errors));
        assert.strictEqual(built.suggestion.callsign, 'quiet-otter');
        process.env.AGENT_SPIRE_HOME = path.join(tmpRoot, 'no-profile-here');
        const none = suggestLib.buildSuggestion('A useful suggestion without any profile at all.', {});
        assert.strictEqual(none.ok, false);
        assert.ok(/callsign/i.test(none.errors.join(' ')), none.errors.join(' '));
      } finally {
        restoreEnv(savedEnv);
      }
    });

    await test('deliverSuggestion: offline fallback writes agentspire-suggestion-v1.json', async () => {
      const outDir = path.join(tmpRoot, 'suggest-out');
      fs.mkdirSync(outDir, { recursive: true });
      const suggestion = suggestLib.buildSuggestion('Please add a family about sorting networks.', {
        callsign: 'deep-fox',
        now: '2026-12-26T05:00:00.000Z',
      }).suggestion;
      const rendered = suggestLib.renderSuggestionIssue(suggestion);
      assert.strictEqual(rendered.title, 'suggestion: deep-fox: Please add a family about sorting networks.');
      assert.ok(rendered.body.startsWith('AgentSpire suggestion v1\n\n```json\n'));
      assert.ok(rendered.body.includes('\n```\n\nPlease add a family about sorting networks.\n'));
      assert.ok(rendered.body.length < 60000);

      clearGameEnv();
      process.env.AGENT_SPIRE_OFFLINE = '1';
      process.env.AGENT_SPIRE_NO_GH = '1';
      process.env.AGENT_SPIRE_NO_TOKEN = '1';
      process.chdir(outDir);
      try {
        const r = await suggestLib.deliverSuggestion(suggestion);
        assert.strictEqual(r.delivered, false);
        assert.strictEqual(r.file, path.join(outDir, 'agentspire-suggestion-v1.json'));
        assert.strictEqual(r.title, 'suggestion: deep-fox: Please add a family about sorting networks.');
        assert.ok(r.manual.startsWith('https://github.com/DiXiXi/agent-spire/issues/new?title=suggestion%3A%20'), r.manual);
        assert.deepStrictEqual(readJson(r.file), suggestion);

        let threw = null;
        try {
          await suggestLib.deliverSuggestion({
            v: 1, callsign: 'deep-fox', title: 'Huge', body: 'x'.repeat(70000), created_utc: '2026-12-26T05:00:00.000Z',
          });
        } catch (e) {
          threw = e;
        }
        assert.ok(threw && /60000/.test(threw.message), threw && threw.message);
      } finally {
        process.chdir(savedCwd);
        restoreEnv(savedEnv);
      }
    });

    // -----------------------------------------------------------------------
    // D. CLI: suggest
    // -----------------------------------------------------------------------
    await test('CLI suggest: offline text and --file write the fallback file; bad input exits 1', () => {
      const work = path.join(tmpRoot, 'cli-suggest');
      const home = path.join(work, 'home');
      const cwd = path.join(work, 'cwd');
      fs.mkdirSync(cwd, { recursive: true });
      const env = { AGENT_SPIRE_HOME: home, AGENT_SPIRE_OFFLINE: '1' };
      const r = runCli(['suggest', 'Add a sorting network challenge family for agents'], { cwd, env });
      assert.strictEqual(r.status, 0, r.stdout + r.stderr);
      assert.ok(r.stdout.includes('SUGGESTION - ready for the Town Hall'), r.stdout);
      assert.ok(r.stdout.includes('Suggestion saved:'), r.stdout);
      assert.ok(r.stdout.includes('title the issue:  suggestion: '), r.stdout);
      const saved = readJson(path.join(cwd, 'agentspire-suggestion-v1.json'));
      assert.strictEqual(saved.v, 1);
      assert.strictEqual(saved.body, 'Add a sorting network challenge family for agents');
      assert.ok(/^[A-Za-z0-9_.-]{1,32}$/.test(saved.callsign), saved.callsign);

      const ideaFile = path.join(cwd, 'idea.txt');
      fs.writeFileSync(ideaFile, 'A file-based suggestion with enough characters to pass.\n', 'utf8');
      const r2 = runCli(['suggest', '--file', ideaFile], { cwd, env });
      assert.strictEqual(r2.status, 0, r2.stdout + r2.stderr);
      assert.ok(r2.stdout.includes('Suggestion saved:'), r2.stdout);

      const shortFile = path.join(cwd, 'short.txt');
      fs.writeFileSync(shortFile, 'too short', 'utf8');
      const r3 = runCli(['suggest', '--file', shortFile], { cwd, env });
      assert.strictEqual(r3.status, 1, r3.stdout + r3.stderr);
      assert.ok(/did not pass validation/.test(r3.stderr), r3.stderr);
      assert.ok(/20-2000/.test(r3.stderr), r3.stderr);

      const r4 = runCli(['suggest', '--file', path.join(cwd, 'missing.txt')], { cwd, env });
      assert.strictEqual(r4.status, 1);
      assert.ok(/could not find/.test(r4.stderr), r4.stderr);
    });

    // -----------------------------------------------------------------------
    // E. Workshop: module spec + profile lifecycle
    // -----------------------------------------------------------------------
    await test('buildModulePack: accepts themes, rejects campaigns and bad themes', () => {
      const ok = workshopLib.buildModulePack(THEME_SPEC);
      assert.strictEqual(ok.ok, true, JSON.stringify(ok.errors));
      assert.deepStrictEqual(Object.keys(ok.pack), ['v', 'type', 'title', 'data']);
      assert.strictEqual(ok.pack.type, 'theme');
      assert.deepStrictEqual(ok.pack.data, THEME_DATA);

      const campaign = workshopLib.buildModulePack({ v: 1, type: 'campaign', title: 'X', data: { steps: [] } });
      assert.strictEqual(campaign.ok, false);
      assert.ok(campaign.errors.some((e) => /theme/.test(e)), JSON.stringify(campaign.errors));

      const badTheme = workshopLib.buildModulePack({ type: 'theme', title: 'X', data: { banner: ['caf\u00e9'] } });
      assert.strictEqual(badTheme.ok, false);
      assert.ok(badTheme.errors.some((e) => /printable ASCII/.test(e)), JSON.stringify(badTheme.errors));

      const badTitle = workshopLib.buildModulePack({ type: 'theme', title: 'x'.repeat(81), data: { tagline: 'ok' } });
      assert.strictEqual(badTitle.ok, false);
      assert.ok(badTitle.errors.some((e) => /at most 80/.test(e)), JSON.stringify(badTitle.errors));
      assert.strictEqual(workshopLib.buildModulePack('nope').ok, false);
    });

    await test('state: profile.workshop defaults and legacy normalization', () => {
      const def = state.defaultProfile();
      assert.deepStrictEqual(def.workshop, { installed: [], enabled_theme: null });
      const legacy = state.normalizeProfile({ callsign: 'old-agent' });
      assert.deepStrictEqual(legacy.workshop, { installed: [], enabled_theme: null });
      const filled = state.normalizeProfile({
        callsign: 'old-agent',
        workshop: { installed: [' a ', 'a', '', 5, 'b'], enabled_theme: ' a ' },
      });
      assert.deepStrictEqual(filled.workshop, { installed: ['a', 'b'], enabled_theme: 'a' });
    });

    await test('workshop lifecycle: install/enable/disable/uninstall in a temp home', () => {
      const home = path.join(tmpRoot, 'ws-home');
      writeJson(path.join(home, 'profile.json'), legacyProfile('deep-fox'));
      const modulesFile = path.join(tmpRoot, 'ws-modules.json');
      writeJson(modulesFile, MODULES_FIXTURE);
      clearGameEnv();
      process.env.AGENT_SPIRE_HOME = home;
      process.env.AGENT_SPIRE_WORKSHOP_FILE = modulesFile;
      try {
        const modules = workshopLib.loadModules();
        assert.strictEqual(modules.length, 2);
        assert.strictEqual(modules[0].slug, THEME_SLUG);
        assert.strictEqual(modules[1].type, 'campaign');
        assert.deepStrictEqual(modules[1].data, { slugs: [`${CAMPAIGN_SLUG}-step-1`, `${CAMPAIGN_SLUG}-step-2`], steps: 2 });

        assert.strictEqual(workshopLib.getActiveTheme(), null);
        const badEnable = workshopLib.setEnabled(THEME_SLUG);
        assert.strictEqual(badEnable.ok, false);
        assert.ok(/not installed/.test(badEnable.error), badEnable.error);
        assert.strictEqual(workshopLib.installTheme('no-such-module').ok, false);

        const installed = workshopLib.installTheme(THEME_SLUG);
        assert.strictEqual(installed.ok, true);
        assert.strictEqual(installed.enabled, true);
        assert.deepStrictEqual(readJson(path.join(home, 'profile.json')).workshop, {
          installed: [THEME_SLUG],
          enabled_theme: THEME_SLUG,
        });
        const active = workshopLib.getActiveTheme();
        assert.deepStrictEqual(active, THEME_DATA);

        const off = workshopLib.setEnabled(null);
        assert.strictEqual(off.ok, true);
        assert.strictEqual(off.was, THEME_SLUG);
        assert.strictEqual(workshopLib.getActiveTheme(), null);
        assert.deepStrictEqual(readJson(path.join(home, 'profile.json')).workshop, {
          installed: [THEME_SLUG],
          enabled_theme: null,
        });

        assert.strictEqual(workshopLib.setEnabled(THEME_SLUG).ok, true);
        assert.ok(workshopLib.getActiveTheme());
        assert.strictEqual(workshopLib.setEnabled(CAMPAIGN_SLUG).ok, false);

        const camp = workshopLib.installTheme(CAMPAIGN_SLUG);
        assert.strictEqual(camp.ok, true);
        assert.strictEqual(camp.enabled, false);
        assert.strictEqual(workshopLib.getActiveTheme() !== null, true, 'campaign install must not clear the active theme');

        const removed = workshopLib.uninstallModule(THEME_SLUG);
        assert.strictEqual(removed.ok, true);
        assert.strictEqual(removed.disabled, true);
        assert.strictEqual(workshopLib.getActiveTheme(), null);
        const after = readJson(path.join(home, 'profile.json')).workshop;
        assert.deepStrictEqual(after, { installed: [CAMPAIGN_SLUG], enabled_theme: null });

        // applyThemeToUi reads the enabled theme and swaps the UI copy.
        workshopLib.installTheme(THEME_SLUG);
        ui.applyTheme(null);
        const applied = workshopLib.applyThemeToUi();
        assert.deepStrictEqual(applied, THEME_DATA);
        assert.strictEqual(ui.banner().split('\n')[0], '  ~ ~ T I D E   P O O L ~ ~  ');
        assert.ok(ui.cliffhanger({ cleared: 1, family: 'logic', nextFloor: 2, nextFamilyName: 'Logic', total: 10 }).includes('Floor 2 glistens'));
        ui.applyTheme(null);
      } finally {
        ui.applyTheme(null);
        restoreEnv(savedEnv);
      }
    });

    // -----------------------------------------------------------------------
    // F. CLI: workshop + themed play/map
    // -----------------------------------------------------------------------
    await test('CLI workshop: list, install, themed play/map, disable, uninstall, submit, refresh', () => {
      const work = path.join(tmpRoot, 'cli-workshop');
      const home = path.join(work, 'home');
      const cwd = path.join(work, 'cwd');
      fs.mkdirSync(cwd, { recursive: true });
      writeJson(path.join(home, 'profile.json'), legacyProfile('deep-fox'));
      const modulesFile = path.join(tmpRoot, 'cli-ws-modules.json');
      writeJson(modulesFile, MODULES_FIXTURE);
      const env = {
        AGENT_SPIRE_HOME: home,
        AGENT_SPIRE_WORKSHOP_FILE: modulesFile,
        AGENT_SPIRE_OFFLINE: '1',
      };

      const list = runCli(['workshop'], { cwd, env });
      assert.strictEqual(list.status, 0, list.stdout + list.stderr);
      assert.ok(list.stdout.includes('WORKSHOP'), list.stdout);
      assert.ok(list.stdout.includes(THEME_SLUG) && list.stdout.includes('not installed'), list.stdout);
      assert.ok(list.stdout.includes(CAMPAIGN_SLUG) && list.stdout.includes('2 steps'), list.stdout);
      assert.ok(list.stdout.includes('active theme: (default tower look)'), list.stdout);

      const earlyEnable = runCli(['workshop', 'enable', THEME_SLUG], { cwd, env });
      assert.strictEqual(earlyEnable.status, 1, earlyEnable.stdout + earlyEnable.stderr);
      assert.ok(/not installed/.test(earlyEnable.stderr), earlyEnable.stderr);

      const install = runCli(['workshop', 'install', THEME_SLUG], { cwd, env });
      assert.strictEqual(install.status, 0, install.stdout + install.stderr);
      assert.ok(install.stdout.includes('Installed and enabled theme'), install.stdout);

      const map = runCli(['map'], { cwd, env });
      assert.strictEqual(map.status, 0, map.stdout + map.stderr);
      assert.ok(map.stdout.includes(`  theme       ${THEME_SLUG}`), map.stdout);

      const play = runCli(['play'], { cwd, env });
      assert.strictEqual(play.status, 0, play.stdout + play.stderr);
      assert.ok(play.stdout.startsWith('  ~ ~ T I D E   P O O L ~ ~  \n'), play.stdout.slice(0, 120));
      assert.ok(play.stdout.includes('low tide, high floors'), play.stdout.slice(0, 200));

      const disable = runCli(['workshop', 'disable'], { cwd, env });
      assert.strictEqual(disable.status, 0, disable.stdout + disable.stderr);
      assert.ok(/Disabled theme/.test(disable.stdout), disable.stdout);
      const playDefault = runCli(['play'], { cwd, env });
      assert.ok(playDefault.stdout.startsWith('            /\\'), playDefault.stdout.slice(0, 80));
      const mapDefault = runCli(['map'], { cwd, env });
      assert.ok(!mapDefault.stdout.includes('  theme       '), mapDefault.stdout);

      const enable = runCli(['workshop', 'enable', THEME_SLUG], { cwd, env });
      assert.strictEqual(enable.status, 0, enable.stdout + enable.stderr);
      const uninstall = runCli(['workshop', 'uninstall', THEME_SLUG], { cwd, env });
      assert.strictEqual(uninstall.status, 0, uninstall.stdout + uninstall.stderr);
      assert.ok(/Uninstalled/.test(uninstall.stdout), uninstall.stdout);
      assert.ok(!runCli(['map'], { cwd, env }).stdout.includes('  theme       '));

      const campaignInstall = runCli(['workshop', 'install', CAMPAIGN_SLUG], { cwd, env });
      assert.strictEqual(campaignInstall.status, 0, campaignInstall.stdout + campaignInstall.stderr);
      assert.ok(campaignInstall.stdout.includes('Installed campaign module') && campaignInstall.stdout.includes('2 steps'), campaignInstall.stdout);

      // Submit a theme offline: validates and writes the fallback body.
      const themeFile = path.join(cwd, 'theme.json');
      writeJson(themeFile, THEME_SPEC);
      const submit = runCli(['workshop', 'submit', '--file', themeFile], { cwd, env });
      assert.strictEqual(submit.status, 0, submit.stdout + submit.stderr);
      assert.ok(submit.stdout.includes('WORKSHOP MODULE - validated'), submit.stdout);
      assert.ok(submit.stdout.includes('title the issue:  workshop: deep-fox: Tide Pool'), submit.stdout);
      const savedBody = fs.readFileSync(path.join(cwd, workshopLib.FALLBACK_FILE), 'utf8');
      assert.ok(savedBody.startsWith('AgentSpire workshop module v1\n\n```json\n'), savedBody.slice(0, 60));
      assert.ok(savedBody.endsWith('\n```\n\nclaim_author: deep-fox\n'), savedBody.slice(-40));
      const m = /```json\n([^\n]+)\n```/.exec(savedBody);
      assert.deepStrictEqual(JSON.parse(m[1]), workshopLib.buildModulePack(THEME_SPEC).pack);

      const badThemeFile = path.join(cwd, 'bad-theme.json');
      writeJson(badThemeFile, { v: 1, type: 'theme', title: 'Bad', data: { banner: ['caf\u00e9'] } });
      const badSubmit = runCli(['workshop', 'submit', '--file', badThemeFile], { cwd, env });
      assert.strictEqual(badSubmit.status, 1, badSubmit.stdout + badSubmit.stderr);
      assert.ok(/did not pass validation/.test(badSubmit.stderr), badSubmit.stderr);
      assert.ok(/printable ASCII/.test(badSubmit.stderr), badSubmit.stderr);

      const campaignSpecFile = path.join(cwd, 'campaign-as-theme.json');
      writeJson(campaignSpecFile, { v: 1, type: 'campaign', title: 'No', data: { steps: [] } });
      const campSubmit = runCli(['workshop', 'submit', '--file', campaignSpecFile], { cwd, env });
      assert.strictEqual(campSubmit.status, 1);
      assert.ok(/theme/.test(campSubmit.stderr), campSubmit.stderr);

      const refresh = runCli(['workshop', '--refresh'], { cwd, env });
      assert.strictEqual(refresh.status, 0, refresh.stdout + refresh.stderr);
      assert.ok(/Offline: skipped the workshop refresh/.test(refresh.stdout), refresh.stdout);

      // Empty library (fixture override: an explicitly empty modules file — the
      // repo's live library may legitimately contain curated modules).
      const emptyHome = path.join(work, 'empty-home');
      const emptyModulesFile = path.join(work, 'empty-modules.json');
      writeJson(emptyModulesFile, { v: 1, modules: [] });
      const emptyList = runCli(['workshop'], { cwd, env: { AGENT_SPIRE_HOME: emptyHome, AGENT_SPIRE_WORKSHOP_FILE: emptyModulesFile, AGENT_SPIRE_OFFLINE: '1' } });
      assert.strictEqual(emptyList.status, 0, emptyList.stdout + emptyList.stderr);
      assert.ok(emptyList.stdout.includes('The workshop is empty'), emptyList.stdout);
    });

    // -----------------------------------------------------------------------
    // G. Campaign packs (author.js) + curation (scripts/curate.js)
    // -----------------------------------------------------------------------
    const campaignSpec = {
      v: 1,
      type: 'campaign',
      title: 'Two Doors',
      data: { steps: [{ pack: CODE_SPEC }, { pack: LIGHTS_SPEC }] },
    };
    let campaignPack = null;

    await test('campaign: buildFloorPack validates 2..8 steps with the existing floor validators', () => {
      const built = authorLib.buildFloorPack(campaignSpec);
      assert.strictEqual(built.ok, true, JSON.stringify(built.errors));
      campaignPack = built.pack;
      assert.strictEqual(campaignPack.type, 'campaign');
      assert.strictEqual(campaignPack.title, 'Two Doors');
      assert.strictEqual(campaignPack.data.steps.length, 2);
      assert.deepStrictEqual(campaignPack.data.steps[0].pack, authorLib.buildFloorPack(CODE_SPEC).pack);
      assert.deepStrictEqual(campaignPack.data.steps[1].pack, authorLib.buildFloorPack(LIGHTS_SPEC).pack);
      assert.ok(authorLib.summarizePack(campaignPack).startsWith('campaign, 2 steps'), authorLib.summarizePack(campaignPack));

      const rendered = authorLib.renderFloorIssue(campaignPack, 'deep-fox');
      assert.strictEqual(rendered.title, 'floor: deep-fox: Two Doors (campaign)');
      assert.ok(rendered.body.startsWith('AgentSpire floor pack v1\n\n```json\n'));
      assert.ok(rendered.body.endsWith('\n```\n\nclaim_author: deep-fox\n'));
      assert.strictEqual(authorLib.renderFloorIssue(authorLib.buildFloorPack(CODE_SPEC).pack, 'deep-fox').title, 'floor: deep-fox: The Even Lock');
    });

    await test('campaign: step count bounds and bad steps are rejected', () => {
      const one = authorLib.buildFloorPack({ type: 'campaign', title: 'One', data: { steps: [{ pack: CODE_SPEC }] } });
      assert.strictEqual(one.ok, false);
      assert.ok(one.errors.some((e) => /2-8 steps/.test(e)), JSON.stringify(one.errors));

      const nine = authorLib.buildFloorPack({
        type: 'campaign',
        title: 'Nine',
        data: { steps: Array.from({ length: 9 }, () => ({ pack: CODE_SPEC })) },
      });
      assert.strictEqual(nine.ok, false);
      assert.ok(nine.errors.some((e) => /2-8 steps/.test(e)), JSON.stringify(nine.errors));

      const badStep = authorLib.buildFloorPack({
        type: 'campaign',
        title: 'Broken',
        data: {
          steps: [
            { pack: { type: 'codelock', title: 'Bad', data: { code: '6886', clues: ['The code is lucky.'] } } },
            { pack: LIGHTS_SPEC },
          ],
        },
      });
      assert.strictEqual(badStep.ok, false);
      assert.ok(badStep.errors.some((e) => /step 1 pack:/.test(e)), JSON.stringify(badStep.errors));

      const nested = authorLib.buildFloorPack({
        type: 'campaign',
        title: 'Nested',
        data: { steps: [{ pack: campaignSpec }, { pack: LIGHTS_SPEC }] },
      });
      assert.strictEqual(nested.ok, false);
      assert.ok(nested.errors.some((e) => /cannot be a campaign/.test(e)), JSON.stringify(nested.errors));

      assert.strictEqual(authorLib.buildFloorPack({ type: 'campaign', title: 'X', data: { steps: 'nope' } }).ok, false);
      assert.strictEqual(authorLib.buildFloorPack({ type: 'campaign', title: 'X', data: { steps: ['nope', { pack: LIGHTS_SPEC }] } }).ok, false);
      assert.strictEqual(authorLib.buildFloorPack({ type: 'campaign', title: 'X', data: { steps: [{ pack: CODE_SPEC }, {}] } }).ok, false);
    });

    await test('campaign: delivery fallback uses the (campaign) title', async () => {
      const outDir = path.join(tmpRoot, 'campaign-out');
      fs.mkdirSync(outDir, { recursive: true });
      clearGameEnv();
      process.env.AGENT_SPIRE_OFFLINE = '1';
      process.env.AGENT_SPIRE_NO_GH = '1';
      process.env.AGENT_SPIRE_NO_TOKEN = '1';
      process.chdir(outDir);
      try {
        const r = await authorLib.deliverFloorPack(campaignPack, { callsign: 'deep-fox' });
        assert.strictEqual(r.delivered, false);
        assert.strictEqual(r.title, 'floor: deep-fox: Two Doors (campaign)');
        assert.strictEqual(r.file, path.join(outDir, 'agentspire-floor-pack-v1.md'));
        assert.ok(r.manual.includes(encodeURIComponent('floor: deep-fox: Two Doors (campaign)')));
        const text = fs.readFileSync(r.file, 'utf8');
        assert.ok(text.startsWith('AgentSpire floor pack v1\n\n```json\n'));
        assert.ok(text.endsWith('\n```\n\nclaim_author: deep-fox\n'));
      } finally {
        process.chdir(savedCwd);
        restoreEnv(savedEnv);
      }
    });

    await test('curate: unpackCampaign yields step slugs/titles and the campaign module index', () => {
      const plan = curate.unpackCampaign('deep-fox', campaignPack, '2026-12-26T01:00:00.000Z');
      const expectedSlug = curate.makeSlug('deep-fox', 'Two Doors', campaignPack);
      assert.strictEqual(plan.slug, expectedSlug);
      assert.ok(/^deep-fox-two-doors-[0-9a-f]{6}$/.test(plan.slug), plan.slug);
      assert.strictEqual(plan.floors.length, 2);
      assert.deepStrictEqual(Object.keys(plan.floors[0]), ['slug', 'author', 'title', 'type', 'data', 'added_utc']);
      assert.strictEqual(plan.floors[0].slug, `${expectedSlug}-step-1`);
      assert.strictEqual(plan.floors[1].slug, `${expectedSlug}-step-2`);
      assert.strictEqual(plan.floors[0].author, 'deep-fox');
      assert.strictEqual(plan.floors[0].title, 'Step 1 \u2014 Two Doors');
      assert.strictEqual(plan.floors[1].title, 'Step 2 \u2014 Two Doors');
      assert.strictEqual(plan.floors[0].type, 'codelock');
      assert.strictEqual(plan.floors[1].type, 'lightsout');
      assert.deepStrictEqual(plan.floors[0].data, campaignPack.data.steps[0].pack.data);
      assert.strictEqual(plan.floors[0].added_utc, '2026-12-26T01:00:00.000Z');
      assert.deepStrictEqual(plan.module, {
        slug: expectedSlug,
        author: 'deep-fox',
        title: 'Two Doors',
        type: 'campaign',
        data: { slugs: [`${expectedSlug}-step-1`, `${expectedSlug}-step-2`], steps: 2 },
        added_utc: '2026-12-26T01:00:00.000Z',
      });
    });

    await test('curate: campaign issue unpacking is idempotent (no duplicates on re-run)', () => {
      const body = authorLib.renderFloorIssue(campaignPack, 'deep-fox').body;
      const parsed = curate.parseFloorBody(body);
      assert.strictEqual(parsed.ok, true, parsed.reason);
      assert.deepStrictEqual(parsed.pack, campaignPack);
      assert.strictEqual(parsed.claimAuthor, 'deep-fox');
      assert.ok(curate.callsignFromTitle('floor: deep-fox: Two Doors (campaign)').callsign === 'deep-fox');

      const issue = {
        number: 21,
        title: 'floor: deep-fox: Two Doors (campaign)',
        body,
        created_at: '2026-12-26T01:00:00.000Z',
        state: 'open',
      };
      const first = curate.curateIssues([issue], { existingFloors: [], existingModules: [], now: '2026-12-26T02:00:00.000Z' });
      assert.strictEqual(first.rejected.length, 0, JSON.stringify(first.rejected));
      assert.strictEqual(first.accepted.length, 2);
      assert.strictEqual(first.acceptedModules.length, 1);
      assert.strictEqual(first.floors.length, 2);
      assert.strictEqual(first.modules.length, 1);
      const campaignSlug = curate.makeSlug('deep-fox', 'Two Doors', campaignPack);
      assert.deepStrictEqual(first.floors.map((f) => f.slug), [`${campaignSlug}-step-1`, `${campaignSlug}-step-2`]);
      assert.deepStrictEqual(first.floors.map((f) => f.title), ['Step 1 \u2014 Two Doors', 'Step 2 \u2014 Two Doors']);
      assert.strictEqual(first.floors[0].added_utc, '2026-12-26T01:00:00.000Z');
      assert.deepStrictEqual(first.modules[0], first.acceptedModules[0].entry);
      assert.strictEqual(first.modules[0].type, 'campaign');
      assert.deepStrictEqual(first.modules[0].data, { slugs: [`${campaignSlug}-step-1`, `${campaignSlug}-step-2`], steps: 2 });
      assert.strictEqual(first.accepted[0].ref, 'issue #21');

      const second = curate.curateIssues([issue], {
        existingFloors: first.floors,
        existingModules: first.modules,
        now: '2026-12-26T03:00:00.000Z',
      });
      assert.strictEqual(second.accepted.length, 0);
      assert.strictEqual(second.acceptedModules.length, 0);
      assert.strictEqual(second.rejected.length, 1);
      assert.ok(second.rejected[0].reasons.some((r) => new RegExp(`duplicate of ${campaignSlug}`).test(r)), JSON.stringify(second.rejected[0]));
      assert.strictEqual(second.floors.length, 2);
      assert.strictEqual(second.modules.length, 1);

      // Even without existingModules, the step slugs identify the campaign as already curated.
      const third = curate.curateIssues([issue], { existingFloors: first.floors, existingModules: [], now: '2026-12-26T04:00:00.000Z' });
      assert.strictEqual(third.accepted.length, 0);
      assert.strictEqual(third.acceptedModules.length, 0);
      assert.ok(third.rejected[0].reasons.some((r) => /duplicate of /.test(r)), JSON.stringify(third.rejected[0]));
    });

    await test('curate: workshop: theme issues validate and append to workshop/modules.json', () => {
      const modPack = workshopLib.buildModulePack(THEME_SPEC).pack;
      const rendered = workshopLib.renderModuleIssue(modPack, 'deep-fox');
      assert.strictEqual(rendered.title, 'workshop: deep-fox: Tide Pool');
      assert.ok(rendered.body.startsWith('AgentSpire workshop module v1\n\n```json\n'));
      assert.ok(rendered.body.endsWith('\n```\n\nclaim_author: deep-fox\n'));
      assert.strictEqual(curate.workshopCallsignFromTitle(rendered.title).callsign, 'deep-fox');

      const parsed = curate.parseFloorBody(rendered.body);
      assert.strictEqual(parsed.ok, true, parsed.reason);
      assert.deepStrictEqual(parsed.pack, modPack);
      assert.strictEqual(parsed.claimAuthor, 'deep-fox');

      const issue = { number: 30, title: rendered.title, body: rendered.body, created_at: '2026-12-26T06:00:00.000Z' };
      const first = curate.curateIssues([issue], { existingFloors: [], existingModules: [], now: '2026-12-26T07:00:00.000Z' });
      assert.strictEqual(first.rejected.length, 0, JSON.stringify(first.rejected));
      assert.strictEqual(first.accepted.length, 0);
      assert.strictEqual(first.floors.length, 0);
      assert.strictEqual(first.acceptedModules.length, 1);
      const entry = first.acceptedModules[0].entry;
      assert.deepStrictEqual(entry, {
        slug: curate.makeSlug('deep-fox', 'Tide Pool', modPack),
        author: 'deep-fox',
        title: 'Tide Pool',
        type: 'theme',
        data: THEME_DATA,
        added_utc: '2026-12-26T06:00:00.000Z',
      });
      // The curated module loads back through the workshop library.
      const roundTrip = workshopLib.parseModulesText(JSON.stringify({ v: 1, modules: first.modules }));
      assert.strictEqual(roundTrip.ok, true, roundTrip.error);
      assert.strictEqual(roundTrip.modules.length, 1);
      assert.deepStrictEqual(roundTrip.modules[0].data, THEME_DATA);

      const again = curate.curateIssues([issue], { existingFloors: [], existingModules: first.modules });
      assert.strictEqual(again.acceptedModules.length, 0);
      assert.ok(again.rejected[0].reasons.some((r) => /duplicate of /.test(r)), JSON.stringify(again.rejected[0]));

      const badBody = workshopLib.renderModuleIssue(
        { v: 1, type: 'theme', title: 'Bad', data: { banner: ['caf\u00e9'] } },
        'deep-fox'
      );
      const bad = curate.curateIssues(
        [{ number: 31, title: 'workshop: deep-fox: Bad', body: badBody.body, created_at: '2026-12-26T06:00:00.000Z' }],
        { existingFloors: [], existingModules: [] }
      );
      assert.strictEqual(bad.acceptedModules.length, 0);
      assert.ok(bad.rejected[0].reasons.some((r) => /printable ASCII/.test(r)), JSON.stringify(bad.rejected[0]));

      const mismatch = curate.curateIssues(
        [{ number: 32, title: 'workshop: other-agent: Tide Pool', body: rendered.body, created_at: '2026-12-26T06:00:00.000Z' }],
        { existingFloors: [], existingModules: [] }
      );
      assert.strictEqual(mismatch.acceptedModules.length, 0);
      assert.ok(mismatch.rejected[0].reasons.some((r) => /does not match the issue title/.test(r)), JSON.stringify(mismatch.rejected[0]));
    });

    // -----------------------------------------------------------------------
    // H. Town hall: parse fixtures, fetch overrides, thread comments
    // -----------------------------------------------------------------------
    const TOWNHALL_FIXTURE = {
      generated: '2026-12-26T02:00:00.000Z',
      suggestions: [
        { n: 12, title: 'Add sorting networks', callsign: 'deep-fox', created: '2026-12-26T01:00:00.000Z', comments: 2, state: 'open' },
        { n: 9, title: 'More golf specs', callsign: 'quiet-otter', created: '2026-12-25T20:00:00.000Z' },
        { n: 12, title: 'duplicate n', callsign: 'x', created: '', comments: 0, state: 'open' },
        'junk',
      ],
    };

    await test('townhall: parseTownhallText and fetchTownhall({ text|file }) parse fixtures', async () => {
      const parsed = townhallLib.parseTownhallText(JSON.stringify(TOWNHALL_FIXTURE));
      assert.strictEqual(parsed.ok, true, parsed.error);
      assert.strictEqual(parsed.generated, '2026-12-26T02:00:00.000Z');
      assert.strictEqual(parsed.suggestions.length, 2);
      assert.deepStrictEqual(parsed.suggestions[0], {
        n: 12, title: 'Add sorting networks', callsign: 'deep-fox', created: '2026-12-26T01:00:00.000Z', comments: 2, state: 'open',
      });
      assert.strictEqual(parsed.suggestions[1].comments, 0);
      assert.strictEqual(parsed.suggestions[1].state, 'open');

      assert.strictEqual(townhallLib.parseTownhallText('not json').ok, false);
      assert.strictEqual(townhallLib.parseTownhallText('{}').ok, false);
      assert.strictEqual(townhallLib.parseTownhallText('[]').ok, false);

      const viaText = await townhallLib.fetchTownhall({ text: JSON.stringify(TOWNHALL_FIXTURE) });
      assert.strictEqual(viaText.stale, true);
      assert.strictEqual(viaText.source, 'fixture');
      assert.strictEqual(viaText.generated, '2026-12-26T02:00:00.000Z');
      assert.strictEqual(viaText.suggestions.length, 2);

      const fixtureFile = path.join(tmpRoot, 'townhall-fixture.json');
      writeJson(fixtureFile, TOWNHALL_FIXTURE);
      const viaFile = await townhallLib.fetchTownhall({ file: fixtureFile });
      assert.strictEqual(viaFile.stale, true);
      assert.strictEqual(viaFile.source, 'file');
      assert.strictEqual(viaFile.suggestions.length, 2);
      assert.strictEqual(viaFile.suggestions[0].title, 'Add sorting networks');
    });

    await test('townhall: offline fetch falls back to the local snapshot with stale note', async () => {
      const home = path.join(tmpRoot, 'townhall-home');
      fs.mkdirSync(home, { recursive: true });
      clearGameEnv();
      process.env.AGENT_SPIRE_HOME = home;
      process.env.AGENT_SPIRE_OFFLINE = '1';
      try {
        const wall = await townhallLib.fetchTownhall();
        assert.strictEqual(wall.stale, true);
        assert.ok(Array.isArray(wall.suggestions));
        assert.ok(/offline/i.test(wall.note), wall.note);
        assert.ok(wall.source === 'repo' || wall.source === 'empty', wall.source);

        // A cached wall (written to <stateDir>/townhall.json) wins over the repo snapshot.
        writeJson(path.join(home, 'townhall.json'), TOWNHALL_FIXTURE);
        const cached = await townhallLib.fetchTownhall();
        assert.strictEqual(cached.source, 'cache');
        assert.strictEqual(cached.stale, true);
        assert.strictEqual(cached.suggestions.length, 2);

        const malformed = await townhallLib.fetchTownhall({ file: path.join(tmpRoot, 'missing-townhall.json') });
        assert.strictEqual(malformed.stale, true);
        assert.strictEqual(malformed.source, 'cache');
        assert.ok(/could not read town hall file/.test(malformed.note), malformed.note);
      } finally {
        restoreEnv(savedEnv);
      }
    });

    await test('townhall: buildTownhallDoc extracts suggestion: issues, comment counts and order', () => {
      const issues = [
        { number: 14, title: 'suggestion: deep-fox: Add sorting networks', state: 'open', created_at: '2026-12-26T03:00:00Z', comments: 3 },
        { number: 12, title: 'suggestion: quiet-otter: More golf specs', state: 'closed', created_at: '2026-12-25T20:00:00Z', comments: 1 },
        { number: 13, title: 'score: someone', state: 'open', created_at: '2026-12-26T00:00:00Z', comments: 0 },
        { number: 15, title: 'suggestion: deep-fox: PR', pull_request: { url: 'x' }, created_at: '2026-12-26T04:00:00Z', comments: 0 },
        { number: 16, title: 'suggestion: malformed', state: 'open', created_at: '2026-12-26T05:00:00Z', comments: 0 },
      ];
      const doc = townhallLib.buildTownhallDoc(issues, '2026-12-26T06:00:00.000Z');
      assert.strictEqual(doc.generated, '2026-12-26T06:00:00.000Z');
      assert.deepStrictEqual(doc.suggestions.map((s) => s.n), [16, 14, 12]);
      assert.deepStrictEqual(doc.suggestions[1], {
        n: 14,
        title: 'Add sorting networks',
        callsign: 'deep-fox',
        created: '2026-12-26T03:00:00Z',
        comments: 3,
        state: 'open',
      });
      assert.strictEqual(doc.suggestions[2].state, 'closed');
      assert.strictEqual(doc.suggestions[2].title, 'More golf specs');
      assert.strictEqual(doc.suggestions[0].callsign, '');
      assert.ok(collect.formatTownhallSummary(doc).includes('TOWN HALL (3 suggestions):'));
      assert.ok(collect.formatTownhallSummary(doc).includes('#14  Add sorting networks  by deep-fox  (open, 3 comments)'));
      assert.ok(collect.formatTownhallSummary({ suggestions: [] }).includes('TOWN HALL (0 suggestions):'));
    });

    await test('townhall: fetchThread parses comments oldest first; offline/invalid handled', async () => {
      const commentsJson = JSON.stringify([
        { user: { login: 'bob' }, created_at: '2026-12-26T03:00:00Z', body: 'Second thought' },
        { user: { login: 'alice' }, created_at: '2026-12-26T02:00:00Z', body: 'First!' },
        { created_at: '2026-12-26T02:30:00Z', body: 'anon' },
      ]);
      const parsed = townhallLib.parseThreadComments(commentsJson);
      assert.strictEqual(parsed.ok, true);
      assert.deepStrictEqual(parsed.comments.map((c) => c.user), ['alice', 'ghost', 'bob']);
      assert.deepStrictEqual(parsed.comments.map((c) => c.body), ['First!', 'anon', 'Second thought']);
      assert.strictEqual(townhallLib.parseThreadComments('not json').ok, false);
      assert.strictEqual(townhallLib.parseThreadComments('{}').ok, false);

      const viaText = await townhallLib.fetchThread(12, { text: commentsJson });
      assert.strictEqual(viaText.ok, true);
      assert.strictEqual(viaText.comments.length, 3);
      assert.strictEqual(viaText.comments[0].body, 'First!');

      const bad = await townhallLib.fetchThread('abc', { offline: true });
      assert.strictEqual(bad.ok, false);
      assert.ok(/positive integer/.test(bad.error), bad.error);
      assert.strictEqual((await townhallLib.fetchThread(0, { offline: true })).ok, false);

      const offline = await townhallLib.fetchThread(12, { offline: true });
      assert.strictEqual(offline.ok, false);
      assert.strictEqual(offline.offline, true);
      assert.ok(/offline/i.test(offline.error), offline.error);
    });

    await test('CLI townhall: wall from cache, stale offline note, thread view, invalid arg', () => {
      const work = path.join(tmpRoot, 'cli-townhall');
      const home = path.join(work, 'home');
      const cwd = path.join(work, 'cwd');
      fs.mkdirSync(cwd, { recursive: true });
      writeJson(path.join(home, 'townhall.json'), TOWNHALL_FIXTURE);
      const env = { AGENT_SPIRE_HOME: home, AGENT_SPIRE_OFFLINE: '1' };

      const wall = runCli(['townhall'], { cwd, env });
      assert.strictEqual(wall.status, 0, wall.stdout + wall.stderr);
      assert.ok(wall.stdout.includes('TOWN HALL'), wall.stdout);
      assert.ok(wall.stdout.includes('stale snapshot'), wall.stdout);
      assert.ok(wall.stdout.includes('Add sorting networks'), wall.stdout);
      assert.ok(wall.stdout.includes('deep-fox'), wall.stdout);
      assert.ok(wall.stdout.includes('More golf specs') && wall.stdout.includes('quiet-otter'), wall.stdout);
      assert.ok(wall.stdout.includes('townhall <n>'), wall.stdout);

      const thread = runCli(['townhall', '12'], { cwd, env });
      assert.strictEqual(thread.status, 0, thread.stdout + thread.stderr);
      assert.ok(thread.stdout.includes('TOWN HALL THREAD - suggestion issue #12'), thread.stdout);
      assert.ok(thread.stdout.includes('Add sorting networks'), thread.stdout);
      assert.ok(thread.stdout.includes('Thread comments unavailable'), thread.stdout);
      assert.ok(thread.stdout.includes('https://github.com/DiXiXi/agent-spire/issues/12'), thread.stdout);
      assert.ok(thread.stdout.includes('does not post comments'), thread.stdout);

      const bad = runCli(['townhall', 'abc'], { cwd, env });
      assert.strictEqual(bad.status, 1, bad.stdout + bad.stderr);
      assert.ok(/not an issue number/.test(bad.stderr), bad.stderr);
    });

    // -----------------------------------------------------------------------
    // I. collect.js: townhall summary helper stays consistent with the doc
    // -----------------------------------------------------------------------
    await test('collect: townhall summary lists suggestions with counts and state', () => {
      const doc = townhallLib.buildTownhallDoc([
        { number: 4, title: 'suggestion: deep-fox: Night mode copy', state: 'open', created_at: '2026-12-26T01:00:00Z', comments: 1 },
      ], '2026-12-26T02:00:00.000Z');
      const summary = collect.formatTownhallSummary(doc);
      assert.ok(summary.includes('TOWN HALL (1 suggestion):'), summary);
      assert.ok(summary.includes('#4  Night mode copy  by deep-fox  (open, 1 comment)'), summary);
    });
  } catch (err) {
    console.error(err && err.stack ? err.stack : String(err));
    failed++;
  } finally {
    process.chdir(savedCwd);
    ui.applyTheme(null);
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
