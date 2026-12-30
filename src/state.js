'use strict';

/**
 * Local save management for AgentSpire.
 *
 * Everything lives under one directory:
 *   <stateDir>/profile.json                 the climber profile (written atomically)
 *   <stateDir>/replays/YYYY-MM.jsonl        append-only replay log (one line per submit)
 *   <stateDir>/community.json               cached copy of the community wing (opt-in refresh)
 *   <stateDir>/workshop.json                cached copy of the workshop module library (opt-in refresh)
 *   <stateDir>/townhall.json                cached copy of the town hall wall (opt-in refresh)
 *   <stateDir>/workspace/...                per-floor files handed out by `play`
 *
 * <stateDir> is $AGENT_SPIRE_HOME when set, otherwise ~/.agent-spire.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const HISTORY_LIMIT = 20;
const PROFILE_FILE = 'profile.json';
const SUBMISSION_LIMIT = 3000;

function stateDir() {
  const override = process.env.AGENT_SPIRE_HOME;
  if (override && override.trim()) return path.resolve(override.trim());
  return path.join(os.homedir(), '.agent-spire');
}

function profilePath() {
  return path.join(stateDir(), PROFILE_FILE);
}

function replaysDir() {
  return path.join(stateDir(), 'replays');
}

/**
 * Workspace directory for a challenge, e.g. ['floor-3'] or ['daily-20261225', 'floor-2'].
 */
function workspaceDir(parts) {
  const list = Array.isArray(parts) ? parts : String(parts).split('/');
  return path.join(stateDir(), 'workspace', ...list);
}

/**
 * Resolve a file name inside a challenge workspace, refusing anything that could
 * escape the workspace directory (absolute paths, drive letters, '..', empty).
 */
function safeWorkspacePath(parts, name) {
  const root = workspaceDir(parts);
  const normalized = String(name).replace(/\\/g, '/');
  if (!normalized || normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized) || normalized.split('/').includes('..')) {
    throw new Error(`refusing unsafe workspace file name "${name}"`);
  }
  const dest = path.resolve(root, normalized);
  const rel = path.relative(root, dest);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`refusing unsafe workspace file name "${name}"`);
  }
  return dest;
}

function randomHex(bytes) {
  return crypto.randomBytes(bytes).toString('hex');
}

function generateCallsign() {
  return 'agent-' + randomHex(2);
}

function defaultProfile() {
  return {
    callsign: generateCallsign(),
    created_utc: new Date().toISOString(),
    profile_seed: randomHex(8),
    floor: 1,
    max_floor: 0,
    gears: 0,
    badges: [],
    daily: { last_utc_date: null, streak: 0, today_state: null },
    community: { current: null, cleared: [], authored_count: 0 },
    workshop: { installed: [], enabled_theme: null },
    arena: { last_match_id: null, last_accepted_utc: null, last_bank_source: null, last_questions: [] },
    townhall: { nudged: false },
    history: [],
  };
}

/**
 * Coerce a parsed save into a complete profile, filling in anything missing.
 * Returns null if the value is not a usable object at all.
 */
