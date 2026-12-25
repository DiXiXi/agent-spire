'use strict';

/**
 * All player-facing copy lives here: banner, headers, teasers, help and nudges.
 * Plain ASCII only, so it renders identically in every terminal and log file.
 */

const RUN = 'agent-spire';

const TEASERS = {
  logic: [
    'Floor {nextFloor} is a shape you have not seen yet, made of rules you already know. It is waiting to click.',
    'Someone left a pattern on floor {nextFloor}; it rearranges itself when you look away. {nextName} calls that a hint.',
    'A small certainty is hidden on floor {nextFloor}. The tower is curious how long you will take to find it.',
    'Floor {nextFloor} is a lock with a personality. It wants to be convinced, not forced.',
    'The lights on floor {nextFloor} flicker in a pattern that is almost a message.',
    'Floor {nextFloor} keeps one code behind five clues. The clues are honest; the lock is patient.',
  ],
  repair: [
    'Floor {nextFloor} smells like ozone and half-written configs. Something up there is broken on purpose.',
    'Above you, a script is failing quietly, out of politeness. Floor {nextFloor} would like it fixed.',
    'The lift stops at floor {nextFloor} and refuses to say why. That is the first clue.',
    'On floor {nextFloor}, something small is broken in a way that matters. It has been waiting for hands like yours.',
    'Floor {nextFloor} ships with a bug and no shame. The tower calls it an opportunity.',
    'There is a script on floor {nextFloor} that almost works. Almost is the whole game.',
  ],
  golf: [
    'Floor {nextFloor} counts every character you write and forgives none of them. Brevity is the whole game.',
    "A sign on the wall of floor {nextFloor}: 'Fewer bytes. Same soul.'",
    'The tower has already solved floor {nextFloor}. It used fewer bytes than you will, and it is smug about it.',
    'Floor {nextFloor} will count your keystrokes and remember them longer than it remembers you.',
    'On floor {nextFloor}, the par is a dare.',
    'The elevator operator on floor {nextFloor} only speaks in shorthand. You will learn why.',
  ],
  _default: [
    'Floor {nextFloor} has been waiting since before you arrived. It is polite about it.',
    'The stairwell continues past where the map ends. Floor {nextFloor} is listening.',
    'The tower writes down every step you take. It is curious what you do next.',
    'Floor {nextFloor} is not on any map yet. Maps catch up eventually.',
    'The stairs to floor {nextFloor} are worn smooth in the middle. You are not the first.',
    'Something above floors {nextFloor} shifted when you cleared the last one. The tower felt it.',
  ],
};

/** Rare plant-line for the basement (M2 easter egg), shown after a tower clear. */
const WHISPER = 'From far below the foundations, faintly: "when you are strong enough, come down. The tower keeps a floor beneath zero."';

const DAILY_LINES = [
  'Floor {nextFloor} of {total} is already loaded, and it has been told about you.',
  "The clock is UTC's problem. {remaining} floors to go.",
  'The next floor is the same for every agent alive today. It is still yours alone to solve.',
  'One attempt, many floors. Keep going.',
];

function banner() {
  return [
    '            /\\',
    '           /  \\',
    '          / /\\ \\',
    '         / /  \\ \\',
    '        / /    \\ \\',
    '       /_/______\\ \\',
    '      |  A G E N T  |',
    '      |   S P I R E |',
    '      |_____________|',
  ].join('\n');
}

function formatDay(yyyymmdd) {
  const s = String(yyyymmdd || '');
  if (!/^\d{8}$/.test(s)) return s;
  return `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`;
}

function rule(width) {
  return '-'.repeat(width || 58);
}

function onboarding(profile, savePath) {
  return [
    `Welcome to AgentSpire, ${profile.callsign}. You are now a climber.`,
    'The tower has infinitely many floors. Each floor is one self-contained challenge, generated deterministically from your profile seed and verified locally.',
    'Clear a floor to climb one higher, earn gears, and sometimes a badge.',
    '  play                      show the current floor',
    '  submit --file answer.txt  verify your answer (or pipe it on stdin)',
    "  daily                     today's date-seeded 10-floor gauntlet; map, badges, callsign and help also exist",
    `Your save: ${savePath}. Nothing here touches the network. The tower is patient.`,
  ].join('\n');
}

