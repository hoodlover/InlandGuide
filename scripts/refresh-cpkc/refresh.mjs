// Downloads each configured CPKC/CN port-schedule PDF, parses the table by text
// x/y coordinates, and writes a JSON snapshot the frontend bundles at build time.
//
// The layout is an Excel->PDF export: every table cell is emitted as a single
// text run and columns sit at stable x-positions. Each page repeats a header row
// whose labels give us the column anchors; we assign every data cell to its
// nearest anchor. Column positions differ per port (Montreal vs Vancouver have
// different cities, and Vancouver has no "Vessel ETD"), so nothing is hardcoded.
//
// A city cell may be legitimately blank (a vessel that doesn't serve that inland
// point), so blanks are allowed. What we DO reject as a parse error: two values
// colliding in one city column, or a non-datetime landing in a city column —
// those signal a real misalignment, and we fail the refresh loudly.
//
// Local runs behind a TLS-intercepting corporate proxy can point at pre-saved
// PDFs instead of fetching: set CPKC_PDF_DIR=/path (files named "<slug>.pdf").

import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { parse } from 'node-html-parser';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve, join } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const OUT_PATH = resolve(__dirname, '../../frontend/src/data/cpkc-schedules.json');
const ports = JSON.parse(readFileSync(join(__dirname, 'ports.json'), 'utf8'));

const ROW_TOL = 3;               // items within this many y-units share a row
const MONTHS = { Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5, Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11 };
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

// A cutoff cell looks like "Mon 29-Jun 18:30"; ETA/ETD/Rail-Port cells like "Tue 7-Jul".
const DATETIME_RE = /^[A-Z][a-z]{2}\s+\d{1,2}-[A-Z][a-z]{2}\s+\d{1,2}:\d{2}$/;
// CPKC occasionally leaks an unformatted Excel datetime into an otherwise
// formatted schedule (for example "9/31/2026 12:00:00 PM").  It is still a
// cutoff cell, even when the railroad's published calendar date is invalid.
// Preserve it verbatim so one source-data typo cannot freeze the whole port.
const EXCEL_DATETIME_RE = /^\d{1,2}\/\d{1,2}\/\d{4}\s+\d{1,2}:\d{2}(?::\d{2})?\s+[AP]M$/i;
const isCPKCCutoff = value => DATETIME_RE.test(value) || EXCEL_DATETIME_RE.test(value);

// CN date formats: cut-off cells "Fri, Jul-03"; ERD / port-cutoff cells "28-Jun".
const CN_CUT_RE = /^[A-Za-z]{3},\s*[A-Za-z]{3}-\d{1,2}$/;
// CN varies the compact date order by sheet: Prince Rupert uses "25-Jul",
// while Centerm uses "Jul-25". Both appear in ERD and port-cutoff cells.
const CN_ERD_RE = /^(?:\d{1,2}-[A-Za-z]{3}|[A-Za-z]{3}-\d{1,2})$/;
const WEEKDAY_RE = /^(Mon|Tue|Wed|Thu|Fri|Sat|Sun)$/;

async function loadPages(data) {
  const doc = await getDocument({ data }).promise;
  const pages = [];
  for (let p = 1; p <= doc.numPages; p++) {
    const content = await (await doc.getPage(p)).getTextContent();
    pages.push(content.items
      .filter(it => it.str && it.str.trim())
      .map(it => ({ x: it.transform[4], y: it.transform[5], s: it.str.trim() })));
  }
  return pages;
}

// Group items into rows (by y) then order each row left-to-right.
function toRows(items) {
  const sorted = [...items].sort((a, b) => (b.y - a.y) || (a.x - b.x));
  const rows = [];
  let cur = null;
  for (const it of sorted) {
    if (!cur || Math.abs(it.y - cur.y) > ROW_TOL) {
      cur = { y: it.y, items: [] };
      rows.push(cur);
    }
    cur.items.push(it);
  }
  for (const r of rows) r.items.sort((a, b) => a.x - b.x);
  return rows;
}

