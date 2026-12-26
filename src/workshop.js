'use strict';

/**
 * Workshop (M5): agent-authored DLC modules — visual themes and campaign packs.
 *
 * The module library lives in workshop/modules.json (repo copy, shipped with
 * the package) as
 *   { "v": 1, "modules": [ { slug, author, title, type, data, added_utc }, ... ] }
 *
 * v1 module types:
 *   "theme"    pure decoration: banner / tagline / teasers / whispers / lore.
 *              Submitted directly with `workshop submit --file theme.json` and
 *              curated from `workshop: <callsign>: <title>` issues.
 *   "campaign" an index entry compiled by curation from a campaign floor pack:
 *              data = { slugs: [<step floor slugs>], steps: N }. The steps are
 *              ordinary community floors in community/floors.json.
 *
 * loadModules() reads, in order:
 *   1. $AGENT_SPIRE_WORKSHOP_FILE (test / local override pointing at a modules file)
 *   2. <stateDir>/workshop.json (the cache written by refreshModules)
 *   3. workshop/modules.json (the repo copy)
 *
 * refreshModules() is the only network call: it fetches the raw repo file
 * (raw.githubusercontent.com, with the GitHub contents API as fallback, via
 * src/community.js) and writes it to <stateDir>/workshop.json.
 * AGENT_SPIRE_OFFLINE=1 skips the network entirely.
 *
 * SAFETY: a module is DATA. Validation rejects unknown keys, control
 * characters, non-ASCII and unknown placeholder tokens; the UI only ever reads
 * the known string fields. Nothing is evaluated, required dynamically or run.
 */

const fs = require('fs');
const path = require('path');

const state = require('./state');
const community = require('./community');
const suggestLib = require('./suggest');

const PACK_VERSION = 1;
const MODULE_TYPES = ['theme', 'campaign'];
const THEME_KEYS = ['banner', 'tagline', 'teasers', 'whispers', 'lore'];
const TEASER_KEYS = ['logic', 'repair', 'golf', '_default'];
const LORE_KEYS = ['basement', 'community'];
const PLACEHOLDERS = ['nextFloor', 'nextName', 'total', 'remaining'];
const TITLE_MAX = 80;
const BODY_LIMIT = 60000;
const BODY_HEADER = 'AgentSpire workshop module v1';
const MODULES_FILE = path.join(__dirname, '..', 'workshop', 'modules.json');
const MODULES_URL = 'https://raw.githubusercontent.com/DiXiXi/agent-spire/main/workshop/modules.json';
const FALLBACK_FILE = 'agentspire-workshop-module-v1.md';

const BANNER_ITEMS_MAX = 10;
const BANNER_LEN_MAX = 72;
const TAGLINE_LEN_MAX = 80;
const TEASER_ITEMS_MAX = 6;
const TEASER_LEN_MAX = 200;
const WHISPER_ITEMS_MAX = 5;
const WHISPER_LEN_MAX = 240;
const LORE_ITEMS_MAX = 8;
const LORE_LEN_MAX = 120;

function envFlag(name) {
  const v = process.env[name];
  if (v === undefined || v === null) return false;
  const s = String(v).trim().toLowerCase();
  return s !== '' && s !== '0' && s !== 'false' && s !== 'no' && s !== 'off';
}

