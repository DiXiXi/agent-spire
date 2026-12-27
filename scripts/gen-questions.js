#!/usr/bin/env node
'use strict';

/**
 * Arena question-bank generator (CI ONLY — run by .github/workflows/arena-bank.yml).
 *
 * REQUIRES INTERNET REACHABILITY to Wikipedia / Wikidata:
 *   - https://query.wikidata.org/sparql           (SPARQL query service)
 *   - https://www.wikidata.org/w/api.php          (entity labels)
 * GitHub Actions runners can reach both; local dev machines in some regions
 * cannot. This script is NEVER run by the game, the tests or the local CLI.
 *
 * What it does:
 *   1. Fetches candidate rows for ~8 template families from Wikidata SPARQL
 *      (birth year P569, capital-of P36/P17, author-of P50, element by atomic
 *      number P1086, discovery/invention year P575, film release year P577,
 *      athlete sport P641, country population band P1082).
 *   2. Resolves English labels through the Wikidata API and renders plain-text
 *      questions whose "Answer with ..." instruction matches the normalization
 *      contract in src/arena.js (trim, lowercase, collapse whitespace, keep
 *      only a-z 0-9 and spaces).
 *   3. Computes answer_hash = sha256(normalizeAnswer(answer)) for every
 *      question, selects a deterministic per-date sample (seeded mulberry32
 *      from the UTC date), and writes arena/bank-YYYY-MM-DD.json:
 *        { v: 1, generated_utc, source: "wikidata", questions: [ { id, domain,
 *          q, answer_hash, accept } ] }
 *      with 200+ questions across >= 6 domains: history, geography, science,
 *      literature, sports, culture.
 *
 * Usage:
 *   node scripts/gen-questions.js [--dry-run] [--date YYYY-MM-DD]
 *
 * --dry-run prints per-family counts and the total without writing the file.
 * --date overrides the UTC date used for the seed and the output file name.
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const https = require('https');

const ARENA_DIR = path.join(__dirname, '..', 'arena');
const USER_AGENT = 'agent-spire-arena-bot/1.0 (https://github.com/DiXiXi/agent-spire; question bank generator)';
const SPARQL_URL = 'https://query.wikidata.org/sparql';
const WIKIDATA_API = 'https://www.wikidata.org/w/api.php';
const NETWORK_TIMEOUT_MS = 45000;
const FAMILY_CAP = 36;
const MIN_TOTAL = 200;
const MIN_DOMAINS = 6;
const BODY_ANSWER_MAX = 60;

// ---------------------------------------------------------------------------
// Normalization contract (mirrors src/arena.js normalizeAnswer / answerHash)
// ---------------------------------------------------------------------------

function normalizeAnswer(s) {
  if (typeof s !== 'string' && typeof s !== 'number') return '';
  let out = String(s).trim().toLowerCase().replace(/\s+/g, ' ');
  out = out.replace(/[^a-z0-9 ]/g, '');
  return out;
}

function answerHash(s) {
  return crypto.createHash('sha256').update(normalizeAnswer(s), 'utf8').digest('hex');
}

// ---------------------------------------------------------------------------
// Deterministic RNG (mirrors src/rng.js mulberry32)
// ---------------------------------------------------------------------------

function fnv1a(str) {
  const s = String(str);
  let h = 2166136261 >>> 0;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}

function mulberry32(seed) {
  let a = (Number(seed) || 0) >>> 0;
  return function next() {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffle(next, arr) {
  const out = arr.slice();
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(next() * (i + 1));
    const tmp = out[i];
    out[i] = out[j];
    out[j] = tmp;
  }
  return out;
}

// ---------------------------------------------------------------------------
// HTTP (zero dependencies)
// ---------------------------------------------------------------------------

function fetchText(url, accept) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer = null;
    let req = null;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      fn(value);
    };
    let parsedUrl;
    try {
      parsedUrl = new URL(url);
    } catch (_) {
      finish(reject, new Error('invalid URL'));
      return;
    }
    try {
      req = https.request({
        protocol: 'https:',
        hostname: parsedUrl.hostname,
        path: parsedUrl.pathname + parsedUrl.search,
        method: 'GET',
        headers: {
          'User-Agent': USER_AGENT,
          Accept: accept || 'application/json',
        },
      }, (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers && res.headers.location) {
          const nextUrl = new URL(res.headers.location, url).toString();
          res.resume();
          fetchText(nextUrl, accept).then((v) => finish(resolve, v), (e) => finish(reject, e));
          return;
        }
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => { body += chunk; });
        res.on('error', () => finish(reject, new Error('response stream failed')));
        res.on('end', () => {
          if (res.statusCode >= 200 && res.statusCode < 300) finish(resolve, body);
          else finish(reject, new Error(`HTTP ${res.statusCode}`));
        });
      });
      req.setTimeout(NETWORK_TIMEOUT_MS, () => {
        try { req.destroy(new Error('request timed out')); } catch (_) { /* ignore */ }
      });
      req.on('error', (err) => finish(reject, new Error(err && err.message ? err.message : 'request failed')));
      timer = setTimeout(() => {
        finish(reject, new Error(`request timed out after ${NETWORK_TIMEOUT_MS} ms`));
        try { if (req) req.destroy(); } catch (_) { /* ignore */ }
      }, NETWORK_TIMEOUT_MS);
      if (typeof timer.unref === 'function') timer.unref();
      req.end();
    } catch (err) {
      finish(reject, new Error(err && err.message ? err.message : 'request failed'));
    }
  });
}

