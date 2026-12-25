'use strict';

// Plain-Node self-test for the three challenge families (logic, repair, golf).
// Run with:  node test/families.test.js
// Exit code 1 if any check fails.

const { spawnSync } = require('child_process');
const logic = require('../src/floors/logic');
const repair = require('../src/floors/repair');
const golf = require('../src/floors/golf');

let total = 0;
let failed = 0;

function report(name, ok, info) {
  total++;
  if (ok) {
    console.log(`PASS ${name}`);
  } else {
    failed++;
    console.log(`FAIL ${name}${info ? ' -- ' + info : ''}`);
  }
}

function guard(name, fn) {
  try {
    fn();
  } catch (err) {
    report(name, false, 'threw: ' + (err && err.stack ? err.stack.split('\n')[0] : String(err)));
  }
}

function sameJson(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

function findProblem(family, difficulty, pred, maxSeed) {
  const limit = maxSeed || 400;
  for (let seed = 1; seed <= limit; seed++) {
    const problem = family.generate({ seed, difficulty });
    if (!pred || pred(problem)) return { seed, problem };
  }
  return null;
}

// ---------------------------------------------------------------------------
// Logic: independent solvers
// ---------------------------------------------------------------------------

function solveLightsOut(n, board) {
  const lit = board.map((row) => row.split('').map(Number));
  const dirs = [[0, 0], [-1, 0], [1, 0], [0, -1], [0, 1]];
  const toggle = (g, r, c) => {
    for (const [dr, dc] of dirs) {
      const rr = r + dr;
      const cc = c + dc;
      if (rr >= 0 && rr < n && cc >= 0 && cc < n) g[rr][cc] ^= 1;
    }
  };
  let best = null;
  for (let mask = 0; mask < (1 << n); mask++) {
    const g = lit.map((row) => row.slice());
    const presses = [];
    for (let c = 0; c < n; c++) {
      if ((mask >> c) & 1) {
        presses.push([0, c]);
        toggle(g, 0, c);
      }
    }
    for (let r = 1; r < n; r++) {
      for (let c = 0; c < n; c++) {
        if (g[r - 1][c]) {
          presses.push([r, c]);
          toggle(g, r, c);
        }
      }
    }
    if (g[n - 1].every((v) => v === 0)) {
      if (!best || presses.length < best.length) best = presses;
    }
  }
  return best;
}

// Independent interpreter for the textual clues emitted by the code-lock variant.
function cluePredicate(text) {
  let m;
  if ((m = /^The sum of the four digits is (\d+)\.$/.exec(text))) {
    const s = Number(m[1]);
    return (d) => d[0] + d[1] + d[2] + d[3] === s;
  }
  if (/^All four digits are distinct\.$/.test(text)) return (d) => new Set(d).size === 4;
  if (/^The code contains a repeated digit\.$/.test(text)) return (d) => new Set(d).size < 4;
  if ((m = /^Exactly (\d+) of the four digits are even\.$/.exec(text))) {
    const e = Number(m[1]);
    return (d) => d.filter((v) => v % 2 === 0).length === e;
  }
  if ((m = /^The code does not contain the digit (\d)\.$/.exec(text))) {
    const v = Number(m[1]);
    return (d) => !d.includes(v);
  }
  if ((m = /^The code contains the digit (\d)\.$/.exec(text))) {
    const v = Number(m[1]);
    return (d) => d.includes(v);
  }
  if ((m = /^Digit (\d) is (even|odd)\.$/.exec(text))) {
    const i = Number(m[1]) - 1;
    const want = m[2];
    return (d) => (d[i] % 2 === 0 ? 'even' : 'odd') === want;
  }
  if ((m = /^Digit (\d) is (greater than|less than|equal to) digit (\d)\.$/.exec(text))) {
    const i = Number(m[1]) - 1;
    const j = Number(m[3]) - 1;
    const rel = m[2];
    return (d) => {
      const r = d[i] > d[j] ? 'greater than' : d[i] < d[j] ? 'less than' : 'equal to';
      return r === rel;
    };
  }
  if ((m = /^Digit (\d) plus digit (\d) equals (\d+)\.$/.exec(text))) {
    const i = Number(m[1]) - 1;
    const j = Number(m[2]) - 1;
    const s = Number(m[3]);
    return (d) => d[i] + d[j] === s;
  }
  if ((m = /^The difference between digit (\d) and digit (\d) is (\d+)\.$/.exec(text))) {
    const i = Number(m[1]) - 1;
    const j = Number(m[2]) - 1;
    const diff = Number(m[3]);
    return (d) => Math.abs(d[i] - d[j]) === diff;
  }
  if ((m = /^Digit (\d) is the single (largest|smallest) of the four digits\.$/.exec(text))) {
    const i = Number(m[1]) - 1;
    const kind = m[2];
    return (d) => {
      const ext = kind === 'largest' ? Math.max(...d) : Math.min(...d);
      return d[i] === ext && d.filter((v) => v === ext).length === 1;
    };
  }
  if ((m = /^The difference between the largest and the smallest digit is (\d+)\.$/.exec(text))) {
    const diff = Number(m[1]);
    return (d) => Math.max(...d) - Math.min(...d) === diff;
  }
  if ((m = /^Digit (\d) is (\d)\.$/.exec(text))) {
    const i = Number(m[1]) - 1;
    const v = Number(m[2]);
    return (d) => d[i] === v;
  }
  throw new Error('Unrecognised clue text: ' + text);
}

function solveCodeLock(clues) {
  const preds = clues.map(cluePredicate);
  const solutions = [];
  for (let n = 0; n < 10000; n++) {
    const d = [Math.floor(n / 1000), Math.floor(n / 100) % 10, Math.floor(n / 10) % 10, n % 10];
    if (preds.every((fn) => fn(d))) solutions.push(d.join(''));
  }
  return solutions;
}

// ---------------------------------------------------------------------------
// Repair: independent reference implementations of the three template specs
// ---------------------------------------------------------------------------

const REPAIR_REFERENCE = {
  wordstats: [
    "'use strict';",
    "const input = require('fs').readFileSync(0, 'utf8');",
    'const words = [];',
    'for (const line of input.split(/\\r?\\n/)) {',
    '  const t = line.trim();',
    '  if (t === \'\') continue;',
    '  for (const w of t.toLowerCase().split(/\\s+/)) words.push(w);',
    '}',
    'let long = 0;',
    'const freq = new Map();',
    'for (const w of words) {',
    '  if (w.length >= 5) long++;',
    '  freq.set(w, (freq.get(w) || 0) + 1);',
    '}',
    "let top = '(none)';",
    'let topCount = 0;',
    'for (const [w, n] of freq) {',
    '  if (n > topCount || (n === topCount && w < top)) { top = w; topCount = n; }',
    '}',
    "console.log('words: ' + words.length);",
    "console.log('long: ' + long);",
    "console.log('top: ' + top);",
  ].join('\n') + '\n',

  logparse: [
    "'use strict';",
    "const input = require('fs').readFileSync(0, 'utf8');",
    'const counts = { ERROR: 0, WARN: 0, INFO: 0 };',
    "let lastError = '(none)';",
    'for (const line of input.split(/\\r?\\n/)) {',
    '  const t = line.trim();',
    '  if (t === \'\') continue;',
    '  const sp = t.search(/\\s/);',
    '  const level = (sp === -1 ? t : t.slice(0, sp)).toUpperCase();',
    "  const message = sp === -1 ? '' : t.slice(sp).trim();",
    '  if (Object.prototype.hasOwnProperty.call(counts, level)) {',
    '    counts[level]++;',
    "    if (level === 'ERROR') lastError = message;",
    '  }',
    '}',
    "console.log('ERROR: ' + counts.ERROR);",
    "console.log('WARN: ' + counts.WARN);",
    "console.log('INFO: ' + counts.INFO);",
    "console.log('last: ' + lastError);",
  ].join('\n') + '\n',

  filenames: [
    "'use strict';",
    "const input = require('fs').readFileSync(0, 'utf8');",
    'const out = [];',
    'for (const line of input.split(/\\r?\\n/)) {',
    '  const t = line.trim();',
    '  if (t === \'\') continue;',
    "  let name = t.replace(/\\s+/g, '_').toLowerCase();",
    "  if (!name.endsWith('.txt')) name += '.txt';",
    '  out.push(name);',
    '}',
    "if (out.length) process.stdout.write(out.join('\\n') + '\\n');",
  ].join('\n') + '\n',
};

// ---------------------------------------------------------------------------
// Golf: reference golf solutions (must fit the tight difficulty-10 pars)
// ---------------------------------------------------------------------------

const GOLF_REFERENCE = {
  digitsum: "s=0;for(c of require('fs').readFileSync(0))s+=c%16%10;console.log(s)",
  fizzbuzz: "for(i=0,n=+require('fs').readFileSync(0);i++<n;)console.log(i%3?i:'Fizz')",
  staircase: "for(i=0,n=+require('fs').readFileSync(0);i++<n;)console.log('*'.repeat(i))",
};

// ---------------------------------------------------------------------------
// Logic family tests
// ---------------------------------------------------------------------------

function testLogic() {
  let sawLights = false;
  let sawCode = false;

  for (const d of [1, 5, 10]) {
    const lo = findProblem(logic, d, (p) => p.data.variant === 'lightsout');
    if (!lo) {
      report(`logic d${d} lightsout problem available`, false, 'no lightsout seed found');
    } else {
      const { seed, problem } = lo;
      const n = problem.data.n;
      const k = problem.par;
      guard(`logic d${d} lightsout (seed ${seed})`, () => {
        const lit = problem.data.board.join('').replace(/0/g, '').length;
        report(`logic d${d} lightsout (seed ${seed}, N=${n}, K=${k}) board is non-trivial`, lit > 0 && n >= 3 && n <= 7 && k > 0, `lit=${lit}`);
        const presses = solveLightsOut(n, problem.data.board);
        report(`logic d${d} lightsout (seed ${seed}) independent solver finds a solution`, Array.isArray(presses) && presses.length <= k, presses ? `presses=${presses.length}` : 'none');
        const text = presses
          .map(([r, c], i) => (i % 2 === 0 ? `${r} ${c}` : `${r}, ${c}`))
          .join('\n\n');
        const v = logic.verify(problem, { text, files: null });
        report(
          `logic d${d} lightsout (seed ${seed}) known-correct solution passes`,
          v.pass === true && v.score === presses.length && v.score <= k && typeof v.detail === 'string' && v.detail.length > 0,
          JSON.stringify(v)
        );
        const wrong = logic.verify(problem, { text: '', files: null });
        report(`logic d${d} lightsout (seed ${seed}) empty/wrong solution rejected`, wrong.pass === false, JSON.stringify(wrong));
        const oob = logic.verify(problem, { text: `${n} 0`, files: null });
        report(`logic d${d} lightsout (seed ${seed}) out-of-range press rejected`, oob.pass === false && oob.score === null, JSON.stringify(oob));
        const malformed = logic.verify(problem, { text: 'hello world', files: null });
        report(`logic d${d} lightsout (seed ${seed}) malformed answer rejected`, malformed.pass === false && malformed.score === null, JSON.stringify(malformed));

        const again = logic.generate({ seed, difficulty: d });
        report(`logic d${d} lightsout (seed ${seed}) generation is deterministic`, sameJson(problem, again));
      });
      sawLights = true;
    }

    const cl = findProblem(logic, d, (p) => p.data.variant === 'codelock');
    if (!cl) {
      report(`logic d${d} codelock problem available`, false, 'no codelock seed found');
    } else {
      const { seed, problem } = cl;
      guard(`logic d${d} codelock (seed ${seed})`, () => {
        report(`logic d${d} codelock (seed ${seed}) has exactly 5 clues`, Array.isArray(problem.data.clues) && problem.data.clues.length === 5, 'clues=' + JSON.stringify(problem.data.clues));
        const sols = solveCodeLock(problem.data.clues);
        report(`logic d${d} codelock (seed ${seed}) clues pin a unique code`, sols.length === 1, 'solutions=' + JSON.stringify(sols));
        const answer = sols[0];
        const v = logic.verify(problem, { text: answer, files: null });
        report(
          `logic d${d} codelock (seed ${seed}, code ${answer}) known-correct solution passes`,
          v.pass === true && v.score === null && typeof v.detail === 'string' && v.detail.length > 0,
          JSON.stringify(v)
        );
        // Submission tolerates spaces between digits.
        const spaced = answer.split('').join(' ');
        const vs = logic.verify(problem, { text: spaced, files: null });
        report(`logic d${d} codelock (seed ${seed}) spaced digits accepted`, vs.pass === true, JSON.stringify(vs));
        const other = String((Number(answer) + 1) % 10000).padStart(4, '0');
        const wrong = logic.verify(problem, { text: other, files: null });
        report(`logic d${d} codelock (seed ${seed}) wrong code rejected`, wrong.pass === false && wrong.score === null, JSON.stringify(wrong));
        const bad = logic.verify(problem, { text: '12ab', files: null });
        report(`logic d${d} codelock (seed ${seed}) non-4-digit answer rejected`, bad.pass === false, JSON.stringify(bad));

        report(
          `logic d${d} codelock (seed ${seed}) meta leaks no answer`,
          !Object.prototype.hasOwnProperty.call(problem.meta, 'answer') && !JSON.stringify(problem.data).includes('"' + answer + '"'),
          JSON.stringify(problem.meta)
        );

        const again = logic.generate({ seed, difficulty: d });
        report(`logic d${d} codelock (seed ${seed}) generation is deterministic`, sameJson(problem, again));
      });
      sawCode = true;
    }
  }

  // Both variants are reachable from seeds.
  const variants = new Set();
  for (let seed = 1; seed <= 40; seed++) variants.add(logic.generate({ seed, difficulty: 5 }).data.variant);
  report('logic both variants reachable across seeds', sawLights && sawCode && variants.has('lightsout') && variants.has('codelock'), [...variants].join(','));

  // Different seeds produce different boards/problems (sanity, not all identical).
  const boards = new Set();
  for (let seed = 1; seed <= 8; seed++) {
    const p = logic.generate({ seed, difficulty: 3 });
    boards.add(JSON.stringify(p.data));
  }
  report('logic seeds produce varied problems', boards.size > 1, 'unique=' + boards.size);
}

// ---------------------------------------------------------------------------
// Repair family tests
// ---------------------------------------------------------------------------

function testRepair() {
  const covered = new Set();
  const dValues = [1, 5, 10];

  for (const d of dValues) {
    // Pick a seed whose template has not been covered yet (so all 3 templates get verified).
    let chosen = null;
    for (let seed = 1; seed <= 400 && !chosen; seed++) {
      const problem = repair.generate({ seed, difficulty: d });
      if (!covered.has(problem.data.template)) chosen = { seed, problem };
    }
    if (!chosen) chosen = findProblem(repair, d);
    const { seed, problem } = chosen;
    const template = problem.data.template;
    covered.add(template);

    guard(`repair d${d} ${template} (seed ${seed})`, () => {
      const gold = REPAIR_REFERENCE[template];
      report(`repair d${d} ${template} has a known-correct reference script`, typeof gold === 'string', 'unknown template ' + template);
      report(`repair d${d} ${template} provides broken.js`, !!(problem.files && typeof problem.files['broken.js'] === 'string'), JSON.stringify(Object.keys(problem.files || {})));
      report(`repair d${d} ${template} par equals test case count`, problem.par === problem.data.caseCount && problem.par >= 4, `par=${problem.par} caseCount=${problem.data.caseCount}`);
      report(`repair d${d} ${template} meta leaks no bug/test data`, !('bug' in problem.meta) && !('tests' in problem.data) && !('tests' in problem.meta), Object.keys(problem.meta).join(','));

      // Known-correct solution: text path for d=5/10, files path for d=1.
      const submission = d === 1
        ? { text: '', files: { 'broken.js': gold } }
        : { text: gold, files: null };
      const v = repair.verify(problem, submission);
      report(
        `repair d${d} ${template} (seed ${seed}, par ${problem.par}) known-correct solution passes`,
        v.pass === true && v.score === null && typeof v.detail === 'string' && v.detail.includes(String(problem.par)),
        JSON.stringify(v)
      );

      // Deliberately wrong: the broken script itself.
      const vw = repair.verify(problem, { text: problem.files['broken.js'], files: null });
      report(`repair d${d} ${template} (seed ${seed}) broken script is rejected`, vw.pass === false, JSON.stringify(vw));

      // Deliberately wrong: a script that just prints something.
      const vs = repair.verify(problem, { text: 'console.log("hello");\n', files: null });
      report(`repair d${d} ${template} (seed ${seed}) trivial script is rejected`, vs.pass === false, JSON.stringify(vs));

      const again = repair.generate({ seed, difficulty: d });
      report(`repair d${d} ${template} (seed ${seed}) generation is deterministic`, sameJson(problem, again));
      report(`repair d${d} ${template} (seed ${seed}) regenerated problem keeps the same par`, again.par === problem.par);
    });
  }

  report('repair all 3 templates covered across difficulties', covered.size === 3, [...covered].join(','));
}

// ---------------------------------------------------------------------------
// Golf family tests
// ---------------------------------------------------------------------------

function testGolf() {
  const covered = new Set();
  for (const d of [1, 5, 10]) {
    let chosen = null;
    for (let seed = 1; seed <= 400 && !chosen; seed++) {
      const problem = golf.generate({ seed, difficulty: d });
      if (!covered.has(problem.meta.spec)) chosen = { seed, problem };
    }
    if (!chosen) chosen = findProblem(golf, d);
    const { seed, problem } = chosen;
    const specId = problem.meta.spec;
    covered.add(specId);
    const ref = GOLF_REFERENCE[specId];

    guard(`golf d${d} ${specId} (seed ${seed})`, () => {
      report(`golf d${d} ${specId} has a reference solution`, typeof ref === 'string', 'unknown spec ' + specId);
      const refBytes = Buffer.byteLength(ref.trim(), 'utf8');

      const v = golf.verify(problem, { text: ref, files: null });
      report(
        `golf d${d} ${specId} (seed ${seed}, par ${problem.par}) reference solution (${refBytes} bytes) passes`,
        v.pass === true && typeof v.score === 'number' && v.score > 0 && v.score === refBytes && refBytes <= problem.par,
        JSON.stringify(v)
      );

      const wrongCode = "console.log('nope')";
      const vw = golf.verify(problem, { text: wrongCode, files: null });
      const wrongBytes = Buffer.byteLength(wrongCode.trim(), 'utf8');
      report(
        `golf d${d} ${specId} (seed ${seed}) wrong program fails with positive byte score`,
        vw.pass === false && typeof vw.score === 'number' && vw.score === wrongBytes && vw.score > 0,
        JSON.stringify(vw)
      );

      report(
        `golf d${d} ${specId} (seed ${seed}) meta leaks no test vectors`,
        !('vectors' in problem.meta) && !('tests' in problem.meta) && !('tests' in problem.data),
        Object.keys(problem.meta).join(',')
      );

      const again = golf.generate({ seed, difficulty: d });
      report(`golf d${d} ${specId} (seed ${seed}) generation is deterministic`, sameJson(problem, again));
    });
  }
  report('golf all 3 specs covered across difficulties', covered.size === 3, [...covered].join(','));

  // Calibration: d1 par is easy (~120), d10 par is tight and achievable for every spec.
  for (const specId of Object.keys(GOLF_REFERENCE)) {
    const d1 = findProblem(golf, 1, (p) => p.meta.spec === specId);
    const d10 = findProblem(golf, 10, (p) => p.meta.spec === specId);
    if (!d1 || !d10) {
      report(`golf calibration ${specId} reachable at d1 and d10`, false, 'seed not found');
      continue;
    }
    const ref = GOLF_REFERENCE[specId];
    const refBytes = Buffer.byteLength(ref.trim(), 'utf8');
    report(`golf calibration ${specId} d1 par is 120 (easy)`, d1.problem.par === 120, 'par=' + d1.problem.par);
    report(
      `golf calibration ${specId} d10 par is tight (${d10.problem.par}) and reference (${refBytes} bytes) fits`,
      d10.problem.par >= refBytes && d10.problem.par <= refBytes + 3,
      `par=${d10.problem.par} ref=${refBytes}`
    );

    guard(`golf d10 ${specId} over-par check`, () => {
      const v = golf.verify(d10.problem, { text: ref, files: null });
      report(`golf d10 ${specId} reference passes at tight par`, v.pass === true && v.score === refBytes, JSON.stringify(v));

      // Same correct solution, padded past par: all tests pass but the floor must reject it.
      const padded = '/*' + 'p'.repeat(40) + '*/\n' + ref;
      const paddedBytes = Buffer.byteLength(padded.trim(), 'utf8');
      const vp = golf.verify(d10.problem, { text: padded, files: null });
      report(
        `golf d10 ${specId} correct code over par (${paddedBytes} > ${d10.problem.par}) is rejected`,
        paddedBytes > d10.problem.par && vp.pass === false && vp.score === paddedBytes && /par/i.test(vp.detail),
        JSON.stringify(vp)
      );
    });

    // par must be non-increasing across difficulties 1..10.
    const pars = [];
    for (let d = 1; d <= 10; d++) {
      const found = findProblem(golf, d, (p) => p.meta.spec === specId);
      pars.push(found ? found.problem.par : NaN);
    }
    let monotone = true;
    for (let i = 1; i < pars.length; i++) if (!(pars[i] <= pars[i - 1])) monotone = false;
    report(`golf calibration ${specId} par decreases with difficulty (${pars.join(',')})`, monotone, pars.join(','));
  }

  // Files-based submission path and empty submission handling.
  const found = findProblem(golf, 2, (p) => p.meta.spec === 'digitsum');
  if (found) {
    guard('golf files submission and empty handling', () => {
      const ref = GOLF_REFERENCE.digitsum;
      const vf = golf.verify(found.problem, { text: '', files: { 'solution.js': ref } });
      report('golf accepts solution via files map', vf.pass === true && vf.score === Buffer.byteLength(ref.trim(''), 'utf8'), JSON.stringify(vf));
      const ve = golf.verify(found.problem, { text: '   \n', files: null });
      report('golf empty submission fails with score 0', ve.pass === false && ve.score === 0, JSON.stringify(ve));
    });
  }
}

// ---------------------------------------------------------------------------
// Run
// ---------------------------------------------------------------------------

guard('logic family', testLogic);
guard('repair family', testRepair);
guard('golf family', testGolf);

console.log('');
console.log(`SUMMARY: ${total - failed}/${total} checks passed${failed ? `, ${failed} FAILED` : ''}`);
process.exit(failed ? 1 : 0);
