// server/lib/cesExcel.js
//
// Reads and rewrites the "CES" (Candidate Evaluation Sheet) tab of the
// RHRMPSB per-position Excel workbook.
//
// STATELESS BY DESIGN: nothing here touches the database or disk. The
// workbook arrives as a Buffer, is parsed/rewritten in memory, and the
// result is returned as a Buffer. The CER tab (and every other tab) is left
// exactly as uploaded.
//
// CES LAYOUT (derived from the manually filled-in sample):
//   Rows 1-12  header block (position, QS, column headings)          -> untouched
//   Rows 13…   one BLOCK per candidate:
//                B  No. (HYPERLINK to the candidate's Drive folder)
//                C  Name (HYPERLINK)
//                D  Present Position      "POSITION | OFFICE | STATUS"   (first row)
//                E  Degree / F Year graduated or no. of units             (one per row)
//                G  Position/Designation, H From, I To, J No. of Yrs      (one per row)
//                       J = ROUND((I-H+1)/(365/12)/12,2)
//                K  Eligibility                                            (one per row)
//                L  Training title, M From, N To, O No. of hrs            (one per row)
//                P  Performance (IPCR rating)                              (first row)
//                Q  Other info ("N/A" when none)                           (first row)
//              followed by a TOTAL row: J = SUM(J…), O = SUM(O…)
//              A candidate who did not take the JKT has D:Q merged with
//              "DID NOT TAKE THE JOB KNOWLEDGE TEST" and no total row.
//   (gap rows)
//   "Prepared by:" … signatories footer                                  -> moved down intact

import ExcelJS from 'exceljs';

export const CES_SHEET = 'CES';
export const CER_SHEET = 'CER';
const CER_FIRST_ROW = 14; // CER candidate rows start here: B No., C Name, D Present position, E Education, F Performance, ... Q Experience, R Training
const FIRST_DATA_ROW = 13;
const LAST_COL = 17; // Q
const GAP_ROWS_BEFORE_FOOTER = 2;
export const JKT_ABSENT_TEXT = 'DID NOT TAKE THE JOB KNOWLEDGE TEST';

// ─── small helpers ────────────────────────────────────────────────────────────