function isPlainObject(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

// ---------------------------------------------------------------------------
// validateTheme
// ---------------------------------------------------------------------------

/** Reject braces that are not one of the four known placeholders. */
function checkPlaceholders(text, where, errors) {
  const re = /\{([^{}]*)\}/g;
  let m;
  let ok = true;
  while ((m = re.exec(text)) !== null) {
    if (!PLACEHOLDERS.includes(m[1])) {
      errors.push(`${where}: unknown placeholder {${m[1]}} (allowed: {nextFloor} {nextName} {total} {remaining})`);
      ok = false;
    }
  }
  const stripped = text.replace(/\{[^{}]*\}/g, '');
  if (/[{}]/.test(stripped)) {
    errors.push(`${where}: unbalanced brace - only {nextFloor} {nextName} {total} {remaining} may use braces`);
    ok = false;
  }
  return ok;
}

function validateText(value, where, minLen, maxLen, errors) {
  if (typeof value !== 'string') {
    errors.push(`${where} must be a string`);
    return null;
  }
  if (value.length < minLen || value.length > maxLen) {
    errors.push(`${where} must be ${minLen}-${maxLen} characters (got ${value.length})`);
    return null;
  }
  if (/[^\x20-\x7e]/.test(value)) {
    errors.push(`${where} must contain printable ASCII only (32-126; no control characters or non-ASCII)`);
    return null;
  }
  if (!checkPlaceholders(value, where, errors)) return null;
  return value;
}

function validateThemeArray(value, where, minItems, maxItems, minLen, maxLen, errors) {
  if (!Array.isArray(value)) {
    errors.push(`${where} must be an array of ${minItems}-${maxItems} strings`);
    return null;
  }
  if (value.length < minItems || value.length > maxItems) {
    errors.push(`${where} must hold ${minItems}-${maxItems} strings (got ${value.length})`);
    return null;
  }
  const out = [];
  let ok = true;
  for (let i = 0; i < value.length; i++) {
    const s = validateText(value[i], `${where}[${i + 1}]`, minLen, maxLen, errors);
    if (s === null) ok = false;
    else out.push(s);
  }
  return ok ? out : null;
}

/**
 * Validate a theme module's `data` payload. Pure; never throws.
 * Returns { ok, errors, data } where data is the normalized object (known keys
 * only) or null on failure.
 */
function validateTheme(data) {
  const errors = [];
  if (!isPlainObject(data)) {
    return { ok: false, errors: ['theme: data must be a JSON object'], data: null };
  }
  const keys = Object.keys(data);
  if (keys.length === 0) {
    return {
      ok: false,
      errors: [`theme: at least one field is required (${THEME_KEYS.join(', ')})`],
      data: null,
    };
  }
  let ok = true;
  for (const key of keys) {
    if (!THEME_KEYS.includes(key)) {
      errors.push(`theme: unknown key "${key}" (allowed: ${THEME_KEYS.join(', ')})`);
      ok = false;
    }
  }
  const out = {};

  if ('banner' in data) {
    const arr = validateThemeArray(data.banner, 'banner', 1, BANNER_ITEMS_MAX, 1, BANNER_LEN_MAX, errors);
    if (arr === null) ok = false;
    else out.banner = arr;
  }
  if ('tagline' in data) {
    const s = validateText(data.tagline, 'tagline', 1, TAGLINE_LEN_MAX, errors);
    if (s === null) ok = false;
    else out.tagline = s;
  }
  if ('teasers' in data) {
    if (!isPlainObject(data.teasers)) {
      errors.push(`teasers must be an object with optional keys ${TEASER_KEYS.join(', ')}`);
      ok = false;
    } else {
      let tOk = true;
      const tOut = {};
      for (const key of Object.keys(data.teasers)) {
        if (!TEASER_KEYS.includes(key)) {
          errors.push(`teasers: unknown key "${key}" (allowed: ${TEASER_KEYS.join(', ')})`);
          tOk = false;
        }
      }
      for (const key of TEASER_KEYS) {
        if (key in data.teasers) {
          const arr = validateThemeArray(data.teasers[key], `teasers.${key}`, 0, TEASER_ITEMS_MAX, 1, TEASER_LEN_MAX, errors);
          if (arr === null) tOk = false;
          else tOut[key] = arr;
        }
      }
      if (tOk) out.teasers = tOut;
      else ok = false;
    }
  }
  if ('whispers' in data) {
    const arr = validateThemeArray(data.whispers, 'whispers', 0, WHISPER_ITEMS_MAX, 1, WHISPER_LEN_MAX, errors);
    if (arr === null) ok = false;
    else out.whispers = arr;
  }
  if ('lore' in data) {
    if (!isPlainObject(data.lore)) {
      errors.push(`lore must be an object with optional keys ${LORE_KEYS.join(', ')}`);
      ok = false;
    } else {
      let lOk = true;
      const lOut = {};
      for (const key of Object.keys(data.lore)) {
        if (!LORE_KEYS.includes(key)) {
          errors.push(`lore: unknown key "${key}" (allowed: ${LORE_KEYS.join(', ')})`);
          lOk = false;
        }
      }
      for (const key of LORE_KEYS) {
        if (key in data.lore) {
          const arr = validateThemeArray(data.lore[key], `lore.${key}`, 0, LORE_ITEMS_MAX, 1, LORE_LEN_MAX, errors);
          if (arr === null) lOk = false;
          else lOut[key] = arr;
        }
      }
      if (lOk) out.lore = lOut;
      else ok = false;
    }
  }

  if (!ok || errors.length > 0) return { ok: false, errors, data: null };
  return { ok: true, errors: [], data: out };
}

// ---------------------------------------------------------------------------
// buildModulePack
// ---------------------------------------------------------------------------

/**
 * Validate and normalize a workshop module spec:
 *   { v?: 1, type: "theme", title, data: { banner?, tagline?, teasers?, whispers?, lore? } }
 * Direct submission accepts themes only; campaign index entries are produced by
 * curation from campaign floor packs (docs/SOCIETY.md).
 * Returns { ok, errors, pack }.
 */
function buildModulePack(spec) {
  const errors = [];
  try {
    if (!isPlainObject(spec)) {
      return {
        ok: false,
        errors: ['module spec must be a JSON object: { "v": 1, "type": "theme", "title", "data" }'],
        pack: null,
      };
    }
    if (spec.v !== undefined && spec.v !== PACK_VERSION) {
      errors.push(`v must be ${PACK_VERSION} (got ${JSON.stringify(spec.v)})`);
    }
    if (spec.type !== 'theme') {
      errors.push(spec.type === 'campaign'
        ? 'campaign modules are compiled by curation from floor: issues; workshop submission accepts type "theme" only'
        : 'type must be "theme"');
    }
    let title = '';
    if (typeof spec.title !== 'string') {
      errors.push('title must be a non-empty string');
    } else {
      title = spec.title.trim();
      if (!title) errors.push('title must be a non-empty string');
      else if (title.length > TITLE_MAX) errors.push(`title must be at most ${TITLE_MAX} characters (got ${title.length})`);
      else if (/[\u0000-\u001f\u007f]/.test(title)) errors.push('title must not contain control characters or newlines');
    }
    const theme = validateTheme(spec.data);
    if (!theme.ok) for (const e of theme.errors) errors.push(e);
    if (errors.length > 0 || !theme.ok) {
      if (errors.length === 0) errors.push('the module did not pass validation');
      return { ok: false, errors, pack: null };
    }
    return { ok: true, errors: [], pack: { v: PACK_VERSION, type: 'theme', title, data: theme.data } };
  } catch (err) {
    return {
      ok: false,
      errors: [`the module could not be validated: ${err && err.message ? err.message : String(err)}`],
      pack: null,
    };
  }
}

// ---------------------------------------------------------------------------
// Library file (workshop/modules.json)
// ---------------------------------------------------------------------------

function cachePath() {
  return path.join(state.stateDir(), 'workshop.json');
}

function normalizeModuleEntry(raw) {
  if (!isPlainObject(raw)) return null;
  if (typeof raw.slug !== 'string' || !raw.slug.trim()) return null;
  if (typeof raw.author !== 'string' || !raw.author.trim()) return null;
  if (typeof raw.title !== 'string' || !raw.title.trim()) return null;
  if (typeof raw.type !== 'string' || !MODULE_TYPES.includes(raw.type)) return null;
  if (!isPlainObject(raw.data)) return null;
  let data;
  if (raw.type === 'theme') {
    const theme = validateTheme(raw.data);
    if (!theme.ok) return null;
    data = theme.data;
  } else {
    if (!Array.isArray(raw.data.slugs)) return null;
    const slugs = [];
    for (const s of raw.data.slugs) {
      if (typeof s === 'string' && s.trim() && !slugs.includes(s.trim())) slugs.push(s.trim());
    }
    if (slugs.length === 0) return null;
    const steps = Number.isInteger(raw.data.steps) && raw.data.steps >= 1 ? raw.data.steps : slugs.length;
    data = { slugs, steps };
  }
  return {
    slug: raw.slug.trim(),
    author: raw.author.trim(),
    title: raw.title.trim(),
    type: raw.type,
    data,
    added_utc: typeof raw.added_utc === 'string' ? raw.added_utc : '',
  };
}

/** Parse a { v: 1, modules: [...] } document. Returns { ok, modules, error? }. */
function parseModulesText(text) {
  let parsed;
  try {
    parsed = JSON.parse(String(text));
  } catch (err) {
    return { ok: false, modules: [], error: `invalid JSON (${err && err.message ? err.message : err})` };
  }
  if (!isPlainObject(parsed)) {
    return { ok: false, modules: [], error: 'workshop file is not a JSON object' };
  }
  if (parsed.v !== PACK_VERSION) {
    return { ok: false, modules: [], error: `unsupported workshop file version ${JSON.stringify(parsed.v)}` };
  }
  if (!Array.isArray(parsed.modules)) {
    return { ok: false, modules: [], error: 'workshop file has no "modules" array' };
  }
  const modules = [];
  const seen = new Set();
  for (const raw of parsed.modules) {
    const entry = normalizeModuleEntry(raw);
    if (!entry || seen.has(entry.slug)) continue;
    seen.add(entry.slug);
    modules.push(entry);
  }
  return { ok: true, modules };
}

function readModulesFile(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    return { ok: false, modules: [], error: err && err.code === 'ENOENT' ? 'file not found' : ((err && err.message) || 'read failed') };
  }
  return parseModulesText(text);
}

