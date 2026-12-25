'use strict';

// Logic-puzzle challenge family.
// Two seeded variants:
//   - lightsout : solve an N x N Lights Out board (press-count = score, par = K)
//   - codelock  : deduce a 4-digit code from 5 textual clues (unique by construction)
// Fully deterministic: all randomness comes from src/rng.js seeded with `seed`.

const { mulberry32, intBetween, shuffle } = require('../rng');

const TITLE_LIGHTS = 'FLOOR PUZZLE — LIGHTS OUT';
const TITLE_CODE = 'FLOOR PUZZLE — THE CODE-LOCK';

function clampDifficulty(difficulty) {
  const d = Math.floor(Number(difficulty));
  if (!Number.isFinite(d)) return 1;
  return Math.max(1, Math.min(10, d));
}

function seedToUint(seed) {
  // Accept any finite number; keep determinism across negative / float seeds.
  const n = Number(seed);
  if (!Number.isFinite(n)) return 1;
  return (Math.floor(n) >>> 0) ^ 0x9e3779b9;
}

// ---------------------------------------------------------------------------
// Lights Out
// ---------------------------------------------------------------------------

function lightsParams(difficulty) {
  const n = 3 + Math.floor((difficulty - 1) / 2); // 3,3,4,4,5,5,6,6,7,7
  let k = Math.round(1 + difficulty * n * 0.3); // 2 .. 22
  k = Math.max(1, Math.min(n * n, k));
  return { n, k };
}

function applyPresses(grid, n, presses) {
  const g = grid.map((row) => row.slice());
  const dirs = [[0, 0], [-1, 0], [1, 0], [0, -1], [0, 1]];
  for (const [r, c] of presses) {
    for (const [dr, dc] of dirs) {
      const rr = r + dr;
      const cc = c + dc;
      if (rr >= 0 && rr < n && cc >= 0 && cc < n) g[rr][cc] ^= 1;
    }
  }
  return g;
}

function generateLightsOut(next, difficulty, seed) {
  const { n, k } = lightsParams(difficulty);
  const total = n * n;
  let board = null;
  // Press K distinct cells on an all-off board: guarantees solvability in <= K presses.
  for (let attempt = 0; attempt < 64; attempt++) {
    const order = shuffle(next, Array.from({ length: total }, (_, i) => i));
    const presses = order.slice(0, k).map((idx) => [Math.floor(idx / n), idx % n]);
    const zero = Array.from({ length: n }, () => new Array(n).fill(0));
    const g = applyPresses(zero, n, presses);
    let lit = 0;
    for (const row of g) for (const v of row) lit += v;
    if (lit > 0) {
      board = g.map((row) => row.join(''));
      break;
    }
  }
  if (!board) {
    // Astronomically unlikely safety net: single press at a corner.
    const g = applyPresses(Array.from({ length: n }, () => new Array(n).fill(0)), n, [[0, 0]]);
    board = g.map((row) => row.join(''));
  }

  const display = board.map((row) => '  ' + row.split('').join(' ')).join('\n');

  const briefing = [
    `You are given a ${n} x ${n} grid of lights. '1' = on, '0' = off.`,
    `Rows are numbered 0..${n - 1} from top to bottom; columns 0..${n - 1} from left to right.`,
    '',
    'Board:',
    display,
    '',
    'Rule: pressing the light at (r, c) toggles that light and every light orthogonally',
    'adjacent to it (up, down, left, right — not diagonals). Toggling flips 0 <-> 1.',
    'Pressing the same cell twice cancels out; the order of presses does not matter.',
    '',
    'Goal: turn every light off (all 0s).',
    '',
    'Answer format:',
    '- One "r c" pair per line, 0-indexed: r = row, c = column. Example: 1 1',
    '- Whitespace or a comma may separate the two numbers ("1 1" or "1,1"). Blank lines are ignored.',
    '- Presses may be listed in any order. A cell pressed twice counts as two presses.',
    '- Fewer presses is better. Par for this floor is ' + k + ' presses.',
    '  Any valid solution passes; using fewer than par earns an under-par bonus.',
    '',
    'Worked example (3 x 3 board):',
    '  0 1 0',
    '  1 1 1',
    '  0 1 0',
    'Pressing (1, 1) toggles the center and its four orthogonal neighbours — exactly the five',
    'lit cells — so the answer is:',
    '  1 1',
    '',
    'Submission:',
    'Write your answer as plain text to a file (e.g. answer.txt) and submit that file, or',
    'pipe the same text to the submitter via stdin. Submit only the answer lines, no prose.',
  ].join('\n');

  return {
    family: 'logic',
    title: TITLE_LIGHTS,
    briefing,
    data: { variant: 'lightsout', n, k, board },
    files: null,
    par: k,
    meta: { difficulty, variant: 'lightsout', n, k, seed },
  };
}