const HYPERLINK_RE = /^HYPERLINK\("([^"]*)","((?:[^"]|"")*)"\)$/i;

function richToText(v) {
  if (v && Array.isArray(v.richText)) return v.richText.map(r => r.text).join('');
  return null;
}

// Plain text of a cell regardless of whether it holds text, a number, a
// rich-text object, a formula result, or a HYPERLINK() formula.
function cellText(cell) {
  const v = cell.value;
  if (v == null) return '';
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  if (typeof v === 'object') {
    const rt = richToText(v);
    if (rt != null) return rt.trim();
    if (v.formula) {
      const m = HYPERLINK_RE.exec(v.formula);
      if (m) return m[2].replace(/""/g, '"').trim();
      return v.result == null ? '' : String(v.result).trim();
    }
    if (v.text != null) return String(v.text).trim();
    if (v.result != null) return String(v.result).trim();
    return '';
  }
  return String(v).trim();
}

function cellLink(cell) {
  const v = cell.value;
  if (v && typeof v === 'object') {
    if (v.formula) {
      const m = HYPERLINK_RE.exec(v.formula);
      if (m) return m[1];
    }
    if (v.hyperlink) return v.hyperlink;
  }
  return '';
}

const pad = (n) => String(n).padStart(2, '0');
const isoFromDate = (d) => `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;

// Date cell -> 'yyyy-mm-dd' ('' if it isn't a usable date).
function cellDate(cell) {
  const v = cell.value;
  if (v instanceof Date) return isoFromDate(v);
  if (typeof v === 'string') return parseLooseDate(v);
  return '';
}

// Accepts 'yyyy-mm-dd' or 'm/d/yyyy' (the Philippine PDS style is
// mm/dd/yyyy). Returns ISO or ''.
export function parseLooseDate(s) {
  if (!s) return '';
  const t = String(s).trim();
  let m = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(t);
  if (m) return `${m[1]}-${pad(+m[2])}-${pad(+m[3])}`;
  m = /^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/.exec(t);
  if (m) {
    const y = m[3].length === 2 ? (+m[3] > 50 ? 1900 + +m[3] : 2000 + +m[3]) : +m[3];
    return `${y}-${pad(+m[1])}-${pad(+m[2])}`;
  }
  return '';
}

const isoToUtcDate = (iso) => {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso || '');
  return m ? new Date(Date.UTC(+m[1], +m[2] - 1, +m[3])) : null;
};

const cloneStyle = (style) => JSON.parse(JSON.stringify(style || {}));

function splitPositionString(s) {
  const parts = String(s || '').split('|').map(p => p.trim());
  return { position: parts[0] || '', office: parts[1] || '', status: parts.slice(2).join(' | ') || '' };
}

export const composePositionString = (p) =>
  [p?.position, p?.office, p?.status].map(x => (x || '').trim()).filter(Boolean).join(' | ');

// ─── PARSE ────────────────────────────────────────────────────────────────────

function findFooterRow(ws) {
  for (let r = FIRST_DATA_ROW; r <= ws.rowCount; r++) {
    if (/^prepared by/i.test(cellText(ws.getCell(r, 3)))) return r;
  }
  return null;
}

export async function parseCesWorkbook(buffer) {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buffer);
  const ws = wb.getWorksheet(CES_SHEET);
  if (!ws) throw new Error(`This workbook has no "${CES_SHEET}" sheet.`);

  const meta = {
    position: cellText(ws.getCell('D3')),
    salaryGrade: cellText(ws.getCell('D4')),
    office: cellText(ws.getCell('D5')),
    vacancies: cellText(ws.getCell('D6')),
    itemNumber: cellText(ws.getCell('D7')),
    qs: {
      education: cellText(ws.getCell('M4')),
      experience: cellText(ws.getCell('M5')),
      training: cellText(ws.getCell('M6')),
      eligibility: cellText(ws.getCell('M7'))
    }
  };

  const footerRow = findFooterRow(ws) || ws.rowCount + 1;

  // Candidate blocks start wherever column B holds a number / HYPERLINK.
  const starts = [];
  for (let r = FIRST_DATA_ROW; r < footerRow; r++) {
    if (cellText(ws.getCell(r, 2)) !== '') starts.push(r);
  }

  const candidates = starts.map((startRow, i) => {
    const endRow = (starts[i + 1] ?? footerRow) - 1;
    const cand = {
      startRow,
      endRow,
      number: cellText(ws.getCell(startRow, 2)),
      numUrl: cellLink(ws.getCell(startRow, 2)),
      name: cellText(ws.getCell(startRow, 3)),
      nameUrl: cellLink(ws.getCell(startRow, 3)),
      status: 'blank',
      presentPosition: { position: '', office: '', status: '' },
      education: [],
      experience: [],
      eligibility: [],
      trainings: [],
      performance: [],
      otherInfo: ''
    };

    const dFirst = cellText(ws.getCell(startRow, 4));
    if (/did not take/i.test(dFirst)) {
      cand.status = 'jkt_absent';
      return cand;
    }
    cand.presentPosition = splitPositionString(dFirst);

    for (let r = startRow; r <= endRow; r++) {
      const jv = ws.getCell(r, 10).value;
      const isTotalRow = jv && typeof jv === 'object' && /^SUM\(/i.test(jv.formula || '');
      if (isTotalRow) continue;

      const degree = cellText(ws.getCell(r, 5));
      if (degree) cand.education.push({ degree, yearOrUnits: cellText(ws.getCell(r, 6)) });

      const pos = cellText(ws.getCell(r, 7));
      if (pos) {
        const from = cellDate(ws.getCell(r, 8));
        const to = cellDate(ws.getCell(r, 9));
        cand.experience.push({ ...splitPositionString(pos), from, to, isOngoing: false });
      }

      const elig = cellText(ws.getCell(r, 11));
      if (elig) cand.eligibility.push(elig);

      const title = cellText(ws.getCell(r, 12));
      if (title) {
        const hrs = ws.getCell(r, 15).value;
        cand.trainings.push({
          title,
          from: cellDate(ws.getCell(r, 13)),
          to: cellDate(ws.getCell(r, 14)),
          hours: typeof hrs === 'number' ? hrs : (parseFloat(cellText(ws.getCell(r, 15))) || null)
        });
      }

      const perf = ws.getCell(r, 16).value;
      if (perf != null && perf !== '') cand.performance.push(typeof perf === 'number' ? perf : cellText(ws.getCell(r, 16)));

      const other = cellText(ws.getCell(r, 17));
      if (other && !cand.otherInfo) cand.otherInfo = other;
    }

    const hasData = cand.education.length || cand.experience.length || cand.trainings.length ||
      cand.eligibility.length || cand.performance.length || cand.presentPosition.position;
    cand.status = hasData ? 'filled' : 'blank';
    return cand;
  });

  return { meta, candidates, footerRow };
}

// ─── WRITE ────────────────────────────────────────────────────────────────────

// Rough row-height estimate. Excel does not auto-fit wrapped text in rows
// that are rewritten programmatically, so without this long training titles
// would be cut off. Mirrors the heights in the manually made sample (14.25pt
// per wrapped line).
function estimateLines(text, colWidth) {
  const s = String(text ?? '');
  if (!s) return 1;
  const letters = s.replace(/[^A-Za-z]/g, '');
  const upperRatio = letters ? (letters.replace(/[^A-Z]/g, '').length / letters.length) : 0;
  const perLine = Math.max(4, (colWidth || 9) * (upperRatio > 0.6 ? 0.72 : 0.88));
  const words = s.split(/\s+/);
  let lines = 1, cur = 0;
  for (const w of words) {
    const add = (cur ? 1 : 0) + w.length;
    if (cur + add > perLine && cur > 0) { lines++; cur = w.length; } else { cur += add; }
  }
  return lines + Math.floor(Math.max(0, cur - perLine) / perLine);
}

function snapRowStyles(ws, row) {
  const out = {};
  for (let c = 1; c <= LAST_COL; c++) out[c] = cloneStyle(ws.getCell(row, c).style);
  return out;
}

const SHEET_REF_RE = /^'?CES'?!/i;

const normName = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase().replace(/[^A-Z0-9]+/g, ' ').trim();
const nameKey = (s) => normName(s).split(' ').filter(Boolean).sort().join(' ');

// CER sheet ("Comprehensive Evaluation Results"): one row per candidate, found by NAME (never by position).
//   D  present position
//   E  education points (MSPP, max 12)        F  performance points (max 30)
//   Q  experience, in years in excess of the QS minimum   -> G = (Q/8) x 15, capped at 15
//   R  training, in hours in excess of the QS minimum     -> H = (R/80) x 8, capped at 8
// Everything else on the sheet (JKT, interview scores, formulas, JKT-absent rows) is left alone.
function writeCerSheet(wb, model) {
  const cer = wb.getWorksheet(CER_SHEET);
  if (!cer) return { found: false, written: 0, unmatched: [] };

  const rows = [];
  for (let r = CER_FIRST_ROW; r <= cer.rowCount; r++) {
    const num = cellText(cer.getCell(r, 2)), name = cellText(cer.getCell(r, 3));
    if (!num && !name) break; // first blank row ends the candidate list
    rows.push({ r, exact: normName(name), key: nameKey(name), used: false });
  }

  let written = 0;
  const unmatched = [];
  for (const cand of model.candidates || []) {
    if (cand.mode !== 'filled' || !cand.cer) continue;
    const exact = normName(cand.name), key = nameKey(cand.name);
    const hit = rows.find(x => !x.used && x.exact === exact) || rows.find(x => !x.used && x.key === key);
    if (!hit) { unmatched.push(cand.name); continue; }
    hit.used = true;
    const pos = composePositionString(cand.presentPosition);
    if (pos) cer.getCell(hit.r, 4).value = pos;
    cer.getCell(hit.r, 5).value = cand.cer.education;
    cer.getCell(hit.r, 6).value = cand.cer.performance;
    cer.getCell(hit.r, 17).value = cand.cer.experience;
    cer.getCell(hit.r, 18).value = cand.cer.training;
    written++;
  }
  // The G/H/L formulas on the CER sheet depend on what was just written.
  wb.calcProperties = { ...(wb.calcProperties || {}), fullCalcOnLoad: true };
  return { found: true, written, unmatched };
}

export async function buildFilledWorkbook(templateBuffer, model) {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(templateBuffer);
  const ws = wb.getWorksheet(CES_SHEET);
  if (!ws) throw new Error(`This workbook has no "${CES_SHEET}" sheet.`);

  const oldLastRow = ws.rowCount;
  const footerRow = findFooterRow(ws) || oldLastRow + 1;

  // 1) Snapshot everything that must survive the rebuild ----------------------
  const firstStyle = snapRowStyles(ws, FIRST_DATA_ROW);
  // Continuation rows reuse the first row's look (the sample's 2nd row has odd bold cells).
  const contStyle = snapRowStyles(ws, FIRST_DATA_ROW);
  let totalStyle = null;
  for (let r = FIRST_DATA_ROW; r < footerRow; r++) {
    const jv = ws.getCell(r, 10).value;
    if (jv && typeof jv === 'object' && /^SUM\(/i.test(jv.formula || '')) { totalStyle = snapRowStyles(ws, r); break; }
  }
  totalStyle = totalStyle || contStyle;
  const jktStyle = (() => {
    for (let r = FIRST_DATA_ROW; r < footerRow; r++) {
      if (/did not take/i.test(cellText(ws.getCell(r, 4)))) return snapRowStyles(ws, r);
    }
    const s = cloneStyle(contStyle);
    s[4] = { ...s[4], font: { ...(s[4].font || {}), bold: true, italic: true } };
    return s;
  })();

  const footer = { rows: [], merges: [] };
  for (let r = footerRow; r <= oldLastRow; r++) {
    const cells = [];
    for (let c = 1; c <= 26; c++) {
      const cell = ws.getCell(r, c);
      if (cell.value != null || cell.style?.font || cell.style?.border) {
        cells.push({ c, value: cell.value, style: cloneStyle(cell.style) });
      }
    }
    footer.rows.push({ r, height: ws.getRow(r).height, cells });
  }
  const allMerges = [...(ws.model.merges || [])];
  for (const range of allMerges) {
    const m = /^([A-Z]+)(\d+):([A-Z]+)(\d+)$/.exec(range);
    if (!m) continue;
    const top = +m[2];
    if (top >= footerRow) footer.merges.push({ left: m[1], top, right: m[3], bottom: +m[4] });
  }

  // 2) Clear the old data + footer region -----------------------------------
  for (const range of allMerges) {
    const m = /^([A-Z]+)(\d+):/.exec(range);
    if (m && +m[2] >= FIRST_DATA_ROW) ws.unMergeCells(range);
  }
  const clearTo = Math.max(oldLastRow, FIRST_DATA_ROW + 200);
  for (let r = FIRST_DATA_ROW; r <= clearTo; r++) {
    const row = ws.getRow(r);
    for (let c = 1; c <= 26; c++) { const cell = row.getCell(c); cell.value = null; cell.style = {}; }
    row.height = undefined;
  }

  // 3) Write candidate blocks ------------------------------------------------
  const widthOf = (c) => ws.getColumn(c).width || 9;
  const putRowStyle = (r, styles) => { for (let c = 1; c <= LAST_COL; c++) ws.getCell(r, c).style = cloneStyle(styles[c]); };
  const setHeight = (r, texts) => {
    let lines = 1;
    for (const [c, t] of texts) lines = Math.max(lines, estimateLines(t, widthOf(c)));
    ws.getRow(r).height = Math.max(20.1, lines * 14.25);
  };

  let r = FIRST_DATA_ROW;
  const cutoff = model.cutoffDate || isoFromDate(new Date());

  (model.candidates || []).forEach((cand, idx) => {
    const mode = cand.mode || 'blank';
    const rowCount = mode === 'filled'
      ? Math.max(1, cand.education?.length || 0, cand.experience?.length || 0, cand.eligibility?.length || 0,
          cand.trainings?.length || 0, cand.performance?.length || 0)
      : 1;
    const blockFirst = r;

    for (let i = 0; i < rowCount; i++) {
      putRowStyle(r + i, mode === 'jkt' ? jktStyle : (i === 0 ? firstStyle : contStyle));
    }

    // B / C — number + name (hyperlinks preserved from the uploaded sheet)
    const num = String(cand.number || idx + 1);
    const setLinkCell = (col, url, text) => {
      const cell = ws.getCell(blockFirst, col);
      cell.value = url
        ? { formula: `HYPERLINK("${url}","${String(text).replace(/"/g, '""')}")`, result: String(text) }
        : String(text);
    };
    setLinkCell(2, cand.numUrl, num);
    setLinkCell(3, cand.nameUrl, cand.name || '');

    if (mode === 'jkt') {
      ws.getCell(blockFirst, 4).value = cand.jktText || JKT_ABSENT_TEXT;
      ws.mergeCells(blockFirst, 4, blockFirst, LAST_COL);
      ws.getRow(blockFirst).height = 20.1;
      r += 1;
      return;
    }
    if (mode === 'blank') {
      ws.getRow(blockFirst).height = 20.1;
      r += 1;
      return;
    }

    // mode === 'filled'
    ws.getCell(blockFirst, 4).value = composePositionString(cand.presentPosition);
    const heightTexts = Array.from({ length: rowCount }, () => []);
    heightTexts[0].push([4, composePositionString(cand.presentPosition)]);

    (cand.education || []).forEach((e, i) => {
      ws.getCell(blockFirst + i, 5).value = e.degree || '';
      const y = e.yearOrUnits;
      ws.getCell(blockFirst + i, 6).value = (y !== '' && y != null && !isNaN(Number(y))) ? Number(y) : (y || '');
      heightTexts[i].push([5, e.degree], [6, e.yearOrUnits]);
    });

    (cand.experience || []).forEach((x, i) => {
      const row = blockFirst + i;
      const posText = composePositionString(x);
      ws.getCell(row, 7).value = posText;
      const from = isoToUtcDate(x.from);
      const to = isoToUtcDate(x.isOngoing ? cutoff : x.to);
      if (from) ws.getCell(row, 8).value = from;
      if (to) ws.getCell(row, 9).value = to;
      if (from && to) {
        const yrs = Math.round(((to - from) / 86400000 + 1) / (365 / 12) / 12 * 100) / 100;
        ws.getCell(row, 10).value = { formula: `ROUND((I${row}-H${row}+1)/(365/12)/12,2)`, result: yrs };
      }
      heightTexts[i].push([7, posText]);
    });

    (cand.eligibility || []).forEach((e, i) => {
      ws.getCell(blockFirst + i, 11).value = e;
      heightTexts[i].push([11, e]);
    });

    (cand.trainings || []).forEach((t, i) => {
      const row = blockFirst + i;
      ws.getCell(row, 12).value = t.title || '';
      const f = isoToUtcDate(t.from), to = isoToUtcDate(t.to || t.from);
      if (f) ws.getCell(row, 13).value = f;
      if (to) ws.getCell(row, 14).value = to;
      if (t.hours != null && t.hours !== '' && !isNaN(Number(t.hours))) ws.getCell(row, 15).value = Number(t.hours);
      heightTexts[i].push([12, t.title]);
    });

    (cand.performance || []).forEach((p, i) => {
      const cell = ws.getCell(blockFirst + i, 16);
      const text = String(p).trim();
      if (text !== '' && !isNaN(Number(text))) {
        cell.value = Number(text);
        // The template's number format would otherwise DISPLAY a rounded value
        // (e.g. 4.875 as 4.88). Show exactly as many decimals as the rating has.
        const decimals = Math.min(10, (/\.(\d+)$/.exec(text)?.[1] || '').length);
        cell.numFmt = decimals ? `0.${'0'.repeat(decimals)}` : '0';
      } else {
        cell.value = text;
      }
    });

    // No IPCR rating applied -> the performance column reads N/A.
    if (!(cand.performance || []).some(x => String(x).trim() !== '')) ws.getCell(blockFirst, 16).value = 'N/A';

    ws.getCell(blockFirst, 17).value = cand.otherInfo || 'N/A';
    heightTexts[0].push([17, cand.otherInfo || 'N/A']);

    for (let i = 0; i < rowCount; i++) setHeight(blockFirst + i, heightTexts[i]);

    // TOTAL row
    const lastData = blockFirst + rowCount - 1;
    const tr = lastData + 1;
    putRowStyle(tr, totalStyle);
    ws.getCell(tr, 10).value = { formula: `SUM(J${blockFirst}:J${lastData})`, result: undefined };
    ws.getCell(tr, 15).value = { formula: `SUM(O${blockFirst}:O${lastData})`, result: undefined };
    ws.getRow(tr).height = 20.1;
    r = tr + 1;
  });

  // 4) Re-attach footer below the new data ------------------------------------
  const newFooterRow = r + GAP_ROWS_BEFORE_FOOTER;
  const delta = newFooterRow - footerRow;
  for (const fr of footer.rows) {
    const nr = fr.r + delta;
    if (fr.height) ws.getRow(nr).height = fr.height;
    for (const c of fr.cells) {
      const cell = ws.getCell(nr, c.c);
      cell.value = c.value;
      cell.style = cloneStyle(c.style);
    }
  }
  const colLetter = (s) => s;
  for (const m of footer.merges) {
    ws.mergeCells(`${colLetter(m.left)}${m.top + delta}:${colLetter(m.right)}${m.bottom + delta}`);
  }

  // 5) Keep workbook-level references pointing at the right rows -------------
  try {
    const model2 = (wb.definedNames.model || []).map(dn => ({
      ...dn,
      ranges: (dn.ranges || []).map(rg => {
        if (!SHEET_REF_RE.test(rg)) return rg;
        const m = /^(.*!)\$([A-Z]+)\$(\d+)$/.exec(rg);
        if (m && +m[3] >= FIRST_DATA_ROW && dn.name === 'enddata') return `${m[1]}$${m[2]}$${newFooterRow - 1}`;
        if (m && +m[3] >= footerRow) return `${m[1]}$${m[2]}$${+m[3] + delta}`;
        return rg;
      })
    }));
    wb.definedNames.model = model2;
  } catch { /* defined names are a convenience for the old macro workflow */ }

  if (ws.pageSetup?.printArea) {
    const m = /^([A-Z]+\d+):([A-Z]+)(\d+)$/.exec(ws.pageSetup.printArea);
    if (m) ws.pageSetup.printArea = `${m[1]}:${m[2]}${+m[3] + delta}`;
  }
  ws.rowBreaks = [];

  const cerResult = writeCerSheet(wb, model);

  const out = await wb.xlsx.writeBuffer();
  return { buffer: Buffer.from(out), cer: cerResult };
}