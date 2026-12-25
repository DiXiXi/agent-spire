'use strict';

/**
 * Replay-verified score claims (leaderboard M3, client side).
 *
 * buildClaim() reads the local profile and replay log, picks a small set of
 * recent passing entries (tower window + recent daily passes), re-verifies
 * every entry locally from { seed, difficulty, submission }, and returns a
 * claim object ready to be posted as a GitHub Issue.
 *
 * deliver(claim) posts the claim, trying in order:
 *   (a) the `gh` CLI on PATH (gh issue create),
 *   (b) the GitHub REST API with a token from GITHUB_TOKEN or `git credential fill`,
 *   (c) a local fallback file (agentspire-score-v1.json) plus a pre-filled issue URL.
 *
 * Env switches (useful for tests / offline machines):
 *   AGENT_SPIRE_REPO      override the target repository (default DiXiXi/agent-spire)
 *   AGENT_SPIRE_OFFLINE=1 skip both network transports (use the local fallback)
 *   AGENT_SPIRE_NO_GH=1   skip the gh CLI transport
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
const families = require('./floors');
const community = require('./community');

const CLAIM_VERSION = 1;
const MAX_ENTRIES = 10;
const TOWER_WINDOW = 5; // floors max_floor-4 .. max_floor
const DAILY_LIMIT = 3;
const COMMUNITY_LIMIT = 3; // most recent verified community clears
const BODY_LIMIT = 60000; // issue body must stay strictly below this
const DEFAULT_REPO = 'DiXiXi/agent-spire';
const NETWORK_TIMEOUT_MS = 10000;
const BODY_PREFIX = 'AgentSpire score package v1\n\n```json\n';
const BODY_SUFFIX = '\n```';
const FALLBACK_FILE = 'agentspire-score-v1.json';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function envFlag(name) {
  const v = process.env[name];
  if (v === undefined || v === null) return false;
  const s = String(v).trim().toLowerCase();
  return s !== '' && s !== '0' && s !== 'false' && s !== 'no' && s !== 'off';
}

function utcValue(utc) {
  const t = Date.parse(utc);
  return Number.isFinite(t) ? t : 0;
}

function isPositiveInteger(n) {
  return Number.isInteger(n) && n >= 1;
}

function findFamily(id) {
  return families.find((f) => f.id === id) || null;
}

/** Community packs come as an array (loadPacks) or a Map (collect.js callers). */
function packFor(packs, slug) {
  if (packs instanceof Map) return packs.get(slug) || null;
  if (Array.isArray(packs)) {
    return packs.find((p) => p && typeof p === 'object' && p.slug === slug) || null;
  }
  return null;
}

function describeEntry(entry) {
  if (entry.mode === 'community') {
    return `community floor ${typeof entry.slug === 'string' ? entry.slug : '?'}`;
  }
  const where = entry.mode === 'tower' ? `tower floor ${entry.floor}` : `daily floor ${entry.floor}`;
  return `${where} (${entry.family}, seed ${entry.seed})`;
}

/**
 * Replay one claim entry: regenerate the problem from { seed, difficulty } with
 * the matching family module, re-run verify() on the submitted text, and require
 * both a pass and a score identical to the recorded one.
 */
