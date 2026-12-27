#!/usr/bin/env node
'use strict';

/**
 * Owner-side leaderboard collector (M3 + M4).
 *
 * Reads "score: <callsign>" GitHub Issues from DiXiXi/agent-spire, parses each
 * issue body as a claim JSON package, re-verifies every submitted solution
 * locally from { family, seed, difficulty, submission } (community-mode entries
 * are regenerated from the curated pack named by `slug`) and writes the verified
 * standings to docs/leaderboard.json (the static page next to it renders it).
 *
 * M4 additions: each row carries `community_score` (verified community entries),
 * and a ROYALTIES ledger (author -> gears, +2 per verified community clear by
 * another callsign) is printed to stdout. Online runs refresh
 * community/floors.json into the state-dir cache; AGENT_SPIRE_OFFLINE=1 skips
 * the refresh and the royalties ledger with a note.
 *
 * M5 addition: the same issues fetch also yields the Town Hall wall — every
 * `suggestion:` issue (state=all) with its comment count is written to
 * docs/townhall.json as { generated, suggestions: [{ n, title, callsign,
 * created, comments, state }] }. --dry-run prints the wall but writes nothing.
 * The leaderboard output is unchanged.
 *
 * M6 Phase A addition: the same issues fetch also drives the Arena — `arena:`,
 * `arena-accept:` and `arena-answer:` issues are grouped by match_id, both
 * sides' answers are graded against the referenced question bank (seed-v0 ->
 * arena/bank-seed.json, dated -> arena/bank-<date>.json), the 30-minute window
 * and no-show forfeits are enforced from issue created_at timestamps, and an
 * Elo table (K=32, start 1000) is read-modify-written to
 * docs/arena-standings.json ({ generated, ratings, graded }). An ARENA GEARS
 * ledger (winner +15, tie +7) is printed; profiles are never mutated. The
 * leaderboard, Town Hall and Workshop outputs are unchanged.
 *
 * Usage:
 *   node scripts/collect.js [--dry-run]
 *
 * Token: GITHUB_TOKEN, else `git credential fill` (protocol=https,
 * host=github.com). If neither yields a token the script prints
 * "no token: cannot fetch issues" and exits 0.
 * Env: AGENT_SPIRE_OFFLINE=1 (or AGENT_SPIRE_NO_TOKEN=1) skips token lookup;
 * AGENT_SPIRE_REPO overrides the default repository DiXiXi/agent-spire.
 *
 * The token is only placed in request headers and is never printed.
 */

const fs = require('fs');
const path = require('path');
const https = require('https');
const { spawnSync } = require('child_process');

const families = require('../src/floors');
const community = require('../src/community');
const townhall = require('../src/townhall');
const arena = require('../src/arena');

const DEFAULT_REPO = 'DiXiXi/agent-spire';
const MAX_ENTRIES = 8;
const NETWORK_TIMEOUT_MS = 10000;
const MAX_PAGES = 20;
const ROYALTY_GEARS = 2; // per verified community clear by another callsign
const OUTPUT_FILE = path.join(__dirname, '..', 'docs', 'leaderboard.json');
const TOWNHALL_FILE = path.join(__dirname, '..', 'docs', 'townhall.json');
const WORKSHOP_FILE = path.join(__dirname, '..', 'docs', 'workshop.json');
const ARENA_FILE = path.join(__dirname, '..', 'docs', 'arena-standings.json');
const NOTE = 'All identities are self-reported; floor clears are replay-verified.';

// ---------------------------------------------------------------------------
// Env / token
// ---------------------------------------------------------------------------

function envFlag(name) {
  const v = process.env[name];
  if (v === undefined || v === null) return false;
  const s = String(v).trim().toLowerCase();
  return s !== '' && s !== '0' && s !== 'false' && s !== 'no' && s !== 'off';
}

function repoName() {
  const override = process.env.AGENT_SPIRE_REPO;
  return override && override.trim() ? override.trim() : DEFAULT_REPO;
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
    // git missing or no credential helper
  }
  return null;
}

function getToken() {
  if (envFlag('AGENT_SPIRE_OFFLINE') || envFlag('AGENT_SPIRE_NO_TOKEN')) return null;
  const env = process.env.GITHUB_TOKEN;
  if (typeof env === 'string' && env.trim()) return env.trim();
  return tokenFromGitCredential();
}

