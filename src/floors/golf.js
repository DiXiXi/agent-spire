'use strict';

// Code-golf challenge family: write the shortest JavaScript program that
// satisfies a seeded I/O spec. Three specs exist; test vectors are seeded by
// difficulty. Scoring = UTF-8 byte length of the trimmed source; a submission
// passes only if every vector passes AND score <= par.
//
// Each vector is executed as:  node -e <code>   with <vector input> on stdin
// in a child process with a 5 second timeout. One optional trailing newline in
// stdout is accepted.

const { spawnSync } = require('child_process');
const { mulberry32, intBetween, pick } = require('../rng');

const RUN_TIMEOUT_MS = 5000;
const EASY_PAR = 120; // difficulty 1 byte budget

// Tight (difficulty 10) byte budgets, calibrated against reference solutions:
//   digitsum  : 68 bytes  ("s=0;for(c of require('fs').readFileSync(0))s+=c%16%10;console.log(s)")
//   fizzbuzz  : 73 bytes  ("for(i=0,n=+require('fs').readFileSync(0);i++<n;)console.log(i%3?i:'Fizz')")
//   staircase : 74 bytes  ("for(i=0,n=+require('fs').readFileSync(0);i++<n;)console.log('*'.repeat(i))")
// NOTE: reading stdin in Node costs 28 bytes and console.log costs 13 bytes,
// so no stdin-driven program can be shorter than ~44 bytes; d10 pars are
// therefore set a couple of bytes above each achievable minimum rather than
// at the naive "~40 bytes" target.
const TIGHT_PAR = {
  digitsum: 70,
  fizzbuzz: 75,
  staircase: 76,
};

// Reference solutions used to validate authored golf packs. Each must pass every
// seeded vector for its spec; their trimmed byte lengths are the floor for a pack's par.
const REFERENCE_SOLUTIONS = {
  digitsum: "s=0;for(c of require('fs').readFileSync(0))s+=c%16%10;console.log(s)",
  fizzbuzz: "for(i=0,n=+require('fs').readFileSync(0);i++<n;)console.log(i%3?i:'Fizz')",
  staircase: "for(i=0,n=+require('fs').readFileSync(0);i++<n;)console.log('*'.repeat(i))",
};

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

function parFor(specId, difficulty) {
  const tight = TIGHT_PAR[specId];
  return Math.round(tight + ((EASY_PAR - tight) * (10 - difficulty)) / 9);
}

function caseCount(difficulty) {
  return Math.min(8, 5 + Math.floor((difficulty - 1) / 3)); // 5..8
}

// ---------------------------------------------------------------------------
// Specs
// ---------------------------------------------------------------------------

function randomDigitString(next, len, allowAllZero) {
  let s = '';
  for (let i = 0; i < len; i++) s += String(intBetween(next, 0, 9));
  if (!allowAllZero && !/[1-9]/.test(s)) s = '1' + s.slice(1);
  return s;
}

function digitSumOf(input) {
  let sum = 0;
  for (const ch of input.replace(/\s+/g, '')) sum += ch.charCodeAt(0) - 48;
  return sum;
}

function digitsumVectors(next, count, difficulty) {
  const maxLen = Math.min(18, 8 + difficulty);
  const inputs = ['0', String(intBetween(next, 1, 9)), '999999999'];
  inputs.push(randomDigitString(next, Math.min(16, 4 + difficulty), false));
  while (inputs.length < count) {
    const len = intBetween(next, 2, maxLen);
    inputs.push(randomDigitString(next, len, true));
  }
  const vectors = [];
  for (let i = 0; i < count; i++) {
    // Half of the vectors carry a trailing newline to exercise whitespace handling.
    const input = inputs[i] + (i % 2 === 1 ? '\n' : '');
    vectors.push({ input, expected: String(digitSumOf(input)) });
  }
  return vectors;
}

function fizzExpected(n) {
  const out = [];
  for (let i = 1; i <= n; i++) out.push(i % 3 === 0 ? 'Fizz' : String(i));
  return out.join('\n');
}

function fizzbuzzVectors(next, count, difficulty) {
  const maxN = 10 + difficulty * 4; // 14 .. 50
  const ns = [1, 5, 3];
  let guard = 0;
  while (ns.length < count && guard++ < 1000) {
    const n = intBetween(next, 1, maxN);
    if (!ns.includes(n)) ns.push(n);
  }
  while (ns.length < count) ns.push(ns.length + 1);
  return ns.slice(0, count).map((n, i) => ({
    input: String(n) + (i % 2 === 1 ? '\n' : ''),
    expected: fizzExpected(n),
  }));
}

