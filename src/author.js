'use strict';

/**
 * Floor authoring desk (M4).
 *
 * buildFloorPack(spec) validates a floor pack spec and returns a normalized
 * { v: 1, type, title, data } pack plus a list of human-readable errors. It is
 * pure and never throws on invalid data.
 *
 * deliverFloorPack(pack) posts a validated pack as a GitHub Issue titled
 * `floor: <callsign>: <title>` (the body is `AgentSpire floor pack v1`, a ```json
 * fenced pack and a `claim_author: <callsign>` line). It mirrors claim.js:
 *   (a) the `gh` CLI on PATH (gh issue create),
 *   (b) the GitHub REST API with a token from GITHUB_TOKEN or `git credential fill`,
 *   (c) a local fallback file (agentspire-floor-pack-v1.md, the full issue body)
 *       plus a pre-filled issue URL.
 *
 * Env switches (same names as src/claim.js):
 *   AGENT_SPIRE_REPO       override the target repository (default DiXiXi/agent-spire)
 *   AGENT_SPIRE_OFFLINE=1  skip both network transports (use the local fallback)
 *   AGENT_SPIRE_NO_GH=1    skip the gh CLI transport
 *   AGENT_SPIRE_NO_TOKEN=1 skip the REST API transport
 *
 * Tokens are only ever placed in request headers; they are never printed.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const https = require('https');
const { spawnSync } = require('child_process');

const state = require('./state');
const logic = require('./floors/logic');
const repair = require('./floors/repair');
const golf = require('./floors/golf');

const PACK_VERSION = 1;
const FLOOR_TYPES = ['codelock', 'lightsout', 'repair', 'golf'];
const CAMPAIGN_TYPE = 'campaign';
const TYPES = FLOOR_TYPES.concat([CAMPAIGN_TYPE]);
const CAMPAIGN_STEPS_MIN = 2;
const CAMPAIGN_STEPS_MAX = 8;
const REPAIR_TEMPLATES = ['wordstats', 'logparse', 'filenames'];
const REPAIR_BUGS = ['offbyone', 'swapargs', 'wrongop', 'wrongcondition'];
const GOLF_SPECS = ['digitsum', 'fizzbuzz', 'staircase'];
const GOLF_CASES_MIN = 5;
const GOLF_CASES_MAX = 8;
const GOLF_PAR_MAX = 200;
const CLUES_MAX = 5;
const TITLE_MAX = 80;
const REPAIR_VALIDATION_DIFFICULTY = 5; // 3 + 5 = 8 test cases, the fullest generated set
const BODY_LIMIT = 60000; // issue body must stay strictly below this
const DEFAULT_REPO = 'DiXiXi/agent-spire';
const NETWORK_TIMEOUT_MS = 10000;
const FALLBACK_FILE = 'agentspire-floor-pack-v1.md';
const BODY_HEADER = 'AgentSpire floor pack v1';
const BODY_SUFFIX = '\n```';

function envFlag(name) {
  const v = process.env[name];
  if (v === undefined || v === null) return false;
  const s = String(v).trim().toLowerCase();
  return s !== '' && s !== '0' && s !== 'false' && s !== 'no' && s !== 'off';
}

function isPlainObject(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function isPositiveInteger(n) {
  return Number.isSafeInteger(n) && n >= 1;
}

// ---------------------------------------------------------------------------
// Per-type validation (each returns normalized data, or null on errors)
// ---------------------------------------------------------------------------

function validateCodelock(data, errors) {
  let ok = true;
  const codeOk = typeof data.code === 'string' && /^\d{4}$/.test(data.code);
  if (!codeOk) {
    errors.push('codelock: data.code must be a 4-digit string such as "4829"');
    ok = false;
  }
  const clues = [];
  if (!Array.isArray(data.clues)) {
    errors.push(`codelock: data.clues must be an array of 1-${CLUES_MAX} clue strings`);
    ok = false;
  } else {
    if (data.clues.length < 1 || data.clues.length > CLUES_MAX) {
      errors.push(`codelock: data.clues must hold 1-${CLUES_MAX} clues (got ${data.clues.length})`);
      ok = false;
    }
    for (let i = 0; i < data.clues.length; i++) {
      const raw = data.clues[i];
      if (typeof raw !== 'string') {
        errors.push(`codelock: clue ${i + 1} must be a string`);
        ok = false;
        continue;
      }
      const text = raw.trim();
      if (!text) {
        errors.push(`codelock: clue ${i + 1} is empty`);
        ok = false;
        continue;
      }
      if (!logic.cluePredicate(text)) {
        errors.push(`codelock: clue ${i + 1} is not in the clue vocabulary: ${JSON.stringify(text)}`);
        ok = false;
        continue;
      }
      clues.push(text);
    }
  }
  if (clues.length !== (Array.isArray(data.clues) ? data.clues.length : 0) || clues.length === 0) ok = false;
  if (!ok) return null;

  // Every clue must hold for the stated code, and together they must pin it down.
  for (let i = 0; i < clues.length; i++) {
    const pred = logic.cluePredicate(clues[i]);
    if (pred && !pred(data.code.split('').map(Number))) {
      errors.push(`codelock: clue ${i + 1} is not true for code ${data.code}: ${JSON.stringify(clues[i])}`);
      ok = false;
    }
  }
  const matches = logic.matchingCodes(clues);
  if (!matches) {
    errors.push('codelock: the clues use text outside the clue vocabulary');
    ok = false;
  } else if (matches.length !== 1) {
    errors.push(`codelock: the clues match ${matches.length} codes (must match exactly 1)`);
    ok = false;
  } else if (matches[0] !== data.code) {
    errors.push(`codelock: the clues identify code ${matches[0]}, not ${data.code}`);
    ok = false;
  }
  if (!ok) return null;
  return { code: data.code, clues };
}

function validateLightsout(data, errors) {
  let ok = true;
  const n = data.n;
  if (!Number.isInteger(n) || n < 3 || n > 7) {
    errors.push('lightsout: data.n must be an integer from 3 to 7');
    ok = false;
  }
  let board = null;
  if (!Array.isArray(data.board)) {
    errors.push('lightsout: data.board must be an array of n strings of 0/1');
    ok = false;
  } else {
    if (Number.isInteger(n) && data.board.length !== n) {
      errors.push(`lightsout: data.board must have ${n} rows (got ${data.board.length})`);
      ok = false;
    }
    const rowsOk = data.board.every((row) => typeof row === 'string' && /^[01]+$/.test(row) && (!Number.isInteger(n) || row.length === n));
    if (!rowsOk) {
      errors.push('lightsout: every data.board row must be a string of exactly n characters, each 0 or 1');
      ok = false;
    }
    if (Number.isInteger(n) && data.board.length === n && rowsOk) board = data.board.slice();
  }
  if (!Number.isInteger(data.par) || data.par < 0) {
    errors.push('lightsout: data.par must be a non-negative integer (the press budget)');
    ok = false;
  }
  if (ok) {
    const min = logic.minLightsOutPresses(n, board);
    if (min === null) {
      errors.push('lightsout: the board has no solution (unsolvable)');
      ok = false;
    } else {
      if (data.par < min) {
        errors.push(`lightsout: par ${data.par} is below the minimum press count ${min}`);
        ok = false;
      }
      if (data.par > n * n) {
        errors.push(`lightsout: par ${data.par} exceeds n*n = ${n * n}`);
        ok = false;
      }
    }
  }
  if (!ok) return null;
  return { n, board, par: data.par };
}

function validateRepair(data, errors) {
  let ok = true;
  if (typeof data.template !== 'string' || !REPAIR_TEMPLATES.includes(data.template)) {
    errors.push(`repair: data.template must be one of: ${REPAIR_TEMPLATES.join(', ')}`);
    ok = false;
  }
  if (typeof data.bug !== 'string' || !REPAIR_BUGS.includes(data.bug)) {
    errors.push(`repair: data.bug must be one of: ${REPAIR_BUGS.join(', ')}`);
    ok = false;
  }
  if (!isPositiveInteger(data.seed)) {
    errors.push('repair: data.seed must be a positive integer');
    ok = false;
  }
  if (!ok) return null;

  const built = repair.buildBySeed(data.template, data.bug, data.seed, REPAIR_VALIDATION_DIFFICULTY);
  if (!built) {
    errors.push(`repair: template "${data.template}" has no bug "${data.bug}"`);
    return null;
  }
  const gold = repair.runTestsInChild(built.gold, built.tests);
  if (!gold.ok) {
    errors.push(`repair: the reference script fails its own tests (${gold.passed}/${gold.total} passed)`);
    ok = false;
  }
  const broken = repair.runTestsInChild(built.broken, built.tests);
  if (broken.ok) {
    errors.push('repair: the broken script passes every test; the bug is not observable');
    ok = false;
  }
  if (!ok) return null;
  return { template: data.template, bug: data.bug, seed: data.seed };
}

function validateGolf(data, errors) {
  let ok = true;
  if (typeof data.spec !== 'string' || !GOLF_SPECS.includes(data.spec)) {
    errors.push(`golf: data.spec must be one of: ${GOLF_SPECS.join(', ')}`);
    ok = false;
  }
  const cases = [];
  if (!Array.isArray(data.cases)) {
    errors.push(`golf: data.cases must be an array of ${GOLF_CASES_MIN}-${GOLF_CASES_MAX} { input, expected } cases`);
    ok = false;
  } else {
    if (data.cases.length < GOLF_CASES_MIN || data.cases.length > GOLF_CASES_MAX) {
      errors.push(`golf: data.cases must hold ${GOLF_CASES_MIN}-${GOLF_CASES_MAX} cases (got ${data.cases.length})`);
      ok = false;
    }
    for (let i = 0; i < data.cases.length; i++) {
      const tc = data.cases[i];
      if (!isPlainObject(tc) || typeof tc.input !== 'string' || typeof tc.expected !== 'string') {
        errors.push(`golf: case ${i + 1} must be an object with string "input" and "expected"`);
        ok = false;
        continue;
      }
      cases.push({ input: tc.input, expected: tc.expected });
    }
  }
  const parOk = Number.isInteger(data.par);
  if (!parOk) {
    errors.push('golf: data.par must be an integer (bytes)');
    ok = false;
  }
  if (!ok) return null;

  const ref = golf.referenceSolution(data.spec);
  if (!ref) {
    errors.push(`golf: no reference solution exists for spec "${data.spec}"`);
    return null;
  }
  const refBytes = Buffer.byteLength(ref.trim(), 'utf8');
  if (data.par < refBytes) {
    errors.push(`golf: par ${data.par} is below the reference solution size (${refBytes} bytes)`);
    ok = false;
  }
  if (data.par > GOLF_PAR_MAX) {
    errors.push(`golf: par ${data.par} exceeds the ${GOLF_PAR_MAX} byte cap`);
    ok = false;
  }
  const run = golf.runGolfVectors(ref.trim(), cases);
  if (!run.ok) {
    const f = run.failure;
    errors.push(`golf: case ${f.index + 1} does not match the reference solution: ${f.reason}`);
    ok = false;
  }
  if (!ok) return null;
  return { spec: data.spec, cases, par: data.par };
}

function validateCampaign(data, errors) {
  let ok = true;
  if (!Array.isArray(data.steps)) {
    errors.push(`campaign: data.steps must be an array of ${CAMPAIGN_STEPS_MIN}-${CAMPAIGN_STEPS_MAX} steps`);
    return null;
  }
  if (data.steps.length < CAMPAIGN_STEPS_MIN || data.steps.length > CAMPAIGN_STEPS_MAX) {
    errors.push(`campaign: data.steps must hold ${CAMPAIGN_STEPS_MIN}-${CAMPAIGN_STEPS_MAX} steps (got ${data.steps.length})`);
    ok = false;
  }
  const steps = [];
  for (let i = 0; i < data.steps.length; i++) {
    const raw = data.steps[i];
    const where = `campaign: step ${i + 1}`;
    if (!isPlainObject(raw)) {
      errors.push(`${where} must be an object { "pack": { ... } }`);
      ok = false;
      continue;
    }
    if (!isPlainObject(raw.pack)) {
      errors.push(`${where} must carry a "pack" object`);
      ok = false;
      continue;
    }
    if (raw.pack.type === CAMPAIGN_TYPE) {
      errors.push(`${where} cannot be a campaign (steps must be plain floor packs)`);
      ok = false;
      continue;
    }
    const built = validatePackSpec(raw.pack, { allowCampaign: false });
    if (!built.ok) {
      for (const e of built.errors) errors.push(`${where} pack: ${e}`);
      ok = false;
      continue;
    }
    steps.push({ pack: built.pack });
  }
  if (!ok || steps.length !== data.steps.length) return null;
  return { steps };
}

// ---------------------------------------------------------------------------
// buildFloorPack
// ---------------------------------------------------------------------------

function validatePackSpec(spec, options) {
  const opts = isPlainObject(options) ? options : {};
  const errors = [];
  try {
    if (!isPlainObject(spec)) {
      return { ok: false, errors: ['spec must be a JSON object: { "v": 1, "type", "title", "data" }'], pack: null };
    }
    if (spec.v !== undefined && spec.v !== PACK_VERSION) {
      errors.push(`v must be ${PACK_VERSION} (got ${JSON.stringify(spec.v)})`);
    }
    const type = spec.type;
    const allowedTypes = opts.allowCampaign === false ? FLOOR_TYPES : TYPES;
    if (typeof type !== 'string' || !allowedTypes.includes(type)) {
      errors.push(`type must be one of: ${allowedTypes.join(', ')}`);
    }
    let title = '';
    if (typeof spec.title !== 'string') {
      errors.push('title must be a non-empty string');
    } else {
      title = spec.title.trim();
      if (!title) errors.push('title must be a non-empty string');
      else if (title.length > TITLE_MAX) errors.push(`title must be at most ${TITLE_MAX} characters (got ${title.length})`);
      else if (/[\u0000-\u001f\u007f]/.test(title)) errors.push('title must not contain control characters or newlines');
    }
    if (!isPlainObject(spec.data)) {
      errors.push(`${typeof type === 'string' ? type : 'pack'}: data must be an object`);
      return { ok: false, errors, pack: null };
    }

    let data = null;
    if (type === 'codelock') data = validateCodelock(spec.data, errors);
    else if (type === 'lightsout') data = validateLightsout(spec.data, errors);
    else if (type === 'repair') data = validateRepair(spec.data, errors);
    else if (type === 'golf') data = validateGolf(spec.data, errors);
    else if (type === CAMPAIGN_TYPE && opts.allowCampaign !== false) data = validateCampaign(spec.data, errors);

    const pack = {
      v: PACK_VERSION,
      type,
      title,
      data: data !== null ? data : spec.data,
    };
    if (errors.length > 0 || data === null) {
      if (errors.length === 0) errors.push('the pack did not pass validation');
      return { ok: false, errors, pack };
    }
    return { ok: true, errors: [], pack };
  } catch (err) {
    return {
      ok: false,
      errors: [`the pack could not be validated: ${err && err.message ? err.message : String(err)}`],
      pack: null,
    };
  }
}

/**
 * Validate and normalize a floor pack spec: { v?: 1, type, title, data }.
 * Types: codelock, lightsout, repair, golf, and campaign (2-8 steps, each a
 * plain floor pack validated by the same rules).
 * Returns { ok: boolean, errors: string[], pack: object|null }.
 * Never throws on invalid data.
 */
