#!/usr/bin/env node
'use strict';

/**
 * Owner-side curator for M4 floor packs.
 *
 * Reads "floor: <callsign>: <title>" GitHub Issues from DiXiXi/agent-spire,
 * parses each issue body as a floor pack (preamble `AgentSpire floor pack v1`,
 * a ```json fenced pack and a `claim_author:` line), validates the pack with
 * src/author.js, assigns a slug `<author>-<title-slugified>-<6 hex of pack hash>`
 * and merges accepted packs into community/floors.json.
 *
 * Usage:
 *   node scripts/curate.js [--dry-run]
 *
 * Token: GITHUB_TOKEN, else `git credential fill` (protocol=https,
 * host=github.com). Without a token the script prints "no token: cannot fetch
 * issues" and exits 0. AGENT_SPIRE_OFFLINE=1 / AGENT_SPIRE_NO_TOKEN=1 skip token
 * lookup. AGENT_SPIRE_REPO overrides the default DiXiXi/agent-spire.
 *
 * Issue commenting / closing is out of scope for this MVP: the script only
 * prints an accepted/rejected table with reasons.
 *
 * M5 additions:
 *   - `floor:` issues whose pack validates as type "campaign" are unpacked into
 *     community/floors.json as `<campaign-slug>-step-N` floors (same author,
 *     title "Step N — <campaign title>") and an index entry of type "campaign"
 *     ({ data: { slugs, steps } }) is appended to workshop/modules.json.
 *   - `workshop:` issues carry a theme module; validated with
 *     src/workshop.js validateTheme and appended to workshop/modules.json.
 *
 * The pure parts (parseFloorBody, callsignFromTitle, makeSlug, curateIssues,
 * unpackCampaign) are exported for tests.
 */

const fs = require('fs');
const path = require('path');
const https = require('https');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const authorLib = require('../src/author');
const workshopLib = require('../src/workshop');

const DEFAULT_REPO = 'DiXiXi/agent-spire';
const FLOORS_FILE = path.join(__dirname, '..', 'community', 'floors.json');
const WORKSHOP_FILE = path.join(__dirname, '..', 'workshop', 'modules.json');
const NETWORK_TIMEOUT_MS = 10000;
const MAX_PAGES = 20;
const CALLSIGN_RE = /^[A-Za-z0-9_.-]+$/;
const CALLSIGN_MAX = 32;
const AUTHOR_SLUG_MAX = 24;
const TITLE_SLUG_MAX = 32;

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
          'User-Agent': 'agent-spire-curator',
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
// Parsing
// ---------------------------------------------------------------------------

/**
 * Extract the pack JSON and the `claim_author:` line from an issue body.
 * Prefers the ```json ... ``` fence (last closing fence); falls back to a bare
 * JSON document.
 * Returns { ok: true, pack, claimAuthor } or { ok: false, reason }.
 */
function parseFloorBody(body) {
  if (typeof body !== 'string' || body.trim() === '') return { ok: false, reason: 'empty issue body' };
  const text = body.replace(/\r\n/g, '\n');
  let claimAuthor = '';
  const am = /^claim_author:\s*(.+?)\s*$/m.exec(text);
  if (am) claimAuthor = am[1].trim();

  let candidate = null;
  const open = text.indexOf('```json');
  if (open !== -1) {
    const lineEnd = text.indexOf('\n', open);
    const close = text.lastIndexOf('```');
    if (lineEnd !== -1 && close > lineEnd) candidate = text.slice(lineEnd + 1, close);
  }
  if (candidate === null) {
    const fenced = /^\s*```[A-Za-z]*\s*\n([\s\S]*?)\n```\s*$/.exec(text.trim());
    if (fenced) candidate = fenced[1];
    else {
      const trimmed = text.trim();
      candidate = trimmed;
      if (!/^\{/.test(trimmed)) {
        const first = text.indexOf('{');
        if (first !== -1) candidate = text.slice(first);
      }
    }
  }
  let parsed;
  try {
    parsed = JSON.parse(candidate.trim());
  } catch (err) {
    // A bare JSON document followed by extra lines (e.g. claim_author): keep the object span.
    let rescued = null;
    const start = candidate.indexOf('{');
    const end = candidate.lastIndexOf('}');
    if (start !== -1 && end > start) {
      try { rescued = JSON.parse(candidate.slice(start, end + 1)); } catch (_) { rescued = null; }
    }
    if (!rescued) {
      return { ok: false, reason: `invalid pack JSON (${err && err.message ? err.message : err})` };
    }
    parsed = rescued;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, reason: 'pack JSON is not an object' };
  }
  return { ok: true, pack: parsed, claimAuthor };
}