function nearestAnchor(x, anchors) {
  let best = anchors[0], bestD = Infinity;
  for (const a of anchors) {
    const d = Math.abs(a.x - x);
    if (d < bestD) { bestD = d; best = a; }
  }
  return best;
}

// Derive the column anchors from a page's header row.
function headerAnchors(rows) {
  const headerRow = rows.find(r => r.items.some(it => /^Vessel Name$/i.test(it.s)));
  if (!headerRow) return null;
  const anchors = headerRow.items.map(it => ({ label: it.s, x: it.x }));
  const comments = anchors.find(a => /^Comments$/i.test(a.label));
  if (!comments) return null;
  const cityAnchors = anchors.filter(a => a.x > comments.x);
  return {
    headerY: headerRow.y,
    anchors,
    comments,
    cityAnchors,
    cities: cityAnchors.map(a => a.label),
    labelOf: {
      vessel: anchors.find(a => /^Vessel Name$/i.test(a.label)),
      terminal: anchors.find(a => /^Terminal$/i.test(a.label)),
      eta: anchors.find(a => /^Vessel ETA$/i.test(a.label)),
      etd: anchors.find(a => /^Vessel ETD$/i.test(a.label)),
      railPortCutoff: anchors.find(a => /Rail Port/i.test(a.label)),
      comments
    }
  };
}

// Parse the vessel rows below the header on one page.
function parseVessels(rows, h, slug, errors) {
  const out = [];
  for (const r of rows) {
    if (r.y >= h.headerY) continue; // header + anything above it
    const cutoffItems = r.items.filter(it => isCPKCCutoff(it.s) && it.x > h.comments.x);
    if (cutoffItems.length === 0) continue; // not a data row

    const bucket = new Map(); // label -> [{x,s}]
    for (const it of r.items) {
      const a = nearestAnchor(it.x, h.anchors);
      if (!bucket.has(a.label)) bucket.set(a.label, []);
      bucket.get(a.label).push(it);
    }
    // The vessel column also catches far-left service codes / junk; the real
    // vessel is the item nearest the rest of the row (rightmost in its bucket).
    const vesselItems = (h.labelOf.vessel && bucket.get(h.labelOf.vessel.label)) || [];
    const vessel = vesselItems.length ? vesselItems.reduce((a, b) => (b.x > a.x ? b : a)).s : '';
    if (!vessel) continue;

    const val = (anchor) => {
      const items = (anchor && bucket.get(anchor.label)) || [];
      return items.map(i => i.s).join(' ').trim();
    };

    const cutoffs = {};
    for (const ca of h.cityAnchors) {
      const items = bucket.get(ca.label) || [];
      if (items.length > 1) {
        errors.push(`  ${vessel}: ${items.length} values collided in "${ca.label}" [${items.map(i => i.s).join(' | ')}]`);
      }
      const v = items.map(i => i.s).join(' ').trim();
      if (v && !isCPKCCutoff(v)) {
        errors.push(`  ${vessel}: non-date value "${v}" in "${ca.label}"`);
      }
      cutoffs[ca.label] = isCPKCCutoff(v) ? v : '';
    }

    out.push({
      vessel,
      terminal: val(h.labelOf.terminal),
      eta: val(h.labelOf.eta),
      etd: val(h.labelOf.etd),
      railPortCutoff: val(h.labelOf.railPortCutoff),
      comments: val(h.labelOf.comments),
      cutoffs
    });
  }
  return out;
}

// "2026-07-08" -> "Wed 8-Jul"
function isoToRunDate(iso) {
  const [y, m, d] = String(iso).split('-').map(Number);
  if (!y) return '';
  const dt = new Date(y, m - 1, d);
  return `${WEEKDAYS[dt.getDay()]} ${d}-${MONTH_NAMES[m - 1]}`;
}

