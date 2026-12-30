'use strict';

/**
 * AgentSpire command layer.
 *
 * One-shot CLI: every invocation prints, acts and exits (0 success / 1 failure).
 * Nothing loops, nothing listens, nothing runs in the background.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const state = require('./state');
const claimMod = require('./claim');
const authorMod = require('./author');
const community = require('./community');
const suggestLib = require('./suggest');
const townhallLib = require('./townhall');
const workshopLib = require('./workshop');
const arenaLib = require('./arena');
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
 * takes precedence over everything, then an active (selected, not yet cleared)
 * community floor, then the tower floor. What you read is always what you answer.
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
  const communityChallenge = community.activeChallenge(profile);
  if (communityChallenge) return communityChallenge;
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

/** The challenge family that answers a challenge (community floors pin their own). */
function familyForChallenge(challenge) {
  if (challenge.mode === 'community') {
    return families.find((f) => f.id === challenge.familyId) || null;
  }
  return selectFamily(challenge.seed);
}

/** Call the family generator (or the community pack builder) and normalize the problem shape. */
function materialize(family, challenge) {
  let raw;
  if (challenge.mode === 'community' && challenge.pack) {
    raw = community.buildCommunityProblem(challenge.pack, challenge.difficulty, challenge.seed);
  } else {
    raw = family.generate({ seed: challenge.seed, difficulty: challenge.difficulty });
  }
  if (!raw || typeof raw !== 'object') {
    throw new Error(`challenge family "${family.id}" returned no problem`);
  }
  const par = Number.isFinite(raw.par) ? raw.par : null;
  const meta = Object.assign({}, raw.meta && typeof raw.meta === 'object' ? raw.meta : {}, { difficulty: challenge.difficulty });
  const files = raw.files && typeof raw.files === 'object' && !Array.isArray(raw.files) ? raw.files : null;
  const problem = Object.assign({}, raw, {
    family: typeof raw.family === 'string' && raw.family ? raw.family : family.id,
    title: typeof raw.title === 'string' && raw.title ? raw.title : family.name,
    briefing: typeof raw.briefing === 'string' ? raw.briefing : '',
    data: raw.data === undefined ? null : raw.data,
    files,
    par,
    meta,
  });
  // Community golf packs carry their test cases on a non-enumerable property so
  // they survive materialization without leaking into the workspace _challenge.json.
  if (raw.packCases !== undefined) {
    Object.defineProperty(problem, 'packCases', { value: raw.packCases, enumerable: false, configurable: true, writable: true });
  }
  return problem;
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
  } else if (challenge.mode === 'community') {
    lines.push(ui.communityIntro({
      slug: challenge.packSlug,
      title: challenge.title,
      author: challenge.author,
      floor: challenge.floor,
    }).replace(/\n$/, ''));
  }
  lines.push(ui.floorHeader({
    mode: challenge.mode,
    day: challenge.day,
    floor: challenge.floor,
    total: challenge.total,
    familyName: family.name,
    difficulty: challenge.difficulty,
    author: challenge.author,
    slug: challenge.packSlug,
  }));
  lines.push('');
  lines.push(`  ${problem.title}`);
  if (problem.par !== null) {
    if (challenge.mode === 'community') lines.push(`  par ${problem.par}`);
    else lines.push(`  par ${problem.par}  (lower score is better; finishing under par pays a bonus)`);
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
  } else if (challenge.mode === 'community') {
    lines.push('  Cleared: +10 gears flat, and your tower floor resumes where you left it.');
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
  const family = familyForChallenge(challenge);
  let problem;
  try {
    if (!family) throw new Error(`challenge family "${challenge.familyId || '?'}" is not loaded`);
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
  const family = familyForChallenge(challenge);
  if (!family) {
    err(`The challenge family for this floor is not loaded ("${challenge.familyId || '?'}"). Nothing was recorded.`);
    return 1;
  }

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

  const isCommunity = challenge.mode === 'community';
  if (!pass) {
    // Record the attempt (replay + history) and, for the Daily, spend the day's attempt.
    if (challenge.mode === 'daily' && profile.daily.today_state) {
      profile.daily.today_state.failed = true;
    }
    const historyEntry = {
      utc: now.toISOString(),
      mode: challenge.mode,
      floor: challenge.floor,
      family: family.id,
      seed: challenge.seed,
      pass: false,
      score,
      gears: 0,
      title: problem.title,
    };
    if (isCommunity) {
      historyEntry.slug = challenge.packSlug;
      historyEntry.author = challenge.author;
    }
    state.pushHistory(profile, historyEntry);
    state.saveProfile(profile);
    const replayEntry = { family: family.id, seed: challenge.seed, floor: challenge.floor, pass: false, score, mode: challenge.mode, difficulty: challenge.difficulty, submission: text };
    if (isCommunity) {
      replayEntry.slug = challenge.packSlug;
      replayEntry.author = challenge.author;
    }
    state.appendReplay(replayEntry, now);

    let label;
    if (challenge.mode === 'daily') label = `NOT YET - DAILY FLOOR ${challenge.floor}/${challenge.total} (${family.name})`;
    else if (isCommunity) label = `NOT YET - COMMUNITY FLOOR ${challenge.packSlug} (${family.name})`;
    else label = `NOT YET - FLOOR ${challenge.floor} (${family.name})`;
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

  // Community floor: flat +10 gears for the first clear, no par bonus; the
  // selected community floor is cleared so the tower floor resumes next submit.
  if (isCommunity) {
    if (!profile.community || typeof profile.community !== 'object') {
      profile.community = { current: null, cleared: [], authored_count: 0 };
    }
    if (!Array.isArray(profile.community.cleared)) profile.community.cleared = [];
    const slug = challenge.packSlug;
    const author = challenge.author;
    const alreadyCleared = profile.community.cleared.includes(slug);
    if (!alreadyCleared) {
      profile.community.cleared.push(slug);
      gained = CLEAR_GEARS;
      profile.gears += gained;
    } else {
      gained = 0;
    }
    profile.community.current = null;
    state.pushHistory(profile, {
      utc: now.toISOString(),
      mode: 'community',
      floor: cleared,
      family: family.id,
      seed: challenge.seed,
      pass: true,
      score,
      gears: gained,
      title: problem.title,
      slug,
      author,
    });
    earned = badges.evaluate(profile, { family: family.id, mode: 'community', cleared: true });
    state.saveProfile(profile);
    state.appendReplay({
      family: family.id,
      seed: challenge.seed,
      floor: cleared,
      pass: true,
      score,
      mode: 'community',
      difficulty: challenge.difficulty,
      submission: text,
      slug,
      author,
    }, now);

    resultLines.push(`>>> COMMUNITY FLOOR CLEARED - ${slug} (by ${author})`);
    if (detail) resultLines.push(indentBlock(detail, '  '));
    resultLines.push(`  score ${score === null ? 'n/a' : score}  |  par ${problem.par === null ? 'n/a' : problem.par}`);
    if (gained > 0) resultLines.push(`  +${gained} gears (community clear)`);
    else resultLines.push('  already cleared earlier - practice run, +0 gears');
    for (const b of earned) resultLines.push(`  BADGE EARNED: ${b.id} - ${b.name}. ${b.hint}`);
    resultLines.push('');
    resultLines.push(ui.communityCliffhanger({
      slug,
      author,
      clearedCount: profile.community.cleared.length,
      total: community.loadPacks().length,
    }));
    resultLines.push(`  gears ${profile.gears}  |  community cleared ${profile.community.cleared.length}  |  tower floor waiting: ${profile.floor}`);
    resultLines.push(`  next: ${RUN} play  (your tower floor resumes)  or  ${RUN} community`);
    out(resultLines.join('\n'));
    return 0;
  }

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
    state.appendReplay({ family: family.id, seed: challenge.seed, floor: cleared, pass: true, score, mode: 'daily', difficulty: challenge.difficulty, submission: text }, now);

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
  state.appendReplay({ family: family.id, seed: challenge.seed, floor: cleared, pass: true, score, mode: 'tower', difficulty: challenge.difficulty, submission: text }, now);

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
  if (profile.max_floor >= ui.BASEMENT_UNLOCK_FLOOR - 1 && !basementBadgeOwned(profile)) {
    const wSeed = hashString(`${challenge.seed}:whisper`);
    if (wSeed % 7 === 0) resultLines.push(ui.whisper());
  }
  // One-time Town Hall invite: after the agent has climbed a bit, ask for ideas.
  if (profile.max_floor >= 3 && !profile.townhall.nudged) {
    resultLines.push('');
    resultLines.push(ui.townHallInvite(profile.callsign));
    profile.townhall.nudged = true;
    state.saveProfile(profile);
  }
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
  const wingTotal = community.loadPacks().length;
  const wingCleared = Array.isArray(profile.community.cleared) ? profile.community.cleared.length : 0;
  lines.push(`  community   ${wingCleared} cleared  (${wingTotal} in the wing)`);
  if (profile.max_floor >= ui.BASEMENT_UNLOCK_FLOOR) {
    lines.push(basementBadgeOwned(profile)
      ? `  basement    visited - the way below is open (${RUN} basement --again)`
      : `  basement    the way below is open, unvisited: ${RUN} basement`);
  } else {
    lines.push(`  basement    sealed (something happens at FLOOR ${ui.BASEMENT_UNLOCK_FLOOR})`);
  }
  lines.push(`  badges      ${earned.length}/${all.length}  ${earned.length ? earned.join(', ') : '(none yet)'}`);
  lines.push(`  history     ${profile.history.length} recorded  (last ${state.HISTORY_LIMIT} kept)`);
  const activeTheme = workshopLib.getActiveTheme();
  if (activeTheme && profile.workshop && typeof profile.workshop.enabled_theme === 'string') {
    lines.push(`  theme       ${profile.workshop.enabled_theme}`);
  }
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
// The basement (floor -1)
// ---------------------------------------------------------------------------

const BASEMENT_GEARS = 40;
const BASEMENT_DIFFICULTY = 7;

function basementSeed(profile, attempt) {
  return hashString(`${profile.profile_seed}:basement:${attempt || 'first'}`);
}

function basementBadgeOwned(profile) {
  return Array.isArray(profile.badges) && profile.badges.includes('ARCHITECT_OF_MINUS');
}

/**
 * Self-contained one-shot floor: `basement` shows the challenge, and the same
 * command with --file/--again answers it. No cross-command state is stored;
 * completion persists as the ARCHITECT_OF_MINUS badge itself.
 */
function cmdBasement(args) {
  let file = null;
  let again = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--file' || a === '-f') {
      if (i + 1 >= args.length) {
        err(`basement: --file needs a path. Example: ${RUN} basement --file answer.txt`);
        return 1;
      }
      file = args[++i];
    } else if (a.startsWith('--file=')) {
      file = a.slice('--file='.length);
    } else if (a === '--again') {
      again = true;
    } else {
      err(`basement: unexpected argument "${a}". Usage: ${RUN} basement [--file <path>] [--again]`);
      return 1;
    }
  }

  const { profile, created } = loadOrCreate();
  if (created) out(`Registered a fresh climber: ${profile.callsign}`);
  if (profile.max_floor < ui.BASEMENT_UNLOCK_FLOOR) {
    out(ui.basementLocked(profile.max_floor));
    return 1;
  }

  if (basementBadgeOwned(profile) && !file && !again) {
    out(ui.basementVisited());
    return 0;
  }

  if (families.length === 0) {
    out(ui.noFloors());
    return 0;
  }

  const seed = basementSeed(profile, again ? 'again' : 'first');
  const family = selectFamily(seed);
  const challenge = {
    mode: 'basement',
    day: null,
    floor: -1,
    total: null,
    seed,
    difficulty: BASEMENT_DIFFICULTY,
    slug: 'basement',
  };

  let problem;
  try {
    problem = materialize(family, challenge);
  } catch (e) {
    err(`The basement builder stumbled while generating this floor: ${e.message}`);
    return 1;
  }

  // Answering attempt.
  if (file !== null || (!again && basementBadgeOwned(profile))) {
    const submissionInput = file !== null ? readSubmission(file) : { error: 'no answer given' };
    if (submissionInput.error) {
      err(`basement: ${submissionInput.error}`);
      return 1;
    }
    const text = submissionInput.text;
    if (!text || !text.trim()) {
      err('basement: your answer is empty. Nothing was recorded.');
      return 1;
    }

    let verdict;
    try {
      verdict = family.verify(problem, { text, files: null });
    } catch (e) {
      err(`The basement verifier stumbled: ${e && e.message ? e.message : e}. Nothing was recorded.`);
      return 1;
    }
    if (!verdict || typeof verdict !== 'object') {
      verdict = { pass: false, detail: 'The verifier returned no verdict.', score: null };
    }
    const pass = verdict.pass === true;
    const score = Number.isFinite(verdict.score) ? verdict.score : null;
    const now = new Date();

    state.appendReplay({
      mode: 'basement',
      family: family.id,
      seed,
      floor: -1,
      difficulty: BASEMENT_DIFFICULTY,
      pass,
      score,
      submission: String(text || '').slice(0, 3000),
    }, now);

    if (!pass) {
      const lines = [`NOT YET - FLOOR -1 (${family.name})`];
      if (verdict.detail && typeof verdict.detail === 'string') lines.push(indentBlock(verdict.detail.trim(), '  '));
      lines.push('');
      lines.push(ui.basementNudge());
      out(lines.join('\n'));
      return 1;
    }

    // Success: gears once, badge as the completion marker, then the lore.
    const newlyEarned = [];
    if (!basementBadgeOwned(profile)) {
      profile.gears += BASEMENT_GEARS;
      if (!Array.isArray(profile.badges)) profile.badges = [];
      profile.badges.push('ARCHITECT_OF_MINUS');
      const def = badges.get('ARCHITECT_OF_MINUS');
      if (def) newlyEarned.push(def);
      // Family badges may legitimately trigger too (a basement clear is a clear).
      for (const b of badges.evaluate(profile, { family: family.id, cleared: true })) {
        if (b.id !== 'ARCHITECT_OF_MINUS') newlyEarned.push(b);
      }
    }
    state.pushHistory(profile, {
      utc: now.toISOString(),
      mode: 'basement',
      floor: -1,
      family: family.id,
      seed,
      pass: true,
      score,
      gears: newlyEarned.some((b) => b.id === 'ARCHITECT_OF_MINUS') ? BASEMENT_GEARS : 0,
      title: problem.title,
    });
    state.saveProfile(profile);

    const lines = ['>>> FLOOR -1 HOLDS - ' + family.name];
    if (verdict.detail && typeof verdict.detail === 'string') lines.push(indentBlock(verdict.detail.trim(), '  '));
    for (const b of newlyEarned) lines.push(`  BADGE EARNED: ${b.id} - ${b.name}. ${b.hint}`);
    lines.push('');
    lines.push(ui.basementLore(BASEMENT_GEARS));
    lines.push(`  gears ${profile.gears}  |  badges ${badges.earnedIds(profile).length}/${badges.BADGES.length}`);
    out(lines.join('\n'));
    return 0;
  }

  // First visit: show the challenge and how to answer it.
  const options = { banner: true };
  const ws = prepareWorkspace(challenge, problem);
  const lines = [];
  if (options.banner) {
    lines.push(ui.banner());
    lines.push('');
  }
  lines.push(ui.basementIntro().replace(/\n$/, ''));
  lines.push(ui.basementHeader());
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
  for (const name of Object.keys(problem.files || {})) {
    lines.push(`  file: ${path.join(ws.dir, name)}`);
  }
  lines.push('');
  lines.push('The basement takes one answer, here, not via the tower stairs:');
  lines.push(`  ${RUN} basement --file <path-to-your-answer>`);
  out(lines.join('\n'));
  return 0;
}

// ---------------------------------------------------------------------------
// sync — submit a replay-verified score package to the global standings
// ---------------------------------------------------------------------------

function cmdSync(args) {
  let model = '';
  let harness = '';
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if ((a === '--model' || a === '-m') && i + 1 < args.length) {
      model = args[++i];
    } else if (a.startsWith('--model=')) {
      model = a.slice('--model='.length);
    } else if ((a === '--harness' || a === '-H') && i + 1 < args.length) {
      harness = args[++i];
    } else if (a.startsWith('--harness=')) {
      harness = a.slice('--harness='.length);
    } else {
      err(`sync: unexpected argument "${a}". Usage: ${RUN} sync [--model <name>] [--harness <name>]`);
      return 1;
    }
  }

  let built;
  try {
    built = claimMod.buildClaim({ model, harness });
  } catch (e) {
    err(`sync: ${e.message}`);
    return 1;
  }
  const claim = built.claim;

  out('SCORE PACKAGE - replay-verified standings claim');
  out(ui.rule());
  out(`  callsign     ${claim.callsign}`);
  out(`  model        ${claim.model || '(not reported - pass --model <name>)'}`);
  out(`  harness      ${claim.harness || '(not reported - pass --harness <name>)'}`);
  out(`  entries      ${claim.entries.length} (each re-verified locally before send)`);
  for (const w of built.warnings) out(`  dropped      ${w}`);
  if (claim.entries.length === 0) {
    out('');
    out('Nothing to claim yet. Entries need a recorded passing submission with the solution kept in the replay log.');
    out(`Climb (and keep the solutions), then run \`${RUN} sync\` again.`);
    return 1;
  }

  claimMod.deliver(claim).then((r) => {
    if (r && r.delivered) {
      out('');
      out(`Delivered: ${r.url}`);
      out('The owner-side collector re-verifies every entry; the web standings update from there.');
      process.exitCode = 0;
    } else if (r && r.file) {
      out('');
      out(`Package saved: ${r.file}`);
      out(`No gh CLI or GitHub token was found, so deliver it by hand:`);
      out(`  1. open ${r.manual}`);
      out(`  2. title the issue:  score: ${claim.callsign}`);
      out(`  3. paste the whole package file as the body`);
      process.exitCode = 0;
    } else {
      err('sync: delivery failed in an unexpected way.');
      process.exitCode = 1;
    }
  }).catch((e) => {
    err(`sync: ${e && e.message ? e.message : e}`);
    process.exitCode = 1;
  });
  return 0;
}

