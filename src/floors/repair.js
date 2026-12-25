'use strict';

// System-repair challenge family: a small Node.js script is broken by one
// seeded bug; the player submits the full corrected file content.
// Verification runs the submission ONLY in a child process (node harness.js
// in a fresh temp directory), each script invocation with a 5 second timeout.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { mulberry32, intBetween, pick } = require('../rng');

const SCRIPT_NAME = 'broken.js';
const CASE_TIMEOUT_MS = 5000;

function clampDifficulty(difficulty) {
  const d = Math.floor(Number(difficulty));
  if (!Number.isFinite(d)) return 1;
  return Math.max(1, Math.min(10, d));
}

function seedToUint(seed) {
  const n = Number(seed);
  if (!Number.isFinite(n)) return 1;
  return (Math.floor(n) >>> 0) ^ 0x9e3779b9;
}

function lines(arr) {
  return arr.join('\n') + '\n';
}

// Normalise line endings of generated example inputs to LF.
function lf(s) {
  return s.replace(/\r\n/g, '\n');
}

// The example (index 0) never ends with a newline, and every third generated
// case is also left unterminated. This keeps "last line dropped" off-by-one
// loop bugs observable (split(/\r?\n/) would otherwise end in an empty element).
function withoutTrailingNewline(input, index) {
  if (index === 0 || index % 3 === 1) return input.replace(/\n+$/, '');
  return input;
}

// ---------------------------------------------------------------------------
// Template 1: word statistics
// ---------------------------------------------------------------------------

const WORDS_GOLD = lines([
  "'use strict';",
  '',
  '// Word statistics: reads text from stdin and prints a summary.',
  "const input = require('fs').readFileSync(0, 'utf8');",
  '',
  'function isLong(word) {',
  '  return word.length >= 5;',
  '}',
  '',
  'function comesFirst(a, b) {',
  '  return a < b;',
  '}',
  '',
  'function summarize(text) {',
  '  const words = [];',
  '  const lines = text.split(/\\r?\\n/);',
  '  for (let i = 0; i < lines.length; i++) {',
  '    const trimmed = lines[i].trim();',
  "    if (trimmed === '') continue;",
  "    for (const w of trimmed.toLowerCase().split(/\\s+/)) {",
  '      words.push(w);',
  '    }',
  '  }',
  '  let longCount = 0;',
  '  const freq = new Map();',
  '  for (let i = 0; i < words.length; i++) {',
  '    const w = words[i];',
  '    if (isLong(w)) longCount++;',
  '    freq.set(w, (freq.get(w) || 0) + 1);',
  '  }',
  "  let top = '(none)';",
  '  let topCount = 0;',
  '  for (const [w, n] of freq) {',
  '    if (n > topCount || (n === topCount && comesFirst(w, top))) {',
  '      top = w;',
  '      topCount = n;',
  '    }',
  '  }',
  '  return { total: words.length, long: longCount, top };',
  '}',
  '',
  'const result = summarize(input);',
  'process.stdout.write(`words: ${result.total}\\nlong: ${result.long}\\ntop: ${result.top}\\n`);',
]);

const WORDS_EXAMPLE = [
  'apple zebra',
  'zebra fox jumps',
  'apple sleeps zebra apple',
  'quick brown fox lazy dog',
].join('\n');

const WORDS_VOCAB = [
  'zebra', 'apple', 'fox', 'jumps', 'sleeps', 'quick', 'brown', 'lazy', 'dog',
  'pear', 'plum', 'kiwi', 'mango', 'delta', 'code', 'agent', 'floor', 'tower',
  'data', 'test', 'spire', 'light', 'golf', 'bytes', 'cat', 'sun', 'river',
];

