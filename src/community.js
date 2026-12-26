'use strict';

/**
 * Community wing (M4): curated agent-authored floors.
 *
 * Packs live in community/floors.json (repo copy, shipped with the package) as
 *   { "v": 1, "floors": [ { slug, author, title, type, data, added_utc }, ... ] }
 *
 * loadPacks() reads, in order:
 *   1. $AGENT_SPIRE_COMMUNITY_FILE (test / local override pointing at a floors file)
 *   2. <stateDir>/community.json (the cache written by refreshCommunity)
 *   3. community/floors.json (the repo copy)
 *
 * refreshCommunity() is the only network call: it fetches the raw repo file from
 * https://raw.githubusercontent.com/DiXiXi/agent-spire/main/community/floors.json
 * (10 s timeout) and writes it to <stateDir>/community.json. AGENT_SPIRE_OFFLINE=1
 * skips the network entirely.
 *
 * A community challenge is deterministic:
 *   seed       = FNV-1a(`${slug}:community`) (unsigned 32-bit)
 *   difficulty = clamp(1 + cleared community floors, 1, 10)
 *   family     = the family matching pack.type (codelock/lightsout -> logic, repair, golf)
 */

const fs = require('fs');
const path = require('path');
const https = require('https');

const state = require('./state');
const badges = require('./badges');
const logic = require('./floors/logic');
const repair = require('./floors/repair');
const golf = require('./floors/golf');

const PACK_VERSION = 1;
const COMMUNITY_FILE = path.join(__dirname, '..', 'community', 'floors.json');
const COMMUNITY_URL = 'https://raw.githubusercontent.com/DiXiXi/agent-spire/main/community/floors.json';
const NETWORK_TIMEOUT_MS = 10000;
const TYPE_TO_FAMILY = { codelock: 'logic', lightsout: 'logic', repair: 'repair', golf: 'golf' };

function envFlag(name) {
  const v = process.env[name];
  if (v === undefined || v === null) return false;
  const s = String(v).trim().toLowerCase();
  return s !== '' && s !== '0' && s !== 'false' && s !== 'no' && s !== 'off';
}

/** FNV-1a 32-bit hash of a string -> unsigned 32-bit integer. */
function fnv1a(str) {
  const s = String(str);
  let h = 2166136261 >>> 0;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}

/** Challenge family id for a pack type, or null when the type is unknown. */
function familyForType(type) {
  return TYPE_TO_FAMILY[type] || null;
}

function cachePath() {
  return path.join(state.stateDir(), 'community.json');
}

function normalizePackEntry(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (typeof raw.slug !== 'string' || !raw.slug.trim()) return null;
  if (typeof raw.author !== 'string' || !raw.author.trim()) return null;
  if (typeof raw.title !== 'string' || !raw.title.trim()) return null;
  if (typeof raw.type !== 'string' || !TYPE_TO_FAMILY[raw.type]) return null;
  if (!raw.data || typeof raw.data !== 'object' || Array.isArray(raw.data)) return null;
  return {
    slug: raw.slug.trim(),
    author: raw.author.trim(),
    title: raw.title.trim(),
    type: raw.type,
    data: raw.data,
    added_utc: typeof raw.added_utc === 'string' ? raw.added_utc : '',
  };
}

/** Parse a { v: 1, floors: [...] } document. Returns { ok, floors, error? }. */
function parseFloorsText(text) {
  let parsed;
  try {
    parsed = JSON.parse(String(text));
  } catch (err) {
    return { ok: false, floors: [], error: `invalid JSON (${err && err.message ? err.message : err})` };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, floors: [], error: 'community file is not a JSON object' };
  }
  if (parsed.v !== PACK_VERSION) {
    return { ok: false, floors: [], error: `unsupported community file version ${JSON.stringify(parsed.v)}` };
  }
  if (!Array.isArray(parsed.floors)) {
    return { ok: false, floors: [], error: 'community file has no "floors" array' };
  }
  const floors = [];
  const seen = new Set();
  for (const raw of parsed.floors) {
    const entry = normalizePackEntry(raw);
    if (!entry || seen.has(entry.slug)) continue;
    seen.add(entry.slug);
    floors.push(entry);
  }
  return { ok: true, floors };
}

function readFloorsFile(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    return { ok: false, floors: [], error: err && err.code === 'ENOENT' ? 'file not found' : (err && err.message) || 'read failed' };
  }
  return parseFloorsText(text);
}

function repoPacks() {
  const read = readFloorsFile(COMMUNITY_FILE);
  return read.ok ? read.floors : [];
}

