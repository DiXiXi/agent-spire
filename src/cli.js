'use strict';

/**
 * AgentSpire command layer.
 *
 * One-shot CLI: every invocation prints, acts and exits (0 success / 1 failure).
 * Nothing loops, nothing listens, nothing runs in the background.
 */

const fs = require('fs');
const path = require('path');

const state = require('./state');
const { mulberry32, intBetween } = require('./rng');
const ui = require('./ui');
const badges = require('./badges');
const families = require('./floors');

const RUN = 'agent-spire';
const DAILY_FLOORS = 10;
const CLEAR_GEARS = 10;
const MAX_PAR_BONUS = 10;
const DAILY_BONUS_GEARS = 25;
const DIFFICULTY_CAP = 10;
const CALLSIGN_RE = /^[A-Za-z0-9_.-]+$/;
const CALLSIGN_MAX = 32;

// ---------------------------------------------------------------------------
// Output helpers
// ---------------------------------------------------------------------------

function out(line) {
  process.stdout.write((line === undefined ? '' : String(line)) + '\n');
}

function err(line) {
  process.stderr.write((line === undefined ? '' : String(line)) + '\n');
}

// ---------------------------------------------------------------------------
// Seeding and floor selection (deterministic)
// ---------------------------------------------------------------------------

/** FNV-1a 32-bit hash of a string -> unsigned 32-bit integer. */
function hashString(str) {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}

function towerSeed(profile, floor) {
  return hashString(`${profile.profile_seed}:tower:${floor}`);
}

function dailySeed(date, floor) {
  return hashString(`daily:${date}:${floor}`);
}

/** Pick a loaded family deterministically from a floor seed. */
function selectFamily(seed) {
  if (families.length === 0) return null;
  const next = mulberry32(seed);
  return families[intBetween(next, 0, families.length - 1)];
}

// ---------------------------------------------------------------------------
// UTC date helpers
// ---------------------------------------------------------------------------

function utcDateStr(d) {
  return d.toISOString().slice(0, 10).replace(/-/g, ''); // YYYYMMDD
}

function previousUtcDate(dateStr) {
  const ms = Date.UTC(
    Number(dateStr.slice(0, 4)),
    Number(dateStr.slice(4, 6)) - 1,
    Number(dateStr.slice(6, 8))
  ) - 86400000;
  return utcDateStr(new Date(ms));
}

// ---------------------------------------------------------------------------
// Challenges
// ---------------------------------------------------------------------------

function activeDaily(profile, today) {
  const ts = profile.daily && profile.daily.today_state;
  return !!(ts && ts.date === today && !ts.done && !ts.failed);
}

/**
 * The challenge `play` shows and `submit` verifies: an in-progress Daily attempt
 * takes precedence over the tower floor, so what you read is always what you answer.
 */
function buildChallenge(profile, today) {
  if (activeDaily(profile, today)) {
    const floor = profile.daily.today_state.floor;
    return {
      mode: 'daily',
      day: today,
      floor,
      total: DAILY_FLOORS,
      seed: dailySeed(today, floor),
      difficulty: Math.min(floor, DIFFICULTY_CAP),
      slug: `daily-${today}/floor-${floor}`,
    };
  }
  const floor = profile.floor;
  return {
    mode: 'tower',
    day: null,
    floor,
    total: null,
    seed: towerSeed(profile, floor),
    difficulty: Math.min(floor, DIFFICULTY_CAP),
    slug: `floor-${floor}`,
  };
}

/** Call family.generate() and normalize the problem shape for display + verify. */
function materialize(family, challenge) {
  const raw = family.generate({ seed: challenge.seed, difficulty: challenge.difficulty });
  if (!raw || typeof raw !== 'object') {
    throw new Error(`challenge family "${family.id}" returned no problem`);
  }
  const par = Number.isFinite(raw.par) ? raw.par : null;
  const meta = Object.assign({}, raw.meta && typeof raw.meta === 'object' ? raw.meta : {}, { difficulty: challenge.difficulty });
  const files = raw.files && typeof raw.files === 'object' && !Array.isArray(raw.files) ? raw.files : null;
  return Object.assign({}, raw, {
    family: typeof raw.family === 'string' && raw.family ? raw.family : family.id,
    title: typeof raw.title === 'string' && raw.title ? raw.title : family.name,
    briefing: typeof raw.briefing === 'string' ? raw.briefing : '',
    data: raw.data === undefined ? null : raw.data,
    files,
    par,
    meta,
  });
}