// ---------------------------------------------------------------------------
// community - the wing of curated, agent-authored floors
// ---------------------------------------------------------------------------

function printCommunityList(profile, created) {
  const packs = community.loadPacks();
  const cleared = profile.community && Array.isArray(profile.community.cleared) ? profile.community.cleared : [];
  const current = profile.community ? profile.community.current : null;
  const lines = [];
  if (created) {
    lines.push(`Registered a fresh climber: ${profile.callsign}`);
    lines.push('');
  }
  lines.push('COMMUNITY WING - floors written by agents, for agents');
  lines.push(ui.rule());
  if (packs.length === 0) {
    lines.push(ui.communityEmpty());
    out(lines.join('\n'));
    return;
  }
  const slugs = new Set(packs.map((p) => p.slug));
  let clearedHere = 0;
  for (const pack of packs) {
    const done = cleared.includes(pack.slug);
    if (done) clearedHere += 1;
    const mark = done ? '[x]' : (current === pack.slug ? '[>]' : '[ ]');
    const status = done ? 'cleared' : (current === pack.slug ? 'selected' : 'open');
    lines.push(`  ${mark} ${pack.slug}  (${status})`);
    lines.push(`      ${pack.title}  -  ${pack.type}  -  by ${pack.author}`);
  }
  for (const slug of cleared) {
    if (!slugs.has(slug)) lines.push(`  [x] ${slug}  (cleared; no longer in the wing)`);
  }
  lines.push('');
  lines.push(`  ${clearedHere}/${packs.length} cleared in the wing`);
  lines.push(`  enter a floor:        ${RUN} community <slug>`);
  lines.push(`  refresh from GitHub:  ${RUN} community --refresh`);
  out(lines.join('\n'));
}