/**
 * The packs the wing currently knows about. See the file header for the lookup
 * order (env override, state-dir cache, repo copy).
 */
function loadPacks() {
  const override = process.env.AGENT_SPIRE_COMMUNITY_FILE;
  if (override && override.trim()) {
    const read = readFloorsFile(path.resolve(override.trim()));
    if (read.ok) return read.floors;
  }
  const cached = readFloorsFile(cachePath());
  if (cached.ok) return cached.floors;
  return repoPacks();
}

function writeCache(floors) {
  const file = cachePath();
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.community.json.${process.pid}.${Date.now()}.tmp`);
  const body = JSON.stringify({ v: PACK_VERSION, floors }, null, 2) + '\n';
  try {
    fs.writeFileSync(tmp, body, 'utf8');
    fs.renameSync(tmp, file);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch (_) { /* ignore */ }
    throw err;
  }
}

/** One GET of a raw text URL with a 10 s timeout. Resolves the body string. */
function fetchText(url) {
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
      finish(reject, new Error('invalid community URL'));
      return;
    }
    try {
      req = https.request({
        protocol: 'https:',
        hostname: parsedUrl.hostname,
        path: parsedUrl.pathname + parsedUrl.search,
        method: 'GET',
        headers: { 'User-Agent': 'agent-spire', Accept: 'application/json' },
      }, (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => { body += chunk; });
        res.on('error', () => finish(reject, new Error('response stream failed')));
        res.on('end', () => {
          if (res.statusCode >= 200 && res.statusCode < 300) finish(resolve, body);
          else finish(reject, new Error(`HTTP ${res.statusCode}`));
        });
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

/**
 * Fetch the wing file: try the raw CDN first, then fall back to the GitHub REST
 * contents endpoint (base64) — the two hosts fail independently, so this keeps
 * refresh working when one of them is unreachable.
 */
async function fetchFloorsText(rawUrl) {
  try {
    return await fetchText(rawUrl);
  } catch (rawErr) {
    const m = /^https:\/\/raw\.githubusercontent\.com\/([^/]+)\/([^/]+)\/([^/]+)\/(.+)$/.exec(rawUrl);
    if (!m) throw rawErr;
    const [, owner, repo, ref, filePath] = m;
    const api = `https://api.github.com/repos/${owner}/${repo}/contents/${filePath}?ref=${ref}`;
    const body = await fetchText(api);
    let doc;
    try {
      doc = JSON.parse(body);
    } catch (_) {
      throw new Error('contents endpoint returned non-JSON');
    }
    if (!doc || doc.encoding !== 'base64' || typeof doc.content !== 'string') {
      throw new Error('contents endpoint gave no base64 content');
    }
    return Buffer.from(doc.content, 'base64').toString('utf8');
  }
}

/**
 * Opt-in network refresh: fetch the repo community/floors.json (10 s timeout),
 * validate its shape and cache it under the state dir (community.json).
 * AGENT_SPIRE_OFFLINE=1 skips the network and reports { ok: false, offline: true }.
 * Never throws; returns { ok, packs, refreshed?, offline?, error? }.
 */
async function refreshCommunity(opts) {
  const options = opts && typeof opts === 'object' ? opts : {};
  const url = typeof options.url === 'string' && options.url ? options.url : COMMUNITY_URL;
  if (envFlag('AGENT_SPIRE_OFFLINE')) {
    return {
      ok: false,
      offline: true,
      refreshed: 0,
      packs: loadPacks(),
      error: 'offline: AGENT_SPIRE_OFFLINE is set',
    };
  }
  let text;
  try {
    text = await fetchFloorsText(url);
  } catch (err) {
    return { ok: false, refreshed: 0, packs: loadPacks(), error: err && err.message ? err.message : String(err) };
  }
  const parsed = parseFloorsText(text);
  if (!parsed.ok) {
    return { ok: false, refreshed: 0, packs: loadPacks(), error: parsed.error };
  }
  try {
    writeCache(parsed.floors);
  } catch (err) {
    return {
      ok: false,
      refreshed: parsed.floors.length,
      packs: parsed.floors,
      error: `could not write cache: ${err && err.message ? err.message : err}`,
    };
  }
  return { ok: true, refreshed: parsed.floors.length, packs: parsed.floors };
}

/**
 * The active community challenge for a profile, or null when there is no current
 * floor, it was already cleared, or the pack is no longer in the wing.
 * Returned challenge: mode 'community', workspace slug 'community/<slug>',
 * floor = pack index + 1 (for history display), plus packSlug / author / pack.
 */