export function parseCPKC(pages, port) {
  const { slug, name } = port;
  const pageRows = pages.map(toRows);

  // Header/notes/run-date come from the first page that has a header.
  let head = null, headPageIdx = 0;
  for (let i = 0; i < pageRows.length; i++) {
    const h = headerAnchors(pageRows[i]);
    if (h) { head = h; headPageIdx = i; break; }
  }
  if (!head) throw new Error(`[${slug}] could not find a header row ("Vessel Name")`);
  if (head.cities.length === 0) throw new Error(`[${slug}] no rail-city columns right of "Comments"`);

  // Run timestamp -> generatedAt (ISO). Search all pages' raw items.
  let generatedAt = '';
  for (const items of pages) {
    const stamp = items.find(it => /^[A-Z][a-z]{2}\s+\d{1,2}\s+\d{4}\s+\d{1,2}:\d{2}$/.test(it.s));
    if (stamp) {
      const [mon, day, year] = stamp.s.split(/\s+/);
      generatedAt = `${year}-${String(MONTHS[mon] + 1).padStart(2, '0')}-${String(Number(day)).padStart(2, '0')}`;
      break;
    }
  }

  // Run date: prefer an explicit "Www D-Mon" near "Run Date:", else derive it.
  let runDate = '';
  const runRow = pageRows[headPageIdx].find(r => r.items.some(it => /^Run Date:?$/i.test(it.s)));
  if (runRow) {
    const rd = runRow.items.find(it => /^[A-Z][a-z]{2}\s+\d{1,2}-[A-Z][a-z]{2}$/.test(it.s));
    if (rd) runDate = rd.s;
  }
  if (!runDate) runDate = isoToRunDate(generatedAt);

  // Notes (bullet lines above the header) from the header page.
  const notes = [];
  for (const r of pageRows[headPageIdx]) {
    if (r.y <= head.headerY) continue;
    const line = r.items.map(it => it.s).join(' ').replace(/\s+/g, ' ').trim();
    if (!line.includes('•')) continue;
    line.split(/\s*•\s*/).map(s => s.trim().replace(/^NOTES:\s*/i, '').trim())
      .filter(s => s && !/^NOTES:?$/i.test(s))
      .forEach(s => notes.push(s));
  }

  // Data rows from every page (each page repeats the header; re-anchor per page
  // so slight x drift between pages doesn't matter).
  const errors = [];
  const vessels = [];
  for (const rows of pageRows) {
    const h = headerAnchors(rows) || head;
    vessels.push(...parseVessels(rows, h, slug, errors));
  }

  if (!vessels.length) throw new Error(`[${slug}] parsed zero vessel rows`);
  if (errors.length) {
    throw new Error(`[${slug}] validation failed for ${errors.length} row(s):\n${errors.join('\n')}`);
  }

  return { name, rail: port.rail || 'CPKC', runDate, generatedAt, cities: head.cities, notes, vessels };
}