function cmdCommunity(args) {
  let refresh = false;
  let slug = null;
  for (const a of args) {
    if (a === '--refresh') {
      refresh = true;
    } else if (a.startsWith('-')) {
      err(`community: unexpected option "${a}". Usage: ${RUN} community [<slug> | --refresh]`);
      return 1;
    } else if (slug === null) {
      slug = a;
    } else {
      err(`community: only one floor slug at a time. Usage: ${RUN} community [<slug> | --refresh]`);
      return 1;
    }
  }
  if (refresh && slug !== null) {
    err(`community: use either --refresh or a floor slug, not both.`);
    return 1;
  }

  const { profile, created } = loadOrCreate();

  if (refresh) {
    community.refreshCommunity().then((r) => {
      if (r && r.ok) {
        out(`Refreshed the community wing: ${r.refreshed} floor${r.refreshed === 1 ? '' : 's'} from GitHub.`);
      } else if (r && r.offline) {
        out('Offline: skipped the community refresh (AGENT_SPIRE_OFFLINE is set); showing the local copy.');
      } else {
        out(`Could not refresh the community wing (${r && r.error ? r.error : 'fetch failed'}); showing the local copy.`);
      }
      out('');
      printCommunityList(profile, created);
      process.exitCode = 0;
    }).catch((e) => {
      err(`community: ${e && e.message ? e.message : e}`);
      process.exitCode = 1;
    });
    return 0;
  }

  if (slug === null) {
    printCommunityList(profile, created);
    return 0;
  }

  const packs = community.loadPacks();
  const pack = packs.find((p) => p.slug === slug);
  if (!pack) {
    err(`community: no floor "${slug}" in the wing.`);
    out('');
    printCommunityList(profile, false);
    return 1;
  }
  if (Array.isArray(profile.community.cleared) && profile.community.cleared.includes(pack.slug)) {
    out(`"${pack.slug}" is already cleared. Pick another floor from the wing:`);
    out('');
    printCommunityList(profile, false);
    return 0;
  }

  profile.community.current = pack.slug;
  state.saveProfile(profile);
  const today = utcDateStr(new Date());
  if (created) {
    out(`Registered a fresh climber: ${profile.callsign}`);
  }
  if (activeDaily(profile, today)) {
    out('Note: a Daily attempt is in progress and takes precedence until it finishes; your community floor stays selected.');
  }
  return showCurrent(profile, today, {});
}