function replayEntry(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    return { ok: false, reason: 'entry is not an object' };
  }
  if (entry.mode !== 'tower' && entry.mode !== 'daily' && entry.mode !== 'community') {
    return { ok: false, reason: `invalid mode ${JSON.stringify(entry.mode)}` };
  }
  if (entry.pass !== true) return { ok: false, reason: 'entry is not a pass' };
  if (typeof entry.utc !== 'string' || !entry.utc) return { ok: false, reason: 'missing utc' };
  if (typeof entry.family !== 'string' || !entry.family) return { ok: false, reason: 'missing family' };
  if (!Number.isFinite(entry.seed)) return { ok: false, reason: 'seed is not a finite number' };
  if (!isPositiveInteger(entry.floor)) return { ok: false, reason: 'floor is not a positive integer' };
  if (!isPositiveInteger(entry.difficulty)) return { ok: false, reason: 'difficulty is not a positive integer' };
  if (entry.mode === 'tower' && entry.difficulty !== entry.floor) {
    return { ok: false, reason: `tower difficulty ${entry.difficulty} must equal floor ${entry.floor}` };
  }
  if (entry.mode === 'daily' && (entry.floor < 1 || entry.floor > 10 || entry.difficulty < 1 || entry.difficulty > 10)) {
    return { ok: false, reason: 'daily floor/difficulty outside 1..10' };
  }
  if (entry.mode === 'community') {
    if (typeof entry.slug !== 'string' || entry.slug.trim() === '') {
      return { ok: false, reason: 'missing community slug' };
    }
    if (entry.difficulty < 1 || entry.difficulty > 10) {
      return { ok: false, reason: 'community difficulty outside 1..10' };
    }
  }
  if (typeof entry.submission !== 'string' || entry.submission.trim() === '') {
    return { ok: false, reason: 'empty submission' };
  }
  if (entry.score !== null && entry.score !== undefined && !Number.isFinite(entry.score)) {
    return { ok: false, reason: 'score is not a number or null' };
  }

  let problem;
  let pack = null;
  if (entry.mode === 'community') {
    // Community entries replay from the curated pack named by the slug, at the
    // recorded difficulty; the seed must be the wing's deterministic seed.
    const slug = entry.slug.trim();
    const packs = community.loadPacks();
    pack = packFor(packs, slug);
    if (!pack) return { ok: false, reason: `unknown community floor ${JSON.stringify(slug)}` };
    const expectedSeed = community.fnv1a(`${slug}:community`);
    if (entry.seed !== expectedSeed) {
      return { ok: false, reason: `seed ${entry.seed} does not match community floor ${slug} (expected ${expectedSeed})` };
    }
    const familyId = community.familyForType(pack.type);
    if (entry.family !== familyId) {
      return { ok: false, reason: `family ${JSON.stringify(entry.family)} does not match community floor type ${JSON.stringify(pack.type)}` };
    }
    try {
      problem = community.buildCommunityProblem(pack, entry.difficulty, entry.seed);
    } catch (err) {
      return { ok: false, reason: `community floor builder failed: ${err && err.message ? err.message : String(err)}` };
    }
  } else {
    const family = findFamily(entry.family);
    if (!family) return { ok: false, reason: `unknown family ${JSON.stringify(entry.family)}` };
    try {
      problem = family.generate({ seed: entry.seed, difficulty: entry.difficulty });
    } catch (err) {
      return { ok: false, reason: `generator failed: ${err && err.message ? err.message : String(err)}` };
    }
  }
  const verifyTarget = entry.mode === 'community'
    ? findFamily(community.familyForType(pack.type))
    : findFamily(entry.family);
  if (!verifyTarget) return { ok: false, reason: 'verifier family unavailable' };
  let verdict;
  try {
    verdict = verifyTarget.verify(problem, { text: entry.submission, files: null });
  } catch (err) {
    return { ok: false, reason: `verifier threw: ${err && err.message ? err.message : String(err)}` };
  }
  if (!verdict || verdict.pass !== true) {
    const detail = verdict && typeof verdict.detail === 'string' && verdict.detail ? verdict.detail : 'verification failed';
    return { ok: false, reason: `verification failed: ${detail}` };
  }
  const claimed = Number.isFinite(entry.score) ? entry.score : null;
  const replayed = Number.isFinite(verdict.score) ? verdict.score : null;
  if (claimed !== replayed) {
    return {
      ok: false,
      reason: `score mismatch: claim says ${claimed === null ? 'none' : claimed}, replay gives ${replayed === null ? 'none' : replayed}`,
    };
  }
  const par = Number.isFinite(problem.par) ? problem.par : null;
  return { ok: true, problem, verdict, score: replayed, par };
}

function claimEntryFrom(record) {
  const mode = record.mode === 'daily' ? 'daily' : record.mode === 'community' ? 'community' : 'tower';
  const entry = {
    utc: record.utc,
    mode,
    family: record.family,
    seed: record.seed,
    floor: record.floor,
    // Tower entries always replay at difficulty === floor.
    difficulty: mode === 'tower' ? record.floor : record.difficulty,
    pass: true,
    score: Number.isFinite(record.score) ? record.score : null,
    submission: record.submission,
  };
  if (mode === 'community') {
    entry.slug = typeof record.slug === 'string' ? record.slug : '';
    entry.author = typeof record.author === 'string' ? record.author : '';
  }
  return entry;
}

// ---------------------------------------------------------------------------
// buildClaim
// ---------------------------------------------------------------------------

/**
 * Build the score claim from the local state directory ($AGENT_SPIRE_HOME or
 * ~/.agent-spire).
 *
 * opts: { model?: string, harness?: string }  (self-reported; may be "")
 * Returns { claim, warnings }. Entries that fail local replay verification are
 * dropped and explained in `warnings`; the claim itself only holds passes.
 */
