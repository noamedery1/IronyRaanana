// Convert an uploaded schedule file (Word .docx or a 2-D table) into the CSV shape
// the importer expects: a header row with "קבוצות" + day columns, then one row per team.
// Word tables carry real cell structure and logical (correct) text, so this is reliable.

const DAYS = ['ראשון', 'שני', 'שלישי', 'רביעי', 'חמישי', 'שישי', 'שבת'];
const clean = (s) => (s || '').toString().replace(/\s+/g, ' ').trim();

// Match a header cell to a day name by its HEBREW LETTERS only, ignoring order, spaces, and
// anything non-letter (digits, "/", "-"). Two reasons an exact DAYS.includes() misses a header:
//   1. A PDF splits a day into two text items ("ח" + "מישי", "ר" + "ביעי") → rebuilt as
//      "מישי ח" / "ביעי ר" (space + reversed order).
//   2. The header carries a date ("ראשון 10/11", or the date line merges into the header band
//      as "מישי ח 19/11").
// Both dropped whole day columns (רביעי/חמישי not imported; or a dated header not recognized).
// Stripping to letters + comparing the sorted multiset recovers the day in all these cases, and
// the returned value is the clean canonical day name (the date is discarded from the column).
const daySig = (s) => [...(s || '').toString().replace(/[^א-ת]/g, '')].sort().join('');
const DAY_BY_SIG = new Map(DAYS.map((d) => [daySig(d), d]));
const asDay = (c) => DAY_BY_SIG.get(daySig(c)) || null;

// Tidy a reconstructed PDF cell: collapse spaces, re-glue digits/time ranges the PDF
// split into separate items (e.g. "1 9:30", "15:00 - 16:30").
const tidyCell = (s) => (s || '')
    .replace(/\s+/g, ' ')
    .replace(/(\d)\s+(\d)/g, '$1$2')
    .replace(/(\d)\s*[-–]\s*(\d)/g, '$1-$2')
    .trim();

const median = (a) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.floor(s.length / 2)] : 0; };
// Cluster numeric values into sorted centers (values within `tol` merge).
const clusterCenters = (vals, tol) => {
    const s = [...vals].sort((a, b) => a - b); const c = []; let g = [];
    for (const v of s) { if (!g.length || v - g[g.length - 1] <= tol) g.push(v); else { c.push(g.reduce((a, b) => a + b) / g.length); g = [v]; } }
    if (g.length) c.push(g.reduce((a, b) => a + b) / g.length);
    return c;
};
const nearestIdx = (centers, v) => centers.reduce((bi, c, i) => Math.abs(c - v) < Math.abs(centers[bi] - v) ? i : bi, 0);

// A 2-D array of cells → CSV in the app's shape. Detects the header row (the row with
// day names), the team column (the non-day column with the most filled cells), and emits
// קבוצות + the present day columns.
export function tableToCsv(rows) {
    const grid = rows.map((r) => r.map(clean));
    const hi = grid.findIndex((r) => r.filter((c) => asDay(c)).length >= 2);
    if (hi < 0) throw new Error('לא זוהתה טבלת לו"ז (חסרות כותרות ימים: ראשון, שני …).');
    const header = grid[hi];
    const dayCols = {}; header.forEach((c, ci) => { const d = asDay(c); if (d) dayCols[ci] = d; });
    const body = grid.slice(hi + 1);
    const nonDay = header.map((_, ci) => ci).filter((ci) => !(ci in dayCols));
    const teamCol = nonDay.sort((a, b) =>
        body.filter((r) => r[b]).length - body.filter((r) => r[a]).length)[0] ?? 0;
    const present = DAYS.filter((d) => Object.values(dayCols).includes(d)
        && body.some((r) => { const ci = Object.keys(dayCols).find((k) => dayCols[k] === d); return ci != null && r[ci]; }));
    const esc = (s) => /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
    const out = [['קבוצות', ...present].map(esc).join(',')];
    for (const r of body) {
        const team = clean(r[teamCol]);
        if (!team || /באנר|banner/i.test(team)) continue;
        const cells = present.map((d) => {
            const ci = Object.keys(dayCols).find((k) => dayCols[k] === d);
            return ci != null ? clean(r[ci]) : '';
        });
        if (!cells.some(Boolean)) continue; // skip section-label / empty rows
        out.push([team, ...cells].map(esc).join(','));
    }
    if (out.length < 2) throw new Error('לא נמצאו קבוצות בטבלה.');
    return '﻿' + out.join('\n');
}

// Word (.docx) → CSV. Uses mammoth to get HTML tables, picks the one that has day columns.
export async function docxToCsv(file) {
    const mammoth = await import('mammoth');
    const { value: html } = await mammoth.convertToHtml({ arrayBuffer: await file.arrayBuffer() });
    const doc = new DOMParser().parseFromString(html, 'text/html');
    const tables = [...doc.querySelectorAll('table')];
    if (!tables.length) throw new Error('לא נמצאה טבלה בקובץ ה-Word.');
    // choose the table whose text mentions the most day names
    const score = (t) => DAYS.filter((d) => t.textContent.includes(d)).length;
    const table = tables.sort((a, b) => score(b) - score(a))[0];
    const rows = [...table.querySelectorAll('tr')].map((tr) =>
        [...tr.querySelectorAll('td,th')].map((td) => td.textContent));
    return tableToCsv(rows);
}