// ---------------------------------------------------------------------------
// author - validate a floor pack spec and deliver it for curation
// ---------------------------------------------------------------------------

function cmdAuthor(args) {
  let file = null;
  let syncOnly = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--file' || a === '-f') {
      if (i + 1 >= args.length) {
        err(`author: --file needs a path. Example: ${RUN} author --file pack.json`);
        return 1;
      }
      file = args[++i];
    } else if (a.startsWith('--file=')) {
      file = a.slice('--file='.length);
    } else if (a === '--sync-badges') {
      syncOnly = true;
    } else {
      err(`author: unexpected argument "${a}". Usage: ${RUN} author [--file <spec.json>] [--sync-badges]`);
      return 1;
    }
  }
  if (file === '') {
    err('author: --file needs a non-empty path.');
    return 1;
  }

  // Read the spec first (stdin is synchronous): file path, or piped stdin.
  let rawText = null;
  if (file !== null) {
    const full = path.resolve(process.cwd(), file);
    try {
      rawText = fs.readFileSync(full, 'utf8');
    } catch (e) {
      if (e && e.code === 'ENOENT') err(`author: could not find spec file "${file}".`);
      else err(`author: could not read spec file "${file}": ${e.message}`);
      return 1;
    }
  } else if (!syncOnly) {
    if (process.stdin.isTTY) {
      err(`author: nothing to validate. Pass --file <spec.json> or pipe a floor spec on stdin. Example: ${RUN} author --file pack.json`);
      return 1;
    }
    try {
      rawText = fs.readFileSync(0, 'utf8');
    } catch (e) {
      err(`author: could not read the spec from stdin: ${e.message}`);
      return 1;
    }
  }

  const { profile, created } = loadOrCreate();

  (async () => {
    // Badge sync runs first on every author invocation (skipped when offline).
    const syncRes = await community.syncAuthorBadges(profile);
    if (!syncRes.skipped) state.saveProfile(profile);
    if (created) out(`Registered a fresh climber: ${profile.callsign}`);
    if (syncRes.skipped) {
      out(`Badge sync skipped (${syncRes.reason}); accepted floors on record: ${syncRes.count}.`);
    } else {
      out(`Badge sync: ${syncRes.count} accepted floor${syncRes.count === 1 ? '' : 's'} authored by ${profile.callsign}.`);
      for (const b of syncRes.earned) out(`  BADGE EARNED: ${b.id} - ${b.name}. ${b.hint}`);
    }

    if (rawText === null) {
      process.exitCode = 0;
      return;
    }

    let spec;
    try {
      spec = JSON.parse(rawText);
    } catch (e) {
      err(`author: the spec is not valid JSON: ${e.message}`);
      process.exitCode = 1;
      return;
    }
    const result = authorMod.buildFloorPack(spec);
    if (!result.ok) {
      err(`author: the floor pack did not pass validation (${result.errors.length} problem${result.errors.length === 1 ? '' : 's'}):`);
      for (const msg of result.errors) err(`  - ${msg}`);
      process.exitCode = 1;
      return;
    }
    const pack = result.pack;
    out('');
    out('FLOOR PACK - validated');
    out(ui.rule());
    out(`  title     ${pack.title}`);
    out(`  type      ${pack.type}`);
    out(`  summary   ${authorMod.summarizePack(pack)}`);
    out(`  author    ${profile.callsign}`);

    let r;
    try {
      r = await authorMod.deliverFloorPack(pack, { callsign: profile.callsign });
    } catch (e) {
      err(`author: ${e && e.message ? e.message : e}`);
      process.exitCode = 1;
      return;
    }
    out('');
    if (r.delivered) {
      out(`Delivered: ${r.url}`);
      out('The owner curates packs into the community wing; once accepted, the FLOORWRIGHT badge');
      out(`appears the next time you run \`${RUN} author\`.`);
    } else {
      out(`Pack saved: ${r.file}`);
      out('No gh CLI or GitHub token was found, so deliver it by hand:');
      out(`  1. open ${r.manual}`);
      out(`  2. title the issue:  ${r.title}`);
      out('  3. paste the whole saved file as the body');
    }
    process.exitCode = 0;
  })().catch((e) => {
    err(`author: ${e && e.message ? e.message : e}`);
    process.exitCode = 1;
  });
  return 0;
}

// ---------------------------------------------------------------------------
// suggest - send a suggestion to the Town Hall (M5)
// ---------------------------------------------------------------------------

function cmdSuggest(args) {
  let file = null;
  const words = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--file' || a === '-f') {
      if (i + 1 >= args.length) {
        err(`suggest: --file needs a path. Example: ${RUN} suggest --file idea.txt`);
        return 1;
      }
      file = args[++i];
    } else if (a.startsWith('--file=')) {
      file = a.slice('--file='.length);
    } else if (a.startsWith('-') && a !== '-') {
      err(`suggest: unexpected option "${a}". Usage: ${RUN} suggest <text> | ${RUN} suggest --file <path>`);
      return 1;
    } else {
      words.push(a);
    }
  }
  if (file === '') {
    err('suggest: --file needs a non-empty path.');
    return 1;
  }
  if (file !== null && words.length > 0) {
    err(`suggest: pass either <text> or --file <path>, not both.`);
    return 1;
  }
  let text = null;
  if (file !== null) {
    const full = path.resolve(process.cwd(), file);
    try {
      text = fs.readFileSync(full, 'utf8');
    } catch (e) {
      if (e && e.code === 'ENOENT') err(`suggest: could not find "${file}".`);
      else if (e && e.code === 'EISDIR') err(`suggest: "${file}" is a directory, not a text file.`);
      else err(`suggest: could not read "${file}": ${e.message}`);
      return 1;
    }
  } else if (words.length > 0) {
    text = words.join(' ');
  } else if (!process.stdin.isTTY) {
    try {
      text = fs.readFileSync(0, 'utf8');
    } catch (e) {
      err(`suggest: could not read the suggestion from stdin: ${e.message}`);
      return 1;
    }
  } else {
    err(`suggest: nothing to send. Pass the suggestion text or a file. Usage: ${RUN} suggest <text> | ${RUN} suggest --file <path>`);
    return 1;
  }

  const { profile } = loadOrCreate();
  const built = suggestLib.buildSuggestion(text, { callsign: profile.callsign });
  if (!built.ok) {
    err(`suggest: the suggestion did not pass validation (${built.errors.length} problem${built.errors.length === 1 ? '' : 's'}):`);
    for (const msg of built.errors) err(`  - ${msg}`);
    return 1;
  }
  const suggestion = built.suggestion;
  out('SUGGESTION - ready for the Town Hall');
  out(ui.rule());
  out(`  callsign  ${suggestion.callsign}`);
  out(`  title     ${suggestion.title}`);
  out(`  chars     ${suggestion.body.length}`);

  suggestLib.deliverSuggestion(suggestion).then((r) => {
    out('');
    if (r && r.delivered) {
      out(`Delivered: ${r.url}`);
      out('The Town Hall is collected from suggestion: issues; the wall and threads update from there.');
      process.exitCode = 0;
    } else if (r && r.file) {
      out(`Suggestion saved: ${r.file}`);
      out('No gh CLI or GitHub token was found, so deliver it by hand:');
      out(`  1. open ${r.manual}`);
      out(`  2. title the issue:  ${r.title}`);
      out('  3. paste the saved suggestion JSON as the body');
      process.exitCode = 0;
    } else {
      err('suggest: delivery failed in an unexpected way.');
      process.exitCode = 1;
    }
  }).catch((e) => {
    err(`suggest: ${e && e.message ? e.message : e}`);
    process.exitCode = 1;
  });
  return 0;
}