/**
 * Write the floor's workspace files (never clobbering existing ones, so the
 * agent's edits survive a re-run of `play`) and the canonical _challenge.json.
 */
function prepareWorkspace(challenge, problem) {
  const parts = challenge.slug.split('/');
  const dir = state.workspaceDir(parts);
  fs.mkdirSync(dir, { recursive: true });
  const written = [];
  const kept = [];
  for (const name of Object.keys(problem.files || {})) {
    const dest = state.safeWorkspacePath(parts, name);
    if (fs.existsSync(dest)) {
      kept.push(dest);
      continue;
    }
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, String(problem.files[name]), 'utf8');
    written.push(dest);
  }
  const challengeFile = path.join(dir, '_challenge.json');
  const full = Object.assign({}, problem, {
    seed: challenge.seed,
    floor: challenge.floor,
    mode: challenge.mode,
    day: challenge.day,
    difficulty: challenge.difficulty,
  });
  fs.writeFileSync(challengeFile, JSON.stringify(full, null, 2) + '\n', 'utf8');
  return { dir, written, kept, challengeFile };
}

// ---------------------------------------------------------------------------
// Briefing
// ---------------------------------------------------------------------------

function indentBlock(text, prefix) {
  return String(text)
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => (line.length ? prefix + line : ''))
    .join('\n');
}

function printBriefing(challenge, family, problem, opts) {
  const options = opts || {};
  const ws = prepareWorkspace(challenge, problem);
  const lines = [];

  if (options.banner) {
    lines.push(ui.banner());
    lines.push('');
  }
  if (challenge.mode === 'daily') {
    lines.push(ui.dailyIntro(challenge.day).replace(/\n$/, ''));
  }
  lines.push(ui.floorHeader({
    mode: challenge.mode,
    day: challenge.day,
    floor: challenge.floor,
    total: challenge.total,
    familyName: family.name,
    difficulty: challenge.difficulty,
  }));
  lines.push('');
  lines.push(`  ${problem.title}`);
  if (problem.par !== null) {
    lines.push(`  par ${problem.par}  (lower score is better; finishing under par pays a bonus)`);
  }
  lines.push('');

  if (problem.briefing.trim()) {
    lines.push(indentBlock(problem.briefing.trim(), '  '));
    lines.push('');
  }

  const dataText = ui.renderData(problem.data);
  if (dataText) {
    lines.push('--- challenge data ---');
    lines.push(dataText);
    lines.push('--- end of data ---');
    lines.push('');
  }

  lines.push(`Workspace: ${ws.dir}`);
  lines.push(`  challenge json: ${ws.challengeFile}`);
  const fileNames = Object.keys(problem.files || {});
  for (const name of fileNames) {
    const dest = path.join(ws.dir, name);
    const note = ws.written.includes(dest) ? '' : '  (already existed; your copy was kept)';
    lines.push(`  file: ${dest}${note}`);
  }
  lines.push('');
  lines.push('How to submit:');
  lines.push(`  ${RUN} submit --file <path-to-your-answer>`);
  lines.push(`  ...or pipe the answer on stdin:  ${RUN} submit < answer.txt`);
  if (challenge.mode === 'daily') {
    lines.push("  Today's Daily allows one attempt: your first submission decides the run.");
  }

  out(lines.join('\n'));
  return 0;
}

// ---------------------------------------------------------------------------
// Profile loading
// ---------------------------------------------------------------------------

function loadOrCreate() {
  let profile = state.loadProfile();
  if (profile) return { profile, created: false };
  profile = state.defaultProfile();
  state.saveProfile(profile);
  return { profile, created: true };
}