// CN's port-cutoff PDFs (e.g. Prince Rupert) are a single wide table split ACROSS
// pages by destination group — the same vessels repeat on every page, each page
// carrying a different set of inland cities. Each destination has two sub-columns:
// a published Cut-off AND a published ERD (CN gives both; we don't derive ERD).
export function parseCN(pages, port) {
  const { slug, name } = port;
  const pageRows = pages.map(toRows);

  // generatedAt from "Last updated: MM-DD-YYYY HH:MM"
  let generatedAt = '';
  for (const items of pages) {
    const s = items.find(it => /Last updated:/i.test(it.s));
    const m = s && s.s.match(/(\d{2})-(\d{2})-(\d{4})/);
    if (m) { generatedAt = `${m[3]}-${m[1]}-${m[2]}`; break; }
  }

  const cities = [];
  const cutTimes = {};
  const notes = [];
  const vesselMap = new Map();   // vessel -> row object (merged across pages)
  const order = [];              // preserve first-seen vessel order
  const errors = [];

  for (const rows of pageRows) {
    // Sub-header row: the one with several "Cut-off/Limite" + "ERD/DRPP" labels.
    const sub = rows.find(r => r.items.filter(it => /^(Cut-off\/Limite|ERD\/DRPP)$/i.test(it.s)).length >= 4);
    if (!sub) continue;
    const cutCols = sub.items.filter(it => /Cut-off/i.test(it.s)).map(it => it.x).sort((a, b) => a - b);
    const erdCols = sub.items.filter(it => /ERD/i.test(it.s)).map(it => it.x).sort((a, b) => a - b);
    if (!cutCols.length || cutCols.length !== erdCols.length) {
      throw new Error(`[${slug}] sub-header cut/erd column mismatch (${cutCols.length}/${erdCols.length})`);
    }

    // Destination names sit in the band just above the sub-header, over the columns.
    // Use the single row that contains one destination label per cut/ERD pair.
    // Some CN sheets (notably Centerm) place "PORT CUT-OFF / DATE LIMITE"
    // fragments in the same vertical band; flattening the whole band mistakes
    // those labels for extra destinations and can shift every ERD column.
    const destRow = rows
      .filter(r => r.y > sub.y && r.y < sub.y + 45)
      .map(r => ({
        ...r,
        // Prince Rupert prints the port name just inside the destination band.
        items: r.items.filter(it => it.x > cutCols[0] - 90 &&
          !(it.x < cutCols[0] && it.s.trim().toUpperCase() === name.toUpperCase()))
          .sort((a, b) => a.x - b.x),
      }))
      .find(r => r.items.length === cutCols.length);
    const destItems = destRow ? destRow.items : [];
    if (destItems.length !== cutCols.length) {
      throw new Error(`[${slug}] found ${destItems.length} destinations for ${cutCols.length} columns`);
    }
    const pageCities = destItems.map(it => it.s);
    pageCities.forEach(c => { if (!cities.includes(c)) cities.push(c); });

    // Collect notes + per-destination cut-off times once (first page is enough).
    if (!notes.length) {
      for (const items of pages) {
        for (const it of items) {
          if (/Subject to change/i.test(it.s) || /Please contact/i.test(it.s)) {
            const n = it.s.replace(/\*/g, '').trim();
            if (n && !notes.includes(n)) notes.push(n);
          }
        }
      }
    }
    // CN uses HH:MM in Montreal and also prints "1600hrs" without a space
    // in Prince Rupert. Preserve either form, including weekend exceptions.
    const isCutTime = value => /^(?:[01]?\d|2[0-3]):[0-5]\d$/.test(value) || /\b\d{3,4}\s*hrs\b/i.test(value);
    const timeRow = rows.find(r => r.items.filter(it => isCutTime(it.s)).length >= 2);
    if (timeRow) {
      for (const it of timeRow.items.filter(it => isCutTime(it.s) && it.x > cutCols[0] - 90)) {
        let bi = 0, bd = Infinity;
        cutCols.forEach((x, i) => { const d = Math.abs(x - it.x); if (d < bd) { bd = d; bi = i; } });
        cutTimes[pageCities[bi]] = it.s.trim();
      }
    }

    // Data rows: below the sub-header, carrying destination dates.
    for (const r of rows) {
      if (r.y >= sub.y) continue;
      const dates = r.items.filter(it => CN_CUT_RE.test(it.s) || CN_ERD_RE.test(it.s));
      if (dates.length < 3) continue;

      const vesselItem = r.items
        .filter(it => /[A-Za-z]/.test(it.s) && !WEEKDAY_RE.test(it.s) && !CN_CUT_RE.test(it.s) && !CN_ERD_RE.test(it.s) && it.x < cutCols[0])
        .sort((a, b) => a.x - b.x)[0];
      if (!vesselItem) continue;
      const vessel = vesselItem.s;

      // Port cut-off = the DD-Mon date left of the first destination column.
      const portItem = dates.find(it => it.x < cutCols[0] - 30 && CN_ERD_RE.test(it.s));
      const rest = dates.filter(it => it !== portItem);

      // Bucket remaining dates to their nearest cut/erd column.
      const anchors = [];
      pageCities.forEach((c, i) => { anchors.push({ k: 'c' + i, x: cutCols[i] }); anchors.push({ k: 'e' + i, x: erdCols[i] }); });
      const buck = {};
      for (const it of rest) {
        let best = anchors[0], bd = Infinity;
        for (const a of anchors) { const d = Math.abs(a.x - it.x); if (d < bd) { bd = d; best = a; } }
        if (buck[best.k]) errors.push(`  ${vessel}: two values collided at column ${best.k} [${buck[best.k]} | ${it.s}]`);
        buck[best.k] = it.s;
      }

      let row = vesselMap.get(vessel);
      if (!row) {
        row = { vessel, terminal: '', eta: '', etd: '', railPortCutoff: portItem ? portItem.s : '', comments: '', cutoffs: {}, erds: {} };
        vesselMap.set(vessel, row);
        order.push(vessel);
      }
      pageCities.forEach((c, i) => {
        row.cutoffs[c] = buck['c' + i] || '';
        row.erds[c] = buck['e' + i] || '';
      });
    }
  }

  const vessels = order.map(v => vesselMap.get(v));
  if (!vessels.length) throw new Error(`[${slug}] parsed zero vessel rows`);
  if (errors.length) throw new Error(`[${slug}] validation failed:\n${errors.join('\n')}`);

  return { name, rail: port.rail || 'CN', runDate: isoToRunDate(generatedAt), generatedAt, cities, notes, cutTimes, vessels };
}