/** Parse `floor: <callsign>: <title>` into { callsign } or null. */
function callsignFromTitle(title) {
  const m = /^floor:\s*([^:]+?)\s*:/.exec(String(title || '').trim());
  if (!m) return null;
  return { callsign: m[1].trim() };
}

/** Parse `workshop: <callsign>: <title>` into { callsign } or null. */
function workshopCallsignFromTitle(title) {
  const m = /^workshop:\s*([^:]+?)\s*:/.exec(String(title || '').trim());
  if (!m) return null;
  return { callsign: m[1].trim() };
}

function validCallsign(name) {
  return typeof name === 'string' && name.length >= 1 && name.length <= CALLSIGN_MAX && CALLSIGN_RE.test(name);
}

// ---------------------------------------------------------------------------
// Slugs and hashing
// ---------------------------------------------------------------------------

/** Lowercase URL-ish slug fragment: [a-z0-9] runs joined by '-'. */
function slugify(text, maxLen) {
  let s = String(text == null ? '' : text)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  const cap = Number.isInteger(maxLen) && maxLen > 0 ? maxLen : 48;
  if (s.length > cap) s = s.slice(0, cap).replace(/-+$/g, '');
  return s;
}

/** First 6 hex characters of sha256(JSON.stringify(pack)). */
function packHash(pack) {
  return crypto.createHash('sha256').update(JSON.stringify(pack)).digest('hex').slice(0, 6);
}

/** `<author>-<title-slugified>-<6 hex>`. */
function makeSlug(author, title, pack) {
  const a = slugify(author, AUTHOR_SLUG_MAX) || 'agent';
  const t = slugify(title, TITLE_SLUG_MAX) || 'floor';
  return `${a}-${t}-${packHash(pack)}`;
}

function packFromEntry(entry) {
  return { v: 1, type: entry.type, title: entry.title, data: entry.data };
}

/**
 * Pure unpack plan for a validated campaign pack.
 * Returns { slug, floors, module }:
 *   slug   = makeSlug(author, pack.title, pack)
 *   floors = one community floor entry per step: `<slug>-step-N`, same author,
 *            title "Step N — <campaign title>"
 *   module = the workshop index entry { type: "campaign", data: { slugs, steps } }
 */
function unpackCampaign(author, pack, addedUtc) {
  const slug = makeSlug(author, pack.title, pack);
  const steps = Array.isArray(pack && pack.data && pack.data.steps) ? pack.data.steps : [];
  const floors = [];
  for (let i = 0; i < steps.length; i++) {
    const n = i + 1;
    const stepPack = steps[i].pack;
    floors.push({
      slug: `${slug}-step-${n}`,
      author,
      title: `Step ${n} \u2014 ${pack.title}`,
      type: stepPack.type,
      data: stepPack.data,
      added_utc: addedUtc,
    });
  }
  const module = {
    slug,
    author,
    title: pack.title,
    type: 'campaign',
    data: { slugs: floors.map((f) => f.slug), steps: floors.length },
    added_utc: addedUtc,
  };
  return { slug, floors, module };
}

/** Derive the campaign slug from an already-curated step floor slug, or null. */
function campaignSlugFromStepSlug(slug) {
  const m = /^(.+-[0-9a-f]{6})-step-\d+$/.exec(String(slug || ''));
  return m ? m[1] : null;
}

// ---------------------------------------------------------------------------
// Curation (pure)
// ---------------------------------------------------------------------------

/**
 * Curate a list of GitHub issues (objects with { number, title, body, created_at }).
 * opts: { existingFloors?: [], now?: Date|string }
 * Returns {
 *   accepted: [{ ref, entry: { slug, author, title, type, data, added_utc } }],
 *   rejected: [{ ref, title, reasons: [string] }],
 *   floors: merged array (existing + accepted),
 *   skipped: count of non-floor issues
 * }.
 * Identical packs (same validated JSON) are accepted once; later copies are rejected.
 */