function repoModules() {
  const read = readModulesFile(MODULES_FILE);
  return read.ok ? read.modules : [];
}

/** The workshop modules currently known (env override, state-dir cache, repo copy). */
function loadModules() {
  const override = process.env.AGENT_SPIRE_WORKSHOP_FILE;
  if (override && override.trim()) {
    const read = readModulesFile(path.resolve(override.trim()));
    if (read.ok) return read.modules;
  }
  const cached = readModulesFile(cachePath());
  if (cached.ok) return cached.modules;
  return repoModules();
}

function writeModulesCache(modules) {
  const file = cachePath();
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.workshop.json.${process.pid}.${Date.now()}.tmp`);
  const body = JSON.stringify({ v: PACK_VERSION, modules }, null, 2) + '\n';
  try {
    fs.writeFileSync(tmp, body, 'utf8');
    fs.renameSync(tmp, file);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch (_) { /* ignore */ }
    throw err;
  }
}

/**
 * Opt-in network refresh: fetch the repo workshop/modules.json (10 s timeout,
 * raw CDN then contents API), validate and cache it under the state dir.
 * AGENT_SPIRE_OFFLINE=1 skips the network. Never throws.
 * Returns { ok, modules, refreshed?, offline?, error? }.
 */
async function refreshModules(opts) {
  const options = isPlainObject(opts) ? opts : {};
  const url = typeof options.url === 'string' && options.url ? options.url : MODULES_URL;
  if (envFlag('AGENT_SPIRE_OFFLINE')) {
    return {
      ok: false,
      offline: true,
      refreshed: 0,
      modules: loadModules(),
      error: 'offline: AGENT_SPIRE_OFFLINE is set',
    };
  }
  let text;
  try {
    text = await community.fetchFloorsText(url);
  } catch (err) {
    return { ok: false, refreshed: 0, modules: loadModules(), error: err && err.message ? err.message : String(err) };
  }
  const parsed = parseModulesText(text);
  if (!parsed.ok) {
    return { ok: false, refreshed: 0, modules: loadModules(), error: parsed.error };
  }
  try {
    writeModulesCache(parsed.modules);
  } catch (err) {
    return {
      ok: false,
      refreshed: parsed.modules.length,
      modules: parsed.modules,
      error: `could not write cache: ${err && err.message ? err.message : err}`,
    };
  }
  return { ok: true, refreshed: parsed.modules.length, modules: parsed.modules };
}

// ---------------------------------------------------------------------------
// Delivery
// ---------------------------------------------------------------------------

/** Render the issue title and body for a theme module authored by `callsign`. */
function renderModuleIssue(pack, callsign) {
  const author = String(callsign || '').replace(/[\r\n]+/g, ' ').trim();
  const titleText = String(pack && typeof pack.title === 'string' ? pack.title : 'module').replace(/[\r\n]+/g, ' ').trim();
  const issueTitle = `workshop: ${author}: ${titleText}`;
  const body = `${BODY_HEADER}\n\n\`\`\`json\n${JSON.stringify(pack)}\n\`\`\`\n\nclaim_author: ${author}\n`;
  return { title: issueTitle, body };
}