const PARSERS = { cpkc: parseCPKC, cn: parseCN };
const CN_SCHEDULE_PAGES = [
  'https://ecprod.cn.ca/corp/en/customer-centre/reports/ports-exports-cutoffs',
  'https://www.cn.ca/en/customer-centre/reports/ports-exports-cutoffs',
];
const CN_PDF_HOST = 'cnr-p-001.sitecorecontenthub.cloud';
const normalizeLinkLabel = label => label.replace(/[–—]/g, '-').replace(/\s+/g, ' ').trim().toLowerCase();

export function findCNScheduleLinks(html, pageUrl) {
  const links = new Map();
  for (const anchor of parse(html).querySelectorAll('a[href]')) {
    const href = anchor.getAttribute('href');
    if (!URL.canParse(href, pageUrl)) continue;
    const url = new URL(href, pageUrl);
    if (url.protocol !== 'https:' || url.host !== CN_PDF_HOST || !url.pathname.startsWith('/api/public/content/')) continue;
    const label = normalizeLinkLabel(anchor.text);
    if (!links.has(label)) links.set(label, new Set());
    links.get(label).add(url.href);
  }
  return links;
}

async function fetchSource(url) {
  const response = await fetch(url, {
    headers: { 'Cache-Control': 'no-cache' },
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`HTTP ${response.status} fetching ${url}`);
  }
  return response;
}

async function discoverCNSchedules() {
  const errors = [];
  for (const pageUrl of CN_SCHEDULE_PAGES) {
    try {
      const response = await fetchSource(pageUrl);
      const links = findCNScheduleLinks(await response.text(), response.url);
      if (links.size) return links;
      errors.push(`No schedule links at ${pageUrl}`);
    } catch (error) {
      errors.push(error.message);
    }
  }
  throw new Error(`CN schedule page unavailable (${errors.join('; ')})`);
}

async function fetchPdf(port, cnDiscovery) {
  if (process.env.CPKC_PDF_DIR) {
    const p = join(process.env.CPKC_PDF_DIR, `${port.slug}.pdf`);
    console.log(`[${port.slug}] reading local ${p}`);
    return new Uint8Array(readFileSync(p));
  }

  let url = port.url;
  if (port.parser === 'cn') {
    const { links, error } = await cnDiscovery;
    if (error) throw error;
    const matches = links.get(normalizeLinkLabel(port.name));
    if (matches?.size !== 1) throw new Error(`Expected one PDF link for ${port.name} on the CN schedule page; found ${matches?.size ?? 0}`);
    [url] = matches; // Keep the version query from CN's current link.
  }

  console.log(`[${port.slug}] fetching ${url}`);
  const response = await fetchSource(url);
  const data = new Uint8Array(await response.arrayBuffer());
  if (new TextDecoder().decode(data.subarray(0, 5)) !== '%PDF-') {
    throw new Error(`Expected a PDF from ${url}`);
  }
  return data;
}

