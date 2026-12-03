// server/lib/advanceList.js
//
// "Advance List Tool" (Secretariat): fills the blank PLACE OF ASSIGNMENT AND
// PRESENT POSITION cells of the advance list workbook from each applicant's
// PDS / Work Experience Sheet. DATE OF LAST PROMOTION is never touched.
// Rows that already have a value are never overwritten.
// The workbook is processed in memory only.

import ExcelJS from 'exceljs';
import { fetchGeminiWithFallback } from './aiEvaluation.js';

const DOCS = { personalDataSheet: 'Personal Data Sheet', workExperienceSheet: 'Work Experience Sheet' };

const cellText = (cell) => {
  const v = cell.value;
  if (v == null) return '';
  if (typeof v === 'object') {
    if (v.richText) return v.richText.map(r => r.text).join('').trim();
    if (v.formula) {
      const m = /^HYPERLINK\("[^"]*","((?:[^"]|"")*)"\)$/i.exec(v.formula);
      return String(m ? m[1] : v.result ?? '').trim();
    }
    return String(v.text ?? v.result ?? '').trim();
  }
  return String(v).trim();
};

const tokens = (name) => String(name || '')
  .normalize('NFD').replace(/[̀-ͯ]/g, '')
  .toUpperCase().replace(/[^A-Z\s]/g, ' ')
  .split(/\s+/).filter(t => t.length > 1 && !['JR', 'SR', 'II', 'III', 'IV'].includes(t));
const personKey = (name) => tokens(name).sort().join(' ');
const similarity = (a, b) => {
  const A = new Set(tokens(a)), B = new Set(tokens(b));
  if (!A.size || !B.size) return 0;
  const inter = [...A].filter(t => B.has(t)).length;
  return inter / (A.size + B.size - inter);
};

async function loadWorkbook(buffer) {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buffer);
  return wb;
}

// Every applicant row of every position block on every sheet.
export function findRows(wb) {
  const rows = [];
  for (const ws of wb.worksheets) {
    let itemNumber = '', position = '', inList = false;
    for (let r = 1; r <= ws.rowCount; r++) {
      const a = cellText(ws.getCell(r, 1));
      const b = cellText(ws.getCell(r, 2));
      const c = cellText(ws.getCell(r, 3));
      const label = b.toUpperCase();
      if (!a && label === 'OFFICE') { inList = false; itemNumber = ''; position = ''; continue; }
      if (!a && label === 'POSITION') { position = c; continue; }
      if (!a && label === 'ITEM NUMBER') { itemNumber = c; continue; }
      if (label.startsWith('NAME OF') && /PLACE OF ASSIGNMENT/i.test(c)) { inList = true; continue; }
      if (inList && /^\d+\.?$/.test(a) && b) rows.push({ sheet: ws.name, row: r, name: b, itemNumber, position, existing: c });
    }
  }
  return rows;
}

export async function fillWorkbook(buffer, values) {
  const wb = await loadWorkbook(buffer);
  const wanted = new Map(values.map(v => [`${v.sheet}!${v.row}`, v.text]));
  let written = 0;
  for (const row of findRows(wb)) {
    const text = wanted.get(`${row.sheet}!${row.row}`);
    if (!text || row.existing) continue;
    wb.getWorksheet(row.sheet).getCell(row.row, 3).value = text;
    written++;
  }
  return { buffer: Buffer.from(await wb.xlsx.writeBuffer()), written };
}

const SCHEMA = {
  type: 'OBJECT',
  properties: {
    position: { type: 'STRING', description: 'Position title of the CURRENT job. Empty if there is no current job or it cannot be determined.' },
    office: { type: 'STRING', description: 'Office / place of assignment and agency of that job, as written.' },
    status: { type: 'STRING', description: 'Status of appointment of that job exactly as written. Empty if not stated.' },
    govService: { type: 'STRING', enum: ['Y', 'N', 'not_stated'] },
    isGovernment: { type: 'BOOLEAN', description: 'true if the employer is a Philippine government agency, LGU, state university or government corporation.' },
    issue: { type: 'STRING', description: 'Empty if clear. Otherwise one short phrase on what to verify.' }
  },
  required: ['position', 'office', 'status', 'govService', 'isGovernment', 'issue']
};

async function extractPresentPosition(docs) {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) throw new Error('GEMINI_API_KEY environment variable is not set');
  const prompt = `Find the applicant's PRESENT position from the documents below (Philippine PDS CS Form 212 and/or Work Experience Sheet). Names and ID numbers were redacted on purpose.
TODAY: ${new Date().toISOString().slice(0, 10)}
RULES
- The present job is the one dated "to present" / "to date". If several, take the one with the latest start date. If none is marked present, return the most recent job and say so in "issue". Never invent anything.
- The PDS "Work Experience" table columns are: Inclusive Dates | Position Title | Department/Agency/Office | [Salary | Salary Grade] | Status of Appointment | Gov't Service (Y/N). Copy the status and Y/N from the matching row. Wrapped cells may sit on the line above or below.
- If the Work Experience Sheet names a more specific office (e.g. the CENRO/PENRO/division) for the same job, use it.

${docs.map(d => `--- ${d.label} ---\n${d.text}`).join('\n\n')}

Respond ONLY with JSON matching the schema.`;

  const { response, errText } = await fetchGeminiWithFallback({
    contents: [{ role: 'user', parts: [{ text: prompt }] }],
    generationConfig: { temperature: 0.1, responseMimeType: 'application/json', responseSchema: SCHEMA, maxOutputTokens: 8192 }
  }, apiKey);
  if (!response.ok) {
    const raw = String(errText ?? await response.text().catch(() => '')).slice(0, 300).split(apiKey).join('[REDACTED]');
    const e = new Error(`Gemini error (${response.status}). ${raw}`);
    e.status = [429, 503].includes(response.status) ? response.status : 502;
    throw e;
  }
  const data = await response.json();
  const text = data?.candidates?.[0]?.content?.parts?.map(p => p.text).join('') || '';
  try { return { result: JSON.parse(text), prompt }; } catch { throw Object.assign(new Error('The AI response was unreadable. Try again.'), { status: 502 }); }
}