async function sparql(query) {
  const url = `${SPARQL_URL}?format=json&query=${encodeURIComponent(query)}`;
  const text = await fetchText(url, 'application/sparql-results+json');
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new Error(`SPARQL endpoint returned non-JSON (${err && err.message ? err.message : err})`);
  }
  const bindings = parsed && parsed.results && Array.isArray(parsed.results.bindings) ? parsed.results.bindings : [];
  return bindings;
}

/** Resolve English labels for Wikidata entity ids via the wbgetentities API (50 per call). */
async function fetchLabels(ids) {
  const unique = Array.from(new Set(ids.filter((id) => /^Q\d+$/.test(id))));
  const labels = new Map();
  for (let i = 0; i < unique.length; i += 50) {
    const batch = unique.slice(i, i + 50);
    const url = `${WIKIDATA_API}?action=wbgetentities&ids=${encodeURIComponent(batch.join('|'))}&props=labels&languages=en&format=json`;
    const text = await fetchText(url, 'application/json');
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch (_) {
      continue;
    }
    const entities = parsed && parsed.entities && typeof parsed.entities === 'object' ? parsed.entities : {};
    for (const id of batch) {
      const ent = entities[id];
      const label = ent && ent.labels && ent.labels.en && typeof ent.labels.en.value === 'string'
        ? ent.labels.en.value.trim()
        : '';
      if (label) labels.set(id, label);
    }
  }
  return labels;
}

// ---------------------------------------------------------------------------
// Text filters
// ---------------------------------------------------------------------------

function isPrintableAscii(s) {
  return typeof s === 'string' && /^[\x20-\x7E]+$/.test(s);
}

function cleanLabel(s) {
  return String(s || '').replace(/\s+/g, ' ').trim();
}