// One PDF page's text items → a 2-D grid (bands × columns). Bands group the fine text
// rows of one table row (a cell's time+location lines) using vertical-gap detection, so
// each team ends up on ONE grid row regardless of how many lines its cells have.
// Typical within-row line gap: median of the smallest ~40% of row gaps. Scaling it gives a band
// threshold (lineHeight × ~1.9) that separates lines-within-a-row from the larger between-row gaps
// — a fallback when the auto threshold mis-clusters and merges every team into one band.
const lineHeight = (items) => {
    const rowC = clusterCenters(items.map((i) => i.y), 4);
    const gaps = rowC.slice(1).map((v, i) => v - rowC[i]).filter((x) => x > 0).sort((a, b) => a - b);
    return median(gaps.slice(0, Math.max(1, Math.ceil(gaps.length * 0.4))));
};

function pageItemsToGrid(items, forceThresh) {
    const rowC = clusterCenters(items.map((i) => i.y), 4);      // fine rows
    const gaps = rowC.slice(1).map((v, i) => v - rowC[i]);
    // Row gaps are bimodal: small (lines within one table row: name-wrap, time, location)
    // and large (between table rows). Set the band threshold at the split between the two
    // clusters — a fixed median multiplier fails when a dense section's between-row gap is
    // close to the within-row gap (that merged the wrapped-name bottom section).
    const g = gaps.filter((x) => x > 0).sort((a, b) => a - b);
    let thresh = (g.length ? g[Math.floor(g.length / 2)] : 12) * 1.5;
    for (let i = Math.floor(g.length / 2); i < g.length - 1; i++) {
        if (g[i + 1] - g[i] >= Math.max(2, g[i] * 0.25)) { thresh = (g[i] + g[i + 1]) / 2; break; }
    }
    // Caller override (the pdfToCsv retry) when the auto threshold produced an unparseable table.
    if (forceThresh != null) thresh = forceThresh;
    const bands = [[0]];
    for (let i = 1; i < rowC.length; i++) (rowC[i] - rowC[i - 1] > thresh) ? bands.push([i]) : bands[bands.length - 1].push(i);
    const bandOfFine = (fi) => bands.findIndex((b) => b.includes(fi));
    const colC = clusterCenters(items.map((i) => i.x), 22);     // columns
    const grid = bands.map(() => colC.map(() => []));
    for (const it of items) {
        const b = bandOfFine(nearestIdx(rowC, it.y));
        const c = nearestIdx(colC, it.x);
        if (b >= 0) grid[b][c].push(it);
    }
    // pdfjs returns each text item in logical order already (no reversal). Order items
    // top-to-bottom then left-to-right so time ranges (LTR) stay intact; Hebrew phrases
    // come as single items so their internal order is preserved.
    return grid.map((row) => row.map((cell) =>
        tidyCell(cell.sort((a, b) => (a.y - b.y) || (a.x - b.x)).map((i) => i.str).join(' '))));
}

// PDF (.pdf) → CSV. Extracts each page's table grid and concatenates; tableToCsv then
// finds the header (day names) + team column. Preview lets the manager fix anything.
export async function pdfToCsv(file) {
    const pdfjs = await import('pdfjs-dist');
    const workerUrl = (await import('pdfjs-dist/build/pdf.worker.min.mjs?url')).default;
    pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;
    const doc = await pdfjs.getDocument({ data: new Uint8Array(await file.arrayBuffer()) }).promise;
    const pages = [];
    for (let p = 1; p <= doc.numPages; p++) {
        const page = await doc.getPage(p);
        const vp = page.getViewport({ scale: 1 });
        const tc = await page.getTextContent();
        const items = tc.items.filter((it) => it.str && it.str.trim())
            .map((it) => ({ x: it.transform[4], y: vp.height - it.transform[5], str: it.str }));
        if (items.length) pages.push(items);
    }
    if (!pages.length) throw new Error('לא הצלחנו לקרוא טקסט מה-PDF.');
    // Reconstruct the table. The row-band threshold is auto-detected, but some PDFs' line spacing
    // defeats it (every team collapses into one band → no day-header row → rejected). Try the auto
    // threshold first (unchanged for PDFs that already import), then a few line-height multiples,
    // and keep the first that yields a real table. The manager reviews the result in Preview anyway.
    const buildRows = (mult) => pages.flatMap((items) => pageItemsToGrid(items, mult == null ? null : lineHeight(items) * mult));
    let lastErr;
    for (const mult of [null, 1.9, 1.7, 2.1, 1.5, 2.3]) {
        try { return tableToCsv(buildRows(mult)); } catch (e) { lastErr = e; }
    }
    throw lastErr || new Error('לא זוהתה טבלת לו"ז ב-PDF.');
}