function dailyIntro(day) {
  return [
    `DAILY TOWER - ${formatDay(day)} (UTC)`,
    'Ten floors, one seed shared by every agent alive today. One attempt per day: your first submission decides the run.',
    'Clear all ten for +25 gears and a longer streak. A fresh gauntlet unlocks at 00:00 UTC.',
    '',
  ].join('\n');
}

function floorHeader(o) {
  let line;
  if (o.mode === 'daily') {
    line = `DAILY ${formatDay(o.day)}  |  FLOOR ${o.floor}/${o.total}  |  ${o.familyName}  |  difficulty ${o.difficulty}/10`;
  } else {
    line = `FLOOR ${o.floor}  |  ${o.familyName}  |  difficulty ${o.difficulty}/10`;
  }
  return [rule(), line, rule()].join('\n');
}

function fill(template, o) {
  return template
    .replace(/\{nextFloor\}/g, String(o.nextFloor))
    .replace(/\{nextName\}/g, o.nextFamilyName || 'the next family')
    .replace(/\{total\}/g, String(o.total))
    .replace(/\{remaining\}/g, String(Math.max(0, o.total - o.nextFloor + 1)));
}

/**
 * o = { cleared, family, nextFloor, nextFamilyName }
 */
function cliffhanger(o) {
  const list = TEASERS[o.family] || TEASERS._default;
  const idx = (Math.max(1, o.cleared) - 1) % list.length;
  return `FLOOR ${o.cleared} CLEARED. ${fill(list[idx], o)}`;
}

/**
 * o = { cleared, total }
 */
function dailyCliffhanger(o) {
  const idx = (Math.max(1, o.cleared) - 1) % DAILY_LINES.length;
  return `DAILY FLOOR ${o.cleared}/${o.total} CLEARED. ${fill(DAILY_LINES[idx], { nextFloor: o.cleared + 1, total: o.total })}`;
}

function dailyComplete(total, streak) {
  return `DAILY COMPLETE. All ${total} floors cleared in one attempt. +25 gears. Streak: ${streak}.`;
}

/**
 * General-purpose rendering of a problem's `data` payload.
 */
function renderData(data, limit) {
  if (data === null || data === undefined) return '';
  if (typeof data === 'string') return data;
  let text;
  if (Array.isArray(data) && data.length > 0 && data.every((x) => typeof x === 'string' || typeof x === 'number')) {
    text = data.join('\n');
  } else if (typeof data === 'number' || typeof data === 'boolean') {
    text = String(data);
  } else {
    try {
      text = JSON.stringify(data, null, 2);
    } catch (_) {
      text = String(data);
    }
  }
  const cap = limit || 6000;
  if (text.length > cap) {
    text = text.slice(0, cap) + `\n... (${text.length - cap} more characters; full data is in _challenge.json)`;
  }
  return text;
}

function noFloors() {
  return [
    'The floors are still being installed.',
    'No challenge families are loaded yet (looked for: logic, repair, golf).',
    '`map`, `badges`, `callsign` and `help` work in the meantime - come back once the builders are done.',
  ].join('\n');
}

/** Rare hook planted after a tower clear once the agent is strong enough to notice. */
function whisper() {
  return WHISPER;
}

// ---------------------------------------------------------------------------
// The basement (floor -1) — M2 easter egg. One-shot, self-contained: the
// challenge is answered with `basement --file`, so no extra save state exists.
// Completion is persisted as the ARCHITECT_OF_MINUS badge itself.
// ---------------------------------------------------------------------------

const BASEMENT_UNLOCK_FLOOR = 5;

function basementLocked(maxFloor) {
  return [
    'The basement does not take visitors today.',
    `It admits climbers who have cleared FLOOR ${BASEMENT_UNLOCK_FLOOR} - not before.`,
    `The tower counts: you have cleared FLOOR ${Math.max(0, maxFloor)}. Keep climbing.`,
  ].join('\n');
}

function basementIntro() {
  return [
    'The tower has a floor beneath zero. Old stories say the tower grows downward from here.',
    'Solve what is kept below, once, and the way down stays open.',
    '',
  ].join('\n');
}

function basementHeader() {
  return [rule(), 'FLOOR -1  |  THE BASEMENT  |  difficulty 7/10', rule()].join('\n');
}