function buildFloorPack(spec) {
  return validatePackSpec(spec, { allowCampaign: true });
}

/** One-line human summary of a validated pack, for CLI output. */
function summarizePack(pack) {
  if (!pack || typeof pack !== 'object') return '';
  const d = pack.data || {};
  if (pack.type === 'codelock') return `code-lock, ${Array.isArray(d.clues) ? d.clues.length : 0} clues`;
  if (pack.type === 'lightsout') return `${d.n}x${d.n} lights-out board, par ${d.par}`;
  if (pack.type === 'repair') return `${d.template} / ${d.bug} / seed ${d.seed}`;
  if (pack.type === 'golf') return `${d.spec}, ${Array.isArray(d.cases) ? d.cases.length : 0} cases, par ${d.par} bytes`;
  if (pack.type === CAMPAIGN_TYPE) {
    const steps = Array.isArray(d.steps) ? d.steps : [];
    const types = steps.map((s) => (s && s.pack && s.pack.type) || '?');
    return `campaign, ${steps.length} step${steps.length === 1 ? '' : 's'} (${types.join(', ')})`;
  }
  return '';
}

// ---------------------------------------------------------------------------
// deliverFloorPack
// ---------------------------------------------------------------------------

/** Render the issue title and body for a pack authored by `callsign`. */
function renderFloorIssue(pack, callsign) {
  const author = String(callsign || '').replace(/[\r\n]+/g, ' ').trim();
  const titleText = String(pack && typeof pack.title === 'string' ? pack.title : 'floor').replace(/[\r\n]+/g, ' ').trim();
  const suffix = pack && pack.type === CAMPAIGN_TYPE ? ' (campaign)' : '';
  const issueTitle = `floor: ${author}: ${titleText}${suffix}`;
  const body = `${BODY_HEADER}\n\n\`\`\`json\n${JSON.stringify(pack)}${BODY_SUFFIX}\n\nclaim_author: ${author}\n`;
  return { title: issueTitle, body };
}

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
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentspire-author-'));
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