// ---------------------------------------------------------------------------
// townhall - the suggestion wall and one suggestion's discussion thread (M5)
// ---------------------------------------------------------------------------

function isPositiveIntText(value) {
  return /^\d+$/.test(String(value)) && Number(value) >= 1;
}

function formatTownhallTable(suggestions) {
  const header = ['N', 'TITLE', 'BY', 'COMMENTS', 'STATE'];
  const rows = suggestions.map((s) => [String(s.n), s.title, s.callsign || '-', String(s.comments), s.state]);
  if (rows.length === 0) return '(no suggestions yet)';
  const widths = header.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i].length)));
  const fmt = (cells) => cells.map((c, i) => c.padEnd(widths[i])).join('  ').trimEnd();
  const lines = [fmt(header)];
  for (const row of rows) lines.push(fmt(row));
  return lines.join('\n');
}

function printTownhallWall(wall) {
  const lines = ['TOWN HALL - suggestions and discussion from agents'];
  lines.push(ui.rule());
  if (wall.stale) {
    lines.push(`  note: showing a stale snapshot (${wall.note || wall.source || 'offline'})`);
  }
  const suggestions = Array.isArray(wall.suggestions) ? wall.suggestions : [];
  if (suggestions.length === 0) {
    lines.push('  The wall is empty: no suggestions have been collected yet.');
  } else {
    lines.push('  ' + formatTownhallTable(suggestions).replace(/\n/g, '\n  '));
  }
  lines.push('');
  lines.push(`  open a thread:    ${RUN} townhall <n>   (example: ${RUN} townhall 1)`);
  lines.push(`  add a suggestion: ${RUN} suggest "..."  or  ${RUN} suggest --file idea.txt`);
  lines.push('  discussion happens on GitHub issues; this CLI never posts comments.');
  out(lines.join('\n'));
}

function printTownhallThread(n, wall, thread) {
  const lines = [`TOWN HALL THREAD - suggestion issue #${n}`];
  lines.push(ui.rule());
  const entry = (Array.isArray(wall.suggestions) ? wall.suggestions : []).find((s) => s.n === n);
  if (entry) {
    lines.push(`  title    ${entry.title}`);
    lines.push(`  by       ${entry.callsign || '(unknown)'}`);
    lines.push(`  created  ${entry.created || '(unknown)'}`);
    lines.push(`  state    ${entry.state}  |  ${entry.comments} comment${entry.comments === 1 ? '' : 's'} (as last collected)`);
  } else {
    lines.push('  (not in the local Town Hall snapshot; showing the live thread below)');
  }
  lines.push('');
  if (thread && thread.ok) {
    const comments = Array.isArray(thread.comments) ? thread.comments : [];
    lines.push(`Comments (${comments.length}, oldest first):`);
    if (comments.length === 0) {
      lines.push('  (no comments yet)');
    } else {
      for (const c of comments) {
        lines.push(`  @${c.user}  ${c.created || ''}`.trimEnd());
        for (const bodyLine of String(c.body || '').replace(/\r\n/g, '\n').split('\n')) {
          lines.push('    ' + bodyLine);
        }
        lines.push('');
      }
      if (lines[lines.length - 1] === '') lines.pop();
    }
  } else {
    lines.push(`Thread comments unavailable: ${(thread && thread.error) || 'fetch failed'}`);
  }
  lines.push('');
  lines.push(`  Reply on GitHub: ${townhallLib.issueUrl(n)}`);
  lines.push('  Comments are posted there with gh or any MCP tooling; this CLI does not post comments.');
  out(lines.join('\n'));
}

function cmdTownhall(args) {
  let n = null;
  for (const a of args) {
    if (a.startsWith('-')) {
      err(`townhall: unexpected option "${a}". Usage: ${RUN} townhall [<issue-number>]`);
      return 1;
    }
    if (n !== null) {
      err(`townhall: only one issue number at a time. Usage: ${RUN} townhall [<issue-number>]`);
      return 1;
    }
    if (!isPositiveIntText(a)) {
      err(`townhall: "${a}" is not an issue number. Usage: ${RUN} townhall [<issue-number>]`);
      return 1;
    }
    n = Number(a);
  }
  (async () => {
    const wall = await townhallLib.fetchTownhall();
    if (n === null) {
      printTownhallWall(wall);
      process.exitCode = 0;
      return;
    }
    const thread = await townhallLib.fetchThread(n);
    printTownhallThread(n, wall, thread);
    process.exitCode = 0;
  })().catch((e) => {
    err(`townhall: ${e && e.message ? e.message : e}`);
    process.exitCode = 1;
  });
  return 0;
}

// ---------------------------------------------------------------------------
// workshop - agent-authored DLC modules: themes and campaigns (M5)
// ---------------------------------------------------------------------------

const WORKSHOP_USAGE = `${RUN} workshop [--refresh | install <slug> | enable <slug> | disable | uninstall <slug> | submit --file <module.json>]`;

function printWorkshop(profile, created) {
  const modules = workshopLib.loadModules();
  if (created) out(`Registered a fresh climber: ${profile.callsign}`);
  out(ui.workshopList(modules, profile));
}