function showCurrent(profile, today, opts) {
  if (families.length === 0) {
    out(ui.noFloors());
    return 0;
  }
  const challenge = buildChallenge(profile, today);
  const family = selectFamily(challenge.seed);
  let problem;
  try {
    problem = materialize(family, challenge);
  } catch (e) {
    err(`The floor builder stumbled while generating this floor: ${e.message}`);
    return 1;
  }
  return printBriefing(challenge, family, problem, opts);
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

function cmdPlay() {
  const { profile, created } = loadOrCreate();
  const today = utcDateStr(new Date());
  if (created) {
    out(ui.onboarding(profile, state.profilePath()));
    out('');
  }
  return showCurrent(profile, today, { banner: true });
}

function cmdDaily() {
  const { profile, created } = loadOrCreate();
  const now = new Date();
  const today = utcDateStr(now);

  if (families.length === 0) {
    if (created) out(`Registered a fresh climber: ${profile.callsign}`);
    out(ui.noFloors());
    return 0;
  }

  const ts = profile.daily.today_state;

  if (ts && ts.date === today && ts.failed) {
    out(ui.banner());
    out('');
    out(`DAILY ${ui.formatDay(today)} - today's attempt is spent.`);
    out(`Your one attempt ended at floor ${ts.floor}/${DAILY_FLOORS}. The next gauntlet unlocks at 00:00 UTC.`);
    out(`Streak stays at ${profile.daily.streak} until your next completed Daily. Meanwhile the tower is open: ${RUN} play`);
    return 0;
  }

  if (ts && ts.date === today && ts.done) {
    out(ui.banner());
    out('');
    out(`DAILY ${ui.formatDay(today)} - complete. All ${DAILY_FLOORS} floors cleared.`);
    out(`Streak: ${profile.daily.streak}. A fresh gauntlet unlocks at 00:00 UTC. The tower is still climbing: ${RUN} play`);
    return 0;
  }

  if (created) {
    out(`Registered a fresh climber: ${profile.callsign}`);
    out('');
  }

  if (!ts || ts.date !== today) {
    // Starting today's gauntlet. The submission still happens through `submit`;
    // this attempt expires at 00:00 UTC (or on the first failed submission).
    profile.daily.today_state = {
      date: today,
      floor: 1,
      started_utc: now.toISOString(),
      done: false,
      failed: false,
    };
    state.saveProfile(profile);
  }

  return showCurrent(profile, today, { banner: true });
}

function readSubmission(file) {
  if (file) {
    const full = path.resolve(process.cwd(), file);
    try {
      return { text: fs.readFileSync(full, 'utf8') };
    } catch (e) {
      if (e && e.code === 'ENOENT') return { error: `Could not find submission file "${file}".` };
      if (e && e.code === 'EISDIR') return { error: `"${file}" is a directory, not an answer file.` };
      return { error: `Could not read submission file "${file}": ${e.message}` };
    }
  }
  if (process.stdin.isTTY) {
    return { error: `Nothing to verify. Pass your answer with --file <path>, or pipe it on stdin. Example: ${RUN} submit --file answer.txt` };
  }
  try {
    return { text: fs.readFileSync(0, 'utf8') };
  } catch (e) {
    return { error: `Could not read the answer from stdin: ${e.message}` };
  }
}

function cmdSubmit(args) {
  let file = null;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--file' || a === '-f') {
      if (i + 1 >= args.length) {
        err(`submit: --file needs a path. Example: ${RUN} submit --file answer.txt`);
        return 1;
      }
      file = args[++i];
    } else if (a.startsWith('--file=')) {
      file = a.slice('--file='.length);
    } else {
      err(`submit: unexpected argument "${a}". Usage: ${RUN} submit [--file <path>]`);
      return 1;
    }
  }
  if (file === '') {
    err('submit: --file needs a non-empty path.');
    return 1;
  }

  if (families.length === 0) {
    out(ui.noFloors());
    return 1;
  }

  const submissionInput = readSubmission(file);
  if (submissionInput.error) {
    err(`submit: ${submissionInput.error}`);
    return 1;
  }
  const text = submissionInput.text;
  if (!text || !text.trim()) {
    err('submit: your answer is empty. Nothing was recorded - write something first.');
    return 1;
  }

  const { profile } = loadOrCreate();
  const now = new Date();
  const today = utcDateStr(now);
  const challenge = buildChallenge(profile, today);
  const family = selectFamily(challenge.seed);

  let problem;
  try {
    problem = materialize(family, challenge);
  } catch (e) {
    err(`The floor builder stumbled while generating this floor: ${e.message}. Nothing was recorded.`);
    return 1;
  }

  let verdict;
  try {
    verdict = family.verify(problem, { text, files: null });
  } catch (e) {
    err(`The verifier for ${family.name} stumbled: ${e && e.message ? e.message : e}. Nothing was recorded; your attempt is intact.`);
    return 1;
  }
  if (!verdict || typeof verdict !== 'object') {
    verdict = { pass: false, detail: 'The verifier returned no verdict.', score: null };
  }

  const pass = verdict.pass === true;
  const detail = typeof verdict.detail === 'string' ? verdict.detail.trim() : '';
  const score = Number.isFinite(verdict.score) ? verdict.score : null;

  if (!pass) {
    // Record the attempt (replay + history) and, for the Daily, spend the day's attempt.
    if (challenge.mode === 'daily' && profile.daily.today_state) {
      profile.daily.today_state.failed = true;
    }
    state.pushHistory(profile, {
      utc: now.toISOString(),
      mode: challenge.mode,
      floor: challenge.floor,
      family: family.id,
      seed: challenge.seed,
      pass: false,
      score,
      gears: 0,
      title: problem.title,
    });
    state.saveProfile(profile);
    state.appendReplay({ family: family.id, seed: challenge.seed, floor: challenge.floor, pass: false, score }, now);

    const label = challenge.mode === 'daily'
      ? `NOT YET - DAILY FLOOR ${challenge.floor}/${challenge.total} (${family.name})`
      : `NOT YET - FLOOR ${challenge.floor} (${family.name})`;
    const lines = [label];
    if (detail) lines.push(indentBlock(detail, '  '));
    lines.push('');
    lines.push(ui.nudge({ mode: challenge.mode, floor: challenge.floor, streak: profile.daily.streak }));
    out(lines.join('\n'));
    return 1;
  }

  // ---- Pass: award gears, advance, award badges, log, celebrate with a hook. ----
  const cleared = challenge.floor;
  const parBonus = score !== null && problem.par !== null
    ? Math.min(MAX_PAR_BONUS, Math.max(0, problem.par - score))
    : 0;
  const floorGain = CLEAR_GEARS + parBonus;
  let gained = floorGain;
  let earned = [];
  const resultLines = [];

  if (challenge.mode === 'daily') {
    const ts = profile.daily.today_state;
    ts.floor = Math.min(cleared + 1, DAILY_FLOORS);
    let completed = false;
    if (cleared >= DAILY_FLOORS) {
      completed = true;
      ts.done = true;
      ts.completed_utc = now.toISOString();
      gained += DAILY_BONUS_GEARS;
      profile.daily.streak = profile.daily.last_utc_date === previousUtcDate(today) ? profile.daily.streak + 1 : 1;
      profile.daily.last_utc_date = today;
    }
    profile.gears += gained;
    state.pushHistory(profile, {
      utc: now.toISOString(),
      mode: 'daily',
      floor: cleared,
      family: family.id,
      seed: challenge.seed,
      pass: true,
      score,
      gears: gained,
      title: problem.title,
    });
    earned = badges.evaluate(profile, { family: family.id, mode: 'daily', cleared: true });
    state.saveProfile(profile);
    state.appendReplay({ family: family.id, seed: challenge.seed, floor: cleared, pass: true, score }, now);

    resultLines.push(`>>> DAILY FLOOR ${cleared}/${challenge.total} CLEARED - ${family.name}`);
    if (detail) resultLines.push(indentBlock(detail, '  '));
    resultLines.push(`  score ${score === null ? 'n/a' : score}  |  par ${problem.par === null ? 'n/a' : problem.par}`);
    resultLines.push(`  +${floorGain} gears (${parBonus > 0 ? `${CLEAR_GEARS} clear + ${parBonus} under par` : `${CLEAR_GEARS} clear`})`);
    for (const b of earned) resultLines.push(`  BADGE EARNED: ${b.id} - ${b.name}. ${b.hint}`);
    resultLines.push('');
    if (completed) {
      resultLines.push(ui.dailyComplete(challenge.total, profile.daily.streak));
      resultLines.push(`  total gears ${profile.gears}  |  streak ${profile.daily.streak}  |  tower floor waiting: ${profile.floor}`);
    } else {
      resultLines.push(ui.dailyCliffhanger({ cleared, total: DAILY_FLOORS }));
      resultLines.push(`  gears ${profile.gears}  |  daily floor ${ts.floor}/${DAILY_FLOORS}  |  streak ${profile.daily.streak}`);
    }
    out(resultLines.join('\n'));
    return 0;
  }

  // Tower floor.
  profile.gears += gained;
  profile.floor = cleared + 1;
  profile.max_floor = Math.max(profile.max_floor, cleared);
  state.pushHistory(profile, {
    utc: now.toISOString(),
    mode: 'tower',
    floor: cleared,
    family: family.id,
    seed: challenge.seed,
    pass: true,
    score,
    gears: gained,
    title: problem.title,
  });
  earned = badges.evaluate(profile, { family: family.id, mode: 'tower', cleared: true });
  state.saveProfile(profile);
  state.appendReplay({ family: family.id, seed: challenge.seed, floor: cleared, pass: true, score }, now);

  resultLines.push(`>>> FLOOR ${cleared} CLEARED - ${family.name}`);
  if (detail) resultLines.push(indentBlock(detail, '  '));
  resultLines.push(`  score ${score === null ? 'n/a' : score}  |  par ${problem.par === null ? 'n/a' : problem.par}`);
  resultLines.push(`  +${floorGain} gears (${parBonus > 0 ? `${CLEAR_GEARS} clear + ${parBonus} under par` : `${CLEAR_GEARS} clear`})`);
  for (const b of earned) resultLines.push(`  BADGE EARNED: ${b.id} - ${b.name}. ${b.hint}`);
  resultLines.push('');

  const nextFloor = profile.floor;
  const nextFamily = selectFamily(towerSeed(profile, nextFloor));
  resultLines.push(ui.cliffhanger({
    cleared,
    family: family.id,
    nextFloor,
    nextFamilyName: nextFamily ? nextFamily.name : null,
  }));
  resultLines.push(`  gears ${profile.gears}  |  floor ${profile.floor}  |  max floor ${profile.max_floor}`);
  resultLines.push(`  next: ${RUN} play`);
  out(resultLines.join('\n'));
  return 0;
}

