'use strict';

/**
 * Challenge family registry.
 *
 * Each family lives in its own module next to this file (logic.js, repair.js,
 * golf.js) and exports:
 *   { id, name, blurb, generate({ seed, difficulty }) -> problem, verify(problem, submission) -> { pass, detail, score } }
 *
 * Families are optional at load time: a missing or broken module is skipped and
 * recorded in `loadErrors` so the core can still run (and say so) while families
 * are being built.
 */

const path = require('path');

const FAMILY_FILES = ['logic', 'repair', 'golf'];

const loaded = [];
const loadErrors = [];

for (const file of FAMILY_FILES) {
  const full = path.join(__dirname, file);
  try {
    const mod = require(full);
    const family = mod && mod.default ? mod.default : mod;
    if (!family || typeof family !== 'object') {
      throw new Error('module did not export a family object');
    }
    if (typeof family.generate !== 'function' || typeof family.verify !== 'function') {
      throw new Error('family module must export generate() and verify()');
    }
    const id = typeof family.id === 'string' && family.id ? family.id : file;
    const entry = {
      id,
      name: typeof family.name === 'string' && family.name ? family.name : id,
      blurb: typeof family.blurb === 'string' ? family.blurb : '',
      generate: family.generate,
      verify: family.verify,
    };
    loaded.push(entry);
  } catch (err) {
    loadErrors.push({ file, message: err && err.message ? err.message : String(err) });
  }
}

// `loaded` is the default export (an Array of family modules, in canonical order).
// loadErrors is attached as a non-enumerable extra for diagnostics only.
Object.defineProperty(loaded, 'loadErrors', { value: loadErrors, enumerable: false });

module.exports = loaded;