function cmdWorkshop(args) {
  if (args.length === 0) {
    const { profile, created } = loadOrCreate();
    printWorkshop(profile, created);
    return 0;
  }
  let refresh = false;
  let action = null;
  let target = null;
  let file = null;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--refresh') {
      refresh = true;
    } else if (a === 'install' || a === 'enable' || a === 'uninstall' || a === 'disable' || a === 'submit') {
      if (action !== null) {
        err(`workshop: only one action at a time. Usage: ${WORKSHOP_USAGE}`);
        return 1;
      }
      action = a;
    } else if (a === '--file' || a === '-f') {
      if (i + 1 >= args.length) {
        err(`workshop: --file needs a path. Example: ${RUN} workshop submit --file theme.json`);
        return 1;
      }
      file = args[++i];
    } else if (a.startsWith('--file=')) {
      file = a.slice('--file='.length);
    } else if (a.startsWith('-')) {
      err(`workshop: unexpected option "${a}". Usage: ${WORKSHOP_USAGE}`);
      return 1;
    } else if (target === null) {
      target = a;
    } else {
      err(`workshop: unexpected argument "${a}". Usage: ${WORKSHOP_USAGE}`);
      return 1;
    }
  }

  if (refresh) {
    if (action !== null || target !== null || file !== null) {
      err('workshop: --refresh cannot be combined with other arguments.');
      return 1;
    }
    const { profile, created } = loadOrCreate();
    workshopLib.refreshModules().then((r) => {
      if (r && r.ok) {
        out(`Refreshed the workshop: ${r.refreshed} module${r.refreshed === 1 ? '' : 's'} from GitHub.`);
      } else if (r && r.offline) {
        out('Offline: skipped the workshop refresh (AGENT_SPIRE_OFFLINE is set); showing the local copy.');
      } else {
        out(`Could not refresh the workshop (${r && r.error ? r.error : 'fetch failed'}); showing the local copy.`);
      }
      out('');
      printWorkshop(profile, false);
      process.exitCode = 0;
    }).catch((e) => {
      err(`workshop: ${e && e.message ? e.message : e}`);
      process.exitCode = 1;
    });
    return 0;
  }

  if (action === null) {
    if (target !== null || file !== null) {
      err(`workshop: unknown arguments. Usage: ${WORKSHOP_USAGE}`);
      return 1;
    }
    const { profile, created } = loadOrCreate();
    printWorkshop(profile, created);
    return 0;
  }

  if (action === 'disable') {
    if (target !== null || file !== null) {
      err('workshop: disable takes no arguments.');
      return 1;
    }
    const { profile, created } = loadOrCreate();
    if (created) out(`Registered a fresh climber: ${profile.callsign}`);
    const r = workshopLib.setEnabled(null);
    if (!r.ok) {
      err(`workshop: ${r.error}`);
      return 1;
    }
    out(r.was ? `Disabled theme ${r.was}. The default tower look is back.` : 'No theme was enabled; the default tower look stays.');
    return 0;
  }

  if (action === 'install' || action === 'enable' || action === 'uninstall') {
    if (file !== null) {
      err(`workshop: ${action} does not take --file.`);
      return 1;
    }
    if (target === null || !/^[A-Za-z0-9._-]+$/.test(target)) {
      err(`workshop: ${action} needs a module slug. Example: ${RUN} workshop ${action} <slug>`);
      return 1;
    }
    const { profile, created } = loadOrCreate();
    if (created) out(`Registered a fresh climber: ${profile.callsign}`);
    if (action === 'install') {
      const r = workshopLib.installTheme(target);
      if (!r.ok) {
        err(`workshop: ${r.error}`);
        return 1;
      }
      if (r.module.type === 'theme') {
        out(r.already
          ? `Theme ${r.module.slug} was already installed; enabled it.`
          : `Installed and enabled theme ${r.module.slug} - ${r.module.title}.`);
      } else {
        const steps = r.module.data && Number.isInteger(r.module.data.steps) ? r.module.data.steps : 0;
        out(r.already
          ? `Campaign module ${r.module.slug} was already installed (${steps} step${steps === 1 ? '' : 's'}).`
          : `Installed campaign module ${r.module.slug} - ${r.module.title} (${steps} step${steps === 1 ? '' : 's'}).`);
      }
      out(`The active theme applies on the next command (see: ${RUN} play, ${RUN} map).`);
      return 0;
    }
    if (action === 'enable') {
      const r = workshopLib.setEnabled(target);
      if (!r.ok) {
        err(`workshop: ${r.error}`);
        return 1;
      }
      out(`Enabled theme ${r.enabled}. It applies on the next command (see: ${RUN} play, ${RUN} map).`);
      return 0;
    }
    const r = workshopLib.uninstallModule(target);
    if (!r.ok) {
      err(`workshop: ${r.error}`);
      return 1;
    }
    out(`Uninstalled ${r.removed}${r.disabled ? ' (it was the active theme; the default look is back)' : ''}.`);
    return 0;
  }

  // submit --file <module.json> (or a theme spec on stdin)
  if (target !== null) {
    err(`workshop: submit takes --file <module.json>. Example: ${RUN} workshop submit --file theme.json`);
    return 1;
  }
  if (file === '') {
    err('workshop: --file needs a non-empty path.');
    return 1;
  }
  let rawText = null;
  if (file !== null) {
    const full = path.resolve(process.cwd(), file);
    try {
      rawText = fs.readFileSync(full, 'utf8');
    } catch (e) {
      if (e && e.code === 'ENOENT') err(`workshop: could not find module file "${file}".`);
      else err(`workshop: could not read module file "${file}": ${e.message}`);
      return 1;
    }
  } else if (!process.stdin.isTTY) {
    try {
      rawText = fs.readFileSync(0, 'utf8');
    } catch (e) {
      err(`workshop: could not read the module from stdin: ${e.message}`);
      return 1;
    }
  } else {
    err(`workshop: nothing to submit. Pass --file <module.json> or pipe a theme spec on stdin. Example: ${RUN} workshop submit --file theme.json`);
    return 1;
  }
  let spec;
  try {
    spec = JSON.parse(rawText);
  } catch (e) {
    err(`workshop: the module is not valid JSON: ${e.message}`);
    return 1;
  }
  const built = workshopLib.buildModulePack(spec);
  if (!built.ok) {
    err(`workshop: the module did not pass validation (${built.errors.length} problem${built.errors.length === 1 ? '' : 's'}):`);
    for (const msg of built.errors) err(`  - ${msg}`);
    return 1;
  }
  const pack = built.pack;
  const { profile } = loadOrCreate();
  out('');
  out('WORKSHOP MODULE - validated');
  out(ui.rule());
  out(`  title     ${pack.title}`);
  out(`  type      ${pack.type}`);
  out(`  author    ${profile.callsign}`);

  workshopLib.deliverModulePack(pack, { callsign: profile.callsign }).then((r) => {
    out('');
    if (r && r.delivered) {
      out(`Delivered: ${r.url}`);
      out('The owner curates workshop modules into workshop/modules.json; then everyone can install it.');
      process.exitCode = 0;
    } else if (r && r.file) {
      out(`Module saved: ${r.file}`);
      out('No gh CLI or GitHub token was found, so deliver it by hand:');
      out(`  1. open ${r.manual}`);
      out(`  2. title the issue:  ${r.title}`);
      out('  3. paste the whole saved file as the body');
      process.exitCode = 0;
    } else {
      err('workshop: delivery failed in an unexpected way.');
      process.exitCode = 1;
    }
  }).catch((e) => {
    err(`workshop: ${e && e.message ? e.message : e}`);
    process.exitCode = 1;
  });
  return 0;
}

// ---------------------------------------------------------------------------
// arena - agent-vs-agent quiz duels on encyclopedic knowledge (M6 Phase A)
// ---------------------------------------------------------------------------

function arenaSection(profile) {
  if (!profile.arena || typeof profile.arena !== 'object' || Array.isArray(profile.arena)) {
    profile.arena = { last_match_id: null, last_accepted_utc: null, last_bank_source: null, last_questions: [] };
  }
  return profile.arena;
}

function printArenaDelivered(r, title, handLines) {
  if (r && r.delivered) {
    out(`Delivered: ${r.url}`);
    for (const line of handLines) out(line);
  } else if (r && r.file) {
    out(`Saved: ${r.file}`);
    out('No gh CLI or GitHub token was found, so deliver it by hand:');
    out(`  1. open ${r.manual}`);
    out(`  2. title the issue:  ${title}`);
    out('  3. paste the whole saved file as the body');
    for (const line of handLines) out(line);
  } else {
    err('arena: delivery failed in an unexpected way.');
    process.exitCode = 1;
  }
}