function wordsGold(input) {
  const words = [];
  for (const line of lf(String(input)).split('\n')) {
    const trimmed = line.trim();
    if (trimmed === '') continue;
    for (const w of trimmed.toLowerCase().split(/\s+/)) words.push(w);
  }
  let long = 0;
  const freq = new Map();
  for (const w of words) {
    if (w.length >= 5) long++;
    freq.set(w, (freq.get(w) || 0) + 1);
  }
  let top = '(none)';
  let topCount = 0;
  for (const [w, n] of freq) {
    if (n > topCount || (n === topCount && w < top)) {
      top = w;
      topCount = n;
    }
  }
  return `words: ${words.length}\nlong: ${long}\ntop: ${top}\n`;
}

function wordsCases(next, difficulty) {
  const cases = [WORDS_EXAMPLE];
  cases.push('');
  cases.push('   \n\t\n\n');
  cases.push('aaaaa\n');
  cases.push('pear pear\nplum plum\nkiwi kiwi\n');
  cases.push('Alpha\tbeta   alpha\nALPHA gamma\n');
  const total = 3 + difficulty;
  while (cases.length < total) {
    const lineCount = intBetween(next, 1, 4);
    const out = [];
    for (let l = 0; l < lineCount; l++) {
      const wordCount = intBetween(next, 1, 6);
      const ws = [];
      for (let k = 0; k < wordCount; k++) {
        let w = pick(next, WORDS_VOCAB);
        if (next() < 0.15) w = w.toUpperCase();
        ws.push(w);
      }
      out.push(ws.join(next() < 0.2 ? '  ' : ' '));
      if (next() < 0.15) out.push('   ');
    }
    let text = out.join('\n') + '\n';
    // Occasionally create a deliberate top-word tie.
    if (next() < 0.3) {
      const a = pick(next, WORDS_VOCAB);
      const b = pick(next, WORDS_VOCAB);
      if (a !== b) text += `${b} ${a}\n${b} ${a}\n`;
    }
    cases.push(text);
  }
  return cases.slice(0, total).map((input, i) => {
    const inp = withoutTrailingNewline(input, i);
    return { input: inp, expected: wordsGold(inp) };
  });
}

// ---------------------------------------------------------------------------
// Template 2: log parsing
// ---------------------------------------------------------------------------

const LOG_GOLD = lines([
  "'use strict';",
  '',
  '// Log summary: reads "LEVEL message" lines from stdin.',
  "const input = require('fs').readFileSync(0, 'utf8');",
  '',
  "const LEVELS = ['ERROR', 'WARN', 'INFO'];",
  '',
  'function parseLine(line) {',
  '  const trimmed = line.trim();',
  '  const match = /^(\\S+)\\s+(.*)$/.exec(trimmed);',
  "  if (!match) return { level: trimmed.toUpperCase(), message: '' };",
  '  return { level: match[1].toUpperCase(), message: match[2].trim() };',
  '}',
  '',
  'function formatCount(label, value) {',
  '  return `${label}: ${value}`;',
  '}',
  '',
  'function summarize(text) {',
  '  const counts = { ERROR: 0, WARN: 0, INFO: 0 };',
  "  let lastError = '(none)';",
  '  const lines = text.split(/\\r?\\n/);',
  '  for (let i = 0; i < lines.length; i++) {',
  '    const raw = lines[i].trim();',
  "    if (raw === '') continue;",
  '    const { level, message } = parseLine(lines[i]);',
  '    if (counts[level] !== undefined) {',
  '      counts[level] += 1;',
  "      if (level === 'ERROR') lastError = message;",
  '    }',
  '  }',
  '  return { counts, lastError };',
  '}',
  '',
  'const result = summarize(input);',
  'const out = LEVELS.map((lv) => formatCount(lv, result.counts[lv])).join(\'\\n\');',
  'process.stdout.write(out + `\\nlast: ${result.lastError}\\n`);',
]);

const LOG_EXAMPLE = [
  'INFO server started',
  'DEBUG noisy detail',
  'WARN disk usage 81%',
  'ERROR cannot open /etc/app.conf',
  'info retry attempt 1',
  'WARN retry succeeded',
  'ERROR timeout contacting db',
  'INFO done',
].join('\n');