function parsePresses(text) {
  const lines = String(text == null ? '' : text).split(/\r?\n/);
  const presses = [];
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i].trim();
    if (line === '' || line.startsWith('#')) continue;
    line = line.replace(/[()[\]{}]/g, ' ').trim();
    const parts = line.split(/[\s,]+/).filter((p) => p !== '');
    if (parts.length !== 2 || !/^[+-]?\d+$/.test(parts[0]) || !/^[+-]?\d+$/.test(parts[1])) {
      return { ok: false, error: `line ${i + 1} is not an "r c" pair: ${JSON.stringify(lines[i].trim())}` };
    }
    presses.push([parseInt(parts[0], 10), parseInt(parts[1], 10)]);
  }
  return { ok: true, presses };
}

function verifyLightsOut(problem, submission) {
  const { n, k } = problem.data;
  const parsed = parsePresses(submission && submission.text);
  if (!parsed.ok) return { pass: false, detail: 'Invalid answer: ' + parsed.error, score: null };
  const presses = parsed.presses;
  for (const [r, c] of presses) {
    if (r < 0 || r >= n || c < 0 || c >= n) {
      return {
        pass: false,
        detail: `Press (${r}, ${c}) is out of range; valid rows/columns are 0..${n - 1}.`,
        score: null,
      };
    }
  }
  const start = problem.data.board.map((row) => row.split('').map(Number));
  const end = applyPresses(start, n, presses);
  let lit = 0;
  for (const row of end) for (const v of row) lit += v;
  const count = presses.length;
  if (lit === 0) {
    let detail = `Solved: ${count} press${count === 1 ? '' : 'es'} (par ${k}), all lights off.`;
    if (count < k) detail += ` Under par by ${k - count}.`;
    else if (count > k) detail += ' Over par.';
    return { pass: true, detail, score: count };
  }
  return {
    pass: false,
    detail: `Board not solved: ${lit} light${lit === 1 ? '' : 's'} still on after ${count} press${count === 1 ? '' : 'es'}.`,
    score: count,
  };
}

// ---------------------------------------------------------------------------
// Code-lock
// ---------------------------------------------------------------------------

const ALL_CODES = [];
for (let n = 0; n < 10000; n++) {
  ALL_CODES.push([Math.floor(n / 1000), Math.floor(n / 100) % 10, Math.floor(n / 10) % 10, n % 10]);
}

// Build a pool of textual clues that are ALL true for `code`.
// Every predicate takes a candidate [d1, d2, d3, d4] and returns true if it fits.
function buildCluePool(code) {
  const [a, b, c, d] = code;
  const digits = [a, b, c, d];
  const pool = [];
  const add = (cat, text, fn) => pool.push({ cat, text, fn });

  const sum = a + b + c + d;
  add('sum', `The sum of the four digits is ${sum}.`, (x) => x[0] + x[1] + x[2] + x[3] === sum);

  const distinct = new Set(digits).size === 4;
  if (distinct) {
    add('distinct', 'All four digits are distinct.', (x) => new Set(x).size === 4);
  } else {
    add('distinct', 'The code contains a repeated digit.', (x) => new Set(x).size < 4);
  }

  const evenCount = digits.filter((v) => v % 2 === 0).length;
  add('parity', `Exactly ${evenCount} of the four digits are even.`, (x) => x.filter((v) => v % 2 === 0).length === evenCount);

  for (const v of new Set(digits)) {
    add('contains', `The code contains the digit ${v}.`, (x) => x.includes(v));
  }
  for (let v = 0; v <= 9; v++) {
    if (!digits.includes(v)) add('absent', `The code does not contain the digit ${v}.`, (x) => !x.includes(v));
  }

  for (let i = 0; i < 4; i++) {
    const parity = digits[i] % 2 === 0 ? 'even' : 'odd';
    add('parity', `Digit ${i + 1} is ${parity}.`, (x) => (x[i] % 2 === 0 ? 'even' : 'odd') === parity);
  }

  const relOf = (p, q) => (p > q ? 'greater than' : p < q ? 'less than' : 'equal to');
  for (let i = 0; i < 4; i++) {
    for (let j = 0; j < 4; j++) {
      if (i === j) continue;
      const rel = relOf(digits[i], digits[j]);
      add('compare', `Digit ${i + 1} is ${rel} digit ${j + 1}.`, (x) => relOf(x[i], x[j]) === rel);
    }
  }

  for (let i = 0; i < 4; i++) {
    for (let j = i + 1; j < 4; j++) {
      const s = digits[i] + digits[j];
      add('pairsum', `Digit ${i + 1} plus digit ${j + 1} equals ${s}.`, (x) => x[i] + x[j] === s);
    }
  }

  for (let i = 0; i < 4; i++) {
    for (let j = i + 1; j < 4; j++) {
      const diff = Math.abs(digits[i] - digits[j]);
      add('pairdiff', `The difference between digit ${i + 1} and digit ${j + 1} is ${diff}.`, (x) => Math.abs(x[i] - x[j]) === diff);
    }
  }

  const max = Math.max(...digits);
  const min = Math.min(...digits);
  if (digits.filter((v) => v === max).length === 1) {
    const idx = digits.indexOf(max);
    add('extreme', `Digit ${idx + 1} is the single largest of the four digits.`, (x) => {
      const mx = Math.max(...x);
      return x[idx] === mx && x.filter((v) => v === mx).length === 1;
    });
  }
  if (digits.filter((v) => v === min).length === 1) {
    const idx = digits.indexOf(min);
    add('extreme', `Digit ${idx + 1} is the single smallest of the four digits.`, (x) => {
      const mn = Math.min(...x);
      return x[idx] === mn && x.filter((v) => v === mn).length === 1;
    });
  }
  add('range', `The difference between the largest and the smallest digit is ${max - min}.`, (x) => Math.max(...x) - Math.min(...x) === max - min);

  return pool;
}