function stairExpected(h) {
  const out = [];
  for (let k = 1; k <= h; k++) out.push('*'.repeat(k));
  return out.join('\n');
}

function staircaseVectors(next, count, difficulty) {
  const maxH = 4 + difficulty; // 5 .. 14
  const hs = [1, 3];
  let guard = 0;
  while (hs.length < count && guard++ < 1000) {
    const h = intBetween(next, 1, maxH);
    if (!hs.includes(h)) hs.push(h);
  }
  while (hs.length < count) hs.push(hs.length + 1);
  return hs.slice(0, count).map((h, i) => ({
    input: String(h) + (i % 2 === 1 ? '\n' : ''),
    expected: stairExpected(h),
  }));
}

const SPECS = [
  {
    id: 'digitsum',
    title: 'DIGIT SUM',
    blurb: 'Print the sum of the digits in a string of digits.',
    examples: [
      { input: '31415926', expected: '31' },
      { input: '908\n', expected: '17' },
      { input: '0', expected: '0' },
    ],
    task: [
      'Task: read a string of decimal digits from stdin and print the sum of all its digits.',
      '',
      'Input:',
      '- stdin contains a non-empty string of digits 0-9 (length 1..18), optionally followed by a single',
      '  trailing newline ("\\n"). No other characters appear.',
      'Output:',
      '- Print the sum of the digits in base 10 with no leading zeros, followed by an optional single',
      '  trailing newline. Example: for input "31415926" the sum is 3+1+4+1+5+9+2+6 = 31.',
    ],
    vectors: digitsumVectors,
  },
  {
    id: 'fizzbuzz',
    title: 'FIZZBUZZ LITE',
    blurb: 'For 1..N print Fizz on multiples of 3 and the number otherwise.',
    examples: [
      { input: '5\n', expected: '1\n2\nFizz\n4\n5' },
      { input: '1', expected: '1' },
    ],
    task: [
      'Task: read an integer N from stdin and print the numbers 1 through N, one per line, except',
      'that every multiple of 3 is replaced by the word Fizz.',
      '',
      'Input:',
      '- stdin contains a single decimal integer N with 1 <= N <= 50, optionally followed by whitespace',
      '  (a trailing newline).',
      'Output:',
      '- Exactly N lines, separated by newlines ("\\n"): line i is "Fizz" if i is divisible by 3,',
      '  otherwise it is the decimal representation of i (no leading zeros or spaces).',
      '- A single trailing newline at the end of the output is optional.',
    ],
    vectors: fizzbuzzVectors,
  },
  {
    id: 'staircase',
    title: 'ASCII STAIRCASE',
    blurb: 'Print a left-aligned staircase of asterisks of height H.',
    examples: [
      { input: '3', expected: '*\n**\n***' },
      { input: '1\n', expected: '*' },
    ],
    task: [
      'Task: read a height H from stdin and print an ASCII staircase of height H made of asterisks.',
      '',
      'Input:',
      '- stdin contains a single decimal integer H with 1 <= H <= 14, optionally followed by whitespace',
      '  (a trailing newline).',
      'Output:',
      '- Exactly H lines: line k (1-indexed) consists of exactly k "*" characters, left-aligned, with no',
      '  spaces before, between or after them. Lines are separated by "\\n".',
      '- A single trailing newline at the end of the output is optional.',
    ],
    vectors: staircaseVectors,
  },
];

function findSpec(id) {
  return SPECS.find((s) => s.id === id) || null;
}

// ---------------------------------------------------------------------------
// Generation
// ---------------------------------------------------------------------------