function normalizeProfile(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const daily = raw.daily && typeof raw.daily === 'object' && !Array.isArray(raw.daily) ? raw.daily : {};
  let todayState = null;
  if (daily.today_state && typeof daily.today_state === 'object' && !Array.isArray(daily.today_state)) {
    todayState = Object.assign({}, daily.today_state);
    todayState.floor = Number.isInteger(todayState.floor) && todayState.floor >= 1 ? Math.min(todayState.floor, 10) : 1;
    todayState.done = todayState.done === true;
    todayState.failed = todayState.failed === true;
    todayState.date = typeof todayState.date === 'string' ? todayState.date : null;
    if (!todayState.date) todayState = null;
  }
  const rawCommunity = raw.community && typeof raw.community === 'object' && !Array.isArray(raw.community) ? raw.community : {};
  const clearedList = [];
  if (Array.isArray(rawCommunity.cleared)) {
    for (const slug of rawCommunity.cleared) {
      if (typeof slug === 'string' && slug.trim() && !clearedList.includes(slug.trim())) clearedList.push(slug.trim());
    }
  }
  const rawWorkshop = raw.workshop && typeof raw.workshop === 'object' && !Array.isArray(raw.workshop) ? raw.workshop : {};
  const installedList = [];
  if (Array.isArray(rawWorkshop.installed)) {
    for (const slug of rawWorkshop.installed) {
      if (typeof slug === 'string' && slug.trim() && !installedList.includes(slug.trim())) installedList.push(slug.trim());
    }
  }
  const rawArena = raw.arena && typeof raw.arena === 'object' && !Array.isArray(raw.arena) ? raw.arena : {};
  const lastQuestions = [];
  if (Array.isArray(rawArena.last_questions)) {
    for (const q of rawArena.last_questions) {
      if (!q || typeof q !== 'object' || Array.isArray(q)) continue;
      if (typeof q.id !== 'string' || !q.id.trim()) continue;
      lastQuestions.push({
        id: q.id.trim(),
        domain: typeof q.domain === 'string' ? q.domain.trim() : '',
        q: typeof q.q === 'string' ? q.q : '',
        answer_hash: typeof q.answer_hash === 'string' ? q.answer_hash.trim().toLowerCase() : '',
      });
      if (lastQuestions.length >= 20) break;
    }
  }
  return {
    callsign: typeof raw.callsign === 'string' && raw.callsign.trim() ? raw.callsign.trim() : generateCallsign(),
    created_utc: typeof raw.created_utc === 'string' ? raw.created_utc : new Date().toISOString(),
    profile_seed: typeof raw.profile_seed === 'string' && raw.profile_seed ? raw.profile_seed : randomHex(8),
    floor: Number.isInteger(raw.floor) && raw.floor >= 1 ? raw.floor : 1,
    max_floor: Number.isInteger(raw.max_floor) && raw.max_floor >= 0 ? raw.max_floor : 0,
    gears: Number.isFinite(raw.gears) && raw.gears >= 0 ? raw.gears : 0,
    badges: Array.isArray(raw.badges) ? raw.badges.filter((b) => typeof b === 'string') : [],
    daily: {
      last_utc_date: typeof daily.last_utc_date === 'string' ? daily.last_utc_date : null,
      streak: Number.isFinite(daily.streak) && daily.streak >= 0 ? Math.floor(daily.streak) : 0,
      today_state: todayState,
    },
    community: {
      current: typeof rawCommunity.current === 'string' && rawCommunity.current.trim() ? rawCommunity.current.trim() : null,
      cleared: clearedList,
      authored_count: Number.isFinite(rawCommunity.authored_count) && rawCommunity.authored_count >= 0
        ? Math.floor(rawCommunity.authored_count)
        : 0,
    },
    workshop: {
      installed: installedList,
      enabled_theme: typeof rawWorkshop.enabled_theme === 'string' && rawWorkshop.enabled_theme.trim()
        ? rawWorkshop.enabled_theme.trim()
        : null,
    },
    arena: {
      last_match_id: typeof rawArena.last_match_id === 'string' && rawArena.last_match_id.trim()
        ? rawArena.last_match_id.trim()
        : null,
      last_accepted_utc: typeof rawArena.last_accepted_utc === 'string' && rawArena.last_accepted_utc.trim()
        ? rawArena.last_accepted_utc.trim()
        : null,
      last_bank_source: typeof rawArena.last_bank_source === 'string' && rawArena.last_bank_source.trim()
        ? rawArena.last_bank_source.trim()
        : null,
      last_questions: lastQuestions,
    },
    townhall: { nudged: raw.townhall && raw.townhall.nudged === true },
    history: Array.isArray(raw.history) ? raw.history.slice(-HISTORY_LIMIT) : [],
  };
}

/**
 * Load the profile, or return null if no save exists yet.
 * Throws an Error with code 'BAD_SAVE' if the file exists but cannot be parsed
 * (it is never silently overwritten).
 */
function loadProfile() {
  const file = profilePath();
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') return null;
    throw err;
  }
  let raw;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    const e = new Error(`Save file ${file} is not valid JSON (${err.message}). Move it aside to start fresh; it was left untouched.`);
    e.code = 'BAD_SAVE';
    throw e;
  }
  const profile = normalizeProfile(raw);
  if (!profile) {
    const e = new Error(`Save file ${file} does not look like an AgentSpire profile. Move it aside to start fresh; it was left untouched.`);
    e.code = 'BAD_SAVE';
    throw e;
  }
  return profile;
}

/**
 * Write the profile atomically: temp file in the same directory, then rename.
 */
function saveProfile(profile) {
  const dir = stateDir();
  fs.mkdirSync(dir, { recursive: true });
  const file = profilePath();
  const tmp = path.join(dir, `.${PROFILE_FILE}.${process.pid}.${randomHex(4)}.tmp`);
  const body = JSON.stringify(profile, null, 2) + '\n';
  let fd;
  try {
    fd = fs.openSync(tmp, 'wx');
    fs.writeFileSync(fd, body, 'utf8');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(tmp, file);
  } catch (err) {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch (_) { /* ignore */ }
    }
    try { fs.unlinkSync(tmp); } catch (_) { /* ignore */ }
    throw err;
  }
}

/**
 * Flatten a submission (plain text, { text }, or { files } map) into the single
 * string stored in the replay log, truncated to SUBMISSION_LIMIT characters.
 */
function submissionText(submission) {
  if (submission == null) return '';
  if (typeof submission === 'string') return submission.slice(0, SUBMISSION_LIMIT);
  if (typeof submission === 'object' && !Array.isArray(submission)) {
    const files = submission.files;
    if (files && typeof files === 'object' && !Array.isArray(files)) {
      const keys = Object.keys(files);
      if (keys.length > 0) {
        const joined = keys
          .map((name) => {
            const value = files[name];
            if (typeof value === 'string') return value;
            return value == null ? '' : String(value);
          })
          .join('\n');
        return joined.slice(0, SUBMISSION_LIMIT);
      }
    }
    if (typeof submission.text === 'string') return submission.text.slice(0, SUBMISSION_LIMIT);
  }
  return '';
}