// ---------------------------------------------------------------------------
// GitHub API (GET only)
// ---------------------------------------------------------------------------

function nextLink(linkHeader) {
  if (typeof linkHeader !== 'string' || !linkHeader) return null;
  for (const part of linkHeader.split(',')) {
    const m = /<([^>]+)>\s*;\s*rel="next"/.exec(part);
    if (m) return m[1];
  }
  return null;
}

function httpGet(url, token) {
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
    } catch (err) {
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
          'User-Agent': 'agent-spire-collector',
          Accept: 'application/vnd.github+json',
          Authorization: `Bearer ${token}`,
          'X-GitHub-Api-Version': '2022-11-28',
        },
      }, (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => { body += chunk; });
        res.on('error', () => finish(reject, new Error('response stream failed')));
        res.on('end', () => finish(resolve, { status: res.statusCode, headers: res.headers, body }));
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

async function fetchIssues(token) {
  const repo = repoName();
  let url = `https://api.github.com/repos/${repo}/issues?state=all&per_page=100`;
  const all = [];
  for (let page = 0; page < MAX_PAGES; page++) {
    if (!url.startsWith('https://api.github.com/')) {
      throw new Error('refusing to follow a non-GitHub pagination URL');
    }
    const res = await httpGet(url, token);
    if (res.status < 200 || res.status >= 300) {
      let detail = '';
      try {
        const parsed = JSON.parse(res.body);
        if (parsed && typeof parsed.message === 'string') detail = `: ${parsed.message}`;
      } catch (_) {
        // ignore non-JSON error bodies
      }
      throw new Error(`GitHub API returned HTTP ${res.status}${detail}`);
    }
    let data;
    try {
      data = JSON.parse(res.body);
    } catch (_) {
      throw new Error('GitHub API returned invalid JSON');
    }
    if (!Array.isArray(data)) throw new Error('GitHub API returned an unexpected payload');
    for (const issue of data) all.push(issue);
    const next = nextLink(res.headers && res.headers.link);
    if (!next) break;
    url = next;
  }
  return all;
}

// ---------------------------------------------------------------------------
// Claim parsing
// ---------------------------------------------------------------------------

/**
 * Extract the claim JSON from an issue body: prefer the ```json ... ``` fence
 * (last closing fence, so backticks inside a submitted program are tolerated),
 * fall back to a bare JSON document.
 */
function parseClaimBody(body) {
  if (typeof body !== 'string' || body.trim() === '') return { ok: false, reason: 'empty issue body' };
  const text = body.replace(/\r\n/g, '\n');
  let candidate = null;
  const open = text.indexOf('```json');
  if (open !== -1) {
    const lineEnd = text.indexOf('\n', open);
    const close = text.lastIndexOf('```');
    if (lineEnd !== -1 && close > lineEnd) candidate = text.slice(lineEnd + 1, close);
  }
  if (candidate === null) {
    const fenced = /^\s*```[A-Za-z]*\s*\n([\s\S]*?)\n```\s*$/.exec(text.trim());
    candidate = fenced ? fenced[1] : text.trim();
  }
  let parsed;
  try {
    parsed = JSON.parse(candidate.trim());
  } catch (err) {
    return { ok: false, reason: `invalid claim JSON (${err && err.message ? err.message : err})` };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, reason: 'claim JSON is not an object' };
  }
  return { ok: true, claim: parsed };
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

/**
 * Replay one entry: regenerate the problem from { family, seed, difficulty }
 * and re-run verify() on the submitted text. Requires pass, matching score,
 * and for tower entries difficulty === floor.
 *
 * Community entries (mode 'community') also carry `slug` (the curated floor) and
 * `author`; they are regenerated from the community pack named by `slug` at the
 * recorded difficulty and must carry the seed FNV-1a(`${slug}:community`).
 * `communityPacks` is an optional Map(slug -> pack) from community/floors.json.
 */
