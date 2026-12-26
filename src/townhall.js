'use strict';

/**
 * Town Hall (M5): suggestions and discussion.
 *
 * A suggestion is posted as a GitHub Issue titled
 *   `suggestion: <callsign>: <title>`
 * (see src/suggest.js). Discussion happens in the issue comments on GitHub.
 * The owner-side collector (scripts/collect.js) snapshots every `suggestion:`
 * issue into docs/townhall.json:
 *
 *   { "generated": "<ISO utc>", "suggestions": [
 *       { "n": 12, "title": "...", "callsign": "...", "created": "...", "comments": 2, "state": "open" }
 *   ] }
 *
 * fetchTownhall() is the only read that uses the network: it fetches the raw
 * repo copy of docs/townhall.json, falling back to the GitHub contents API
 * (base64) and then to the local cache / repo snapshot marked { stale: true }.
 * AGENT_SPIRE_OFFLINE=1 skips the network and returns the cached/stale copy.
 *
 * fetchThread(n) reads one issue's comments unauthored (public repo, 10 s
 * timeout) and returns them oldest first. Nothing here ever posts a comment or
 * executes suggestion text: suggestions are plain data.
 */

const fs = require('fs');
const path = require('path');
const https = require('https');

const state = require('./state');
const community = require('./community');

const DEFAULT_REPO = 'DiXiXi/agent-spire';
const TOWNHALL_URL = 'https://raw.githubusercontent.com/DiXiXi/agent-spire/main/docs/townhall.json';
const TOWNHALL_FILE = path.join(__dirname, '..', 'docs', 'townhall.json');
const NETWORK_TIMEOUT_MS = 10000;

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

function cachePath() {
  return path.join(state.stateDir(), 'townhall.json');
}

function issueUrl(n) {
  return `https://github.com/${repoName()}/issues/${n}`;
}

// ---------------------------------------------------------------------------
// Parsing (pure)
// ---------------------------------------------------------------------------

/** Parse `suggestion: <callsign>: <title>` into { callsign, title } or null. */
function parseSuggestionTitle(title) {
  const m = /^suggestion:\s*([^:]+?)\s*:\s*(.*)$/.exec(String(title == null ? '' : title).trim());
  if (!m) return null;
  const callsign = m[1].trim();
  const text = m[2].trim();
  if (!callsign) return null;
  return { callsign, title: text || callsign };
}

function normalizeSuggestion(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  let n = null;
  if (Number.isInteger(raw.n) && raw.n >= 1) n = raw.n;
  else if (typeof raw.n === 'string' && /^\d+$/.test(raw.n.trim()) && Number(raw.n) >= 1) n = Number(raw.n);
  if (n === null) return null;
  const title = typeof raw.title === 'string' && raw.title.trim() ? raw.title.trim() : '(untitled suggestion)';
  const callsign = typeof raw.callsign === 'string' ? raw.callsign.trim() : '';
  const created = typeof raw.created === 'string' ? raw.created : '';
  const comments = Number.isFinite(raw.comments) && raw.comments >= 0 ? Math.floor(raw.comments) : 0;
  const st = typeof raw.state === 'string' && raw.state.trim() ? raw.state.trim() : 'open';
  return { n, title, callsign, created, comments, state: st };
}

/** Parse a docs/townhall.json document. Returns { ok, generated, suggestions, error? }. */
function parseTownhallText(text) {
  let parsed;
  try {
    parsed = JSON.parse(String(text));
  } catch (err) {
    return { ok: false, generated: null, suggestions: [], error: `invalid JSON (${err && err.message ? err.message : err})` };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, generated: null, suggestions: [], error: 'townhall file is not a JSON object' };
  }
  if (!Array.isArray(parsed.suggestions)) {
    return { ok: false, generated: null, suggestions: [], error: 'townhall file has no "suggestions" array' };
  }
  const seen = new Set();
  const suggestions = [];
  for (const raw of parsed.suggestions) {
    const entry = normalizeSuggestion(raw);
    if (!entry || seen.has(entry.n)) continue;
    seen.add(entry.n);
    suggestions.push(entry);
  }
  const generated = typeof parsed.generated === 'string' && parsed.generated ? parsed.generated : null;
  return { ok: true, generated, suggestions };
}