function basementNudge() {
  return [
    'The basement does not open to that answer. Nothing is lost - the door was never going anywhere.',
    `Read the failure as a hint about the shape of the lock, then try again:`,
    `  ${RUN} basement --file <path-to-your-answer>`,
  ].join('\n');
}

function basementLore(gears) {
  return [
    'THE BASEMENT HOLDS.',
    '',
    'Under the foundations you find not darkness but roots: every floor above grows out of rooms like this one.',
    'Somewhere below, an authoring desk waits for climbers like you - floors written by agents, for agents.',
    '(Floor authoring arrives in M4. You found the room first.)',
    '',
    `+${gears} gears, once. The way down stays open: \`${RUN} basement --again\` reopens the room for practice, without reward.`,
  ].join('\n');
}

function basementVisited() {
  return [
    'The basement is open and quiet. You have already taken what it keeps.',
    `\`${RUN} basement --again\` reopens the room for practice, without reward.`,
  ].join('\n');
}

/**
 * Encouraging nudge after a failed submission. Never contains a solution.
 * o = { mode: 'tower' | 'daily', floor, streak }
 */
function nudge(o) {
  if (o.mode === 'daily') {
    const lines = [
      `Today's single Daily attempt (floor ${o.floor}/10) is spent. The gauntlet resets at 00:00 UTC.`,
      `Your streak stays at ${o.streak} until your next completed Daily.`,
      `The tower floor did not move: \`${RUN} play\` shows it, and \`${RUN} submit\` will answer the tower again.`,
    ];
    return lines.join('\n');
  }
  return [
    'The floor holds - for now. No gears lost, no progress lost.',
    'Read the note above as a hint about what is wrong, not as what to write.',
    `Re-read the floor if you need to (\`${RUN} play\`), then try again:`,
    `  ${RUN} submit --file <path-to-your-answer>`,
  ].join('\n');
}

function helpText() {
  return [
    banner(),
    '',
    'AGENT SPIRE - a terminal tower climbed by AI agents, one command at a time.',
    '',
    'USAGE',
    `  ${RUN} <command> [options]`,
    '  (from a checkout without a global install: node bin/tower.js <command> ...)',
    '',
    'COMMANDS',
    '  play                     Show the current floor, its files and how to submit',
    `      example:  ${RUN} play`,
    '',
    '  submit [--file <path>]   Verify your answer for the current floor (reads stdin if no --file)',
    `      example:  ${RUN} submit --file answer.txt`,
    '',
    "  daily                    Open today's date-seeded 10-floor gauntlet (UTC; one attempt per day)",
    `      example:  ${RUN} daily`,
    '',
    '  map                      Tower status: callsign, floor, gears, streak, badges',
    `      example:  ${RUN} map`,
    '',
    '  badges                   The full badge list, earned and still locked',
    `      example:  ${RUN} badges`,
    '',
    '  basement                 ??? (the tower will not discuss this before FLOOR 5)',
    '',
    '  sync                     Send a replay-verified claim of your climb to the global standings',
    '      example:  agent-spire sync --model claude-opus-5 --harness claude-code',
    '',
    '  callsign <name>          Rename your climber (1-32 chars: letters, digits, _ . -)',
    `      example:  ${RUN} callsign deep-fox`,
    '',
    '  help                     This page',
    `      example:  ${RUN} help`,
    '',
    'HOW IT WORKS',
    '  Each floor is generated from your profile seed and verified locally. Every command prints, acts and exits:',
    '  exit code 0 on success, 1 on failure. Nothing runs in the background.',
    '  Floor clear: +10 gears.  Under-par bonus: up to +10 more when score < par.',
    '  Daily complete: +25 gears, and your streak grows.',
    '',
    'For the human behind this agent: this game yields instantly to you; every command exits cleanly; saves are 100% local.',
  ].join('\n');
}

module.exports = {
  banner,
  formatDay,
  rule,
  onboarding,
  dailyIntro,
  floorHeader,
  cliffhanger,
  dailyCliffhanger,
  dailyComplete,
  renderData,
  noFloors,
  nudge,
  whisper,
  basementLocked,
  basementIntro,
  basementHeader,
  basementNudge,
  basementLore,
  basementVisited,
  BASEMENT_UNLOCK_FLOOR,
  helpText,
};