const LOG_LEVELS = ['ERROR', 'WARN', 'INFO', 'DEBUG', 'error', 'warn', 'info', 'Trace'];
const LOG_WORDS = ['disk', 'full', 'retry', 'ok', 'timeout', 'db', 'cache', 'miss', 'user', 'login', 'slow', 'query', 'port', 'busy', 'done'];

function logGold(input) {
  const counts = { ERROR: 0, WARN: 0, INFO: 0 };
  let lastError = '(none)';
  for (const line of lf(String(input)).split('\n')) {
    const trimmed = line.trim();
    if (trimmed === '') continue;
    const m = /^(\S+)\s+(.*)$/.exec(trimmed);
    const level = (m ? m[1] : trimmed).toUpperCase();
    const message = m ? m[2].trim() : '';
    if (counts[level] !== undefined) {
      counts[level] += 1;
      if (level === 'ERROR') lastError = message;
    }
  }
  return `ERROR: ${counts.ERROR}\nWARN: ${counts.WARN}\nINFO: ${counts.INFO}\nlast: ${lastError}\n`;
}

function logCases(next, difficulty) {
  const cases = [LOG_EXAMPLE];
  cases.push('');
  cases.push('ERROR\nWARN\nINFO\n');
  cases.push('INFO nothing\nWARN nothing\n');
  cases.push('  ERROR   spaced   out  \n');
  cases.push('debug x\ntrace y\nwarn lower\n');
  cases.push('ERROR first\nINFO mid\nERROR second try\n');
  const total = 3 + difficulty;
  while (cases.length < total) {
    const lineCount = intBetween(next, 2, 6);
    const out = [];
    for (let l = 0; l < lineCount; l++) {
      const level = pick(next, LOG_LEVELS);
      const msgWords = intBetween(next, 0, 3);
      const ws = [];
      for (let k = 0; k < msgWords; k++) ws.push(pick(next, LOG_WORDS));
      const sep = next() < 0.15 ? '   ' : ' ';
      out.push(msgWords === 0 ? level : level + sep + ws.join(' '));
      if (next() < 0.15) out.push('   ');
    }
    cases.push(out.join('\n') + '\n');
  }
  return cases.slice(0, total).map((input, i) => {
    const inp = withoutTrailingNewline(input, i);
    return { input: inp, expected: logGold(inp) };
  });
}

// ---------------------------------------------------------------------------
// Template 3: filename normalising
// ---------------------------------------------------------------------------

const NAMES_GOLD = lines([
  "'use strict';",
  '',
  '// Filename normalizer: reads one filename per line from stdin.',
  "const input = require('fs').readFileSync(0, 'utf8');",
  '',
  'function hasSuffix(name, ext) {',
  '  return name.endsWith(ext);',
  '}',
  '',
  'function normalizeName(raw) {',
  "  let name = raw.trim().replace(/\\s+/g, '_').toLowerCase();",
  "  if (!hasSuffix(name, '.txt')) {",
  "    name = name + '.txt';",
  '  }',
  '  return name;',
  '}',
  '',
  'function normalizeAll(text) {',
  '  const names = [];',
  '  const lines = text.split(/\\r?\\n/);',
  '  for (let i = 0; i < lines.length; i++) {',
  '    const line = lines[i].trim();',
  "    if (line === '') continue;",
  '    names.push(normalizeName(line));',
  '  }',
  "  return names.join('\\n') + (names.length ? '\\n' : '');",
  '}',
  '',
  'process.stdout.write(normalizeAll(input));',
]);

const NAMES_EXAMPLE = [
  '  Report Final 2026.DOC',
  'my   Notes.txt',
  '  budget.FINAL.TXT  ',
  'plain',
].join('\n');

const NAME_WORDS = ['report', 'final', 'notes', 'budget', 'photo', 'draft', 'data', 'agent', 'floor', 'tower', 'log', 'summary', 'v2', '2026', 'q1'];
const NAME_EXTS = ['.txt', '.TXT', '.Txt', '.md', '.doc', '.json', ''];