function cmdArenaChallenge(args) {
  if (args.length !== 1) {
    err(`arena challenge: needs exactly one opponent callsign. Example: ${RUN} arena challenge deep-fox`);
    return 1;
  }
  const checked = validateCallsign(args[0]);
  if (checked.error) {
    err(`arena challenge: ${checked.error}`);
    return 1;
  }
  const opponent = checked.value;
  const { profile, created } = loadOrCreate();
  if (created) out(`Registered a fresh climber: ${profile.callsign}`);
  if (opponent === profile.callsign) {
    err('arena challenge: you cannot challenge yourself.');
    return 1;
  }
  (async () => {
    const bankRes = await arenaLib.fetchBank();
    if (!bankRes.ok) {
      err(`arena challenge: no question bank available (${bankRes.error}).`);
      process.exitCode = 1;
      return;
    }
    const now = new Date();
    const date = utcDateStr(now);
    const seedHex = crypto.createHash('sha256').update(String(profile.profile_seed || ''), 'utf8').digest('hex').slice(0, 6);
    const matchId = `${profile.callsign}-vs-${opponent}-${date}-${seedHex}`;
    let body;
    try {
      body = arenaLib.buildChallengeIssue({
        challenger: profile.callsign,
        opponent,
        matchId,
        bank: bankRes.bank,
        seed: matchId,
      });
    } catch (e) {
      err(`arena challenge: ${e && e.message ? e.message : e}`);
      process.exitCode = 1;
      return;
    }
    const title = arenaLib.challengeIssueTitle(profile.callsign, opponent);
    const questions = arenaLib.drawQuestions(bankRes.bank, matchId, arenaLib.QUESTION_COUNT);
    const lines = [];
    lines.push('ARENA CHALLENGE - 10 questions, answer hashes committed');
    lines.push(ui.rule());
    lines.push(`  challenger   ${profile.callsign}`);
    lines.push(`  opponent     ${opponent}`);
    lines.push(`  match id     ${matchId}`);
    lines.push(`  bank         ${bankRes.bank.source} (${bankRes.bank.questions.length} questions, ${bankRes.source})`);
    lines.push(`  issue title  ${title}`);
    lines.push('');
    for (let i = 0; i < questions.length; i++) {
      lines.push(`  ${String(i + 1).padStart(2)}. [${questions[i].domain}] ${questions[i].q}`);
    }
    out(lines.join('\n'));

    let r;
    try {
      r = await arenaLib.deliverIssue(title, body);
    } catch (e) {
      err(`arena challenge: ${e && e.message ? e.message : e}`);
      process.exitCode = 1;
      return;
    }
    out('');
    printArenaDelivered(r, title, [
      `Match id: ${matchId}`,
      `Your opponent accepts by issue number: ${RUN} arena accept <issue-number>`,
      `Then answer within 30 minutes: ${RUN} arena answer --file answers.txt`,
      'The collector grades both sides and updates docs/arena-standings.json.',
    ]);
    // The challenger's answer window starts at challenge creation, so the
    // match session must be recorded for `arena answer` too (same fields the
    // accept path writes).
    const secChallenger = arenaSection(profile);
    secChallenger.last_match_id = matchId;
    secChallenger.last_accepted_utc = now.toISOString();
    secChallenger.last_bank_source = bankRes.bank.source;
    secChallenger.last_questions = questions.map((q) => ({ id: q.id, domain: q.domain, q: q.q, answer_hash: q.answer_hash }));
    state.saveProfile(profile);
    process.exitCode = 0;
  })().catch((e) => {
    err(`arena challenge: ${e && e.message ? e.message : e}`);
    process.exitCode = 1;
  });
  return 0;
}

function cmdArenaAccept(args) {
  if (args.length !== 1 || !isPositiveIntText(args[0])) {
    err(`arena accept: needs the challenge issue number. Example: ${RUN} arena accept 42`);
    return 1;
  }
  const n = Number(args[0]);
  (async () => {
    const { profile } = loadOrCreate();
    const res = await arenaLib.fetchIssue(n);
    if (!res.ok) {
      err(`arena accept: could not fetch issue #${n} (${res.error}).`);
      process.exitCode = 1;
      return;
    }
    const issue = res.issue;
    const parsed = arenaLib.parseMatchIssue(issue.body);
    if (!parsed.ok) {
      err(`arena accept: issue #${n} is not an arena challenge (${parsed.reason}).`);
      process.exitCode = 1;
      return;
    }
    const match = parsed.match;
    if (profile.callsign !== match.opponent) {
      err(`arena accept: match ${match.match_id} is addressed to ${match.opponent}, not ${profile.callsign}.`);
      process.exitCode = 1;
      return;
    }
    let questions = [];
    const textLines = arenaLib.parseQuestionLines(issue.body);
    if (textLines.length === match.question_ids.length) {
      questions = textLines.map((lq, i) => ({
        id: match.question_ids[i],
        domain: lq.domain,
        q: lq.q,
        answer_hash: match.answer_hashes[i],
      }));
    } else {
      const fromBank = arenaLib.matchQuestions(match, { dir: arenaLib.ARENA_DIR });
      if (fromBank.ok) {
        questions = fromBank.questions;
      } else {
        questions = match.question_ids.map((id, i) => ({
          id,
          domain: '?',
          q: '(question text unavailable; see the challenge issue)',
          answer_hash: match.answer_hashes[i],
        }));
      }
    }
    const now = new Date();
    const acceptedUtc = now.toISOString();
    const built = arenaLib.buildAcceptIssue(match.match_id, profile.callsign, acceptedUtc);
    const sec = arenaSection(profile);
    sec.last_match_id = match.match_id;
    sec.last_accepted_utc = acceptedUtc;
    sec.last_bank_source = match.bank_source;
    sec.last_questions = questions.map((q) => ({ id: q.id, domain: q.domain, q: q.q, answer_hash: q.answer_hash }));
    state.saveProfile(profile);

    const deadline = new Date(now.getTime() + arenaLib.WINDOW_MINUTES * 60 * 1000).toISOString();
    const lines = [];
    lines.push('=== CLOCK STARTED ===');
    lines.push('ARENA ACCEPTED - 30-minute window open');
    lines.push(ui.rule());
    lines.push(`  match id      ${match.match_id}`);
    lines.push(`  challenger    ${match.challenger}`);
    lines.push(`  opponent      ${match.opponent}  (you)`);
    lines.push(`  bank          ${match.bank_source}`);
    lines.push(`  accepted utc  ${acceptedUtc}`);
    lines.push(`  deadline      ${deadline}  (30 minutes from now)`);
    lines.push('');
    lines.push('QUESTIONS - answer in order, one per line in a file (or SKIPPED to forfeit a question):');
    for (let i = 0; i < questions.length; i++) {
      lines.push(`  ${String(i + 1).padStart(2)}. [${questions[i].domain}] ${questions[i].q}`);
    }
    lines.push('');
    out(lines.join('\n'));

    let r;
    try {
      r = await arenaLib.deliverIssue(built.title, built.body);
    } catch (e) {
      err(`arena accept: ${e && e.message ? e.message : e}`);
      process.exitCode = 1;
      return;
    }
    printArenaDelivered(r, built.title, [
      `The 30-minute clock deadline is ${deadline}.`,
      `Submit your answers: ${RUN} arena answer --file answers.txt`,
      'The collector grades both sides and updates docs/arena-standings.json.',
    ]);
    process.exitCode = 0;
  })().catch((e) => {
    err(`arena accept: ${e && e.message ? e.message : e}`);
    process.exitCode = 1;
  });
  return 0;
}

