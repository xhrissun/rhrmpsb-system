// server/lib/cesTool.js
//
// API for the Secretariat "CES Tool": upload the position's Excel workbook,
// let AI read each candidate's PDS / WES / Certificates / IPCR, review what to
// include, then download the filled workbook for manual finalization.
//
//   POST /ces-tool/parse                       upload xlsx -> parsed sheet + DB candidate matches
//   GET  /ces-tool/document/:candidateId/:key  raw document bytes (browser extracts the text)
//   POST /ces-tool/extract                     redact + Gemini -> returns { jobId }
//   GET  /ces-tool/extract/:jobId              poll for the extracted data
//   POST /ces-tool/generate                    xlsx + reviewed JSON -> filled xlsx (download)
//
// PRIVACY / STORAGE: the uploaded workbook is never written to disk or the
// database — it is processed in memory and discarded when the request ends.
// Extraction results live in a short-lived in-memory job map (30 min TTL).
// Text sent to Gemini is redacted exactly like the existing AI evaluator.

import crypto from 'crypto';
import { parseCesWorkbook, buildFilledWorkbook } from './cesExcel.js';
import { extractCesDataWithAI } from './cesAI.js';

// Documents the CES Tool may read. The first four are what the Secretariat
// asked for; the rest are optional supporting documents.
export const CES_DOC_FIELDS = [
  { key: 'personalDataSheet',       label: 'Personal Data Sheet',       core: true },
  { key: 'workExperienceSheet',     label: 'Work Experience Sheet',     core: true },
  { key: 'certificates',            label: 'Certificates',              core: true },
  { key: 'ipcr',                    label: 'IPCR',                      core: true },
  { key: 'diploma',                 label: 'Diploma',                   core: false },
  { key: 'transcriptOfRecords',     label: 'Transcript of Records',     core: false },
  { key: 'proofOfEligibility',      label: 'Proof of Eligibility',      core: false },
  { key: 'professionalLicense',     label: 'Professional License',      core: false },
  { key: 'certificateOfEmployment', label: 'Certificate of Employment', core: false }
];

const JOB_TTL_MS = 30 * 60 * 1000;
const jobs = new Map(); // jobId -> { status, result, message, userId, createdAt }

function gcJobs() {
  const now = Date.now();
  for (const [id, j] of jobs) if (now - j.createdAt > JOB_TTL_MS) jobs.delete(id);
}

// ── candidate-name matching (sheet: "SURNAME, FIRST MIDDLE") ──────────────────
const SUFFIXES = new Set(['JR', 'SR', 'II', 'III', 'IV']);
function nameTokens(name) {
  return String(name || '')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toUpperCase().replace(/[^A-Z\s]/g, ' ')
    .split(/\s+/).filter(t => t.length > 1 && !SUFFIXES.has(t));
}
function nameScore(a, b) {
  const A = new Set(nameTokens(a)), B = new Set(nameTokens(b));
  if (!A.size || !B.size) return 0;
  let inter = 0;
  for (const t of A) if (B.has(t)) inter++;
  return inter / (A.size + B.size - inter);
}

const isSafeUrl = (u) => typeof u === 'string' && /^https:\/\/[^"\s]{1,500}$/.test(u);
const str = (v, max = 600) => (typeof v === 'string' ? v : v == null ? '' : String(v)).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '').slice(0, max);
// Everything written into the CES is UPPERCASE (URLs are not touched).
const up = (v, max) => str(v, max).toLocaleUpperCase('en-PH');
const clampNum = (v, min, max) => (Number.isFinite(Number(v)) ? Math.min(max, Math.max(min, Math.round(Number(v) * 100) / 100)) : 0);
const isoOrEmpty = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) ? String(v) : '');