function namesGold(input) {
  const names = [];
  for (const line of lf(String(input)).split('\n')) {
    const trimmed = line.trim();
    if (trimmed === '') continue;
    let name = trimmed.replace(/\s+/g, '_').toLowerCase();
    if (!name.endsWith('.txt')) name += '.txt';
    names.push(name);
  }
  return names.join('\n') + (names.length ? '\n' : '');
}

function namesCases(next, difficulty) {
  const cases = [NAMES_EXAMPLE];
  cases.push('');
  cases.push('   \n\t\n');
  cases.push('.txt\n');
  cases.push('MiXeD   CaSe\n');
  cases.push('a\t\tb.txt\nc  d.TXT\n');
  const total = 3 + difficulty;
  while (cases.length < total) {
    const lineCount = intBetween(next, 1, 5);
    const out = [];
    for (let l = 0; l < lineCount; l++) {
      const wordCount = intBetween(next, 1, 3);
      const parts = [];
      for (let k = 0; k < wordCount; k++) {
        let w = pick(next, NAME_WORDS);
        const r = next();
        if (r < 0.2) w = w.toUpperCase();
        else if (r < 0.35) w = w[0].toUpperCase() + w.slice(1);
        parts.push(w);
      }
      const sep = next() < 0.35 ? '  ' : ' ';
      let name = parts.join(sep) + pick(next, NAME_EXTS);
      if (next() < 0.25) name = '  ' + name;
      if (next() < 0.25) name = name + '  ';
      out.push(name);
      if (next() < 0.15) out.push('   ');
    }
    cases.push(out.join('\n') + '\n');
  }
  return cases.slice(0, total).map((input, i) => {
    const inp = withoutTrailingNewline(input, i);
    return { input: inp, expected: namesGold(inp) };
  });
}

// ---------------------------------------------------------------------------
// Template registry
// ---------------------------------------------------------------------------

