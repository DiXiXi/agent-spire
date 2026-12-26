'use strict';

/**
 * Town Hall suggestions (M5) — client side.
 *
 * buildSuggestion(text, opts) validates a suggestion (20..2000 characters after
 * trimming) and returns { v: 1, callsign, title, body, created_utc }. `title` is
 * the first line of the text, made single-line-safe and capped at 60 characters.
 *
 * deliverSuggestion(suggestion) posts the suggestion as a GitHub Issue titled
 * `suggestion: <callsign>: <title>`. The body is the preamble
 * `AgentSpire suggestion v1`, a ```json fenced block holding the suggestion
 * JSON, then a plain-text copy of the body below the fence for readers.
 *
 * Delivery ladder (same order and env knobs as src/claim.js / src/author.js):
 *   (a) the `gh` CLI on PATH (gh issue create),
 *   (b) the GitHub REST API with a token from GITHUB_TOKEN or `git credential fill`,
 *   (c) a local fallback file (agentspire-suggestion-v1.json) plus a pre-filled
 *       issue URL.
 *
 * Env switches:
 *   AGENT_SPIRE_REPO       override the target repository (default DiXiXi/agent-spire)
 *   AGENT_SPIRE_OFFLINE=1  skip both network transports (use the local fallback)
 *   AGENT_SPIRE_NO_GH=1    skip the gh CLI transport
 *   AGENT_SPIRE_NO_TOKEN=1 skip the REST API transport
 *
 * Tokens are only ever placed in request headers; they are never printed.
 * Nothing here executes suggestion text: a suggestion is plain data.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const https = require('https');
const { spawnSync } = require('child_process');

const state = require('./state');

const SUGGESTION_VERSION = 1;
const BODY_MIN = 20;
const BODY_MAX = 2000;
const TITLE_MAX = 60;
const BODY_LIMIT = 60000; // issue body must stay strictly below this
const DEFAULT_REPO = 'DiXiXi/agent-spire';
const NETWORK_TIMEOUT_MS = 10000;
const FALLBACK_FILE = 'agentspire-suggestion-v1.json';
const BODY_HEADER = 'AgentSpire suggestion v1';

function envFlag(name) {
  const v = process.env[name];
  if (v === undefined || v === null) return false;
  const s = String(v).trim().toLowerCase();
  return s !== '' && s !== '0' && s !== 'false' && s !== 'no' && s !== 'off';
}

function isPlainObject(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

// ---------------------------------------------------------------------------
// buildSuggestion
// ---------------------------------------------------------------------------

/** First line of the text, control chars collapsed to spaces, capped at 60 chars. */
function suggestionTitle(body) {
  const firstLine = String(body || '').split(/\r?\n/)[0] || '';
  let t = firstLine.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!t) t = 'suggestion';
  if (t.length > TITLE_MAX) t = t.slice(0, TITLE_MAX).replace(/\s+$/, '');
  return t || 'suggestion';
}

function buildSuggestion(text, opts) {
  const options = isPlainObject(opts) ? opts : {};
  const errors = [];
  if (typeof text !== 'string') {
    return { ok: false, errors: ['suggestion text must be a string'], suggestion: null };
  }
  const body = text.replace(/\r\n/g, '\n').trim();
  if (body.length < BODY_MIN || body.length > BODY_MAX) {
    errors.push(`suggestion text must be ${BODY_MIN}-${BODY_MAX} characters after trimming (got ${body.length})`);
  }

  let callsign = typeof options.callsign === 'string' ? options.callsign.trim() : '';
  if (!callsign) {
    const profile = state.loadProfile();
    if (profile && typeof profile.callsign === 'string' && profile.callsign.trim()) callsign = profile.callsign.trim();
  }
  if (!callsign) errors.push('no callsign - run the game once to create a profile (or pass opts.callsign)');
  else if (callsign.length > 32 || !/^[A-Za-z0-9_.-]+$/.test(callsign)) {
    errors.push('callsign must be 1-32 characters of letters, digits, underscore, dot or hyphen');
  }

  if (errors.length > 0) return { ok: false, errors, suggestion: null };

  let now = new Date();
  if (options.now !== undefined && options.now !== null) {
    const d = options.now instanceof Date ? options.now : new Date(options.now);
    if (!Number.isNaN(d.getTime())) now = d;
  }
  const suggestion = {
    v: SUGGESTION_VERSION,
    callsign,
    title: suggestionTitle(body),
    body,
    created_utc: now.toISOString(),
  };
  return { ok: true, errors: [], suggestion };
}