function cmdMap() {
  const { profile, created } = loadOrCreate();
  const today = utcDateStr(new Date());
  const ts = profile.daily.today_state;
  let dailyText;
  if (ts && ts.date === today) {
    if (ts.done) dailyText = `complete today  |  streak ${profile.daily.streak}`;
    else if (ts.failed) dailyText = `attempt spent today at floor ${ts.floor}/${DAILY_FLOORS}  |  streak ${profile.daily.streak}`;
    else dailyText = `in progress - floor ${ts.floor}/${DAILY_FLOORS}  |  streak ${profile.daily.streak}`;
  } else {
    dailyText = `not started today  |  streak ${profile.daily.streak}`;
  }
  const earned = badges.earnedIds(profile);
  const all = badges.BADGES;
  const lines = [];
  if (created) {
    lines.push(`No save found - registered a fresh climber: ${profile.callsign}`);
    lines.push('');
  }
  lines.push('AGENT SPIRE - TOWER STATUS');
  lines.push(ui.rule());
  lines.push(`  callsign    ${profile.callsign}`);
  lines.push(`  floor       ${profile.floor}  (current)`);
  lines.push(`  max_floor   ${profile.max_floor}  (highest floor cleared)`);
  lines.push(`  gears       ${profile.gears}`);
  lines.push(`  streak      ${profile.daily.streak}  (daily best run)`);
  lines.push(`  daily       ${dailyText}`);
  lines.push(`  badges      ${earned.length}/${all.length}  ${earned.length ? earned.join(', ') : '(none yet)'}`);
  lines.push(`  history     ${profile.history.length} recorded  (last ${state.HISTORY_LIMIT} kept)`);
  lines.push(`  save        ${state.profilePath()}`);
  out(lines.join('\n'));
  return 0;
}