const TEMPLATES = [
  {
    id: 'wordstats',
    name: 'WORD STATS',
    gold: WORDS_GOLD,
    example: WORDS_EXAMPLE,
    goldOutput: wordsGold,
    cases: wordsCases,
    bugs: [
      {
        id: 'offbyone_lines',
        kind: 'off-by-one loop bound',
        find: 'for (let i = 0; i < lines.length; i++) {',
        replace: 'for (let i = 0; i < lines.length - 1; i++) {',
      },
      {
        id: 'wrong_threshold',
        kind: 'wrong comparison operator',
        find: 'return word.length >= 5;',
        replace: 'return word.length > 5;',
      },
      {
        id: 'swapped_args',
        kind: 'swapped function arguments',
        find: 'comesFirst(w, top)',
        replace: 'comesFirst(top, w)',
      },
      {
        id: 'wrong_top_compare',
        kind: 'wrong comparison operator',
        find: 'if (n > topCount || (n === topCount && comesFirst(w, top))) {',
        replace: 'if (n >= topCount || (n === topCount && comesFirst(w, top))) {',
      },
    ],
    spec: [
      'Intended behaviour of broken.js (word statistics):',
      '- Read all of stdin as UTF-8 text (it may be empty). Lines are separated by \\n (\\r\\n is also accepted).',
      '- Ignore blank or whitespace-only lines. Split every other line into words on runs of whitespace.',
      '- Words are compared case-insensitively: lowercase each word first.',
      '- Print exactly three lines, each terminated by \\n:',
      '    words: <total number of words>',
      '    long: <number of words with length >= 5>',
      '    top: <most frequent word; ties are broken alphabetically, smallest word first>',
      '- If there are no words at all, print "top: (none)".',
    ],
  },
  {
    id: 'logparse',
    name: 'LOG PARSER',
    gold: LOG_GOLD,
    example: LOG_EXAMPLE,
    goldOutput: logGold,
    cases: logCases,
    bugs: [
      {
        id: 'offbyone_lines',
        kind: 'off-by-one loop bound',
        find: 'for (let i = 0; i < lines.length; i++) {',
        replace: 'for (let i = 0; i < lines.length - 1; i++) {',
      },
      {
        id: 'swapped_args',
        kind: 'swapped function arguments',
        find: 'formatCount(lv, result.counts[lv])',
        replace: 'formatCount(result.counts[lv], lv)',
      },
      {
        id: 'wrong_level_compare',
        kind: 'wrong comparison',
        find: "if (level === 'ERROR') lastError = message;",
        replace: "if (level === 'WARN') lastError = message;",
      },
      {
        id: 'wrong_empty_compare',
        kind: 'wrong comparison operator',
        find: "if (raw === '') continue;",
        replace: "if (raw !== '') continue;",
      },
    ],
    spec: [
      'Intended behaviour of broken.js (log parser):',
      '- Read all of stdin as UTF-8 text. Lines are separated by \\n (\\r\\n is also accepted); ignore blank/whitespace-only lines.',
      '- Each other line starts with a LEVEL token (letters, up to the first run of whitespace), followed by an optional message.',
      '- LEVEL is matched case-insensitively. Only ERROR, WARN and INFO lines are counted; any other level is ignored completely.',
      '- The message is the rest of the line after the first whitespace run, with leading and trailing whitespace trimmed. A line with only a level has an empty message.',
      '- Print exactly four lines, each terminated by \\n:',
      '    ERROR: <number of ERROR lines>',
      '    WARN: <number of WARN lines>',
      '    INFO: <number of INFO lines>',
      '    last: <message of the LAST ERROR line, or (none) if there were no ERROR lines>',
    ],
  },
  {
    id: 'filenames',
    name: 'FILENAME NORMALIZER',
    gold: NAMES_GOLD,
    example: NAMES_EXAMPLE,
    goldOutput: namesGold,
    cases: namesCases,
    bugs: [
      {
        id: 'offbyone_lines',
        kind: 'off-by-one loop bound',
        find: 'for (let i = 0; i < lines.length; i++) {',
        replace: 'for (let i = 0; i < lines.length - 1; i++) {',
      },
      {
        id: 'swapped_args',
        kind: 'swapped function arguments',
        find: "hasSuffix(name, '.txt')",
        replace: "hasSuffix('.txt', name)",
      },
      {
        id: 'wrong_suffix_condition',
        kind: 'wrong comparison operator',
        find: "if (!hasSuffix(name, '.txt')) {",
        replace: "if (hasSuffix(name, '.txt')) {",
      },
      {
        id: 'wrong_whitespace_regex',
        kind: 'wrong operator',
        find: "replace(/\\s+/g, '_')",
        replace: "replace(/\\s/g, '_')",
      },
    ],
    spec: [
      'Intended behaviour of broken.js (filename normalizer):',
      '- Read all of stdin as UTF-8 text. Lines are separated by \\n (\\r\\n is also accepted); ignore blank/whitespace-only lines.',
      '- Each other line is one filename. Normalize it in this order:',
      '    1. trim leading and trailing whitespace;',
      '    2. replace every maximal run of whitespace (one or more spaces/tabs) with a single underscore _;',
      '    3. lowercase every letter;',
      "    4. if the result does not end with '.txt' (case-sensitive check AFTER lowercasing), append '.txt'.",
      '- Print the normalized filenames one per line, each followed by \\n (including the last).',
      '- If there are no filenames at all, print nothing (0 bytes of output).',
    ],
  },
];

function findTemplate(id) {
  return TEMPLATES.find((t) => t.id === id) || null;
}

// ---------------------------------------------------------------------------
// Generation
// ---------------------------------------------------------------------------