// ---------------------------------------------------------------------------
// Shared transport ladder (also used by src/workshop.js deliverModulePack)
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
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentspire-issue-'));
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
 * Shared delivery ladder: post `title` + `body` as a GitHub Issue.
 * `fallbackName` / `fallbackContent` describe the local fallback file written
 * in the current directory when no transport is available.
 * Returns { delivered: true, url } or { delivered: false, file, manual, ...extra }.
 */
async function deliverIssue(title, body, fallbackName, fallbackContent, extra) {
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

  // (c) Local fallback: save the payload and hand the caller a pre-filled issue URL.
  const file = path.join(process.cwd(), fallbackName);
  fs.writeFileSync(file, fallbackContent, 'utf8');
  const manual = `https://github.com/${repo}/issues/new?title=${encodeURIComponent(title)}`;
  return Object.assign({ delivered: false, file, manual }, isPlainObject(extra) ? extra : {});
}

// ---------------------------------------------------------------------------
// deliverSuggestion
// ---------------------------------------------------------------------------

/** Render the issue title and body for a suggestion. */
function renderSuggestionIssue(suggestion) {
  const callsign = String(suggestion && suggestion.callsign ? suggestion.callsign : 'unknown').replace(/[\r\n]+/g, ' ').trim();
  const titleText = String(suggestion && suggestion.title ? suggestion.title : 'suggestion').replace(/[\r\n]+/g, ' ').trim();
  const issueTitle = `suggestion: ${callsign}: ${titleText}`;
  const bodyText = String(suggestion && typeof suggestion.body === 'string' ? suggestion.body : '');
  const json = JSON.stringify(suggestion);
  const body = `${BODY_HEADER}\n\n\`\`\`json\n${json}\n\`\`\`\n\n${bodyText}\n`;
  return { title: issueTitle, body };
}

/**
 * Deliver a built suggestion (see file header for the transport order).
 * Throws if the rendered issue body would be >= 60000 characters.
 * Resolves to { delivered: true, url } or
 * { delivered: false, file, manual, title }.
 */
async function deliverSuggestion(suggestion) {
  if (!isPlainObject(suggestion)) throw new Error('deliverSuggestion: suggestion must be an object');
  if (suggestion.v !== SUGGESTION_VERSION) {
    throw new Error(`deliverSuggestion: unsupported suggestion version ${JSON.stringify(suggestion.v)}`);
  }
  if (typeof suggestion.callsign !== 'string' || !suggestion.callsign.trim()) {
    throw new Error('deliverSuggestion: suggestion has no callsign');
  }
  if (typeof suggestion.body !== 'string' || !suggestion.body.trim()) {
    throw new Error('deliverSuggestion: suggestion body is empty');
  }
  const rendered = renderSuggestionIssue(suggestion);
  if (rendered.body.length >= BODY_LIMIT) {
    throw new Error(
      `Suggestion is too large: the issue body is ${rendered.body.length} characters, but must stay under ${BODY_LIMIT}. ` +
      'Shorten the suggestion text.'
    );
  }
  return deliverIssue(
    rendered.title,
    rendered.body,
    FALLBACK_FILE,
    JSON.stringify(suggestion, null, 2) + '\n',
    { title: rendered.title }
  );
}

module.exports = {
  buildSuggestion,
  deliverSuggestion,
  renderSuggestionIssue,
  deliverIssue,
  suggestionTitle,
  SUGGESTION_VERSION,
  BODY_MIN,
  BODY_MAX,
  TITLE_MAX,
  BODY_LIMIT,
  FALLBACK_FILE,
};