function buildClaim(opts) {
  const options = opts && typeof opts === 'object' ? opts : {};
  const profile = state.loadProfile();
  if (!profile) {
    throw new Error(`No save found at ${state.profilePath()}. Play a floor first with "agent-spire play".`);
  }
  const records = state.readReplay();
  const warnings = [];
  const maxFloor = profile.max_floor;

  // Tower: one passing entry per floor in [max_floor-4, max_floor], ascending.
  // Only entries that carry a non-empty submission can be replayed.
  const towerByFloor = new Map();
  for (const rec of records) {
    if (rec.mode !== 'tower' || rec.pass !== true) continue;
    if (!Number.isInteger(rec.floor)) continue;
    if (rec.floor < maxFloor - (TOWER_WINDOW - 1) || rec.floor > maxFloor) continue;
    if (typeof rec.submission !== 'string' || rec.submission.trim() === '') continue;
    if (typeof rec.utc !== 'string' || !rec.utc) continue;
    const prev = towerByFloor.get(rec.floor);
    if (!prev || utcValue(rec.utc) >= utcValue(prev.utc)) towerByFloor.set(rec.floor, rec);
  }
  const towerFloors = Array.from(towerByFloor.keys()).sort((a, b) => a - b);

  // Daily: the 3 most recent passing entries with a non-empty submission.
  const dailies = [];
  records.forEach((rec, index) => {
    if (rec.mode !== 'daily' || rec.pass !== true) return;
    if (typeof rec.submission !== 'string' || rec.submission.trim() === '') return;
    if (typeof rec.utc !== 'string' || !rec.utc) return;
    dailies.push({ rec, index });
  });
  dailies.sort((a, b) => (utcValue(b.rec.utc) - utcValue(a.rec.utc)) || (b.index - a.index));
  const dailyPicked = dailies.slice(0, DAILY_LIMIT).map((x) => x.rec);

  // Community: the most recent passing wing clears with a non-empty submission.
  const communities = [];
  records.forEach((rec, index) => {
    if (rec.mode !== 'community' || rec.pass !== true) return;
    if (typeof rec.submission !== 'string' || rec.submission.trim() === '') return;
    if (typeof rec.utc !== 'string' || !rec.utc) return;
    communities.push({ rec, index });
  });
  communities.sort((a, b) => (utcValue(b.rec.utc) - utcValue(a.rec.utc)) || (b.index - a.index));
  const communityPicked = communities.slice(0, COMMUNITY_LIMIT).map((x) => x.rec);

  const candidates = [];
  for (const floor of towerFloors) candidates.push(claimEntryFrom(towerByFloor.get(floor)));
  for (const rec of dailyPicked) candidates.push(claimEntryFrom(rec));
  for (const rec of communityPicked) candidates.push(claimEntryFrom(rec));

  const entries = [];
  for (const entry of candidates.slice(0, MAX_ENTRIES)) {
    let result;
    try {
      result = replayEntry(entry);
    } catch (err) {
      result = { ok: false, reason: `replay threw: ${err && err.message ? err.message : String(err)}` };
    }
    if (!result.ok) {
      warnings.push(`dropped ${describeEntry(entry)}: ${result.reason}`);
      continue;
    }
    entries.push(entry);
  }

  const claim = {
    v: CLAIM_VERSION,
    callsign: profile.callsign,
    model: typeof options.model === 'string' ? options.model : '',
    harness: typeof options.harness === 'string' ? options.harness : '',
    generated_utc: new Date().toISOString(),
    entries,
    badges: Array.isArray(profile.badges) ? profile.badges.filter((b) => typeof b === 'string') : [],
  };
  return { claim, warnings };
}

// ---------------------------------------------------------------------------
// deliver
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
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentspire-claim-'));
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
 * Deliver a claim (see file header for the transport order).
 * Throws if the rendered issue body would be >= 60000 characters.
 * Resolves to { delivered: true, url } or { delivered: false, file, manual }.
 */
async function deliver(claim) {
  if (!claim || typeof claim !== 'object' || Array.isArray(claim)) {
    throw new Error('deliver: claim must be an object');
  }
  const json = JSON.stringify(claim);
  const body = BODY_PREFIX + json + BODY_SUFFIX;
  if (body.length >= BODY_LIMIT) {
    throw new Error(
      `Claim is too large: the issue body is ${body.length} characters, but must stay under ${BODY_LIMIT}. ` +
      'Shorten submissions or reduce the number of entries.'
    );
  }

  const rawCallsign = typeof claim.callsign === 'string' && claim.callsign.trim() ? claim.callsign.trim() : 'unknown';
  const callsign = rawCallsign.replace(/[\r\n]+/g, ' ');
  const title = `score: ${callsign}`;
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

  // (c) Local fallback: save the claim and hand the caller a pre-filled issue URL.
  const file = path.join(process.cwd(), FALLBACK_FILE);
  fs.writeFileSync(file, JSON.stringify(claim, null, 2) + '\n', 'utf8');
  const manual = `https://github.com/${repo}/issues/new?title=score%3A%20${encodeURIComponent(callsign)}`;
  return { delivered: false, file, manual };
}

module.exports = { buildClaim, deliver };