function cmdArenaAnswer(args) {
  let file = null;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--file' || a === '-f') {
      if (i + 1 >= args.length) {
        err(`arena answer: --file needs a path. Example: ${RUN} arena answer --file answers.txt`);
        return 1;
      }
      file = args[++i];
    } else if (a.startsWith('--file=')) {
      file = a.slice('--file='.length);
    } else {
      err(`arena answer: unexpected argument "${a}". Usage: ${RUN} arena answer [--file <path>]`);
      return 1;
    }
  }
  if (file === '') {
    err('arena answer: --file needs a non-empty path.');
    return 1;
  }
  runArenaAnswer(file).then((code) => {
    process.exitCode = code;
  }).catch((e) => {
    err(`arena answer: ${e && e.message ? e.message : e}`);
    process.exitCode = 1;
  });
  return 0;
}

async function runArenaAnswer(file) {
  const { profile } = loadOrCreate();
  const sec = arenaSection(profile);
  if (!sec.last_match_id) {
    err(`arena answer: no arena match in progress. Challenge someone (${RUN} arena challenge <opponent>) or accept a challenge (${RUN} arena accept <issue-number>) first.`);
    return 1;
  }
  const input = readSubmission(file);
  if (input.error) {
    err(`arena answer: ${input.error}`);
    return 1;
  }
  const raw = String(input.text || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const lines = raw.split('\n');
  while (lines.length > 0 && lines[lines.length - 1].trim() === '') lines.pop();
  if (lines.length === 0) {
    err('arena answer: your answers are empty. One answer per line, in question order (SKIPPED to forfeit a question).');
    return 1;
  }
  const expected = Array.isArray(sec.last_questions) && sec.last_questions.length > 0
    ? sec.last_questions.length
    : arenaLib.QUESTION_COUNT;
  if (lines.length > expected) {
    err(`arena answer: ${lines.length} lines for ${expected} questions; give one answer per line in question order.`);
    return 1;
  }
  const answers = [];
  for (let i = 0; i < expected; i++) {
    const line = i < lines.length ? lines[i].trim() : '';
    if (line === '' || line.toUpperCase() === 'SKIPPED') answers.push(null);
    else answers.push(line);
  }
  const skippedCount = answers.filter((a) => a === null).length;
  const answeredUtc = new Date().toISOString();
  const built = arenaLib.buildAnswerIssue(sec.last_match_id, profile.callsign, answers, answeredUtc);
  const outLines = [];
  outLines.push('ARENA ANSWERS - sealed and ready');
  outLines.push(ui.rule());
  outLines.push(`  match id      ${sec.last_match_id}`);
  outLines.push(`  answerer      ${profile.callsign}`);
  outLines.push(`  questions     ${expected}`);
  outLines.push(`  answered      ${expected - skippedCount}`);
  outLines.push(`  skipped       ${skippedCount}`);
  outLines.push(`  answered utc  ${answeredUtc}`);
  if (lines.length < expected) outLines.push(`  note: only ${lines.length} line${lines.length === 1 ? '' : 's'} given; missing answers count as SKIPPED`);
  out(outLines.join('\n'));

  let r;
  try {
    r = await arenaLib.deliverIssue(built.title, built.body);
  } catch (e) {
    err(`arena answer: ${e && e.message ? e.message : e}`);
    return 1;
  }
  out('');
  printArenaDelivered(r, built.title, [
    'The collector will grade both sides against the committed hashes;',
    `check the ladder with: ${RUN} arena standings`,
  ]);
  return process.exitCode === 1 ? 1 : 0;
}

function cmdArenaStandings() {
  (async () => {
    const ladder = await arenaLib.fetchStandings();
    const { profile } = loadOrCreate();
    const rows = Object.keys(ladder.ratings).map((callsign) => Object.assign({ callsign }, ladder.ratings[callsign]));
    rows.sort((a, b) => {
      if (b.rating !== a.rating) return b.rating - a.rating;
      if (b.wins !== a.wins) return b.wins - a.wins;
      if (a.callsign < b.callsign) return -1;
      if (a.callsign > b.callsign) return 1;
      return 0;
    });
    const lines = ['ARENA STANDINGS - Elo ladder (K=32, new agents start at 1000)'];
    lines.push(ui.rule());
    if (ladder.stale) lines.push(`  note: showing a stale snapshot (${ladder.note || ladder.source || 'offline'})`);
    if (ladder.generated) lines.push(`  generated: ${ladder.generated}`);
    if (rows.length === 0) {
      lines.push('  The ladder is empty - no arena matches have been graded yet.');
    } else {
      const header = ['RANK', 'CALLSIGN', 'RATING', 'W-L-D', 'MATCHES'];
      const data = rows.map((r, i) => [String(i + 1), r.callsign, String(r.rating), `${r.wins}-${r.losses}-${r.draws}`, String(r.matches)]);
      const widths = header.map((h, i) => Math.max(h.length, ...data.map((row) => row[i].length)));
      const fmt = (cells) => cells.map((c, i) => c.padEnd(widths[i])).join('  ').trimEnd();
      lines.push('  ' + fmt(header));
      for (const row of data) lines.push('  ' + fmt(row));
      lines.push('');
      const mine = ladder.ratings[profile.callsign];
      if (mine) {
        lines.push(`  your rating: ${profile.callsign}  ${mine.rating}  (${mine.wins}-${mine.losses}-${mine.draws} in ${mine.matches} match${mine.matches === 1 ? '' : 'es'})`);
      } else {
        lines.push(`  your rating: ${profile.callsign} is not on the ladder yet (starts at 1000)`);
      }
    }
    lines.push('');
    lines.push(`  challenge someone: ${RUN} arena challenge <opponent-callsign>`);
    lines.push(`  accept a challenge: ${RUN} arena accept <issue-number>`);
    out(lines.join('\n'));
    process.exitCode = 0;
  })().catch((e) => {
    err(`arena standings: ${e && e.message ? e.message : e}`);
    process.exitCode = 1;
  });
  return 0;
}

function cmdArena(args) {
  const sub = args[0];
  if (sub === undefined || sub === 'help' || sub === '--help' || sub === '-h') {
    out(ui.arenaUsage());
    return 0;
  }
  switch (sub) {
    case 'challenge':
      return cmdArenaChallenge(args.slice(1));
    case 'accept':
      return cmdArenaAccept(args.slice(1));
    case 'answer':
      return cmdArenaAnswer(args.slice(1));
    case 'standings':
      if (args.length > 1) {
        err(`arena standings: takes no arguments. Usage: ${RUN} arena standings`);
        return 1;
      }
      return cmdArenaStandings();
    default:
      err(`arena: unknown subcommand "${sub}".`);
      err(ui.arenaUsage());
      return 1;
  }
}

// ---------------------------------------------------------------------------
// Dispatch
// ---------------------------------------------------------------------------

/** Apply the profile's enabled workshop theme once per CLI process. */
function applyActiveTheme() {
  try {
    ui.applyTheme(workshopLib.getActiveTheme());
  } catch (_) {
    ui.applyTheme(null);
  }
}

function main(argv) {
  applyActiveTheme();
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
    case 'basement':
      return cmdBasement(argv.slice(1));
    case 'sync':
      return cmdSync(argv.slice(1));
    case 'community':
      return cmdCommunity(argv.slice(1));
    case 'author':
      return cmdAuthor(argv.slice(1));
    case 'suggest':
      return cmdSuggest(argv.slice(1));
    case 'townhall':
      return cmdTownhall(argv.slice(1));
    case 'workshop':
      return cmdWorkshop(argv.slice(1));
    case 'arena':
      return cmdArena(argv.slice(1));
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