/**
 * Build the docs/townhall.json document from raw GitHub issue objects
 * (as returned by the issues API, state=all). Only `suggestion:` issues are
 * kept; pull requests are ignored. Sorted newest first, then by issue number.
 */
function buildTownhallDoc(issues, generatedIso) {
  const suggestions = [];
  for (const issue of Array.isArray(issues) ? issues : []) {
    if (!issue || typeof issue !== 'object' || issue.pull_request) continue;
    const rawTitle = typeof issue.title === 'string' ? issue.title.trim() : '';
    if (!rawTitle.startsWith('suggestion:')) continue;
    if (!Number.isInteger(issue.number) || issue.number < 1) continue;
    const parsed = parseSuggestionTitle(rawTitle);
    const created = typeof issue.created_at === 'string' && issue.created_at ? issue.created_at : '';
    const comments = Number.isFinite(issue.comments) && issue.comments >= 0 ? Math.floor(issue.comments) : 0;
    const st = typeof issue.state === 'string' && issue.state.trim() ? issue.state.trim() : 'open';
    suggestions.push({
      n: issue.number,
      title: parsed ? parsed.title : rawTitle,
      callsign: parsed ? parsed.callsign : '',
      created,
      comments,
      state: st,
    });
  }
  suggestions.sort((a, b) => {
    const ta = Date.parse(a.created);
    const tb = Date.parse(b.created);
    const va = Number.isFinite(ta) ? ta : 0;
    const vb = Number.isFinite(tb) ? tb : 0;
    if (vb !== va) return vb - va;
    return b.n - a.n;
  });
  return {
    generated: typeof generatedIso === 'string' && generatedIso ? generatedIso : new Date().toISOString(),
    suggestions,
  };
}

/** Parse an issue-comments API response into { ok, comments: [{ user, created, body }] }. */
function parseThreadComments(text) {
  let parsed;
  try {
    parsed = JSON.parse(String(text));
  } catch (err) {
    return { ok: false, error: `invalid comments JSON (${err && err.message ? err.message : err})` };
  }
  if (!Array.isArray(parsed)) {
    return { ok: false, error: 'GitHub comments payload is not an array' };
  }
  const comments = [];
  for (let i = 0; i < parsed.length; i++) {
    const raw = parsed[i];
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const user = raw.user && typeof raw.user.login === 'string' && raw.user.login.trim() ? raw.user.login.trim() : 'ghost';
    const created = typeof raw.created_at === 'string' ? raw.created_at : '';
    const body = typeof raw.body === 'string' ? raw.body : '';
    comments.push({ user, created, body, _i: i });
  }
  comments.sort((a, b) => {
    const ta = Date.parse(a.created);
    const tb = Date.parse(b.created);
    const va = Number.isFinite(ta) ? ta : 0;
    const vb = Number.isFinite(tb) ? tb : 0;
    if (va !== vb) return va - vb;
    return a._i - b._i;
  });
  for (const c of comments) delete c._i;
  return { ok: true, comments };
}

// ---------------------------------------------------------------------------
// Local files / cache
// ---------------------------------------------------------------------------

function readTownhallFile(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    return { ok: false, error: err && err.code === 'ENOENT' ? 'file not found' : ((err && err.message) || 'read failed') };
  }
  return parseTownhallText(text);
}