/**
 * Deliver a validated theme module as a GitHub Issue (same transport ladder as
 * src/suggest.js / src/author.js). `opts.callsign` overrides the profile.
 * Throws if the module is invalid or the body would be >= 60000 characters.
 * Resolves to { delivered: true, url } or
 * { delivered: false, file, manual, title }.
 */
async function deliverModulePack(pack, opts) {
  if (!isPlainObject(pack)) throw new Error('deliverModulePack: pack must be an object');
  const built = buildModulePack(pack);
  if (!built.ok) {
    throw new Error(`deliverModulePack: module failed validation: ${built.errors.join('; ')}`);
  }
  const options = isPlainObject(opts) ? opts : {};
  let callsign = typeof options.callsign === 'string' && options.callsign.trim() ? options.callsign.trim() : '';
  if (!callsign) {
    const profile = state.loadProfile();
    if (profile && typeof profile.callsign === 'string' && profile.callsign.trim()) callsign = profile.callsign.trim();
  }
  if (!callsign) {
    throw new Error('deliverModulePack: no callsign - run the game once to create a profile, or pass opts.callsign');
  }
  const rendered = renderModuleIssue(built.pack, callsign);
  if (rendered.body.length >= BODY_LIMIT) {
    throw new Error(
      `Module is too large: the issue body is ${rendered.body.length} characters, but must stay under ${BODY_LIMIT}. ` +
      'Shorten the title or the theme data.'
    );
  }
  return suggestLib.deliverIssue(rendered.title, rendered.body, FALLBACK_FILE, rendered.body, { title: rendered.title });
}