// Never trust the client's JSON: rebuild a clean model with bounded sizes.
function sanitizeModel(input) {
  const m = input && typeof input === 'object' ? input : {};
  const list = (a, n) => (Array.isArray(a) ? a.slice(0, n) : []);
  return {
    cutoffDate: isoOrEmpty(m.cutoffDate),
    candidates: list(m.candidates, 200).map((c, i) => ({
      number: str(c.number || i + 1, 20),
      numUrl: isSafeUrl(c.numUrl) ? c.numUrl : '',
      name: up(c.name, 200),
      nameUrl: isSafeUrl(c.nameUrl) ? c.nameUrl : '',
      mode: ['filled', 'jkt', 'blank'].includes(c.mode) ? c.mode : 'blank',
      jktText: up(c.jktText, 200),
      presentPosition: {
        position: up(c.presentPosition?.position, 200),
        office: up(c.presentPosition?.office, 200),
        status: up(c.presentPosition?.status, 100)
      },
      education: list(c.education, 20).map(e => ({ degree: up(e.degree, 300), yearOrUnits: up(e.yearOrUnits, 50) })),
      experience: list(c.experience, 60).map(x => ({
        position: up(x.position, 200), office: up(x.office, 200), status: up(x.status, 100),
        from: isoOrEmpty(x.from), to: isoOrEmpty(x.to), isOngoing: !!x.isOngoing
      })),
      eligibility: list(c.eligibility, 20).map(e => up(e, 300)),
      trainings: list(c.trainings, 120).map(t => ({
        title: up(t.title, 500), from: isoOrEmpty(t.from), to: isoOrEmpty(t.to),
        hours: Number.isFinite(Number(t.hours)) && t.hours !== '' && t.hours != null ? Number(t.hours) : null
      })),
      // Ratings stay as strings so the exact printed decimals reach the workbook.
      performance: list(c.performance, 10).map(p => up(p, 50).trim()),
      otherInfo: up(c.otherInfo, 300),
      // MSPP points / CER inputs, computed in the browser from the reviewed data.
      cer: c.cer && typeof c.cer === 'object' ? {
        education: clampNum(c.cer.education, 0, 12),
        performance: clampNum(c.cer.performance, 0, 30),
        experience: clampNum(c.cer.experience, 0, 1000),
        training: clampNum(c.cer.training, 0, 100000)
      } : null
    }))
  };
}

