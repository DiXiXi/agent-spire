'use strict';

/**
 * Local save management for AgentSpire.
 *
 * Everything lives under one directory:
 *   <stateDir>/profile.json                 the climber profile (written atomically)
 *   <stateDir>/replays/YYYY-MM.jsonl        append-only replay log (one line per submit)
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
 * Append one submission to the monthly replay log.
 * entry: { family, seed, floor, pass, score }  (utc is stamped here)
 */
function appendReplay(entry, when) {
  const now = when || new Date();
  const dir = replaysDir();
  fs.mkdirSync(dir, { recursive: true });
  const month = now.toISOString().slice(0, 7); // YYYY-MM (UTC)
  const record = {
    utc: now.toISOString(),
    family: entry.family,
    seed: entry.seed,
    floor: entry.floor,
    pass: entry.pass === true,
    score: Number.isFinite(entry.score) ? entry.score : null,
  };
  fs.appendFileSync(path.join(dir, `${month}.jsonl`), JSON.stringify(record) + '\n', 'utf8');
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
  pushHistory,
};