// Clue categories used on easier floors: sum, distinct/repeated, parity,
// contains / does-not-contain and positional comparisons. Harder floors add
// pairwise sums/differences, largest/smallest positions and the digit range.
const CLASSIC_CATS = new Set(['sum', 'distinct', 'parity', 'contains', 'absent', 'compare']);

function selectClues(next, code, difficulty) {
  // Shuffle the pool with the seeded stream, then greedily keep the clue that
  // shrinks the candidate set the most. Stop as soon as one code remains, then
  // pad to 5 clues with other true clues (padding cannot break uniqueness).
  let full = buildCluePool(code);
  if (difficulty <= 3) full = full.filter((c) => CLASSIC_CATS.has(c.cat));
  const pool = shuffle(next, full);
  const sumClue = pool.find((c) => c.cat === 'sum');
  const chosen = [sumClue];
  let candidates = ALL_CODES.filter((x) => sumClue.fn(x));

  while (chosen.length < 5 && candidates.length > 1) {
    let best = null;
    let bestSet = null;
    for (const clue of pool) {
      if (chosen.includes(clue)) continue;
      const sub = candidates.filter((x) => clue.fn(x));
      if (best === null || sub.length < bestSet.length) {
        best = clue;
        bestSet = sub;
      }
    }
    chosen.push(best);
    candidates = bestSet;
  }

  if (candidates.length === 1) {
    // Pad to exactly 5 clues, preferring categories not yet present.
    const usedCats = new Set(chosen.map((c) => c.cat));
    for (let pass = 0; pass < 2 && chosen.length < 5; pass++) {
      for (const clue of pool) {
        if (chosen.length >= 5) break;
        if (chosen.includes(clue)) continue;
        if (pass === 0 && usedCats.has(clue.cat)) continue;
        chosen.push(clue);
        usedCats.add(clue.cat);
      }
    }
    return { clues: chosen, unique: true, candidates };
  }
  return { clues: chosen, unique: false, candidates };
}

// Last-resort deterministic clue set (never expected to be needed): sum plus
// three positional reveals uniquely determines the fourth digit.
function fallbackClues(code) {
  const d = code;
  const clues = [
    { text: `The sum of the four digits is ${d[0] + d[1] + d[2] + d[3]}.` },
    { text: `Digit 1 is ${d[0]}.` },
    { text: `Digit 2 is ${d[1]}.` },
    { text: `Digit 3 is ${d[2]}.` },
  ];
  const extra = d[0] === d[1] ? `Digit 4 is ${d[3]}.` : `The code contains the digit ${d[3]}.`;
  clues.push({ text: extra });
  return clues;
}