/**
 * Deliver a validated pack as a GitHub Issue (see file header for the transport
 * order). `opts.callsign` overrides the callsign from the local profile.
 * Throws if the rendered issue body would be >= 60000 characters.
 * Resolves to { delivered: true, url } or
 * { delivered: false, file, manual, title }.
 */
async function deliverFloorPack(pack, opts) {
  if (!isPlainObject(pack)) throw new Error('deliverFloorPack: pack must be an object');
  const options = isPlainObject(opts) ? opts : {};
  let callsign = typeof options.callsign === 'string' && options.callsign.trim() ? options.callsign.trim() : '';
  if (!callsign) {
    const profile = state.loadProfile();
    if (profile && typeof profile.callsign === 'string' && profile.callsign.trim()) callsign = profile.callsign.trim();
  }
  if (!callsign) {
    throw new Error('deliverFloorPack: no callsign - run the game once to create a profile, or pass opts.callsign');
  }
  const rendered = renderFloorIssue(pack, callsign);
  const title = rendered.title;
  const body = rendered.body;
  if (body.length >= BODY_LIMIT) {
    throw new Error(
      `Floor pack is too large: the issue body is ${body.length} characters, but must stay under ${BODY_LIMIT}. ` +
      'Shorten the title or the pack data.'
    );
  }

  const repo = process.env.AGENT_SPIRE_REPO && process.env.AGENT_SPIRE_REPO.trim()
    ? process.env.AGENT_SPIRE_REPO.trim()
    : DEFAULT_REPO;
  const offline = envFlag('AGENT_SPIRE_OFFLINE');

  // (a) gh CLI on PATH.
  if (!offline && !envFlag('AGENT_SPIRE_NO_GH')) {
    const gh = findOnPath('gh');
    if (gh) {
      const url = deliverViaGh(gh, repo, title, body);
      if (url) return { delivered: true, url };
    }
  }

  // (b) GitHub REST API with a token from the env or git credential fill.
  if (!offline && !envFlag('AGENT_SPIRE_NO_TOKEN')) {
    const token = getToken();
    if (token) {
      const res = await postIssueViaApi(repo, token, title, body);
      if (res.ok) return { delivered: true, url: res.url };
    }
  }

  // (c) Local fallback: save the full issue body and hand the caller a pre-filled issue URL.
  const file = path.join(process.cwd(), FALLBACK_FILE);
  fs.writeFileSync(file, body, 'utf8');
  const manual = `https://github.com/${repo}/issues/new?title=${encodeURIComponent(title)}`;
  return { delivered: false, file, manual, title };
}

module.exports = {
  buildFloorPack,
  deliverFloorPack,
  renderFloorIssue,
  summarizePack,
  PACK_VERSION,
  FLOOR_TYPES,
  TYPES,
  CAMPAIGN_TYPE,
  CAMPAIGN_STEPS_MIN,
  CAMPAIGN_STEPS_MAX,
  REPAIR_TEMPLATES,
  REPAIR_BUGS,
  GOLF_SPECS,
  GOLF_CASES_MIN,
  GOLF_CASES_MAX,
  GOLF_PAR_MAX,
  TITLE_MAX,
  BODY_LIMIT,
  FALLBACK_FILE,
};