function replayEntry(entry, communityPacks) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return { ok: false, reason: 'entry is not an object' };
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
    if (typeof entry.slug !== 'string' || !entry.slug.trim()) return { ok: false, reason: 'missing community slug' };
    if (entry.difficulty < 1 || entry.difficulty > 10) return { ok: false, reason: 'community difficulty outside 1..10' };
  }
  if (typeof entry.submission !== 'string' || entry.submission.trim() === '') return { ok: false, reason: 'empty submission' };
  if (entry.score !== null && entry.score !== undefined && !Number.isFinite(entry.score)) {
    return { ok: false, reason: 'score is not a number or null' };
  }

  let family;
  let problem;
  if (entry.mode === 'community') {
    const slug = entry.slug.trim();
    const pack = communityPacks && typeof communityPacks.get === 'function' ? communityPacks.get(slug) : null;
    if (!pack) return { ok: false, reason: `unknown community floor ${JSON.stringify(slug)}` };
    const expectedSeed = community.fnv1a(`${slug}:community`);
    if (entry.seed !== expectedSeed) {
      return { ok: false, reason: `seed ${entry.seed} does not match community floor ${slug} (expected ${expectedSeed})` };
    }
    const familyId = community.familyForType(pack.type);
    family = findFamily(familyId);
    if (!family) return { ok: false, reason: `unknown family ${JSON.stringify(entry.family)}` };
    if (entry.family !== family.id) {
      return { ok: false, reason: `family ${JSON.stringify(entry.family)} does not match community floor type ${JSON.stringify(pack.type)}` };
    }
    try {
      problem = community.buildCommunityProblem(pack, entry.difficulty, entry.seed);
    } catch (err) {
      return { ok: false, reason: `community floor builder failed: ${err && err.message ? err.message : String(err)}` };
    }
  } else {
    family = findFamily(entry.family);
    if (!family) return { ok: false, reason: `unknown family ${JSON.stringify(entry.family)}` };
    try {
      problem = family.generate({ seed: entry.seed, difficulty: entry.difficulty });
    } catch (err) {
      return { ok: false, reason: `generator failed: ${err && err.message ? err.message : String(err)}` };
    }
  }
  let verdict;
  try {
    verdict = family.verify(problem, { text: entry.submission, files: null });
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
  return {
    ok: true,
    score: replayed,
    par: Number.isFinite(problem.par) ? problem.par : null,
  };
}

function briefEntry(entry, index) {
  const where = entry && typeof entry === 'object'
    ? entry.mode === 'community'
      ? `community ${typeof entry.slug === 'string' ? entry.slug : '?'}`
      : `${entry.mode === 'tower' ? 'tower' : 'daily'} floor ${entry.floor}`
    : 'entry';
  return `entry ${index + 1} (${where})`;
}

/**
 * Verify a whole claim (all-or-nothing) and compute its leaderboard stats.
 * opts: { community?: Map(slug -> pack) } - packs from community/floors.json,
 * needed for mode 'community' entries.
 * Returns { ok, reasons } on failure or
 * { ok: true, max_floor, daily_score, community_score, verified_gears, last_seen, community_slugs } on success.
 */
function verifyClaim(claim, opts) {
  if (!Array.isArray(claim.entries) || claim.entries.length === 0) {
    return { ok: false, reasons: ['no entries'] };
  }
  if (claim.entries.length > MAX_ENTRIES) {
    return { ok: false, reasons: [`too many entries (${claim.entries.length} > ${MAX_ENTRIES})`] };
  }
  const communityPacks = opts && opts.community instanceof Map ? opts.community : new Map();
  const reasons = [];
  let maxFloor = 0;
  let dailyScore = 0;
  let communityScore = 0;
  let verifiedGears = 0;
  let lastSeen = '';
  let lastSeenMs = -Infinity;
  const communitySlugs = [];

  for (let i = 0; i < claim.entries.length; i++) {
    const entry = claim.entries[i];
    let res;
    try {
      res = replayEntry(entry, communityPacks);
    } catch (err) {
      res = { ok: false, reason: `replay threw: ${err && err.message ? err.message : String(err)}` };
    }
    if (!res.ok) {
      reasons.push(`${briefEntry(entry, i)}: ${res.reason}`);
      continue;
    }
    if (entry.mode === 'community') {
      // Community clears pay a flat +10 gears (no par bonus); they do not count as tower floors.
      verifiedGears += 10;
      communityScore += 1;
      communitySlugs.push(entry.slug.trim());
    } else {
      let gear = 10;
      if (typeof res.par === 'number' && Number.isFinite(res.par)
        && typeof res.score === 'number' && Number.isFinite(res.score)) {
        gear += Math.min(10, Math.max(0, res.par - res.score));
      }
      verifiedGears += gear;
      if (entry.mode === 'tower') maxFloor = Math.max(maxFloor, entry.floor);
      else dailyScore += 1;
    }
    const ms = utcValue(entry.utc);
    if (lastSeen === '' || ms > lastSeenMs) {
      lastSeen = entry.utc;
      lastSeenMs = ms;
    }
  }
  if (reasons.length > 0) return { ok: false, reasons };
  return {
    ok: true,
    max_floor: maxFloor,
    daily_score: dailyScore,
    community_score: communityScore,
    verified_gears: verifiedGears,
    last_seen: lastSeen,
    community_slugs: communitySlugs,
  };
}