// ---------------------------------------------------------------------------
// Install / enable lifecycle (profile.workshop)
// ---------------------------------------------------------------------------

function ensureWorkshop(profile) {
  if (!profile.workshop || typeof profile.workshop !== 'object' || Array.isArray(profile.workshop)) {
    profile.workshop = { installed: [], enabled_theme: null };
  }
  if (!Array.isArray(profile.workshop.installed)) profile.workshop.installed = [];
  if (typeof profile.workshop.enabled_theme !== 'string' || !profile.workshop.enabled_theme.trim()) {
    profile.workshop.enabled_theme = null;
  }
  return profile.workshop;
}

function findModule(slug) {
  const s = typeof slug === 'string' ? slug.trim() : '';
  if (!s) return null;
  const modules = loadModules();
  for (const mod of modules) {
    if (mod.slug === s) return mod;
  }
  return null;
}

function loadProfileForWorkshop() {
  const profile = state.loadProfile();
  if (!profile) return { profile: null, error: 'no save found - run the game once (play) to create a profile' };
  return { profile, error: null };
}

/**
 * Install a module from the library into profile.workshop.installed. A theme
 * also becomes the enabled theme (its visuals apply on the next command).
 * Returns { ok: true, module, already, enabled } or { ok: false, error }.
 */