export function validatePublishedDate(date, previousDate) {
  const timestamp = Date.parse(date);
  if (!Number.isFinite(timestamp) || new Date(timestamp).toISOString().slice(0, 10) !== date) {
    throw new Error('Could not read the published date from the PDF');
  }
  if (previousDate && date < previousDate) {
    throw new Error(`Published PDF date ${date} is older than the saved date ${previousDate}`);
  }
}

async function main() {
  // Load the previous snapshot so a port that fails today keeps its last-good data
  // (partial-update resilience) — one broken PDF can't wipe or stall the others.
  let prevSnapshot = {};
  let prevPorts = {};
  try {
    prevSnapshot = JSON.parse(readFileSync(OUT_PATH, 'utf8'));
    prevPorts = prevSnapshot.ports || {};
  } catch {
    prevSnapshot = {};
    prevPorts = {};
  }

  const out = { generatedAt: '', pulledAt: new Date().toISOString(), ports: {} };
  const failures = [];
  const cnDiscovery = process.env.CPKC_PDF_DIR ? null : discoverCNSchedules().then(
    links => ({ links }),
    error => ({ error }),
  );

  for (const port of ports) {
    try {
      const data = await fetchPdf(port, cnDiscovery);
      const pages = await loadPages(data);
      const parser = PARSERS[port.parser || 'cpkc'];
      if (!parser) throw new Error(`unknown parser "${port.parser}"`);
      const parsed = parser(pages, port);
      validatePublishedDate(parsed.generatedAt, prevPorts[port.slug]?.generatedAt);
      out.ports[port.slug] = parsed;   // fresh — no parseError
      console.log(`[${port.slug}] OK — ${parsed.vessels.length} vessels, ${parsed.cities.length} cities, run ${parsed.runDate}`);
    } catch (err) {
      const msg = (err && err.message) || String(err);
      failures.push(`${port.slug}: ${msg}`);
      console.error(`[${port.slug}] FAILED — ${msg}`);
      if (prevPorts[port.slug]) {
        // Keep the last-good data, flagged so the app can show the "needs a pull" light.
        const previous = prevPorts[port.slug];
        // An identical repeated failure is not a new schedule change. Preserve
        // its first failure timestamp so daily checks do not cause deployments.
        out.ports[port.slug] = previous.parseError === msg
          ? previous
          : { ...previous, parseError: msg, notUpdatedAt: out.pulledAt };
        console.error(`[${port.slug}] keeping last-good data (published ${prevPorts[port.slug].runDate})`);
      }
    }
  }

  for (const p of Object.values(out.ports)) {
    if (p.generatedAt && p.generatedAt > out.generatedAt) out.generatedAt = p.generatedAt;
  }

  if (Object.keys(out.ports).length === 0) {
    throw new Error('every port failed and there is no previous data to fall back on');
  }

  // pulledAt changes on every run, so compare only the meaningful per-port
  // payload. Unchanged printed dates and tables leave the snapshot untouched,
  // allowing the workflow to skip its rebuild, commit, and deployment.
  if (JSON.stringify(out.ports) === JSON.stringify(prevPorts)) {
    console.log('No published dates or schedule data changed; leaving the snapshot untouched.');
  } else {
    writeFileSync(OUT_PATH, JSON.stringify(out, null, 2) + '\n');
    console.log(`Wrote ${OUT_PATH}`);
  }

  if (failures.length) throw new Error(`${failures.length} port(s) failed to refresh:\n  ${failures.join('\n  ')}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(err => { console.error(err.message || err); process.exit(1); });
}