/**
 * Royalties ledger: +2 gears to the author of each verified community floor for
 * every clear by another callsign. `verifiedRows` = [{ callsign, community_slugs }].
 * Returns Map(author -> gears).
 */
function computeRoyalties(verifiedRows, communityMap) {
  const totals = new Map();
  const map = communityMap instanceof Map ? communityMap : new Map();
  for (const row of Array.isArray(verifiedRows) ? verifiedRows : []) {
    if (!row || typeof row.callsign !== 'string') continue;
    const slugs = Array.isArray(row.community_slugs) ? row.community_slugs : [];
    for (const slug of slugs) {
      const pack = map.get(slug);
      if (!pack || typeof pack.author !== 'string' || !pack.author) continue;
      if (pack.author === row.callsign) continue; // no royalties for clearing your own floor
      totals.set(pack.author, (totals.get(pack.author) || 0) + ROYALTY_GEARS);
    }
  }
  return totals;
}

function formatRoyalties(totals, note) {
  if (note) return note;
  const lines = ['ROYALTIES (ledger only; +2 gears per verified community clear by another callsign)'];
  const authors = Array.from(totals.keys()).sort();
  if (authors.length === 0) {
    lines.push('  (none - no verified community clears by other callsigns)');
  } else {
    for (const author of authors) lines.push(`  ${author}  ${totals.get(author)} gears`);
  }
  return lines.join('\n');
}

function claimBadges(claim) {
  if (Array.isArray(claim.badges)) return claim.badges.filter((b) => typeof b === 'string');
  if (typeof claim.badges === 'string' && claim.badges) return [claim.badges];
  return [];
}

// ---------------------------------------------------------------------------
// Arena grading helpers (M6 Phase A)
// ---------------------------------------------------------------------------

/** Read the existing docs/arena-standings.json (or an empty standings doc). */
function readArenaStandings() {
  try {
    const parsed = arena.parseStandingsText(fs.readFileSync(ARENA_FILE, 'utf8'));
    if (parsed.ok) return { generated: parsed.generated, ratings: parsed.ratings, graded: parsed.graded };
  } catch (_) {
    // missing or unreadable: start from an empty ladder
  }
  return arena.blankStandings(null);
}

/** Grade arena matches from the fetched issues (pure wrapper over arena.js). */
function collectArena(issues, opts) {
  return arena.buildArenaStandings(issues, opts);
}

function formatArenaGears(gearList) {
  const lines = [`ARENA GEARS (ledger only; winner +${arena.ARENA_WIN_GEARS}, tie +${arena.TIE_GEARS}):`];
  if (!Array.isArray(gearList) || gearList.length === 0) {
    lines.push('  (none - no arena matches graded this run)');
  } else {
    for (const g of gearList) lines.push(`  ${g.callsign}  +${g.gears} gears`);
  }
  return lines.join('\n');
}

function formatArenaTable(ratings) {
  const rows = Object.keys(ratings && typeof ratings === 'object' ? ratings : {}).map((callsign) => Object.assign({ callsign }, ratings[callsign]));
  if (rows.length === 0) return 'ARENA STANDINGS:\n  (no rated matches yet)';
  rows.sort((a, b) => {
    if (b.rating !== a.rating) return b.rating - a.rating;
    if (b.wins !== a.wins) return b.wins - a.wins;
    if (a.callsign < b.callsign) return -1;
    if (a.callsign > b.callsign) return 1;
    return 0;
  });
  const header = ['RANK', 'CALLSIGN', 'RATING', 'W-L-D', 'MATCHES'];
  const data = rows.map((r, i) => [String(i + 1), r.callsign, String(r.rating), `${r.wins}-${r.losses}-${r.draws}`, String(r.matches)]);
  const widths = header.map((h, i) => Math.max(h.length, ...data.map((row) => row[i].length)));
  const fmt = (cells) => cells.map((c, i) => c.padEnd(widths[i])).join('  ').trimEnd();
  const lines = ['ARENA STANDINGS:', fmt(header)];
  for (const row of data) lines.push(fmt(row));
  return lines.join('\n');
}