function golfBriefing(spec, count, par) {
  const exampleBlocks = spec.examples.map((ex, i) => {
    const lines = [`Example ${i + 1}:`];
    lines.push(`  stdin:  ${JSON.stringify(ex.input)}`);
    lines.push(`  stdout: ${JSON.stringify(ex.expected)}   (or with one trailing \\n)`);
    return lines.join('\n');
  });

  return [
    'Write the SHORTEST JavaScript program that solves the task below.',
    '',
    ...spec.task,
    '',
    'Examples (stdin and expected stdout are shown as quoted strings, so "\\n" is a newline):',
    ...exampleBlocks,
    '',
    'Execution rules:',
    '- Language: JavaScript (CommonJS), run as:  node -e <your code>   with Node.js >= 18.',
    '  Only the Node.js standard library is available (require(\'fs\') etc.); no external packages.',
    '- The test input is piped to stdin; read it with require(\'fs\').readFileSync(0) or any other stdlib way.',
    '- stdout must match the expected output byte-for-byte, except that ONE optional trailing newline ("\\n")',
    '  is accepted. Any other extra output (debug lines, prompts, etc.) fails the test.',
    '- Each test run has a 5 second timeout; a non-zero exit status fails the test.',
    `- Hidden tests: ${count} test cases generated from this spec (similar to the examples, including edge cases).`,
    '',
    'Scoring:',
    "- Score = the number of UTF-8 bytes in your source after stripping leading and trailing whitespace",
    "  (Buffer.byteLength(code.trim(), 'utf8')). The same trimmed source is what gets run.",
    `- Par for this floor: ${par} bytes.`,
    `- Pass rule: ALL ${count} hidden tests must pass AND score <= ${par} bytes. Fewer bytes is better;`,
    `  a passing solution under par earns an under-par bonus. Passing all tests with score > ${par} bytes`,
    '  is NOT a pass for this floor.',
    '',
    'Submission:',
    'Submit your program source as plain text — either as a file (e.g. solution.js) or via the',
    "submitter's stdin/text path. Submit only the JavaScript source: no markdown fences, no explanations.",
  ].join('\n');
}

function buildGolf(seed, difficulty) {
  const d = clampDifficulty(difficulty);
  const next = mulberry32(seedToUint(seed));
  const spec = pick(next, SPECS);
  const par = parFor(spec.id, d);
  const count = caseCount(d);
  const vectors = spec.vectors(next, count, d);

  return {
    problem: {
      family: 'golf',
      title: `CODE GOLF — ${spec.title}`,
      briefing: golfBriefing(spec, count, par),
      data: {
        spec: spec.id,
        caseCount: count,
        examples: spec.examples.map((ex) => ({ input: ex.input, expected: ex.expected })),
      },
      files: null,
      par,
      meta: { difficulty: d, spec: spec.id, par, seed },
    },
    spec,
    par,
    vectors,
  };
}

/**
 * Build a golf problem from a validated community pack ({ spec, cases, par }).
 * The pack's test cases ride on the problem as a non-enumerable `packCases` so
 * they are not spilled into the workspace `_challenge.json`.
 */
function buildFromPack(data, difficulty, seed) {
  const spec = findSpec(data.spec);
  if (!spec) throw new Error(`unsupported golf spec "${data.spec}"`);
  const d = clampDifficulty(difficulty);
  const par = data.par;
  const vectors = data.cases.map((tc) => ({ input: tc.input, expected: tc.expected }));
  const problem = {
    family: 'golf',
    title: `CODE GOLF — ${spec.title}`,
    briefing: golfBriefing(spec, vectors.length, par),
    data: {
      spec: spec.id,
      caseCount: vectors.length,
      examples: spec.examples.map((ex) => ({ input: ex.input, expected: ex.expected })),
    },
    files: null,
    par,
    meta: { difficulty: d, spec: spec.id, par, seed: seed === undefined ? 0 : seed, community: true },
  };
  Object.defineProperty(problem, 'packCases', { value: vectors, enumerable: false, configurable: true, writable: true });
  return problem;
}

/** Trimmed reference solution source for a spec id, or null. */
function referenceSolution(specId) {
  return Object.prototype.hasOwnProperty.call(REFERENCE_SOLUTIONS, specId) ? REFERENCE_SOLUTIONS[specId] : null;
}

// ---------------------------------------------------------------------------
// Verification
// ---------------------------------------------------------------------------

function extractCode(submission) {
  if (!submission) return null;
  if (typeof submission.text === 'string' && submission.text.trim() !== '') return submission.text;
  const files = submission.files;
  if (files && typeof files === 'object') {
    for (const key of Object.keys(files)) {
      if (typeof files[key] === 'string' && files[key].trim() !== '') return files[key];
    }
  }
  if (typeof submission.text === 'string') return submission.text;
  return null;
}

function clip(s, max) {
  const str = String(s);
  return str.length > max ? str.slice(0, max) + '…' : str;
}