function generateCodeLock(next, difficulty, seed) {
  let code = null;
  let clues = null;

  for (let attempt = 0; attempt < 200; attempt++) {
    const candidate = [0, 0, 0, 0].map(() => intBetween(next, 0, 9));
    if (new Set(candidate).size === 1) continue; // skip 0000, 1111, ...
    const sel = selectClues(next, candidate, difficulty);
    if (sel.unique && sel.clues.length === 5) {
      code = candidate;
      clues = sel.clues.map((c) => c.text);
      break;
    }
  }

  if (!code) {
    code = [intBetween(next, 0, 9), intBetween(next, 0, 9), intBetween(next, 0, 9), intBetween(next, 0, 9)];
    clues = fallbackClues(code).map((c) => c.text);
  }

  const answer = code.join('');
  const clueLines = clues.map((c, i) => `${i + 1}. ${c}`).join('\n');

  const briefing = [
    'A four-digit code is locked behind five clues. Each digit is 0-9; leading zeros are',
    'allowed, so 0579 is a valid code. "Digit 1" is the leftmost digit and "digit 4" is the',
    'rightmost digit.',
    '',
    'Clues:',
    clueLines,
    '',
    'Every clue is true, and together the five clues identify exactly one four-digit code.',
    '',
    'Answer format:',
    '- Submit just the four digits in order, e.g. 1234.',
    '- Spaces inside the answer are ignored; anything else (letters, punctuation) is not accepted.',
    '',
    'Worked example:',
    'Suppose the clues were:',
    '  1. The sum of the four digits is 23.',
    '  2. The code contains the digit 4.',
    '  3. Digit 2 is greater than digit 1.',
    '  4. Digit 4 is greater than digit 2.',
    '  5. Digit 1 is even.',
    'These force the code 4829 (digit 4 > digit 2 > digit 1, the digit 4 is present, digit 1 is',
    'even, and the digits sum to 23), so the answer would be: 4829',
    '',
    'Submission:',
    'Write your answer as plain text to a file (e.g. answer.txt) and submit that file, or',
    'pipe the same text to the submitter via stdin. Submit only the four digits, no prose.',
  ].join('\n');

  const problem = {
    family: 'logic',
    title: TITLE_CODE,
    briefing,
    data: { variant: 'codelock', clues: clues.slice(), digits: 4 },
    files: null,
    par: 0,
    meta: { difficulty, variant: 'codelock', seed },
  };
  return { problem, answer };
}

function verifyCodeLock(problem, submission) {
  const meta = problem.meta || {};
  // The answer is never stored in the problem: rebuild it deterministically from the seed.
  const rebuilt = meta.seed === undefined ? null : buildLogic(meta.seed, meta.difficulty);
  if (!rebuilt || !rebuilt.answer) {
    return { pass: false, detail: 'Malformed code-lock problem (missing seed).', score: null };
  }
  const answer = rebuilt.answer;
  const raw = submission && submission.text != null ? String(submission.text) : '';
  const normalized = raw.replace(/\s+/g, '');
  if (!/^\d{4}$/.test(normalized)) {
    return {
      pass: false,
      detail: 'Invalid answer: expected exactly four digits (0-9), e.g. 1234.',
      score: null,
    };
  }
  if (normalized === answer) {
    return { pass: true, detail: `Code ${normalized} accepted. Lock opened.`, score: null };
  }
  return { pass: false, detail: `Code ${normalized} does not match the clues.`, score: null };
}

// ---------------------------------------------------------------------------
// Family export
// ---------------------------------------------------------------------------

function buildLogic(seed, difficulty) {
  const d = clampDifficulty(difficulty);
  const next = mulberry32(seedToUint(seed));
  const variantRoll = next();
  if (variantRoll < 0.5) {
    return { problem: generateLightsOut(next, d, seed), answer: null };
  }
  const built = generateCodeLock(next, d, seed);
  return { problem: built.problem, answer: built.answer };
}

module.exports = {
  id: 'logic',
  name: 'Logic Puzzle',
  blurb: 'Deduce a 4-digit code from five clues, or switch off every light on a Lights Out grid.',

  generate({ seed, difficulty }) {
    return buildLogic(seed, difficulty).problem;
  },

  verify(problem, submission) {
    if (!problem || !problem.data) return { pass: false, detail: 'Malformed problem.', score: null };
    if (problem.data.variant === 'lightsout') return verifyLightsOut(problem, submission || {});
    if (problem.data.variant === 'codelock') return verifyCodeLock(problem, submission || {});
    return { pass: false, detail: 'Unknown logic variant.', score: null };
  },
};