export function registerAdvanceListRoutes(router, deps) {
  const { authMiddleware, limiter, Candidate, SystemSettings, AiEvaluationLog, redactCandidateText, AI_EVALUATION_SETTINGS_KEY } = deps;
  const staff = (req, res, next) => (['admin', 'secretariat'].includes(req.user.userType) ? next() : res.status(403).json({ message: 'Access denied' }));
  const xlsxFile = (req) => (req.files?.file && /\.xlsx$/i.test(req.files.file.name || '') ? req.files.file : null);

  router.post('/advance-list/parse', authMiddleware, staff, async (req, res) => {
    try {
      const file = xlsxFile(req);
      if (!file) return res.status(400).json({ message: 'Please upload the advance list .xlsx file.' });
      const rows = findRows(await loadWorkbook(file.data));
      if (!rows.length) return res.status(422).json({ message: 'No applicant rows found. Is this the advance list template?' });

      const all = await Candidate.find({ isArchived: { $ne: true } })
        .select(['fullName', 'itemNumber', ...Object.keys(DOCS)].join(' ')).lean();
      const hasDoc = (c) => Object.keys(DOCS).some(k => c[k]);

      // One entry per person: the same applicant appears under several positions.
      const people = new Map();
      for (const r of rows) {
        const key = personKey(r.name);
        if (!people.has(key)) people.set(key, { key, name: r.name, rows: [] });
        people.get(key).rows.push(r);
      }
      const list = [...people.values()].map(p => {
        const items = new Set(p.rows.map(r => r.itemNumber));
        const matches = all.map(c => ({ c, score: similarity(p.name, c.fullName) }))
          .filter(m => m.score >= 0.7 && hasDoc(m.c))
          // best name match first, then a record under one of this person's item numbers
          .sort((a, b) => b.score - a.score || items.has(b.c.itemNumber) - items.has(a.c.itemNumber));
        const best = matches[0]?.c;
        return {
          ...p,
          existing: p.rows.find(r => r.existing)?.existing || '',
          blanks: p.rows.filter(r => !r.existing).length,
          candidateId: best ? String(best._id) : '',
          matchedName: best?.fullName || '',
          docs: best ? Object.keys(DOCS).filter(k => best[k]) : [],
          links: best ? Object.fromEntries(Object.keys(DOCS).filter(k => /^https?:\/\//i.test(best[k] || '')).map(k => [k, best[k]])) : {}
        };
      }).filter(p => p.blanks > 0);

      res.json({ people: list, totalRows: rows.length, blankRows: rows.filter(r => !r.existing).length });
    } catch (error) {
      console.error('[POST /advance-list/parse]', error);
      res.status(500).json({ message: 'Failed to read the workbook: ' + error.message });
    }
  });

  // Not behind the 30-per-15-min AI limiter: this is one small call per person.
  router.post('/advance-list/extract', authMiddleware, staff, async (req, res) => {
    try {
      if (!(await SystemSettings.getFlag(AI_EVALUATION_SETTINGS_KEY, false))) {
        return res.status(403).json({ message: 'AI-assisted evaluation is currently turned off by an administrator.' });
      }
      const { candidateId, documents } = req.body || {};
      const candidate = candidateId && await Candidate.findById(candidateId);
      if (!candidate || !Array.isArray(documents)) return res.status(400).json({ message: 'candidateId and documents are required.' });
      const usable = documents.filter(d => DOCS[d.key] && d.text).slice(0, 2).map(d => ({
        key: d.key, label: DOCS[d.key],
        text: redactCandidateText(String(d.text).slice(0, 100_000), candidate, { keepRecordRows: true })
      }));
      if (!usable.length) return res.status(422).json({ message: 'No readable text in the PDS / WES.' });

      const { result, prompt } = await extractPresentPosition(usable);
      try {
        await AiEvaluationLog.create({
          candidateId: candidate._id, itemNumber: candidate.itemNumber, triggeredBy: req.user.id,
          triggeredByName: req.user.name || req.user.username || '', suggestedStatus: 'advance_list_extract',
          documentsSent: usable.map(d => ({ key: d.key, label: d.label, redacted: true })),
          promptText: prompt.slice(0, 20000)
        });
      } catch (logErr) { console.warn('[Advance list] audit log failed:', logErr.message); }
      res.json(result);
    } catch (error) {
      console.error('[POST /advance-list/extract]', error.message);
      res.status(error.status || 500).json({ message: error.message });
    }
  });

  router.post('/advance-list/generate', limiter, authMiddleware, staff, async (req, res) => {
    try {
      const file = xlsxFile(req);
      if (!file) return res.status(400).json({ message: 'No workbook uploaded.' });
      const values = JSON.parse(req.body?.values || '[]').slice(0, 5000).map(v => ({
        sheet: String(v.sheet), row: Number(v.row),
        text: String(v.text || '').replace(/[\u0000-\u001F]/g, ' ').trim().slice(0, 500).toLocaleUpperCase('en-PH')
      }));
      const { buffer, written } = await fillWorkbook(file.data, values);
      res.set('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.set('X-Rows-Written', String(written));
      res.set('Access-Control-Expose-Headers', 'X-Rows-Written');
      res.send(buffer);
    } catch (error) {
      console.error('[POST /advance-list/generate]', error);
      res.status(500).json({ message: 'Failed to build the Excel file: ' + error.message });
    }
  });
}