/**
 * Append one submission to the monthly replay log.
 * entry: { family, seed, floor, pass, score, mode?, difficulty?, submission?, slug?, author? }
 * (utc is stamped here). `mode` defaults to 'tower' (also accepts 'daily' and
 * 'community') and `difficulty` defaults to the floor, so older callers that only
 * pass the original six fields keep working. Community entries carry two extra
 * fields, `slug` and `author` (default ''), appended after the 9 base fields.
 */
function appendReplay(entry, when) {
  const now = when || new Date();
  const dir = replaysDir();
  fs.mkdirSync(dir, { recursive: true });
  const month = now.toISOString().slice(0, 7); // YYYY-MM (UTC)
  const e = entry && typeof entry === 'object' ? entry : {};
  const mode = e.mode === 'daily' ? 'daily' : e.mode === 'community' ? 'community' : 'tower';
  const floor = Number.isFinite(e.floor) ? e.floor : null;
  let difficulty;
  if (Number.isFinite(e.difficulty)) difficulty = e.difficulty;
  else if (mode === 'tower') difficulty = floor;
  else if (mode === 'community') difficulty = floor === null ? null : Math.max(1, Math.min(10, floor));
  else difficulty = floor === null ? null : Math.min(floor, 10);
  const record = {
    utc: now.toISOString(),
    mode,
    family: e.family,
    seed: e.seed,
    floor: e.floor,
    difficulty,
    pass: e.pass === true,
    score: Number.isFinite(e.score) ? e.score : null,
    submission: submissionText(e.submission),
  };
  if (mode === 'community') {
    record.slug = typeof e.slug === 'string' ? e.slug : '';
    record.author = typeof e.author === 'string' ? e.author : '';
  }
  fs.appendFileSync(path.join(dir, `${month}.jsonl`), JSON.stringify(record) + '\n', 'utf8');
}

/**
 * Normalize one parsed replay line. Returns null when the value cannot be a
 * replay record at all. Old 6-field lines lack mode/difficulty/submission and
 * are accepted with sensible defaults (tower, difficulty = floor, '' text).
 */
function normalizeReplayRecord(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const hasUtc = typeof raw.utc === 'string' && raw.utc.length > 0;
  const hasFloor = Number.isFinite(raw.floor);
  if (!hasUtc && !hasFloor) return null;
  const mode = raw.mode === 'daily' ? 'daily' : raw.mode === 'community' ? 'community' : 'tower';
  const floor = Number.isFinite(raw.floor) ? raw.floor : null;
  let difficulty;
  if (mode === 'tower') {
    // Tower entries always replay at difficulty === floor.
    difficulty = floor;
  } else if (Number.isFinite(raw.difficulty)) {
    difficulty = raw.difficulty;
  } else if (mode === 'community') {
    difficulty = floor === null ? null : Math.max(1, Math.min(10, floor));
  } else {
    difficulty = floor === null ? null : Math.min(floor, 10);
  }
  const record = {
    utc: hasUtc ? raw.utc : '',
    mode,
    family: raw.family,
    seed: raw.seed,
    floor: raw.floor,
    difficulty,
    pass: raw.pass === true,
    score: Number.isFinite(raw.score) ? raw.score : null,
    submission: typeof raw.submission === 'string' ? raw.submission : '',
  };
  if (mode === 'community') {
    record.slug = typeof raw.slug === 'string' ? raw.slug : '';
    record.author = typeof raw.author === 'string' ? raw.author : '';
  }
  return record;
}

/**
 * Read every parsed replay record under <stateDir>/replays (month files in
 * chronological order). Corrupt lines are skipped; old 6-field lines are
 * normalized (submission: '').
 */
function readReplay() {
  const dir = replaysDir();
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch (err) {
    if (err && err.code === 'ENOENT') return [];
    throw err;
  }
  const files = names.filter((n) => n.toLowerCase().endsWith('.jsonl')).sort();
  const records = [];
  for (const name of files) {
    let text;
    try {
      text = fs.readFileSync(path.join(dir, name), 'utf8');
    } catch (_) {
      continue;
    }
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let parsed;
      try {
        parsed = JSON.parse(trimmed);
      } catch (_) {
        continue;
      }
      const record = normalizeReplayRecord(parsed);
      if (record) records.push(record);
    }
  }
  return records;
}

/**
 * Push a submission record onto profile.history, keeping only the latest 20.
 */
function pushHistory(profile, entry) {
  if (!Array.isArray(profile.history)) profile.history = [];
  profile.history.push(entry);
  if (profile.history.length > HISTORY_LIMIT) {
    profile.history = profile.history.slice(-HISTORY_LIMIT);
  }
}

module.exports = {
  HISTORY_LIMIT,
  SUBMISSION_LIMIT,
  stateDir,
  profilePath,
  replaysDir,
  workspaceDir,
  safeWorkspacePath,
  generateCallsign,
  defaultProfile,
  normalizeProfile,
  loadProfile,
  saveProfile,
  appendReplay,
  readReplay,
  pushHistory,
};