export function registerCesRoutes(router, deps) {
  const { authMiddleware, limiter, Candidate, Vacancy, SystemSettings, AiEvaluationLog,
    fetchDriveFile, redactCandidateText, AI_EVALUATION_SETTINGS_KEY } = deps;

  const requireStaff = (req, res) => {
    if (req.user.userType !== 'admin' && req.user.userType !== 'secretariat') {
      res.status(403).json({ message: 'Access denied' });
      return false;
    }
    return true;
  };
  const requireAiEnabled = async (res) => {
    const enabled = await SystemSettings.getFlag(AI_EVALUATION_SETTINGS_KEY, false);
    if (!enabled) {
      res.status(403).json({ message: 'AI-assisted evaluation is currently turned off by an administrator. Ask an admin to enable it under Admin > System Settings.' });
      return false;
    }
    return true;
  };

  // 1) Upload + parse ---------------------------------------------------------
  router.post('/ces-tool/parse', limiter, authMiddleware, async (req, res) => {
    if (!requireStaff(req, res)) return;
    try {
      const file = req.files?.file;
      if (!file) return res.status(400).json({ message: 'No file uploaded.' });
      if (!/\.xlsx$/i.test(file.name || '')) return res.status(400).json({ message: 'Please upload the position\'s .xlsx workbook.' });

      let parsed;
      try {
        parsed = await parseCesWorkbook(file.data);
      } catch (e) {
        return res.status(422).json({ message: e.message || 'Could not read this workbook.' });
      }

      const dbCandidates = parsed.meta.itemNumber
        ? await Candidate.find({ itemNumber: parsed.meta.itemNumber, isArchived: { $ne: true } })
            .select(['fullName', 'itemNumber', 'publicationRangeId', ...CES_DOC_FIELDS.map(d => d.key)].join(' ')).lean()
        : [];

      // Position / item / assignment shown while analyzing and reviewing. Item
      // numbers repeat across publication ranges, so prefer the candidates' one.
      const rangeId = dbCandidates[0]?.publicationRangeId;
      const vacancy = parsed.meta.itemNumber
        ? (rangeId && await Vacancy.findOne({ itemNumber: parsed.meta.itemNumber, publicationRangeId: rangeId }).lean())
          || await Vacancy.findOne({ itemNumber: parsed.meta.itemNumber, isArchived: { $ne: true } }).lean()
        : null;

      const docFlags = (c) => Object.fromEntries(CES_DOC_FIELDS.map(d => [d.key, !!c[d.key]]));
      // Source links so the reviewer can open the same file the tool reads.
      const docLinks = (c) => Object.fromEntries(CES_DOC_FIELDS
        .filter(d => /^https?:\/\//i.test(String(c[d.key] || '').trim()))
        .map(d => [d.key, String(c[d.key]).trim()]));
      const dbList = dbCandidates.map(c => ({ id: String(c._id), fullName: c.fullName, docs: docFlags(c), links: docLinks(c) }));

      const candidates = parsed.candidates.map(sc => {
        const scored = dbList.map(c => ({ c, score: nameScore(sc.name, c.fullName) })).sort((a, b) => b.score - a.score);
        const best = scored[0];
        const second = scored[1];
        const ok = best && best.score >= 0.7 && (!second || best.score - second.score >= 0.15);
        return { ...sc, dbMatchId: ok ? best.c.id : '' };
      });

      res.json({
        meta: parsed.meta,
        vacancy: vacancy ? { position: vacancy.position, itemNumber: vacancy.itemNumber, assignment: vacancy.assignment, salaryGrade: vacancy.salaryGrade } : null,
        candidates,
        dbCandidates: dbList,
        docFields: CES_DOC_FIELDS,
        fileName: file.name
      });
    } catch (error) {
      console.error('[POST /ces-tool/parse]', error);
      res.status(500).json({ message: 'Failed to read the workbook: ' + error.message });
    }
  });

  // 2) Document bytes -> browser (text extraction happens client-side) --------
  router.get('/ces-tool/document/:candidateId/:docKey', authMiddleware, async (req, res) => {
    if (!requireStaff(req, res)) return;
    try {
      if (!(await requireAiEnabled(res))) return;
      const field = CES_DOC_FIELDS.find(d => d.key === req.params.docKey);
      if (!field) return res.status(400).json({ message: 'Unknown document key.' });
      const candidate = await Candidate.findById(req.params.candidateId).select(field.key).lean();
      if (!candidate || !candidate[field.key]) return res.status(404).json({ message: 'Document not found for this candidate.' });

      const file = await fetchDriveFile(candidate[field.key]);
      res.set('Content-Type', file.mimeType || 'application/octet-stream');
      res.set('X-Document-Name', encodeURIComponent(file.name || field.label));
      res.send(file.buffer);
    } catch (error) {
      console.error('[GET /ces-tool/document]', error);
      res.status(502).json({ message: error.message || 'Failed to fetch document from Google Drive.' });
    }
  });

  // 3) Start extraction (browser has already extracted text) ------------------
  router.post('/ces-tool/extract', limiter, authMiddleware, async (req, res) => {
    if (!requireStaff(req, res)) return;
    try {
      if (!(await requireAiEnabled(res))) return;
      const { candidateId, documents } = req.body || {};
      if (!candidateId || !Array.isArray(documents)) return res.status(400).json({ message: 'candidateId and documents are required.' });

      const candidate = await Candidate.findById(candidateId);
      if (!candidate) return res.status(404).json({ message: 'Candidate not found.' });
      const vacancy = await Vacancy.findOne({ itemNumber: candidate.itemNumber, publicationRangeId: candidate.publicationRangeId }).lean()
        || await Vacancy.findOne({ itemNumber: candidate.itemNumber }).lean();

      const allowed = new Set(CES_DOC_FIELDS.map(d => d.key));
      const MAX_DOC_CHARS = 150_000;
      const usable = [];
      const unavailable = [];
      for (const d of documents.slice(0, CES_DOC_FIELDS.length)) {
        if (!allowed.has(d.key)) continue;
        const label = CES_DOC_FIELDS.find(f => f.key === d.key).label;
        if (d.insufficient || !d.text) { unavailable.push({ key: d.key, label }); continue; }
        // keepRecordRows: work-experience rows naming a city/province must not be
        // dropped as "addresses" — they carry the status of appointment.
        usable.push({ key: d.key, label, text: redactCandidateText(String(d.text).slice(0, MAX_DOC_CHARS), candidate, { keepRecordRows: true }) });
      }
      if (!usable.length) {
        return res.status(422).json({ message: 'None of the candidate\'s documents had readable text. Check the files in Google Drive or fill this candidate in manually.' });
      }

      gcJobs();
      const jobId = crypto.randomUUID();
      jobs.set(jobId, { status: 'processing', userId: String(req.user.id), createdAt: Date.now() });
      res.status(202).json({ jobId });

      // Background — result is fetched via the GET below.
      (async () => {
        try {
          const result = await extractCesDataWithAI({
            caseRef: `${candidate.itemNumber}-${candidate._id.toString().slice(-6)}`,
            vacancyInfo: { position: vacancy?.position, salaryGrade: vacancy?.salaryGrade },
            documentTexts: usable,
            unavailableDocs: unavailable
          });
          const { promptSent, ...clientResult } = result;
          jobs.set(jobId, { status: 'done', result: { ...clientResult, unavailableDocs: unavailable }, userId: String(req.user.id), createdAt: Date.now() });
          try {
            await AiEvaluationLog.create({
              candidateId: candidate._id, itemNumber: candidate.itemNumber, triggeredBy: req.user.id,
              triggeredByName: req.user.name || req.user.username || '', modelUsed: result.modelUsed || '',
              suggestedStatus: 'ces_tool_extract',
              documentsSent: usable.map(d => ({ key: d.key, label: d.label, redacted: true })),
              documentsSkipped: unavailable.map(d => ({ key: d.key, label: d.label, reason: 'No readable text' })),
              promptText: (promptSent || '').slice(0, 20000)
            });
          } catch (logErr) { console.warn('[CES tool] audit log failed:', logErr.message); }
        } catch (err) {
          console.error('[CES tool] extraction failed:', err.message);
          jobs.set(jobId, { status: 'error', message: err.message, userId: String(req.user.id), createdAt: Date.now() });
        }
      })();
    } catch (error) {
      console.error('[POST /ces-tool/extract]', error);
      res.status(500).json({ message: 'Failed to start extraction: ' + error.message });
    }
  });

  router.get('/ces-tool/extract/:jobId', authMiddleware, (req, res) => {
    if (!requireStaff(req, res)) return;
    const job = jobs.get(req.params.jobId);
    if (!job || job.userId !== String(req.user.id)) return res.status(404).json({ message: 'Extraction job not found or expired. Please run it again.' });
    if (job.status === 'done') return res.json({ status: 'done', result: job.result });
    if (job.status === 'error') return res.json({ status: 'error', message: job.message });
    res.json({ status: 'processing' });
  });

  // 4) Generate the filled workbook ------------------------------------------
  router.post('/ces-tool/generate', limiter, authMiddleware, async (req, res) => {
    if (!requireStaff(req, res)) return;
    try {
      const file = req.files?.file;
      if (!file) return res.status(400).json({ message: 'No workbook uploaded.' });
      let model;
      try { model = sanitizeModel(JSON.parse(req.body?.model || '{}')); } catch { return res.status(400).json({ message: 'Invalid review data.' }); }

      const { buffer: out, cer } = await buildFilledWorkbook(file.data, model);
      const base = String(file.name || 'CES').replace(/\.xlsx$/i, '').replace(/[^\w.\- ()]/g, '_');
      res.set('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.set('Content-Disposition', `attachment; filename="${base} - CES filled.xlsx"`);
      // Tells the browser about CER rows that could not be filled (name not found / no CER sheet).
      const notes = [];
      if (!cer.found) notes.push('This workbook has no CER sheet, so nothing was written to it.');
      else if (cer.unmatched.length) notes.push(`CER rows NOT filled (name not found on the CER sheet): ${cer.unmatched.join('; ')}`);
      if (notes.length) res.set('X-Ces-Notes', encodeURIComponent(notes.join('\n')));
      res.set('Access-Control-Expose-Headers', 'Content-Disposition, X-Ces-Notes');
      res.send(out);
    } catch (error) {
      console.error('[POST /ces-tool/generate]', error);
      res.status(500).json({ message: 'Failed to build the Excel file: ' + error.message });
    }
  });
}