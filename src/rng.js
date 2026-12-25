'use strict';

/**
 * Deterministic PRNG helpers shared by the tower core and every challenge family.
 *
 * Everything here is a pure function of its inputs: the same seed always yields
 * the same sequence on every machine and every Node version, so a floor can be
 * regenerated from (seed, difficulty) alone.
 */

/**
 * Mulberry32 PRNG.
 * @param {number} seed 32-bit integer seed (coerced with >>> 0)
 * @returns {() => number} next() returning a float in [0, 1)
 */
function mulberry32(seed) {
  let a = (Number(seed) || 0) >>> 0;
  return function next() {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Inclusive random integer in [min, max].
 * @param {() => number} next
 * @param {number} min
 * @param {number} max
 * @returns {number}
 */
function intBetween(next, min, max) {
  const lo = Math.ceil(min);
  const hi = Math.floor(max);
  if (hi < lo) return lo;
  const value = lo + Math.floor(next() * (hi - lo + 1));
  return value > hi ? hi : value;
}

/**
 * Pick one element from an array using next(). Returns undefined for an empty array.
 * @param {() => number} next
 * @param {Array} arr
 */
function pick(next, arr) {
  if (!Array.isArray(arr) || arr.length === 0) return undefined;
  return arr[Math.floor(next() * arr.length)];
}

/**
 * Fisher-Yates shuffle. Returns a new array; the input is never modified.
 * @param {() => number} next
 * @param {Array} arr
 * @returns {Array}
 */
function shuffle(next, arr) {
  const out = Array.isArray(arr) ? arr.slice() : Array.from(arr);
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(next() * (i + 1));
    const tmp = out[i];
    out[i] = out[j];
    out[j] = tmp;
  }
  return out;
}

module.exports = { mulberry32, intBetween, pick, shuffle };