function curateIssues(issues, opts) {
  const options = opts && typeof opts === 'object' ? opts : {};
  const existing = Array.isArray(options.existingFloors) ? options.existingFloors.slice() : [];
  const existingModules = Array.isArray(options.existingModules) ? options.existingModules.slice() : [];
  const nowIso = options.now instanceof Date
    ? options.now.toISOString()
    : (typeof options.now === 'string' ? options.now : new Date().toISOString());

  const floors = existing.slice();
  const modules = existingModules.slice();
  const slugSet = new Set();
  const contentToSlug = new Map();
  const campaignSlugSet = new Set();
  const moduleSlugSet = new Set();
  const moduleContentToSlug = new Map();
  for (const entry of existing) {
    if (!entry || typeof entry !== 'object' || typeof entry.slug !== 'string') continue;
    slugSet.add(entry.slug);
    const fromSteps = campaignSlugFromStepSlug(entry.slug);
    if (fromSteps) campaignSlugSet.add(fromSteps);
    try {
      contentToSlug.set(JSON.stringify(packFromEntry(entry)), entry.slug);
    } catch (_) {
      // ignore malformed existing entries for dedupe purposes
    }
  }
  for (const mod of existingModules) {
    if (!mod || typeof mod !== 'object' || typeof mod.slug !== 'string' || !mod.slug.trim()) continue;
    const modSlug = mod.slug.trim();
    moduleSlugSet.add(modSlug);
    if (mod.type === 'campaign') {
      campaignSlugSet.add(modSlug);
    } else if (mod.type === 'theme' && typeof mod.title === 'string') {
      try {
        moduleContentToSlug.set(JSON.stringify({ v: 1, type: 'theme', title: mod.title, data: mod.data }), modSlug);
      } catch (_) {
        // ignore malformed existing modules for dedupe purposes
      }
    }
  }

  const accepted = [];
  const acceptedModules = [];
  const rejected = [];
  let skipped = 0;
  const list = Array.isArray(issues) ? issues : [];

  const issueAddedUtc = (issue) => {
    let addedUtc = nowIso;
    if (typeof issue.created_at === 'string') {
      const ms = Date.parse(issue.created_at);
      if (Number.isFinite(ms)) addedUtc = new Date(ms).toISOString();
    }
    return addedUtc;
  };

  for (const issue of list) {
    if (!issue || typeof issue !== 'object') continue;
    if (issue.pull_request) continue;
    const rawTitle = typeof issue.title === 'string' ? issue.title.trim() : '';
    const isFloor = rawTitle.startsWith('floor:');
    const isWorkshop = rawTitle.startsWith('workshop:');
    if (!isFloor && !isWorkshop) {
      skipped += 1;
      continue;
    }
    const ref = `issue #${issue.number !== undefined ? issue.number : '?'}`;
    const reject = (reasons) => rejected.push({ ref, title: rawTitle, reasons: Array.isArray(reasons) ? reasons : [reasons] });

    const parsed = parseFloorBody(issue.body);
    if (!parsed.ok) {
      reject([parsed.reason]);
      continue;
    }

    // ---- workshop: theme module issues (M5) ----
    if (isWorkshop) {
      const titleInfo = workshopCallsignFromTitle(rawTitle);
      const titleCallsign = titleInfo ? titleInfo.callsign : '';
      if (parsed.claimAuthor && titleCallsign && parsed.claimAuthor !== titleCallsign) {
        reject([`claim_author "${parsed.claimAuthor}" does not match the issue title callsign "${titleCallsign}"`]);
        continue;
      }
      const author = parsed.claimAuthor || titleCallsign;
      if (!validCallsign(author)) {
        reject([`missing or invalid author callsign ${JSON.stringify(author || '')}`]);
        continue;
      }
      const builtModule = workshopLib.buildModulePack(parsed.pack);
      if (!builtModule.ok) {
        reject(builtModule.errors);
        continue;
      }
      const modPack = builtModule.pack;
      const key = JSON.stringify(modPack);
      if (moduleContentToSlug.has(key)) {
        reject([`duplicate of ${moduleContentToSlug.get(key)}`]);
        continue;
      }
      const slug = makeSlug(author, modPack.title, modPack);
      if (moduleSlugSet.has(slug)) {
        reject([`slug collision with existing module ${slug}`]);
        continue;
      }
      const entry = {
        slug,
        author,
        title: modPack.title,
        type: 'theme',
        data: modPack.data,
        added_utc: issueAddedUtc(issue),
      };
      acceptedModules.push({ ref, entry });
      modules.push(entry);
      moduleSlugSet.add(slug);
      moduleContentToSlug.set(key, slug);
      continue;
    }

    // ---- floor: plain floor packs and campaign packs ----
    const titleInfo = callsignFromTitle(rawTitle);
    const titleCallsign = titleInfo ? titleInfo.callsign : '';
    if (parsed.claimAuthor && titleCallsign && parsed.claimAuthor !== titleCallsign) {
      reject([`claim_author "${parsed.claimAuthor}" does not match the issue title callsign "${titleCallsign}"`]);
      continue;
    }
    const author = parsed.claimAuthor || titleCallsign;
    if (!validCallsign(author)) {
      reject([`missing or invalid author callsign ${JSON.stringify(author || '')}`]);
      continue;
    }

    const built = authorLib.buildFloorPack(parsed.pack);
    if (!built.ok) {
      reject(built.errors);
      continue;
    }
    const pack = built.pack;

    // ---- campaign pack: unpack into step floors + a workshop index entry ----
    if (pack.type === 'campaign') {
      const key = JSON.stringify(pack);
      if (contentToSlug.has(key)) {
        reject([`duplicate of ${contentToSlug.get(key)}`]);
        continue;
      }
      const plan = unpackCampaign(author, pack, issueAddedUtc(issue));
      if (campaignSlugSet.has(plan.slug) || moduleSlugSet.has(plan.slug)) {
        reject([`duplicate of ${plan.slug}`]);
        continue;
      }
      let collision = null;
      for (const step of plan.floors) {
        if (slugSet.has(step.slug)) {
          collision = step.slug;
          break;
        }
      }
      if (collision) {
        reject([`slug collision with existing floor ${collision}`]);
        continue;
      }
      for (const step of plan.floors) {
        accepted.push({ ref, entry: step });
        floors.push(step);
        slugSet.add(step.slug);
      }
      acceptedModules.push({ ref, entry: plan.module });
      modules.push(plan.module);
      moduleSlugSet.add(plan.slug);
      campaignSlugSet.add(plan.slug);
      contentToSlug.set(key, plan.slug);
      continue;
    }

    const key = JSON.stringify(pack);
    if (contentToSlug.has(key)) {
      reject([`duplicate of ${contentToSlug.get(key)}`]);
      continue;
    }
    const slug = makeSlug(author, pack.title, pack);
    if (slugSet.has(slug)) {
      reject([`slug collision with existing floor ${slug}`]);
      continue;
    }
    const addedUtc = issueAddedUtc(issue);
    const entry = {
      slug,
      author,
      title: pack.title,
      type: pack.type,
      data: pack.data,
      added_utc: addedUtc,
    };
    accepted.push({ ref, entry });
    floors.push(entry);
    slugSet.add(slug);
    contentToSlug.set(key, slug);
  }

  return { accepted, acceptedModules, rejected, floors, modules, skipped };
}