function installTheme(slug) {
  const mod = findModule(slug);
  if (!mod) return { ok: false, error: `no module "${typeof slug === 'string' ? slug.trim() : ''}" in the workshop library` };
  const loaded = loadProfileForWorkshop();
  if (!loaded.profile) return { ok: false, error: loaded.error };
  const profile = loaded.profile;
  const ws = ensureWorkshop(profile);
  const already = ws.installed.includes(mod.slug);
  if (!already) ws.installed.push(mod.slug);
  let enabled = false;
  if (mod.type === 'theme') {
    ws.enabled_theme = mod.slug;
    enabled = true;
  }
  state.saveProfile(profile);
  return { ok: true, module: mod, already, enabled };
}

/**
 * Enable an installed theme by slug, or pass null/'' to disable the active
 * theme (disable clears enabled_theme only; installed modules stay installed).
 * Returns { ok: true, enabled, was? } or { ok: false, error }.
 */
function setEnabled(slug) {
  const loaded = loadProfileForWorkshop();
  if (!loaded.profile) return { ok: false, error: loaded.error };
  const profile = loaded.profile;
  const ws = ensureWorkshop(profile);
  if (slug === null || slug === undefined || (typeof slug === 'string' && slug.trim() === '')) {
    const was = ws.enabled_theme;
    ws.enabled_theme = null;
    state.saveProfile(profile);
    return { ok: true, enabled: null, was };
  }
  const mod = findModule(slug);
  if (!mod) return { ok: false, error: `no module "${typeof slug === 'string' ? slug.trim() : ''}" in the workshop library` };
  if (mod.type !== 'theme') return { ok: false, error: `module "${mod.slug}" is a ${mod.type}, not a theme` };
  if (!ws.installed.includes(mod.slug)) {
    return { ok: false, error: `module "${mod.slug}" is not installed; run workshop install ${mod.slug} first` };
  }
  ws.enabled_theme = mod.slug;
  state.saveProfile(profile);
  return { ok: true, enabled: mod.slug };
}

/** Remove a module from profile.workshop.installed; clears enabled_theme if it was active. */
function uninstallModule(slug) {
  const loaded = loadProfileForWorkshop();
  if (!loaded.profile) return { ok: false, error: loaded.error };
  const profile = loaded.profile;
  const ws = ensureWorkshop(profile);
  const s = typeof slug === 'string' ? slug.trim() : '';
  if (!s || !ws.installed.includes(s)) return { ok: false, error: `module "${s}" is not installed` };
  ws.installed = ws.installed.filter((x) => x !== s);
  const disabled = ws.enabled_theme === s;
  if (disabled) ws.enabled_theme = null;
  state.saveProfile(profile);
  return { ok: true, removed: s, disabled };
}

/**
 * The validated data of the currently enabled theme, or null when no theme is
 * enabled / the module is missing or no longer valid.
 */
function getActiveTheme() {
  let profile;
  try {
    profile = state.loadProfile();
  } catch (_) {
    return null;
  }
  if (!profile || !profile.workshop || typeof profile.workshop.enabled_theme !== 'string' || !profile.workshop.enabled_theme) {
    return null;
  }
  const mod = findModule(profile.workshop.enabled_theme);
  if (!mod || mod.type !== 'theme') return null;
  const theme = validateTheme(mod.data);
  return theme.ok ? theme.data : null;
}

/** Apply the active theme to src/ui.js (call once at CLI startup). Returns the theme or null. */
function applyThemeToUi() {
  const ui = require('./ui');
  const theme = getActiveTheme();
  ui.applyTheme(theme);
  return theme;
}

module.exports = {
  loadModules,
  refreshModules,
  validateTheme,
  buildModulePack,
  deliverModulePack,
  renderModuleIssue,
  installTheme,
  setEnabled,
  uninstallModule,
  getActiveTheme,
  applyThemeToUi,
  parseModulesText,
  normalizeModuleEntry,
  MODULES_FILE,
  MODULES_URL,
  FALLBACK_FILE,
  cachePath,
  PACK_VERSION,
  MODULE_TYPES,
  THEME_KEYS,
  TEASER_KEYS,
  LORE_KEYS,
  PLACEHOLDERS,
  BODY_LIMIT,
};