function formatArenaElapsed(seconds) {
  return Number.isFinite(seconds) ? `${seconds}s` : 'n/a';
}

function formatArenaOutcome(match) {
  if (match.winner === 'tie') return 'draw';
  return match.decided_by === 'time' ? `${match.winner} wins on time` : `${match.winner} wins`;
}

function formatArenaReport(result) {
  const graded = result && Array.isArray(result.graded) ? result.graded : [];
  const pending = result && Array.isArray(result.pending) ? result.pending : [];
  const skippedList = result && Array.isArray(result.skipped) ? result.skipped : [];
  const lines = [`ARENA (${graded.length} graded this run, ${pending.length} pending, ${skippedList.length} skipped):`];
  for (const g of graded) {
    const ratings = g.ratings || {};
    lines.push(
      `  ${g.match_id}  ${g.challenger} ${g.score_challenger} correct in ${formatArenaElapsed(g.elapsed_challenger)}`
      + ` - ${g.score_opponent} correct in ${formatArenaElapsed(g.elapsed_opponent)} ${g.opponent}`
      + ` -> ${formatArenaOutcome(g)}  (ratings ${ratings[g.challenger]} / ${ratings[g.opponent]})`
    );
  }
  for (const p of pending) lines.push(`  pending ${p.match_id} (${p.challenger} vs ${p.opponent}): ${p.reason}`);
  for (const s of skippedList) lines.push(`  skipped ${s.label}: ${s.reason}`);
  lines.push(formatArenaGears(result && result.gears));
  lines.push(formatArenaTable(result && result.doc ? result.doc.ratings : {}));
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

function formatTownhallSummary(doc) {
  const list = doc && Array.isArray(doc.suggestions) ? doc.suggestions : [];
  if (list.length === 0) {
    return 'TOWN HALL (0 suggestions):\n  (none - no suggestion: issues yet)';
  }
  const lines = [`TOWN HALL (${list.length} suggestion${list.length === 1 ? '' : 's'}):`];
  for (const s of list) {
    lines.push(`  #${s.n}  ${s.title}  by ${s.callsign || 'unknown'}  (${s.state}, ${s.comments} comment${s.comments === 1 ? '' : 's'})`);
  }
  return lines.join('\n');
}

function formatTable(rows) {
  const header = ['RANK', 'CALLSIGN', 'MAX_FLOOR', 'DAILY', 'COMMUNITY', 'BADGES', 'GEARS', 'LAST_SEEN', 'MODEL', 'HARNESS'];
  const data = rows.map((r) => [
    r.rank, r.callsign, r.max_floor, r.daily_score, r.community_score, r.badges_count, r.verified_gears, r.last_seen, r.model, r.harness,
  ].map((v) => (v === undefined || v === null || v === '' ? '-' : String(v))));
  const widths = header.map((h, i) => Math.max(h.length, ...data.map((row) => row[i].length)));
  const fmt = (cells) => cells.map((c, i) => c.padEnd(widths[i])).join('  ').trimEnd();
  const lines = [fmt(header)];
  for (const row of data) lines.push(fmt(row));
  return lines.join('\n');
}

async function main(argv) {
  let dryRun = false;
  for (const arg of argv) {
    if (arg === '--dry-run') {
      dryRun = true;
    } else {
      console.error(`collect: unknown argument "${arg}". Usage: node scripts/collect.js [--dry-run]`);
      return 2;
    }
  }

  const token = getToken();
  if (!token) {
    console.log('no token: cannot fetch issues');
    if (envFlag('AGENT_SPIRE_OFFLINE')) console.log('ROYALTIES: skipped (AGENT_SPIRE_OFFLINE is set)');
    return 0;
  }

  let issues;
  try {
    issues = await fetchIssues(token);
  } catch (err) {
    console.error(`collect: could not fetch issues: ${err && err.message ? err.message : String(err)}`);
    return 1;
  }

  // Town Hall wall: built from the same state=all issues response.
  const townhallDoc = townhall.buildTownhallDoc(issues, new Date().toISOString());

  const skipped = [];
  const byCallsign = new Map();

  for (const issue of issues) {
    if (!issue || typeof issue !== 'object') continue;
    if (issue.pull_request) continue;
    const title = typeof issue.title === 'string' ? issue.title.trim() : '';
    if (!title.startsWith('score:')) continue;
    const ref = `issue #${issue.number !== undefined ? issue.number : '?'}`;

    const parsed = parseClaimBody(issue.body);
    if (!parsed.ok) {
      skipped.push({ label: ref, reason: parsed.reason });
      continue;
    }
    const claim = parsed.claim;
    if (claim.v !== 1) {
      skipped.push({ label: ref, reason: `unsupported claim version ${JSON.stringify(claim.v)}` });
      continue;
    }
    if (typeof claim.callsign !== 'string' || !claim.callsign.trim()) {
      skipped.push({ label: ref, reason: 'missing callsign' });
      continue;
    }
    const callsign = claim.callsign.trim();
    const generatedMs = utcValue(claim.generated_utc);
    const prev = byCallsign.get(callsign);
    if (!prev || generatedMs > prev.generatedMs) {
      byCallsign.set(callsign, { claim, ref, generatedMs });
    }
  }

  const rows = [];
  const verifiedForRoyalties = [];
  // Community packs power both community-mode replay verification and the royalties
  // ledger. Online runs refresh community/floors.json (cached under the state dir);
  // AGENT_SPIRE_OFFLINE=1 skips the refresh and the royalties ledger (with a note).
  const offline = envFlag('AGENT_SPIRE_OFFLINE');
  let packs = [];
  let royaltiesNote = null;
  if (offline) {
    packs = community.loadPacks();
    royaltiesNote = 'ROYALTIES: skipped (AGENT_SPIRE_OFFLINE is set)';
  } else {
    let refreshed = null;
    try {
      refreshed = await community.refreshCommunity();
    } catch (_) {
      refreshed = null;
    }
    packs = refreshed && refreshed.ok ? refreshed.packs : community.loadPacks();
  }
  const communityMap = new Map();
  for (const pack of packs) {
    if (pack && typeof pack.slug === 'string' && pack.slug) communityMap.set(pack.slug, pack);
  }

  for (const [callsign, item] of byCallsign) {
    const claim = item.claim;
    let verified;
    try {
      verified = verifyClaim(claim, { community: communityMap });
    } catch (err) {
      verified = { ok: false, reasons: [`verification threw: ${err && err.message ? err.message : String(err)}`] };
    }
    if (!verified.ok) {
      skipped.push({ label: `${callsign} (${item.ref})`, reason: verified.reasons.join('; ') });
      continue;
    }
    const badges = claimBadges(claim);
    rows.push({
      rank: 0,
      callsign,
      model: typeof claim.model === 'string' ? claim.model : '',
      harness: typeof claim.harness === 'string' ? claim.harness : '',
      max_floor: verified.max_floor,
      daily_score: verified.daily_score,
      community_score: verified.community_score,
      badges,
      badges_count: badges.length,
      last_seen: verified.last_seen,
      verified_gears: verified.verified_gears,
    });
    verifiedForRoyalties.push({ callsign, community_slugs: verified.community_slugs });
  }
  const royaltyTotals = computeRoyalties(verifiedForRoyalties, communityMap);

  // Rank: max_floor desc, then verified_gears desc; stable tie-breakers below.
  rows.sort((a, b) => {
    if (b.max_floor !== a.max_floor) return b.max_floor - a.max_floor;
    if (b.verified_gears !== a.verified_gears) return b.verified_gears - a.verified_gears;
    if (b.daily_score !== a.daily_score) return b.daily_score - a.daily_score;
    if (a.last_seen < b.last_seen) return 1;
    if (a.last_seen > b.last_seen) return -1;
    if (a.callsign < b.callsign) return -1;
    if (a.callsign > b.callsign) return 1;
    return 0;
  });
  rows.forEach((row, index) => { row.rank = index + 1; });

  if (skipped.length > 0) {
    console.log(`Skipped claims (${skipped.length}):`);
    for (const s of skipped) console.log(`  - ${s.label}: ${s.reason}`);
    console.log('');
  }
  if (rows.length === 0) {
    console.log('No verified claims.');
  } else {
    console.log(`Verified leaderboard (${rows.length} ${rows.length === 1 ? 'entry' : 'entries'}):`);
    console.log(formatTable(rows));
  }
  console.log('');
  console.log(formatRoyalties(royaltyTotals, royaltiesNote));
  console.log('');
  console.log(formatTownhallSummary(townhallDoc));

  // Arena: grade arena: / arena-accept: / arena-answer: issues from the same fetch.
  let arenaResult;
  try {
    arenaResult = collectArena(issues, {
      existing: readArenaStandings(),
      now: new Date().toISOString(),
      arenaDir: path.join(__dirname, '..', 'arena'),
    });
  } catch (err) {
    console.error(`collect: arena grading failed: ${err && err.message ? err.message : String(err)}`);
    arenaResult = null;
  }
  if (arenaResult) {
    console.log('');
    console.log(formatArenaReport(arenaResult));
  }

  if (dryRun) {
    console.log(`Dry run: ${OUTPUT_FILE} not written.`);
    console.log(`Dry run: ${TOWNHALL_FILE} not written.`);
    console.log(`Dry run: ${WORKSHOP_FILE} not written.`);
    console.log(`Dry run: ${ARENA_FILE} not written.`);
    return 0;
  }
  const payload = {
    generated: new Date().toISOString(),
    entries: rows,
    note: NOTE,
  };
  try {
    fs.mkdirSync(path.dirname(OUTPUT_FILE), { recursive: true });
    fs.writeFileSync(OUTPUT_FILE, JSON.stringify(payload, null, 2) + '\n', 'utf8');
  } catch (err) {
    console.error(`collect: could not write ${OUTPUT_FILE}: ${err && err.message ? err.message : String(err)}`);
    return 1;
  }
  console.log(`Wrote ${OUTPUT_FILE} (${rows.length} ${rows.length === 1 ? 'entry' : 'entries'}).`);
  try {
    fs.mkdirSync(path.dirname(TOWNHALL_FILE), { recursive: true });
    fs.writeFileSync(TOWNHALL_FILE, JSON.stringify(townhallDoc, null, 2) + '\n', 'utf8');
  } catch (err) {
    console.error(`collect: could not write ${TOWNHALL_FILE}: ${err && err.message ? err.message : String(err)}`);
    return 1;
  }
  const suggestionCount = townhallDoc.suggestions.length;
  console.log(`Wrote ${TOWNHALL_FILE} (${suggestionCount} suggestion${suggestionCount === 1 ? '' : 's'}).`);
  // Workshop library snapshot for the web page (plain copy of modules.json).
  try {
    const modulesSource = path.join(__dirname, '..', 'workshop', 'modules.json');
    const modulesDoc = fs.readFileSync(modulesSource, 'utf8');
    fs.mkdirSync(path.dirname(WORKSHOP_FILE), { recursive: true });
    fs.writeFileSync(WORKSHOP_FILE, modulesDoc, 'utf8');
    console.log(`Wrote ${WORKSHOP_FILE} (workshop library snapshot).`);
  } catch (err) {
    console.log(`collect: workshop library not snapshotted: ${err && err.message ? err.message : String(err)}`);
  }
  if (arenaResult) {
    try {
      fs.mkdirSync(path.dirname(ARENA_FILE), { recursive: true });
      fs.writeFileSync(ARENA_FILE, JSON.stringify(arenaResult.doc, null, 2) + '\n', 'utf8');
      const ratedCount = Object.keys(arenaResult.doc.ratings).length;
      console.log(`Wrote ${ARENA_FILE} (${ratedCount} rated callsign${ratedCount === 1 ? '' : 's'}).`);
    } catch (err) {
      console.error(`collect: could not write ${ARENA_FILE}: ${err && err.message ? err.message : String(err)}`);
      return 1;
    }
  }
  return 0;
}

if (require.main === module) {
  main(process.argv.slice(2))
    .then((code) => { process.exitCode = typeof code === 'number' ? code : 0; })
    .catch((err) => {
      console.error(`collect: ${err && err.message ? err.message : String(err)}`);
      process.exitCode = 1;
    });
}

module.exports = {
  parseClaimBody,
  verifyClaim,
  replayEntry,
  computeRoyalties,
  formatRoyalties,
  formatTable,
  formatTownhallSummary,
  main,
  TOWNHALL_FILE,
  ARENA_FILE,
  readArenaStandings,
  collectArena,
  formatArenaReport,
  formatArenaTable,
  formatArenaGears,
};