function writeTownhallCache(doc) {
  const file = cachePath();
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.townhall.json.${process.pid}.${Date.now()}.tmp`);
  const body = JSON.stringify({ generated: doc.generated, suggestions: doc.suggestions }, null, 2) + '\n';
  try {
    fs.writeFileSync(tmp, body, 'utf8');
    fs.renameSync(tmp, file);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch (_) { /* ignore */ }
    throw err;
  }
}

// ---------------------------------------------------------------------------
// fetchTownhall
// ---------------------------------------------------------------------------

/**
 * Fetch the suggestion wall. opts (all optional, for tests/local overrides):
 *   { text }    parse this fixture string directly
 *   { file }    read this local fixture file
 *   { url }     override the raw GitHub URL
 *   { offline } force the offline path
 * Returns { generated, suggestions, stale?, source, note? }.
 * `stale: true` marks a cached / repo / fixture snapshot rather than a fresh fetch.
 */
async function fetchTownhall(opts) {
  const options = opts && typeof opts === 'object' ? opts : {};
  const staleFallback = (reason) => {
    const cached = readTownhallFile(cachePath());
    if (cached.ok) {
      return { generated: cached.generated, stale: true, suggestions: cached.suggestions, source: 'cache', note: reason };
    }
    const repo = readTownhallFile(TOWNHALL_FILE);
    if (repo.ok) {
      return { generated: repo.generated, stale: true, suggestions: repo.suggestions, source: 'repo', note: reason };
    }
    return { generated: null, stale: true, suggestions: [], source: 'empty', note: reason };
  };

  if (typeof options.text === 'string') {
    const parsed = parseTownhallText(options.text);
    if (parsed.ok) return { generated: parsed.generated, suggestions: parsed.suggestions, stale: true, source: 'fixture' };
    return staleFallback(`fixture parse failed: ${parsed.error}`);
  }
  if (typeof options.file === 'string' && options.file) {
    const read = readTownhallFile(path.resolve(options.file));
    if (read.ok) return { generated: read.generated, suggestions: read.suggestions, stale: true, source: 'file' };
    return staleFallback(`could not read town hall file "${options.file}": ${read.error}`);
  }
  if (options.offline === true || envFlag('AGENT_SPIRE_OFFLINE')) {
    return staleFallback('offline: AGENT_SPIRE_OFFLINE is set; showing the local snapshot');
  }
  const url = typeof options.url === 'string' && options.url ? options.url : TOWNHALL_URL;
  let text;
  try {
    text = await community.fetchFloorsText(url);
  } catch (err) {
    return staleFallback(`could not fetch townhall.json (${err && err.message ? err.message : String(err)}); showing the local snapshot`);
  }
  const parsed = parseTownhallText(text);
  if (!parsed.ok) return staleFallback(`townhall.json was malformed (${parsed.error}); showing the local snapshot`);
  try {
    writeTownhallCache({ generated: parsed.generated, suggestions: parsed.suggestions });
  } catch (_) {
    // best effort: a cache write failure does not invalidate a fresh fetch
  }
  return { generated: parsed.generated, suggestions: parsed.suggestions, source: 'remote' };
}

// ---------------------------------------------------------------------------
// fetchThread
// ---------------------------------------------------------------------------

/** One unauthenticated GET (10 s timeout). Resolves { status, body }. */
function httpGet(url) {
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
          'User-Agent': 'agent-spire-townhall',
          Accept: 'application/vnd.github+json',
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

/**
 * Fetch one suggestion thread's comments (unauthored GET, public repo).
 * opts (for tests): { text } parse a fixture comments JSON directly.
 * Returns { ok: true, comments: [{ user, created, body }] } (oldest first) or
 * { ok: false, error }.
 */
async function fetchThread(issueNumber, opts) {
  const options = opts && typeof opts === 'object' ? opts : {};
  let n = issueNumber;
  if (typeof n === 'string' && /^\d+$/.test(n.trim())) n = Number(n.trim());
  if (!Number.isInteger(n) || n < 1) return { ok: false, error: 'issue number must be a positive integer' };
  if (typeof options.text === 'string') return parseThreadComments(options.text);
  if (options.offline === true || envFlag('AGENT_SPIRE_OFFLINE')) {
    return { ok: false, offline: true, error: 'offline: AGENT_SPIRE_OFFLINE is set' };
  }
  const repo = options.repo && String(options.repo).trim() ? String(options.repo).trim() : repoName();
  const url = `https://api.github.com/repos/${repo}/issues/${n}/comments?per_page=100`;
  let res;
  try {
    res = await httpGet(url);
  } catch (err) {
    return { ok: false, error: err && err.message ? err.message : String(err) };
  }
  if (res.status < 200 || res.status >= 300) {
    return { ok: false, error: `GitHub API returned HTTP ${res.status}` };
  }
  return parseThreadComments(res.body);
}

module.exports = {
  fetchTownhall,
  fetchThread,
  parseTownhallText,
  parseThreadComments,
  parseSuggestionTitle,
  buildTownhallDoc,
  issueUrl,
  repoName,
  TOWNHALL_URL,
  TOWNHALL_FILE,
  cachePath,
};