/** A label usable inside an English question sentence. */
function usableLabel(s, maxLen) {
  const t = cleanLabel(s);
  if (!t || t.length < 2 || t.length > (maxLen || 70)) return '';
  if (!isPrintableAscii(t)) return '';
  if (/^Q\d+$/.test(t)) return '';
  if (/[<>{}\[\]|"]/.test(t)) return '';
  return t;
}

function lastWordSurname(label) {
  const tokens = cleanLabel(label).replace(/[^A-Za-z .'-]/g, ' ').split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return '';
  let surname = tokens[tokens.length - 1].replace(/[^A-Za-z'-]/g, '');
  if (surname.length < 2 || !isPrintableAscii(surname)) return '';
  return surname;
}

function endpointValue(binding, key) {
  const b = binding && binding[key];
  return b && typeof b.value === 'string' ? b.value : '';
}

function yearOf(value) {
  const m = /^(\d{4})/.exec(String(value || ''));
  return m ? Number(m[1]) : null;
}

function qidOfUri(uri) {
  const m = /\/entity\/(Q\d+)$/.exec(String(uri || ''));
  return m ? m[1] : '';
}

// ---------------------------------------------------------------------------
// Template families (~6+): each returns candidate { domain, q, answer, accept }
// ---------------------------------------------------------------------------

const TEMPLATES = [
  {
    name: 'birth_year',
    domain: 'history',
    query: `SELECT ?item ?dob WHERE {
      ?item wdt:P31 wd:Q5; wdt:P569 ?dob.
      FILTER(YEAR(?dob) >= 1000 && YEAR(?dob) <= 2000)
    } ORDER BY ?item LIMIT 600`,
    async build(bindings) {
      const ids = bindings.map((b) => qidOfUri(endpointValue(b, 'item'))).filter(Boolean);
      const labels = await fetchLabels(ids);
      const out = [];
      for (const b of bindings) {
        const id = qidOfUri(endpointValue(b, 'item'));
        const label = usableLabel(labels.get(id), 60);
        const year = yearOf(endpointValue(b, 'dob'));
        if (!label || !year) continue;
        if (!/^[A-Za-z][A-Za-z .'-]+$/.test(label)) continue;
        out.push({
          domain: 'history',
          q: `In which year was ${label} born? Answer with the year in digits only.`,
          answer: String(year),
          accept: ['year'],
        });
      }
      return out;
    },
  },
  {
    name: 'capital_of',
    domain: 'geography',
    query: `SELECT ?country ?capital WHERE {
      ?country wdt:P31 wd:Q6256; wdt:P36 ?capital.
    } ORDER BY ?country LIMIT 600`,
    async build(bindings) {
      const ids = [];
      for (const b of bindings) {
        ids.push(qidOfUri(endpointValue(b, 'country')), qidOfUri(endpointValue(b, 'capital')));
      }
      const labels = await fetchLabels(ids);
      const out = [];
      for (const b of bindings) {
        const country = usableLabel(labels.get(qidOfUri(endpointValue(b, 'country'))), 60);
        const capital = usableLabel(labels.get(qidOfUri(endpointValue(b, 'capital'))), BODY_ANSWER_MAX);
        if (!country || !capital) continue;
        if (!/^[A-Za-z][A-Za-z .'-]+$/.test(capital)) continue;
        if (capital.length > 40) continue;
        out.push({
          domain: 'geography',
          q: `What is the capital of ${country}? Answer with the city name only.`,
          answer: capital,
          accept: ['city'],
        });
      }
      return out;
    },
  },
  {
    name: 'author_of',
    domain: 'literature',
    query: `SELECT ?book ?author WHERE {
      ?book wdt:P31 wd:Q8261; wdt:P50 ?author.
    } ORDER BY ?book LIMIT 600`,
    async build(bindings) {
      const ids = [];
      for (const b of bindings) {
        ids.push(qidOfUri(endpointValue(b, 'book')), qidOfUri(endpointValue(b, 'author')));
      }
      const labels = await fetchLabels(ids);
      const out = [];
      for (const b of bindings) {
        const book = usableLabel(labels.get(qidOfUri(endpointValue(b, 'book'))), 70);
        const author = usableLabel(labels.get(qidOfUri(endpointValue(b, 'author'))), 60);
        if (!book || !author) continue;
        if (!/^[A-Za-z0-9][A-Za-z0-9 ,.'!?:;-]+$/.test(book)) continue;
        const surname = lastWordSurname(author);
        if (!surname) continue;
        out.push({
          domain: 'literature',
          q: `Who wrote the novel ${book}? Answer with the surname only.`,
          answer: surname,
          accept: ['surname'],
        });
      }
      return out;
    },
  },
  {
    name: 'element_atomic_number',
    domain: 'science',
    query: `SELECT ?element ?z WHERE {
      ?element wdt:P31 wd:Q11344; wdt:P1086 ?z.
      FILTER(?z >= 1 && ?z <= 118)
    } ORDER BY ?z LIMIT 300`,
    async build(bindings) {
      const ids = bindings.map((b) => qidOfUri(endpointValue(b, 'element'))).filter(Boolean);
      const labels = await fetchLabels(ids);
      const out = [];
      for (const b of bindings) {
        const label = usableLabel(labels.get(qidOfUri(endpointValue(b, 'element'))), 40);
        const z = Number(endpointValue(b, 'z'));
        if (!label || !Number.isInteger(z)) continue;
        if (!/^[A-Za-z][A-Za-z -]*$/.test(label)) continue;
        out.push({
          domain: 'science',
          q: `Which chemical element has atomic number ${z}? Answer with the element name only.`,
          answer: label,
          accept: ['element'],
        });
      }
      return out;
    },
  },
  {
    name: 'discovery_year',
    domain: 'science',
    query: `SELECT ?item ?date WHERE {
      ?item wdt:P575 ?date.
      FILTER(YEAR(?date) >= 1500 && YEAR(?date) <= 2000)
    } ORDER BY ?item LIMIT 600`,
    async build(bindings) {
      const ids = bindings.map((b) => qidOfUri(endpointValue(b, 'item'))).filter(Boolean);
      const labels = await fetchLabels(ids);
      const out = [];
      for (const b of bindings) {
        const label = usableLabel(labels.get(qidOfUri(endpointValue(b, 'item'))), 60);
        const year = yearOf(endpointValue(b, 'date'));
        if (!label || !year) continue;
        if (!/^[A-Za-z][A-Za-z0-9 .'-]+$/.test(label)) continue;
        if (/\b(discovery|invention)\b/i.test(label)) continue; // keep the question self-contained
        out.push({
          domain: 'science',
          q: `In which year was ${label} discovered or invented? Answer with the year in digits only.`,
          answer: String(year),
          accept: ['year'],
        });
      }
      return out;
    },
  },
  {
    name: 'film_release_year',
    domain: 'culture',
    query: `SELECT ?film ?date WHERE {
      ?film wdt:P31 wd:Q11424; wdt:P577 ?date.
      FILTER(YEAR(?date) >= 1920 && YEAR(?date) <= 2020)
    } ORDER BY ?film LIMIT 600`,
    async build(bindings) {
      const ids = bindings.map((b) => qidOfUri(endpointValue(b, 'film'))).filter(Boolean);
      const labels = await fetchLabels(ids);
      const out = [];
      for (const b of bindings) {
        const label = usableLabel(labels.get(qidOfUri(endpointValue(b, 'film'))), 60);
        const year = yearOf(endpointValue(b, 'date'));
        if (!label || !year) continue;
        if (!/^[A-Za-z0-9][A-Za-z0-9 ,.'!?:;-]+$/.test(label)) continue;
        out.push({
          domain: 'culture',
          q: `In which year was the film ${label} first released? Answer with the year in digits only.`,
          answer: String(year),
          accept: ['year'],
        });
      }
      return out;
    },
  },
  {
    name: 'athlete_sport',
    domain: 'sports',
    query: `SELECT ?person ?sport WHERE {
      ?person wdt:P31 wd:Q5; wdt:P641 ?sport.
      FILTER NOT EXISTS { ?person wdt:P641 ?other. FILTER(?other != ?sport) }
    } ORDER BY ?person LIMIT 600`,
    async build(bindings) {
      const ids = [];
      for (const b of bindings) {
        ids.push(qidOfUri(endpointValue(b, 'person')), qidOfUri(endpointValue(b, 'sport')));
      }
      const labels = await fetchLabels(ids);
      const out = [];
      for (const b of bindings) {
        const person = usableLabel(labels.get(qidOfUri(endpointValue(b, 'person'))), 60);
        const sport = usableLabel(labels.get(qidOfUri(endpointValue(b, 'sport'))), BODY_ANSWER_MAX);
        if (!person || !sport) continue;
        if (!/^[A-Za-z][A-Za-z .'-]+$/.test(person)) continue;
        if (!/^[A-Za-z][A-Za-z -]+$/.test(sport)) continue;
        out.push({
          domain: 'sports',
          q: `Which sport is ${person} associated with? Answer with the sport name only.`,
          answer: sport,
          accept: ['sport'],
        });
      }
      return out;
    },
  },
  {
    name: 'country_population_band',
    domain: 'geography',
    query: `SELECT ?country (MAX(?pop) AS ?population) WHERE {
      ?country wdt:P31 wd:Q6256; wdt:P1082 ?pop.
      FILTER(?pop >= 1000000)
    } GROUP BY ?country ORDER BY ?country LIMIT 600`,
    async build(bindings) {
      const ids = bindings.map((b) => qidOfUri(endpointValue(b, 'country'))).filter(Boolean);
      const labels = await fetchLabels(ids);
      // Only keep population bands (in millions) that identify exactly one country.
      const rows = [];
      const bandCounts = new Map();
      for (const b of bindings) {
        const label = usableLabel(labels.get(qidOfUri(endpointValue(b, 'country'))), 60);
        const pop = Number(endpointValue(b, 'population'));
        if (!label || !Number.isFinite(pop) || pop <= 0) continue;
        if (!/^[A-Za-z][A-Za-z .'-]+$/.test(label)) continue;
        const band = Math.round(pop / 1000000);
        if (band < 1) continue;
        rows.push({ label, band });
        bandCounts.set(band, (bandCounts.get(band) || 0) + 1);
      }
      const out = [];
      const usedBands = new Set();
      for (const row of rows) {
        if (bandCounts.get(row.band) !== 1 || usedBands.has(row.band)) continue;
        usedBands.add(row.band);
        out.push({
          domain: 'geography',
          q: `Which country has a population of about ${row.band} million (as last recorded in Wikidata)? Answer with the country name only.`,
          answer: row.label,
          accept: ['country'],
        });
      }
      return out;
    },
  },
];

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  let dryRun = false;
  let date = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dry-run') dryRun = true;
    else if (a === '--date' && i + 1 < argv.length) date = argv[++i];
    else if (a.startsWith('--date=')) date = a.slice('--date='.length);
    else throw new Error(`unknown argument "${a}" (usage: node scripts/gen-questions.js [--dry-run] [--date YYYY-MM-DD])`);
  }
  if (date !== null && !/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error('--date must be YYYY-MM-DD');
  return { dryRun, date: date || new Date().toISOString().slice(0, 10) };
}

async function main(argv) {
  const { dryRun, date } = parseArgs(argv);
  const next = mulberry32(fnv1a(`arena:wikidata:${date}`));
  const seenQuestions = new Set();
  const seenAnswerKeys = new Set();
  const accepted = [];
  const summary = [];

  for (const tpl of TEMPLATES) {
    let bindings;
    try {
      bindings = await sparql(tpl.query);
    } catch (err) {
      console.error(`gen-questions: ${tpl.name}: query failed: ${err && err.message ? err.message : err}`);
      summary.push(`  ${tpl.name.padEnd(24)} 0 (query failed)`);
      continue;
    }
    let candidates;
    try {
      candidates = await tpl.build(bindings);
    } catch (err) {
      console.error(`gen-questions: ${tpl.name}: label/build failed: ${err && err.message ? err.message : err}`);
      summary.push(`  ${tpl.name.padEnd(24)} 0 (build failed)`);
      continue;
    }
    candidates = candidates.filter((c) => {
      if (!c || typeof c.q !== 'string' || !c.q) return false;
      if (!isPrintableAscii(c.q) || c.q.length > 300) return false;
      const norm = normalizeAnswer(c.answer);
      if (!norm || norm.length > 48) return false;
      const qKey = `${c.domain}\u0000${normalizeAnswer(c.q)}`;
      const aKey = `${c.domain}\u0000${norm}`;
      if (seenQuestions.has(qKey) || seenAnswerKeys.has(aKey)) return false;
      seenQuestions.add(qKey);
      seenAnswerKeys.add(aKey);
      return true;
    });
    const picked = shuffle(next, candidates).slice(0, FAMILY_CAP);
    for (const c of picked) {
      accepted.push({
        domain: tpl.domain,
        q: c.q,
        answer_hash: answerHash(c.answer),
        accept: Array.isArray(c.accept) ? c.accept : [],
      });
    }
    summary.push(`  ${tpl.name.padEnd(24)} ${String(picked.length).padStart(3)} picked / ${candidates.length} usable / ${bindings.length} raw`);
  }

  const ordered = shuffle(next, accepted);
  const questions = ordered.map((q, i) => ({
    id: `wd-${date}-${String(i + 1).padStart(3, '0')}`,
    domain: q.domain,
    q: q.q,
    answer_hash: q.answer_hash,
    accept: q.accept,
  }));
  const domains = {};
  for (const q of questions) domains[q.domain] = (domains[q.domain] || 0) + 1;
  const domainCount = Object.keys(domains).length;

  console.log(`gen-questions: bank ${date} (seed "arena:wikidata:${date}")`);
  for (const line of summary) console.log(line);
  console.log(`  total: ${questions.length} questions across ${domainCount} domains: ${JSON.stringify(domains)}`);

  if (questions.length < MIN_TOTAL || domainCount < MIN_DOMAINS) {
    console.error(`gen-questions: refusing to write: need >= ${MIN_TOTAL} questions across >= ${MIN_DOMAINS} domains; got ${questions.length} across ${domainCount}.`);
    return 1;
  }
  const bank = {
    v: 1,
    generated_utc: new Date().toISOString(),
    source: 'wikidata',
    questions,
  };
  if (dryRun) {
    console.log('gen-questions: --dry-run, file not written.');
    return 0;
  }
  fs.mkdirSync(ARENA_DIR, { recursive: true });
  const out = path.join(ARENA_DIR, `bank-${date}.json`);
  fs.writeFileSync(out, JSON.stringify(bank, null, 2) + '\n', 'utf8');
  console.log(`gen-questions: wrote ${out}`);
  return 0;
}

module.exports = { normalizeAnswer, answerHash, TEMPLATES, parseArgs, main };

if (require.main === module) {
  main(process.argv.slice(2))
    .then((code) => { process.exitCode = typeof code === 'number' ? code : 0; })
    .catch((err) => {
      console.error(`gen-questions: ${err && err.message ? err.message : String(err)}`);
      process.exitCode = 1;
    });
}