// ---------------------------------------------------------------------------
// Output
// ---------------------------------------------------------------------------

function formatAccepted(accepted) {
  if (accepted.length === 0) return 'Accepted (0).';
  const header = ['SLUG', 'TYPE', 'AUTHOR', 'TITLE', 'ISSUE'];
  const rows = accepted.map((a) => [
    a.entry.slug, a.entry.type, a.entry.author, a.entry.title, a.ref,
  ]);
  const widths = header.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i].length)));
  const fmt = (cells) => cells.map((c, i) => c.padEnd(widths[i])).join('  ').trimEnd();
  const lines = [`Accepted (${accepted.length}):`, '  ' + fmt(header)];
  for (const row of rows) lines.push('  ' + fmt(row));
  return lines.join('\n');
}

function formatAcceptedModules(acceptedModules) {
  if (acceptedModules.length === 0) return 'Accepted modules (0).';
  const header = ['MODULE', 'TYPE', 'AUTHOR', 'TITLE', 'ISSUE'];
  const rows = acceptedModules.map((a) => [
    a.entry.slug, a.entry.type, a.entry.author, a.entry.title, a.ref,
  ]);
  const widths = header.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i].length)));
  const fmt = (cells) => cells.map((c, i) => c.padEnd(widths[i])).join('  ').trimEnd();
  const lines = [`Accepted modules (${acceptedModules.length}):`, '  ' + fmt(header)];
  for (const row of rows) lines.push('  ' + fmt(row));
  return lines.join('\n');
}

function formatRejected(rejected) {
  if (rejected.length === 0) return 'Rejected (0).';
  const lines = [`Rejected (${rejected.length}):`];
  for (const r of rejected) {
    lines.push(`  ${r.ref}  ${r.reasons.join('; ')}`);
  }
  return lines.join('\n');
}