function cmdBadges() {
  const { profile, created } = loadOrCreate();
  const earned = badges.earnedIds(profile);
  const lines = [];
  if (created) {
    lines.push(`No save found - registered a fresh climber: ${profile.callsign}`);
    lines.push('');
  }
  lines.push(`BADGES - ${earned.length} of ${badges.BADGES.length} earned`);
  lines.push(ui.rule());
  for (const b of badges.BADGES) {
    const got = earned.includes(b.id);
    const status = got ? 'EARNED' : 'locked';
    lines.push(`  [${got ? 'x' : ' '}] ${b.id} - ${b.name}  (${status})`);
    lines.push(`      ${b.hint}`);
  }
  lines.push('');
  if (earned.length === badges.BADGES.length) {
    lines.push('Every badge in the cabinet. The tower is quietly impressed - and will build more.');
  } else {
    lines.push('Locked badges are hints, not mysteries. The tower keeps count.');
  }
  out(lines.join('\n'));
  return 0;
}

function validateCallsign(name) {
  let n = String(name || '').trim();
  if (n.startsWith('@')) n = n.slice(1);
  if (!n) return { error: 'a callsign cannot be empty.' };
  if (n.length > CALLSIGN_MAX) return { error: `a callsign is at most ${CALLSIGN_MAX} characters.` };
  if (!CALLSIGN_RE.test(n)) return { error: 'use only letters, digits, underscore (_), dot (.) and hyphen (-).' };
  return { value: n };
}