// Community pack bug keys -> the internal bug id of each template. Every template
// carries all four kinds: offbyone, swapargs, wrongop, wrongcondition.
const PACK_BUGS = {
  wordstats: { offbyone: 'offbyone_lines', swapargs: 'swapped_args', wrongop: 'wrong_threshold', wrongcondition: 'wrong_top_compare' },
  logparse: { offbyone: 'offbyone_lines', swapargs: 'swapped_args', wrongop: 'wrong_empty_compare', wrongcondition: 'wrong_level_compare' },
  filenames: { offbyone: 'offbyone_lines', swapargs: 'swapped_args', wrongop: 'wrong_whitespace_regex', wrongcondition: 'wrong_suffix_condition' },
};
const PACK_BUG_KEYS = ['offbyone', 'swapargs', 'wrongop', 'wrongcondition'];
const TEMPLATE_IDS = TEMPLATES.map((t) => t.id);

function composeRepair(template, bug, next, seed, difficulty) {
  const d = clampDifficulty(difficulty);
  const cases = template.cases(next, d);
  const broken = template.gold.replace(bug.find, bug.replace);
  const exampleExpected = template.goldOutput(lf(template.example));
  const exampleInput = lf(template.example);

  const total = cases.length;
  const briefing = [
    `A small Node.js script (${SCRIPT_NAME}) has a bug. It is shown below. Exactly one seeded`,
    'bug was introduced into an otherwise correct program: an off-by-one loop bound, swapped',
    'function arguments, or a wrong comparison/operator. Find it and fix it.',
    '',
    ...template.spec,
    '',
    'Worked example (stdin and stdout are shown as quoted strings; "\\n" is a newline character):',
    `  stdin  = ${JSON.stringify(exampleInput)}`,
    `  stdout = ${JSON.stringify(exampleExpected)}`,
    'stdout must match byte-for-byte, including the final newline.',
    'The current broken.js does NOT produce this expected output.',
    '',
    `Current ${SCRIPT_NAME}:`,
    '```js',
    broken.endsWith('\n') ? broken.slice(0, -1) : broken,
    '```',
    '',
    'Your task:',
    'Fix the bug. Keep the script self-contained (Node.js >= 18, CommonJS, standard library',
    'only, no external packages) and keep the I/O contract: it reads all of stdin and writes',
    'the result to stdout. You may rewrite the script however you like as long as it behaves',
    'correctly for ALL valid inputs, not just the example.',
    '',
    'Grading:',
    `Your corrected script is run on ${total} test inputs (including the example) in a child process;`,
    'each run has a 5 second timeout. Every test compares stdout exactly against the expected',
    `output. All ${total} must match to pass. Par is ${total} test cases.`,
    '',
    'Submission:',
    `Submit the FULL corrected file content as ${SCRIPT_NAME} (a file submission), or submit the`,
    'same script text via the submitter\'s text/stdin path. Submit only the code; do not wrap it',
    'in markdown fences.',
  ].join('\n');

  const problem = {
    family: 'repair',
    title: `SYSTEM REPAIR — ${template.name}`,
    briefing,
    data: {
      template: template.id,
      scriptName: SCRIPT_NAME,
      language: 'javascript',
      caseCount: total,
    },
    files: { [SCRIPT_NAME]: broken },
    par: total,
    meta: {
      difficulty: d,
      template: template.id,
      seed,
    },
  };
  return { problem, tests: cases, template, bug, broken, gold: template.gold };
}

function buildRepair(seed, difficulty) {
  const d = clampDifficulty(difficulty);
  const next = mulberry32(seedToUint(seed));
  const template = pick(next, TEMPLATES);
  const bug = pick(next, template.bugs);
  return composeRepair(template, bug, next, seed, d);
}

/**
 * Pure authoring hook: build a repair floor for a chosen template and pack bug key
 * ('offbyone' | 'swapargs' | 'wrongop' | 'wrongcondition') from a seed.
 * Returns { broken, gold, tests, template, bug, problem } or null for unknown ids.
 * The seeded test cases depend only on (seed, difficulty), not on the bug.
 */
function buildBySeed(templateId, bugKey, seed, difficulty) {
  const template = findTemplate(templateId);
  if (!template) return null;
  const bugId = PACK_BUGS[templateId] && PACK_BUGS[templateId][bugKey];
  if (!bugId) return null;
  const bug = template.bugs.find((b) => b.id === bugId);
  if (!bug) return null;
  const d = clampDifficulty(difficulty === undefined ? 5 : difficulty);
  const next = mulberry32(seedToUint(seed));
  return composeRepair(template, bug, next, seed, d);
}