/** Run one test vector against `code`; returns null on success or a reason string. */
function runVector(code, tc) {
  const res = spawnSync(process.execPath, ['-e', code], {
    input: tc.input,
    timeout: RUN_TIMEOUT_MS,
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 1024 * 1024,
  });
  if (res.error) {
    return res.error.code === 'ETIMEDOUT'
      ? `timed out after ${RUN_TIMEOUT_MS} ms`
      : 'failed to start: ' + res.error.message;
  }
  if (res.status !== 0) {
    const errLine = typeof res.stderr === 'string' ? res.stderr.split(/\r?\n/).find((l) => l.trim() !== '') : '';
    return `exited with status ${res.status}${res.signal ? ' (signal ' + res.signal + ')' : ''}${errLine ? ': ' + clip(errLine.trim(), 100) : ''}`;
  }
  const out = typeof res.stdout === 'string' ? res.stdout : '';
  const allowed = out === tc.expected || out === tc.expected + '\n';
  if (!allowed) {
    return `wrong output: expected ${JSON.stringify(clip(tc.expected, 80))} but got ${JSON.stringify(clip(out, 80))}`;
  }
  return null;
}

/**
 * Run `code` against every vector. Stops at the first failure.
 * Returns { ok: true } or { ok: false, failure: { index, reason, input } }.
 */
function runGolfVectors(code, vectors) {
  const list = Array.isArray(vectors) ? vectors : [];
  for (let i = 0; i < list.length; i++) {
    const tc = list[i];
    const reason = runVector(code, tc);
    if (reason) return { ok: false, failure: { index: i, reason, input: tc.input } };
  }
  return { ok: true };
}

function verifyGolf(problem, submission) {
  const meta = problem.meta || {};
  let vectors;
  let par;
  if (meta.community === true) {
    const cases = Array.isArray(problem.packCases) ? problem.packCases : (Array.isArray(meta.cases) ? meta.cases : null);
    if (!cases || !Number.isFinite(meta.par)) {
      return { pass: false, detail: 'Malformed community golf problem.', score: null };
    }
    vectors = cases;
    par = meta.par;
  } else {
    const built = buildGolf(meta.seed, meta.difficulty);
    vectors = built.vectors;
    par = built.par;
  }

  const raw = extractCode(submission);
  if (raw == null) {
    return { pass: false, detail: 'No code submitted: provide your JavaScript source as text or as a file.', score: null };
  }
  const code = raw.trim();
  const score = Buffer.byteLength(code, 'utf8');
  if (code === '') {
    return { pass: false, detail: `Empty submission. Score 0 bytes vs par ${par} bytes.`, score: 0 };
  }

  const run = runGolfVectors(code, vectors);
  const failure = run.ok ? null : run.failure;

  if (failure) {
    return {
      pass: false,
      detail: `Test ${failure.index + 1}/${vectors.length} failed (stdin ${JSON.stringify(clip(failure.input, 40))}): ${failure.reason}. Score ${score} bytes vs par ${par} bytes.`,
      score,
    };
  }
  if (score > par) {
    return {
      pass: false,
      detail: `All ${vectors.length}/${vectors.length} tests passed, but score ${score} bytes exceeds par ${par} bytes.`,
      score,
    };
  }
  let detail = `All ${vectors.length}/${vectors.length} tests passed. Score ${score} bytes vs par ${par} bytes`;
  detail += score < par ? ` (under par by ${par - score}).` : ' (exactly par).';
  return { pass: true, detail, score };
}

// ---------------------------------------------------------------------------
// Family export
// ---------------------------------------------------------------------------

module.exports = {
  id: 'golf',
  name: 'Code Golf',
  blurb: 'Write the shortest JavaScript program that satisfies the spec. Bytes are your score; beat par to clear the floor.',

  generate({ seed, difficulty }) {
    return buildGolf(seed, difficulty).problem;
  },

  verify(problem, submission) {
    if (!problem || !problem.meta || !findSpec(problem.meta.spec) || problem.meta.seed === undefined) {
      return { pass: false, detail: 'Malformed problem.', score: null };
    }
    return verifyGolf(problem, submission || {});
  },

  // Pure authoring / community hooks.
  REFERENCE_SOLUTIONS,
  referenceSolution,
  runVector,
  runGolfVectors,
  buildFromPack,
};