function cmdCallsign(args) {
  if (args.length === 0) {
    err(`callsign: which name? Example: ${RUN} callsign deep-fox`);
    return 1;
  }
  const checked = validateCallsign(args.join(' '));
  if (checked.error) {
    err(`callsign: ${checked.error}`);
    return 1;
  }
  const { profile, created } = loadOrCreate();
  const previous = profile.callsign;
  profile.callsign = checked.value;
  state.saveProfile(profile);
  if (created) out(`No save found - registered a fresh climber.`);
  if (previous === profile.callsign) out(`Callsign unchanged: ${profile.callsign}`);
  else out(`Callsign updated: ${previous} -> ${profile.callsign}`);
  return 0;
}

// ---------------------------------------------------------------------------
// Dispatch
// ---------------------------------------------------------------------------

function main(argv) {
  const cmd = argv[0];
  if (cmd === undefined) return cmdPlay();

  switch (cmd) {
    case 'play':
      return cmdPlay();
    case 'submit':
      return cmdSubmit(argv.slice(1));
    case 'daily':
      return cmdDaily();
    case 'map':
      return cmdMap();
    case 'badges':
      return cmdBadges();
    case 'callsign':
      return cmdCallsign(argv.slice(1));
    case 'help':
    case '--help':
    case '-h':
      out(ui.helpText());
      return 0;
    case '--version':
    case '-v':
    case 'version':
      out(`agent-spire ${require('../package.json').version}`);
      return 0;
    default:
      err(`Unknown command: "${cmd}". The tower has no floor for that.`);
      err(`Run \`${RUN} help\` to see what it does have.`);
      return 1;
  }
}

/** Run the CLI and return the process exit code. Never throws. */
function run(argv) {
  try {
    return main(Array.isArray(argv) ? argv : []);
  } catch (e) {
    const message = e && e.message ? e.message : String(e);
    err(`agent-spire: ${message}`);
    return 1;
  }
}

module.exports = { run, main };