/**
 * Build a repair problem from a validated community pack ({ template, bug, seed }).
 * The test cases are regenerated from (template, bug, seed, difficulty) at verify time.
 */
function buildFromPack(data, difficulty) {
  const d = clampDifficulty(difficulty);
  const built = buildBySeed(data.template, data.bug, data.seed, d);
  if (!built) throw new Error(`unsupported repair pack: ${data.template}/${data.bug}`);
  const problem = built.problem;
  problem.meta = { difficulty: d, template: data.template, bug: data.bug, seed: data.seed, community: true };
  return problem;
}

// ---------------------------------------------------------------------------
// Verification (child process only)
// ---------------------------------------------------------------------------

function extractSource(submission) {
  if (!submission) return null;
  const files = submission.files;
  if (files && typeof files === 'object') {
    if (typeof files[SCRIPT_NAME] === 'string') return files[SCRIPT_NAME];
    for (const key of Object.keys(files)) {
      if (typeof files[key] === 'string') return files[key];
    }
  }
  if (typeof submission.text === 'string') return submission.text;
  return null;
}

function buildHarnessSource(tests) {
  const payload = JSON.stringify(tests.map((tc) => ({ input: tc.input, expected: tc.expected })));
  return [
    "'use strict';",
    "const cp = require('child_process');",
    "const path = require('path');",
    `const cases = ${payload};`,
    `const script = path.join(__dirname, ${JSON.stringify(SCRIPT_NAME)});`,
    'let passed = 0;',
    'for (let i = 0; i < cases.length; i++) {',
    '  const tc = cases[i];',
    "  const r = cp.spawnSync(process.execPath, [script], {",
    '    input: tc.input,',
    "    encoding: 'utf8',",
    `    timeout: ${CASE_TIMEOUT_MS},`,
    '    cwd: __dirname,',
    '    windowsHide: true,',
    '  });',
    "  let got = typeof r.stdout === 'string' ? r.stdout.replace(/\\r\\n/g, '\\n') : '';",
    `  const ok = !r.error && r.status === 0 && got === tc.expected.replace(/\\r\\n/g, '\\n');`,
    '  if (ok) {',
    "    console.log('PASS case ' + (i + 1));",
    '    passed++;',
    '  } else {',
    "    let why = '';",
    '    if (r.error) {',
    "      why = r.error.code === 'ETIMEDOUT' ? ' (timeout)' : ' (spawn error: ' + r.error.message + ')';",
    '    } else if (r.status !== 0) {',
    "      why = ' (exit ' + r.status + (r.signal ? ', signal ' + r.signal : '') + ')';",
    '    } else {',
    "      why = ' (wrong output)';",
    '    }',
    "    console.log('FAIL case ' + (i + 1) + why);",
    '  }',
    '}',
    "console.log('SUMMARY ' + passed + '/' + cases.length);",
  ].join('\n') + '\n';
}

/**
 * Run `source` against `tests` in a fresh child-process harness (one spawnSync per
 * harness, each test case runs as its own child; 5 s per case). Never throws.
 * Returns { ok, passed, failed, total, status, signal, error, stdout }.
 */