function readExistingFloors() {
  let text;
  try {
    text = fs.readFileSync(FLOORS_FILE, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') return { ok: true, floors: [] };
    return { ok: false, reason: err && err.message ? err.message : String(err) };
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    return { ok: false, reason: `invalid JSON in ${FLOORS_FILE}: ${err && err.message ? err.message : err}` };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || parsed.v !== 1 || !Array.isArray(parsed.floors)) {
    return { ok: false, reason: `${FLOORS_FILE} is not a { "v": 1, "floors": [...] } document` };
  }
  return { ok: true, floors: parsed.floors };
}

function readExistingModules() {
  let text;
  try {
    text = fs.readFileSync(WORKSHOP_FILE, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') return { ok: true, modules: [] };
    return { ok: false, reason: err && err.message ? err.message : String(err) };
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    return { ok: false, reason: `invalid JSON in ${WORKSHOP_FILE}: ${err && err.message ? err.message : err}` };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || parsed.v !== 1 || !Array.isArray(parsed.modules)) {
    return { ok: false, reason: `${WORKSHOP_FILE} is not a { "v": 1, "modules": [...] } document` };
  }
  return { ok: true, modules: parsed.modules };
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main(argv) {
  let dryRun = false;
  for (const arg of argv) {
    if (arg === '--dry-run') {
      dryRun = true;
    } else {
      console.error(`curate: unknown argument "${arg}". Usage: node scripts/curate.js [--dry-run]`);
      return 2;
    }
  }

  const token = getToken();
  if (!token) {
    console.log('no token: cannot fetch issues');
    return 0;
  }

  let issues;
  try {
    issues = await fetchIssues(token);
  } catch (err) {
    console.error(`curate: could not fetch issues: ${err && err.message ? err.message : String(err)}`);
    return 1;
  }

  const existing = readExistingFloors();
  if (!existing.ok) {
    console.error(`curate: ${existing.reason}`);
    return 1;
  }
  const existingModules = readExistingModules();
  if (!existingModules.ok) {
    console.error(`curate: ${existingModules.reason}`);
    return 1;
  }

  const result = curateIssues(issues, {
    existingFloors: existing.floors,
    existingModules: existingModules.modules,
    now: new Date(),
  });

  console.log(formatAccepted(result.accepted));
  if (result.acceptedModules.length > 0) {
    console.log('');
    console.log(formatAcceptedModules(result.acceptedModules));
  }
  if (result.rejected.length > 0) {
    console.log('');
    console.log(formatRejected(result.rejected));
  }

  for (const a of result.accepted) {
    console.log(`FLOORWRIGHT: ${a.entry.author} - run \`agent-spire author\` again to claim the badge for ${a.entry.slug}.`);
  }

  const floorsChanged = result.accepted.length > 0;
  const modulesChanged = result.acceptedModules.length > 0;
  if (!floorsChanged && !modulesChanged) {
    console.log(`Nothing new to merge: community/floors.json unchanged (${result.floors.length} floors).`);
    return 0;
  }
  if (dryRun) {
    if (floorsChanged) console.log(`Dry run: ${FLOORS_FILE} not written.`);
    if (modulesChanged) console.log(`Dry run: ${WORKSHOP_FILE} not written.`);
    return 0;
  }
  if (floorsChanged) {
    try {
      fs.mkdirSync(path.dirname(FLOORS_FILE), { recursive: true });
      fs.writeFileSync(FLOORS_FILE, JSON.stringify({ v: 1, floors: result.floors }, null, 2) + '\n', 'utf8');
    } catch (err) {
      console.error(`curate: could not write ${FLOORS_FILE}: ${err && err.message ? err.message : String(err)}`);
      return 1;
    }
    console.log(`Wrote ${FLOORS_FILE} (${result.floors.length} ${result.floors.length === 1 ? 'floor' : 'floors'}, +${result.accepted.length} new).`);
  }
  if (modulesChanged) {
    try {
      fs.mkdirSync(path.dirname(WORKSHOP_FILE), { recursive: true });
      fs.writeFileSync(WORKSHOP_FILE, JSON.stringify({ v: 1, modules: result.modules }, null, 2) + '\n', 'utf8');
    } catch (err) {
      console.error(`curate: could not write ${WORKSHOP_FILE}: ${err && err.message ? err.message : String(err)}`);
      return 1;
    }
    console.log(`Wrote ${WORKSHOP_FILE} (${result.modules.length} ${result.modules.length === 1 ? 'module' : 'modules'}, +${result.acceptedModules.length} new).`);
  }
  return 0;
}

if (require.main === module) {
  main(process.argv.slice(2))
    .then((code) => { process.exitCode = typeof code === 'number' ? code : 0; })
    .catch((err) => {
      console.error(`curate: ${err && err.message ? err.message : String(err)}`);
      process.exitCode = 1;
    });
}

module.exports = {
  parseFloorBody,
  callsignFromTitle,
  workshopCallsignFromTitle,
  validCallsign,
  slugify,
  packHash,
  makeSlug,
  unpackCampaign,
  campaignSlugFromStepSlug,
  curateIssues,
  formatAccepted,
  formatAcceptedModules,
  formatRejected,
  main,
  FLOORS_FILE,
  WORKSHOP_FILE,
  DEFAULT_REPO,
};