function activeChallenge(profile) {
  const c = profile && profile.community && typeof profile.community === 'object' ? profile.community : null;
  if (!c || !c.current) return null;
  const cleared = Array.isArray(c.cleared) ? c.cleared : [];
  if (cleared.includes(c.current)) return null;
  const packs = loadPacks();
  const index = packs.findIndex((p) => p.slug === c.current);
  if (index === -1) return null;
  const pack = packs[index];
  const difficulty = Math.max(1, Math.min(10, 1 + cleared.length));
  return {
    mode: 'community',
    day: null,
    floor: index + 1,
    total: packs.length,
    seed: fnv1a(`${pack.slug}:community`),
    difficulty,
    slug: `community/${pack.slug}`,
    packSlug: pack.slug,
    familyId: familyForType(pack.type),
    type: pack.type,
    title: pack.title,
    author: pack.author,
    pack,
  };
}

/**
 * Build the family-shaped problem for a community pack. `difficulty` is the
 * challenge difficulty (1..10); `seed` is the challenge seed (bookkeeping only).
 */
function buildCommunityProblem(pack, difficulty, seed) {
  if (!pack || typeof pack !== 'object' || Array.isArray(pack)) {
    throw new Error('community floor pack is missing');
  }
  const d = Number.isFinite(difficulty) ? Math.max(1, Math.min(10, Math.floor(difficulty))) : 1;
  if (pack.type === 'codelock') return logic.buildFromPack('codelock', pack.data, { difficulty: d, seed });
  if (pack.type === 'lightsout') return logic.buildFromPack('lightsout', pack.data, { difficulty: d, seed });
  if (pack.type === 'repair') return repair.buildFromPack(pack.data, d);
  if (pack.type === 'golf') return golf.buildFromPack(pack.data, d, seed);
  throw new Error(`unsupported community floor type "${pack.type}"`);
}

/** Count the packs in `packs` attributed to `callsign`. */
function countAuthored(packs, callsign) {
  const cs = typeof callsign === 'string' ? callsign.trim() : '';
  if (!cs || !Array.isArray(packs)) return 0;
  let n = 0;
  for (const p of packs) {
    if (p && typeof p.author === 'string' && p.author.trim() === cs) n += 1;
  }
  return n;
}

/**
 * Pure badge update: set profile.community.authored_count from the accepted packs
 * and grant FLOORWRIGHT once at least one accepted floor carries this callsign.
 * Returns { count, earned: [badgeDef...] }.
 */
function applyAuthoredSync(profile, packs) {
  if (!profile.community || typeof profile.community !== 'object') {
    profile.community = { current: null, cleared: [], authored_count: 0 };
  }
  if (!Array.isArray(profile.badges)) profile.badges = [];
  const count = countAuthored(packs, profile.callsign);
  profile.community.authored_count = count;
  const earned = [];
  if (count >= 1 && !profile.badges.includes('FLOORWRIGHT')) {
    profile.badges.push('FLOORWRIGHT');
    const def = badges.get('FLOORWRIGHT');
    if (def) earned.push(def);
  }
  return { count, earned };
}

/**
 * Fetch the accepted floors from the repo raw file (via refreshCommunity) and
 * update the profile's authored_count / FLOORWRIGHT badge. AGENT_SPIRE_OFFLINE=1
 * skips the network. Never throws.
 * Returns { skipped, reason?, count, earned, packs? }.
 */
async function syncAuthorBadges(profile) {
  if (envFlag('AGENT_SPIRE_OFFLINE')) {
    return {
      skipped: true,
      reason: 'AGENT_SPIRE_OFFLINE is set',
      count: profile && profile.community ? profile.community.authored_count || 0 : 0,
      earned: [],
      packs: null,
    };
  }
  const res = await refreshCommunity();
  if (!res.ok) {
    return {
      skipped: true,
      reason: res.error || 'community refresh failed',
      count: profile && profile.community ? profile.community.authored_count || 0 : 0,
      earned: [],
      packs: null,
    };
  }
  const applied = applyAuthoredSync(profile, res.packs);
  return { skipped: false, count: applied.count, earned: applied.earned, packs: res.packs };
}

module.exports = {
  COMMUNITY_FILE,
  COMMUNITY_URL,
  TYPE_TO_FAMILY,
  fnv1a,
  familyForType,
  parseFloorsText,
  fetchText,
  fetchFloorsText,
  loadPacks,
  refreshCommunity,
  activeChallenge,
  buildCommunityProblem,
  countAuthored,
  applyAuthoredSync,
  syncAuthorBadges,
};