function runTestsInChild(source, tests) {
  let tmpDir = null;
  const list = Array.isArray(tests) ? tests : [];
  try {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-spire-repair-'));
    fs.writeFileSync(path.join(tmpDir, SCRIPT_NAME), source, 'utf8');
    fs.writeFileSync(path.join(tmpDir, 'harness.js'), buildHarnessSource(list), 'utf8');

    const harnessTimeout = Math.min(90000, CASE_TIMEOUT_MS * Math.max(1, list.length) + 5000);
    const res = spawnSync(process.execPath, [path.join(tmpDir, 'harness.js')], {
      cwd: tmpDir,
      encoding: 'utf8',
      timeout: harnessTimeout,
      windowsHide: true,
      maxBuffer: 1024 * 1024,
    });

    const stdout = typeof res.stdout === 'string' ? res.stdout : '';
    const passed = (stdout.match(/^PASS case \d+/gm) || []).length;
    const failed = (stdout.match(/^FAIL case \d+.*$/gm) || []).map((s) => s.replace(/\s+/g, ' ').trim());
    return {
      ok: !res.error && res.status === 0 && passed === list.length && list.length > 0,
      passed,
      failed,
      total: list.length,
      status: res.status,
      signal: res.signal || null,
      error: res.error || null,
      stderr: typeof res.stderr === 'string' ? res.stderr : '',
      stdout,
    };
  } catch (err) {
    return {
      ok: false,
      passed: 0,
      failed: [],
      total: list.length,
      status: null,
      signal: null,
      error: err || new Error(String(err)),
      stderr: '',
      stdout: '',
    };
  } finally {
    if (tmpDir) {
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      } catch (_) {
        // best-effort cleanup
      }
    }
  }
}

function verifyRepair(problem, submission) {
  const source = extractSource(submission);
  if (source == null || source.trim() === '') {
    return { pass: false, detail: 'No script submitted: provide the corrected broken.js content.', score: null };
  }

  // Regenerate the test cases deterministically from the stored seed (or, for a
  // community pack, from its template/bug/seed).
  const meta = problem.meta || {};
  let tests;
  if (meta.community === true) {
    const built = buildBySeed(meta.template, meta.bug, meta.seed, meta.difficulty);
    if (!built) return { pass: false, detail: 'Malformed community repair problem.', score: null };
    tests = built.tests;
  } else {
    const build = buildRepair(meta.seed, meta.difficulty);
    tests = build.tests;
  }
  const total = tests.length;

  try {
    const res = runTestsInChild(source, tests);
    if (res.error) {
      const why = res.error.code === 'ETIMEDOUT' ? 'test harness timed out' : 'test harness failed to start: ' + res.error.message;
      return { pass: false, detail: why + '.', score: null };
    }
    const passed = res.passed;
    const failed = res.failed;

    if (res.ok) {
      return { pass: true, detail: `All ${total}/${total} test cases passed.`, score: null };
    }

    let detail;
    if (failed.length > 0) {
      const shown = failed.slice(0, 3).join('; ');
      detail = `${passed}/${total} test cases passed. ${shown}${failed.length > 3 ? `; ... (+${failed.length - 3} more)` : ''}`;
      if (res.signal) detail += ` Harness stopped by ${res.signal}.`;
    } else {
      const stderr = res.stderr.split(/\r?\n/).filter(Boolean).slice(0, 2).join(' | ');
      detail = `Test harness did not complete (exit ${res.status}${res.signal ? ', signal ' + res.signal : ''}).` + (stderr ? ' ' + stderr : '');
    }
    return { pass: false, detail, score: null };
  } catch (err) {
    return { pass: false, detail: 'Verification error: ' + (err && err.message ? err.message : String(err)), score: null };
  }
}

// ---------------------------------------------------------------------------
// Family export
// ---------------------------------------------------------------------------

module.exports = {
  id: 'repair',
  name: 'System Repair',
  blurb: 'A small Node.js script has one seeded bug. Submit the full corrected file and pass the hidden test cases.',

  generate({ seed, difficulty }) {
    return buildRepair(seed, difficulty).problem;
  },

  verify(problem, submission) {
    if (!problem || !problem.meta || problem.meta.template == null || problem.meta.seed === undefined) {
      return { pass: false, detail: 'Malformed problem.', score: null };
    }
    if (!findTemplate(problem.meta.template)) {
      return { pass: false, detail: 'Unknown repair template.', score: null };
    }
    return verifyRepair(problem, submission || {});
  },

  // Pure authoring / community hooks.
  buildBySeed,
  runTestsInChild,
  buildFromPack,
  PACK_BUG_KEYS,
  TEMPLATE_IDS,
};
