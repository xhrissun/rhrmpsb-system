// src/components/CesToolPanel.jsx
//
// Secretariat "CES Tool": fills in the CES (Candidate Evaluation Sheet) tab of
// a position's Excel workbook.
//
//   1. Upload  – the workbook is read on the server (in memory only, never stored).
//   2. Analyze – for each chosen candidate the browser downloads the PDS / WES /
//                Certificates / IPCR from Drive, extracts the text locally, and the
//                server sends the redacted text to the AI to extract CES data.
//   3. Review  – EVERYTHING extracted is shown; the Secretariat ticks what to
//                include, edits values, adds/removes rows.
//   4. Download – the filled workbook, for manual checking and finalization.
//
// Nothing is saved on the server. So that a failure does not lose the work, a
// TEMPORARY recovery draft is kept in this browser (see utils/cesDraft.js):
// per user, expires after 24 hours, removed by "Discard" or manual logout.
// Temporary failures are retried automatically (utils/cesRetry.js) and an
// interrupted analysis continues where it stopped when the tool is reopened.
//
// The Secretariat's encoding rules (status, eligibility, IPCR) live in
// utils/cesRules.js.

import React, { useState, useRef, useMemo, useCallback, useEffect } from 'react';
import { Upload, FileSpreadsheet, Sparkles, ClipboardCheck, Download, X, Loader2, AlertTriangle, Plus, Trash2, ChevronDown, ChevronRight, CheckCircle2, RefreshCw, ExternalLink, History } from 'lucide-react';
import { cesToolAPI } from '../utils/api';
import { extractTextClientSide } from '../utils/clientTextExtraction';
import { STATUS_OPTIONS, upper, classifyStatus, isGovernmentOffice, standardizeEligibility, ratingString, exactAverage, isIpcrEligible, resolveIpcrRatings, checkCertificate, needsCertificateWarning,
  MSPP_MAX, EDU_OPTIONS, EDU_REQUIRED_LEVELS, parseQsMinimums, scoreEducation, performancePoints, trainingPoints, experiencePoints } from '../utils/cesRules';
import { saveDraft, loadDraft, clearDraft, currentUserKey } from '../utils/cesDraft';
import { withRetry, errorMessage } from '../utils/cesRetry';

// ─── pure helpers ─────────────────────────────────────────────────────────────

// Random (not a counter) so rows added after restoring a draft cannot collide.
const nid = () => `r${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;

// CES documents are read in full: the PDS work-experience page (appointment
// status) and the IPCR final rating are far beyond the 6,000-character default.
const EXTRACT_OPTIONS = { maxChars: 100000, pageByPage: true, maxOcrPages: 40, formattedValues: true };
const todayISO = () => new Date().toISOString().slice(0, 10);

const yearsBetween = (fromISO, toISO) => {
  if (!fromISO || !toISO) return null;
  const f = Date.parse(fromISO + 'T00:00:00Z'), t = Date.parse(toISO + 'T00:00:00Z');
  if (Number.isNaN(f) || Number.isNaN(t)) return null;
  // Same formula the sheet uses: ROUND((To-From+1)/(365/12)/12, 2)
  return Math.round(((t - f) / 86400000 + 1) / (365 / 12) / 12 * 100) / 100;
};

const sortDesc = (arr, key) => [...arr].sort((a, b) => (b[key] || '').localeCompare(a[key] || ''));

const emptyReview = (mode = 'blank') => ({
  mode, // 'filled' | 'jkt' | 'blank'
  presentPosition: { position: '', office: '', status: '' },
  education: [], experience: [], eligibility: [], trainings: [], performance: [],
  perfMode: 'average', otherInfo: '', warnings: [], unavailableDocs: [], fromAI: false
});

// Existing (manually filled) candidate in the uploaded sheet -> editable review model.
function reviewFromSheet(sc) {
  if (sc.status === 'jkt_absent') return emptyReview('jkt');
  if (sc.status === 'blank') return emptyReview('blank');
  return {
    ...emptyReview('filled'),
    fromSheet: true,
    presentPosition: sc.presentPosition,
    education: sc.education.map(e => ({ id: nid(), include: true, ...e, issue: '', evidence: 'Existing entry in sheet' })),
    experience: sc.experience.map(x => ({ id: nid(), include: true, ...x, issue: '', evidence: 'Existing entry in sheet' })),
    eligibility: sc.eligibility.map(name => ({ id: nid(), include: true, name, issue: '', evidence: 'Existing entry in sheet' })),
    trainings: sc.trainings.map(t => ({ id: nid(), include: true, ...t, kind: 'training', role: 'participant', issue: '', evidence: 'Existing entry in sheet' })),
    // toFixed(10) only strips binary floating-point noise from the stored number.
    performance: sc.performance.map(p => ({ id: nid(), include: true, period: '', rating: typeof p === 'number' ? String(Number(p.toFixed(10))) : String(p), issue: '', evidence: 'Existing entry in sheet' })),
    perfMode: 'each',
    otherInfo: sc.otherInfo === 'N/A' ? '' : sc.otherInfo
  };
}

const joinNotes = (...n) => n.filter(Boolean).join(' · ');

// AI extraction result -> editable review model with the CES rules applied.
function reviewFromAI(r, docs = []) {
  const doc = (key) => docs.find(d => d.key === key && !d.insufficient);
  const ipcrDoc = doc('ipcr');
  const certDoc = doc('certificates');
  const certs = { available: !!certDoc, incomplete: !!(certDoc?.truncated || certDoc?.skippedPages), text: certDoc?.text || '' };
  const aiPresent = r.presentPosition || {};
  const same = (a, b) => upper(a).trim() === upper(b).trim();
  const raw = r.workExperience || [];
  const ongoing = raw.filter(x => x.isOngoing);
  const currentRaw = ongoing.find(x => same(x.position, aiPresent.position)) || sortDesc(ongoing, 'from')[0];

  let current = null;
  const experience = raw.map(x => {
    // The AI may report the current status only under "present position".
    const statusText = x.status || (x === currentRaw && same(x.position, aiPresent.position) ? aiPresent.status : '');
    const c = classifyStatus({ raw: statusText, position: x.position, office: x.office, isGovernment: x.isGovernment, govService: x.govService === 'not_stated' ? '' : x.govService });
    const row = {
      id: nid(), include: true, position: x.position, office: x.office, status: c.status, statusAsWritten: statusText || '',
      from: x.from, to: x.to, isOngoing: !!x.isOngoing, isGovernment: isGovernmentOffice(x.office) || x.isGovernment,
      issue: joinNotes(x.issue, c.note), evidence: x.evidence
    };
    if (x === currentRaw) current = row;
    return row;
  });

  const presentPosition = current
    ? { position: current.position, office: current.office, status: current.status }
    : { position: aiPresent.position || '', office: aiPresent.office || '', status: classifyStatus({ raw: aiPresent.status, position: aiPresent.position, office: aiPresent.office }).status };

  const eligibility = [];
  for (const e of r.eligibility || []) {
    const { name, recognized } = standardizeEligibility(e.name);
    if (!name || name === 'NONE' || eligibility.some(x => x.name === name)) continue; // e.g. license + PDS
    eligibility.push({ id: nid(), include: true, name, issue: joinNotes(e.issue, recognized ? '' : 'Not in the standard list — check wording'), evidence: e.evidence });
  }

  // Only the value beside "Final Average Rating" is ever pre-ticked.
  const performance = resolveIpcrRatings(r.performance || [], ipcrDoc?.text || '', { ocr: /ocr/.test(ipcrDoc?.method || '') })
    .map(p => ({ id: nid(), ...p }));

  return {
    ...emptyReview('filled'),
    fromAI: true,
    presentPosition,
    education: (r.education || []).map(e => ({ id: nid(), include: true, degree: e.degree, yearOrUnits: e.yearOrUnits, issue: e.issue, evidence: e.evidence })),
    experience,
    eligibility,
    trainings: (r.trainings || []).map(t => ({
      id: nid(),
      // Trainings the candidate DELIVERED (speaker/resource person) are not training received → off by default.
      include: t.role !== 'speaker_or_facilitator',
      title: t.title, from: t.from, to: t.to, hours: t.hours || '', hoursEstimated: t.hoursEstimated,
      kind: t.kind, role: t.role, issue: t.issue, evidence: t.evidence,
      ...checkCertificate(t, certs)
    })),
    performance,
    perfMode: 'average',
    warnings: r.warnings || [],
    unavailableDocs: r.unavailableDocs || []
  };
}

// IPCR counts only for candidates currently PERMANENT or CASUAL (existing sheet entries are kept as encoded).
const ipcrApplies = (rv) => !!rv.fromSheet || isIpcrEligible(rv.experience);

function performanceFinal(rv) {
  if (!ipcrApplies(rv)) return [];
  const picked = rv.performance.filter(p => p.include && String(p.rating).trim()).map(p => String(p.rating).trim());
  if (!picked.length) return [];
  if (rv.perfMode === 'each') return picked;
  const avg = exactAverage(picked);
  return avg ? [avg] : [];
}

// Included PDS trainings that still lack a confirmed certificate.
const certificateProblems = (rv) => (rv.mode === 'filled' ? rv.trainings.filter(t => t.include && needsCertificateWarning(t)) : []);
// IPCR counts for this candidate and ratings or an IPCR file exist, but nothing is applied.
const ipcrUnapplied = (rv) => rv.mode === 'filled' && !!rv.fromAI && ipcrApplies(rv) && !performanceFinal(rv).length
  && (rv.performance.length > 0 || !!rv.docsRead?.ipcr);

// Things the Secretariat should fix before finalizing.
const missingStatus = (rv) => rv.mode === 'filled' && !rv.fromSheet && rv.experience.some(x => x.include && !x.status);

function totalsFor(rv, cutoff) {
  let yrs = 0;
  for (const x of rv.experience.filter(x => x.include)) {
    const y = yearsBetween(x.from, x.isOngoing ? cutoff : x.to);
    if (y) yrs += y;
  }
  const hrs = rv.trainings.filter(t => t.include).reduce((a, t) => a + (Number(t.hours) || 0), 0);
  return { yrs: Math.round(yrs * 100) / 100, hrs };
}

// MSPP Section F points computed from the CES data (education, performance, training, experience).
function scoresFor(rv, cutoff, basis) {
  const tot = totalsFor(rv, cutoff);
  const edu = scoreEducation(rv.education.filter(e => e.include && e.degree.trim()), basis.eduLevel, rv.eduPick || '');
  const perfList = performanceFinal(rv);
  const rating = perfList.length === 1 ? perfList[0] : exactAverage(perfList);
  const perf = { rating, pts: rating ? performancePoints(rating) : 0, averaged: perfList.length > 1 };
  const training = trainingPoints(tot.hrs, basis.hours ?? 0);
  const experience = experiencePoints(tot.yrs, basis.years ?? 0);
  const sum = Math.round((edu.pts + perf.pts + training.pts + experience.pts) * 100) / 100;
  return { edu, perf, training, experience, sum, tot };
}
const fmt = (n) => (Number.isInteger(n) ? String(n) : n.toFixed(2));

function toPayload(sc, rv, cer = null) {
  const base = { number: sc.number, numUrl: sc.numUrl, name: sc.name, nameUrl: sc.nameUrl };
  if (rv.mode === 'jkt') return { ...base, mode: 'jkt' };
  if (rv.mode === 'blank') return { ...base, mode: 'blank' };
  const elig = rv.eligibility.filter(e => e.include && e.name.trim()).map(e => e.name.trim());
  const exp = sortDesc(rv.experience.filter(x => x.include && x.position.trim()), 'from');
  return {
    ...base,
    mode: 'filled',
    presentPosition: rv.presentPosition,
    education: rv.education.filter(e => e.include && e.degree.trim()).map(e => ({ degree: e.degree, yearOrUnits: e.yearOrUnits })),
    // ongoing positions first, then by start date (most recent first) — like the sample
    experience: [...exp.filter(x => x.isOngoing), ...exp.filter(x => !x.isOngoing)]
      .map(x => ({ position: x.position, office: x.office, status: x.status, from: x.from, to: x.to, isOngoing: x.isOngoing })),
    eligibility: elig.length ? elig : ['NONE'],
    trainings: sortDesc(rv.trainings.filter(t => t.include && t.title.trim()), 'from')
      .map(t => ({ title: t.title, from: t.from, to: t.to || t.from, hours: t.hours })),
    performance: performanceFinal(rv),
    otherInfo: rv.otherInfo.trim() || 'N/A',
    cer
  };
}

// ─── small UI atoms ───────────────────────────────────────────────────────────

// CSS shows typed text in UPPERCASE; the server uppercases what is written to Excel.
const inputCls = 'uppercase placeholder:normal-case w-full border border-gray-300 rounded px-2 py-1 text-xs focus:outline-none focus:ring-1 focus:ring-teal-500 bg-white';
const Badge = ({ children, tone = 'gray' }) => {
  const tones = { gray: 'bg-gray-100 text-gray-700', amber: 'bg-amber-100 text-amber-800', red: 'bg-red-100 text-red-700', green: 'bg-green-100 text-green-700', blue: 'bg-blue-100 text-blue-700' };
  return <span className={`inline-block px-1.5 py-0.5 rounded text-[10px] font-semibold ${tones[tone]}`}>{children}</span>;
};
const SectionTitle = ({ children, onAdd, addLabel }) => (
  <div className="flex items-center justify-between mt-4 mb-1.5">
    <h4 className="text-xs font-bold uppercase tracking-wide text-gray-600">{children}</h4>
    {onAdd && (
      <button type="button" onClick={onAdd} className="inline-flex items-center gap-1 text-[11px] font-semibold text-teal-700 hover:text-teal-900">
        <Plus className="w-3 h-3" />{addLabel || 'Add row'}
      </button>
    )}
  </div>
);
const RowShell = ({ include, onToggle, onDelete, issue, evidence, tone, children }) => (
  <div className={`rounded-lg border p-2 mb-1.5 ${!include ? 'opacity-50 bg-gray-50 border-gray-200' : tone === 'amber' ? 'border-amber-300 bg-amber-50/50' : 'border-gray-200 bg-white'}`}>
    <div className="flex gap-2 items-start">
      <input type="checkbox" checked={include} onChange={onToggle} className="mt-1.5 h-4 w-4 accent-teal-600 shrink-0" aria-label="Include in sheet" />
      <div className="flex-1 min-w-0">{children}</div>
      <button type="button" onClick={onDelete} className="p-1 text-gray-400 hover:text-red-600 shrink-0" aria-label="Delete row"><Trash2 className="w-3.5 h-3.5" /></button>
    </div>
    {(issue || evidence) && (
      <div className="ml-6 mt-1 flex flex-wrap items-center gap-1.5 text-[11px]">
        {issue && <span className="inline-flex items-center gap-1 text-amber-800"><AlertTriangle className="w-3 h-3" />{issue}</span>}
        {evidence && <span className="text-gray-400">· {evidence}</span>}
      </div>
    )}
  </div>
);

const SHORT_LABELS = {
  personalDataSheet: 'PDS', workExperienceSheet: 'WES', certificates: 'Certificates', ipcr: 'IPCR', diploma: 'Diploma',
  transcriptOfRecords: 'TOR', proofOfEligibility: 'Proof of Eligibility', professionalLicense: 'License', certificateOfEmployment: 'COE'
};
const READ_TAGS = { text: 'read', ocr: 'OCR — check closely', unreadable: 'unreadable' };

// Buttons that open the actual source files (the same Drive links the tool reads).
function DocButtons({ db, keys, docsRead, folderUrl, title }) {
  const links = db?.links || {};
  const shown = (keys || Object.keys(SHORT_LABELS)).filter(k => links[k]);
  const safeFolder = /^https:\/\//i.test(folderUrl || '') ? folderUrl : '';
  if (!shown.length && !safeFolder) return null;
  const cls = 'inline-flex items-center gap-1 rounded border border-teal-300 bg-white px-2 py-0.5 text-[11px] font-semibold text-teal-800 hover:bg-teal-50';
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {title && <span className="text-[11px] font-bold text-gray-600">{title}</span>}
      {shown.map(k => {
        const read = docsRead?.[k];
        return (
          <a key={k} href={links[k]} target="_blank" rel="noopener noreferrer" className={cls}>
            <ExternalLink className="w-3 h-3" />{SHORT_LABELS[k]}
            {docsRead && <span className={`font-normal ${read === 'unreadable' || !read ? 'text-red-600' : read === 'ocr' ? 'text-amber-700' : 'text-gray-500'}`}>· {READ_TAGS[read] || 'not read by AI'}</span>}
          </a>
        );
      })}
      {safeFolder && <a href={safeFolder} target="_blank" rel="noopener noreferrer" className={cls}><ExternalLink className="w-3 h-3" />Candidate folder</a>}
    </div>
  );
}

function StatusSelect({ value, onChange }) {
  const v = upper(value).trim();
  return (
    <select className={`${inputCls} ${v ? '' : '!border-amber-400 !bg-amber-50'}`} value={v} onChange={e => onChange(e.target.value)} aria-label="Status">
      <option value="">— STATUS? —</option>
      {STATUS_OPTIONS.map(o => <option key={o} value={o}>{o}</option>)}
      {v && !STATUS_OPTIONS.includes(v) && <option value={v}>{v}</option>}
    </select>
  );
}

// ─── main component ───────────────────────────────────────────────────────────

export default function CesToolPanel({ onClose }) {
  const [step, setStep] = useState('upload'); // upload | analyze | review
  const [file, setFile] = useState(null);
  const [parsed, setParsed] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const [cutoff, setCutoff] = useState(todayISO());
  const [docKeys, setDocKeys] = useState(new Set(['personalDataSheet', 'workExperienceSheet', 'certificates', 'ipcr']));
  // per sheet-candidate settings: { handling: 'analyze'|'keep'|'jkt'|'blank', dbId }
  const [cfg, setCfg] = useState({});
  const [progress, setProgress] = useState({}); // idx -> { state, msg }
  const [reviews, setReviews] = useState({});   // idx -> review model
  const [openIdx, setOpenIdx] = useState(null);
  const [hydrated, setHydrated] = useState(false);
  const [restoredAt, setRestoredAt] = useState(null);
  const [draftWarning, setDraftWarning] = useState(false);
  const [pendingResume, setPendingResume] = useState([]);
  const [qsOver, setQsOver] = useState({});     // reviewer's corrections to the minimums read from the workbook's QS cells
  const [showScores, setShowScores] = useState(true);
  const [checked, setChecked] = useState({});   // idx -> true once the reviewer has checked that candidate
  const [hideChecked, setHideChecked] = useState(false);
  const [tick, setTick] = useState(0); // bumps when the refs below change, to re-save the draft
  const docCacheRef = useRef({}); // idx -> { dbId, docs: { key: extraction } }; dropped once the AI finishes
  const jobsRef = useRef({});     // idx -> server job id, so a reload re-attaches instead of paying again
  const queueRef = useRef([]);    // [{ idx }]
  const runTokenRef = useRef(0);  // changing it cancels the current run
  const runningRef = useRef(0);   // token of the active worker loop (0 = idle)
  const latestRef = useRef({});
  const snapshotRef = useRef(null);
  const userKey = useRef(currentUserKey()).current;
  const fileInputRef = useRef(null);
  const bodyRef = useRef(null);
  const cardRefs = useRef({});

  // ── step 1: upload ──
  const handleFile = async (f) => {
    if (!f) return;
    setError('');
    setBusy(true);
    try {
      const data = await withRetry(() => cesToolAPI.parse(f));
      docCacheRef.current = {};
      jobsRef.current = {};
      setReviews({});
      setProgress({});
      setChecked({});
      setQsOver({});
      setOpenIdx(null);
      setRestoredAt(null);
      setFile(f);
      setParsed(data);
      const c = {};
      data.candidates.forEach((sc, i) => {
        const db = data.dbCandidates.find(d => d.id === sc.dbMatchId);
        const hasCore = db && data.docFields.some(df => df.core && db.docs[df.key]);
        c[i] = {
          dbId: sc.dbMatchId || '',
          handling: sc.status === 'jkt_absent' ? 'jkt' : sc.status === 'filled' ? 'keep' : (hasCore ? 'analyze' : 'blank')
        };
      });
      setCfg(c);
    } catch (e) {
      setError(e.response?.data?.message || e.message || 'Could not read this workbook.');
    } finally {
      setBusy(false);
    }
  };

  const toAnalyze = useMemo(
    () => (parsed ? parsed.candidates.map((_, i) => i).filter(i => cfg[i]?.handling === 'analyze' && cfg[i]?.dbId) : []),
    [parsed, cfg]
  );

  // Minimums from the QS cells of the workbook (CES!M4..M7); the reviewer can correct them.
  const basis = useMemo(() => {
    if (!parsed) return null;
    const d = parseQsMinimums(parsed.meta.qs);
    const pick = (k) => (qsOver[k] !== undefined && qsOver[k] !== '' ? Number(qsOver[k]) : d[k]);
    return { years: pick('years'), hours: pick('hours'), eduLevel: pick('eduLevel'), defaults: d };
  }, [parsed, qsOver]);

  // ── step 2: analyze ──
  latestRef.current = { parsed, cfg, docKeys };

  const analyzeOne = useCallback(async (idx, token) => {
    const { parsed: p0, cfg: c0, docKeys: keys } = latestRef.current;
    const dbId = c0[idx]?.dbId;
    const db = p0.dbCandidates.find(d => d.id === dbId);
    const stopped = () => token !== runTokenRef.current;
    const set = (state, msg, extra) => { if (!stopped()) setProgress(p => ({ ...p, [idx]: { state, msg, ...extra } })); };
    const waiting = (what) => (n, secs) => set('working', `${what} failed — retrying in ${secs}s (retry ${n})…`);
    const touch = () => setTick(t => t + 1);
    try {
      if (!db) throw new Error('No matched system candidate.');
      let cache = docCacheRef.current[idx];
      if (!cache || cache.dbId !== dbId) cache = docCacheRef.current[idx] = { dbId, docs: {} };

      const docs = [];
      const wanted = p0.docFields.filter(df => keys.has(df.key) && db.docs[df.key]);
      for (let i = 0; i < wanted.length; i++) {
        if (stopped()) return;
        const df = wanted[i];
        if (cache.docs[df.key]) { docs.push(cache.docs[df.key]); continue; } // already read before the failure
        const label = `Reading ${df.label} (${i + 1}/${wanted.length})`;
        set('working', `${label}…`);
        try {
          // eslint-disable-next-line no-await-in-loop
          const entry = await withRetry(async () => {
            const { arrayBuffer, mimeType, name } = await cesToolAPI.fetchDocument(dbId, df.key);
            const ex = await extractTextClientSide(arrayBuffer, mimeType, name || df.label, {
              ...EXTRACT_OPTIONS,
              ...(df.key === 'ipcr' ? { rasterScale: 3 } : {}), // sharper scan for the rating digits
              onPage: (n, total) => set('working', `${label} — page ${n} of ${total}…`)
            });
            if (ex.method === 'extraction-error') throw Object.assign(new Error(ex.error), { transient: true });
            return {
              key: df.key, text: ex.text, insufficient: ex.insufficient, method: ex.method,
              truncated: ex.truncated, skippedPages: ex.skippedPages || 0
            };
          }, { onWait: waiting(`Reading ${df.label}`), shouldStop: stopped });
          if (stopped()) return;
          cache.docs[df.key] = entry;
          docs.push(entry);
          touch();
        } catch (e) {
          if (stopped()) return;
          // A document that cannot be read (after the automatic retries above) is
          // SKIPPED, not fatal: the rest of the candidate's documents are still
          // analyzed. It is never silent — it is listed under "Could not read" and
          // tagged "unreadable" in the review, so the reviewer checks it by hand.
          docs.push({ key: df.key, text: '', insufficient: true, method: 'drive-fetch-error', error: errorMessage(e) });
        }
      }
      // Skipping one document is fine; having NOTHING to analyze is a real failure,
      // and the real reason (not a generic "no readable text") is what to show.
      if (docs.length && docs.every(d => d.insufficient) && docs.some(d => d.method === 'drive-fetch-error')) {
        throw new Error(`No document could be read — ${docs.filter(d => d.method === 'drive-fetch-error').map(d => `${SHORT_LABELS[d.key]}: ${d.error}`).join('; ')}`);
      }

      let aiTries = 0;
      let expired = 0;
      let started = Date.now();
      while (!stopped()) {
        if (!jobsRef.current[idx]) {
          set('working', 'AI is extracting CES data…');
          // eslint-disable-next-line no-await-in-loop
          const { jobId } = await withRetry(() => cesToolAPI.startExtract(dbId, docs.map(({ key, text, insufficient, method, error: err }) => ({ key, text, insufficient, method, error: err }))),
            { onWait: waiting('Sending to AI'), shouldStop: stopped });
          jobsRef.current[idx] = jobId;
          started = Date.now();
          touch();
        }
        if (Date.now() - started > 5 * 60 * 1000) throw new Error('Timed out waiting for the AI. Press Retry to check again.');
        // eslint-disable-next-line no-await-in-loop
        await new Promise(r => setTimeout(r, 3000));
        if (stopped()) return;
        let status;
        try {
          // eslint-disable-next-line no-await-in-loop
          status = await withRetry(() => cesToolAPI.extractStatus(jobsRef.current[idx]), { onWait: waiting('Checking progress'), shouldStop: stopped });
        } catch (e) {
          if (e.response?.status !== 404 || ++expired > 2) throw e;
          delete jobsRef.current[idx]; // server restarted or job expired -> send again
          continue;
        }
        if (stopped()) return;
        if (status.status === 'error') {
          delete jobsRef.current[idx];
          touch();
          const msg = status.message || 'AI extraction failed.';
          if (!/overloaded|try again|\b(429|500|502|503|504)\b|fetch failed|timeout/i.test(msg) || ++aiTries > 2) throw new Error(msg);
          set('working', `AI is busy — retrying in ${30 * aiTries}s…`);
          // eslint-disable-next-line no-await-in-loop
          await new Promise(r => setTimeout(r, 30000 * aiTries));
          continue;
        }
        if (status.status === 'done') {
          const review = reviewFromAI(status.result, docs);
          review.docsRead = Object.fromEntries(docs.map(d => [d.key, d.insufficient ? 'unreadable' : /ocr/.test(d.method) ? 'ocr' : 'text']));
          review.warnings = [
            ...docs.filter(d => d.method === 'drive-fetch-error').map(d => `${SHORT_LABELS[d.key]} was skipped — it could not be read (${d.error}). Check it by hand.`),
            ...docs.filter(d => d.truncated || d.skippedPages).map(d => `${SHORT_LABELS[d.key]} was too long to read completely — check the original.`),
            ...review.warnings
          ];
          setReviews(r => ({ ...r, [idx]: review }));
          delete jobsRef.current[idx];
          delete docCacheRef.current[idx]; // document text is no longer needed
          set('done', '');
          return;
        }
      }
    } catch (e) {
      set('error', errorMessage(e));
    }
  }, []);

  // One worker loop processes the queue, one candidate at a time.
  const pump = useCallback(async () => {
    const token = runTokenRef.current + 1;
    if (runningRef.current && runningRef.current === runTokenRef.current) return;
    runTokenRef.current = token;
    runningRef.current = token;
    while (token === runTokenRef.current && queueRef.current.length) {
      const job = queueRef.current[0];
      // eslint-disable-next-line no-await-in-loop
      await analyzeOne(job.idx, token);
      if (token === runTokenRef.current) queueRef.current.shift();
    }
    if (runningRef.current === token) runningRef.current = 0;
  }, [analyzeOne]);

  const enqueue = useCallback((indices, opts = {}) => {
    const waiting = indices.filter(i => !queueRef.current.some(j => j.idx === i));
    if (!waiting.length) return;
    queueRef.current.push(...waiting.map(idx => ({ idx, ...opts })));
    setProgress(p => ({ ...p, ...Object.fromEntries(waiting.map(i => [i, { state: 'queued', msg: '' }])) }));
    pump();
  }, [pump]);

  const cancelRun = () => { runTokenRef.current += 1; runningRef.current = 0; queueRef.current = []; };

  const stopAndReview = () => {
    cancelRun();
    setProgress(p => Object.fromEntries(Object.entries(p).map(([i, v]) =>
      [i, ['queued', 'working'].includes(v.state) ? { state: 'stopped', msg: 'Stopped' } : v])));
    setStep('review');
  };

  const seedReviews = () => {
    // Seed non-analyzed candidates (keep/jkt/blank) so the review + export covers everyone.
    const seeded = {};
    parsed.candidates.forEach((sc, i) => {
      const h = cfg[i].handling;
      seeded[i] = h === 'jkt' ? emptyReview('jkt') : h === 'blank' ? emptyReview('blank') : reviewFromSheet(sc);
    });
    setReviews(seeded);
  };

  const runAnalysis = () => {
    cancelRun();
    docCacheRef.current = {};
    jobsRef.current = {};
    seedReviews();
    setProgress({});
    setChecked({});
    setStep('analyze');
    enqueue(toAnalyze);
  };

  const analysisFinished = step === 'analyze' && toAnalyze.every(i => ['done', 'error'].includes(progress[i]?.state));
  const unfinished = toAnalyze.filter(i => progress[i] && progress[i].state !== 'done');
  const failed = toAnalyze.filter(i => progress[i]?.state === 'error');
  const stoppedList = toAnalyze.filter(i => progress[i]?.state === 'stopped');

  // ── recovery draft ──
  useEffect(() => {
    let alive = true;
    loadDraft(userKey).then(d => {
      if (!alive) return;
      if (d?.parsed && d.file) {
        docCacheRef.current = d.docCache || {};
        jobsRef.current = d.jobs || {};
        // generate() needs a named .xlsx file
        setFile(new File([d.file], d.fileName || 'CES.xlsx', { type: d.file.type }));
        setParsed(d.parsed); setCfg(d.cfg || {}); setCutoff(d.cutoff || todayISO());
        setDocKeys(new Set(d.docKeys || [])); setReviews(d.reviews || {}); setOpenIdx(d.openIdx ?? null);
        setProgress(d.progress || {}); setChecked(d.checked || {}); setQsOver(d.qsOver || {}); setStep(d.step || 'upload');
        setRestoredAt(d.savedAt);
        // Continue interrupted work. In the analysis step failed ones are tried again too.
        const resume = Object.entries(d.progress || {})
          .filter(([, v]) => ['queued', 'working'].includes(v.state) || (d.step === 'analyze' && v.state === 'error'))
          .map(([i]) => Number(i));
        setPendingResume(resume);
      }
      setHydrated(true);
    });
    return () => { alive = false; };
  }, [userKey]);

  useEffect(() => {
    if (!hydrated || !pendingResume.length || !parsed) return;
    setPendingResume([]);
    enqueue(pendingResume);
  }, [hydrated, pendingResume, parsed, enqueue]);

  snapshotRef.current = hydrated && parsed && file
    ? () => ({
        file, fileName: file.name, parsed, cfg, cutoff, docKeys: [...docKeys], step, reviews, progress, openIdx, checked, qsOver,
        docCache: docCacheRef.current, jobs: jobsRef.current
      })
    : null;
  const flushDraft = useCallback(async () => {
    if (!snapshotRef.current) return;
    const ok = await saveDraft(userKey, snapshotRef.current());
    setDraftWarning(!ok);
  }, [userKey]);

  // Throttled, not debounced: rapid progress updates must not keep postponing the
  // save, or a crash during analysis would find no draft.
  const saveTimerRef = useRef(null);
  useEffect(() => {
    if (saveTimerRef.current) return;
    saveTimerRef.current = setTimeout(() => { saveTimerRef.current = null; flushDraft(); }, 300);
  }, [hydrated, file, parsed, cfg, cutoff, docKeys, step, reviews, progress, openIdx, checked, qsOver, tick, flushDraft]);
  useEffect(() => () => { clearTimeout(saveTimerRef.current); saveTimerRef.current = null; }, []);

  useEffect(() => {
    window.addEventListener('pagehide', flushDraft);
    return () => window.removeEventListener('pagehide', flushDraft);
  }, [flushDraft]);

  // Stop background work if the panel goes away.
  useEffect(() => () => { runTokenRef.current += 1; queueRef.current = []; }, []);

  const reset = () => {
    cancelRun();
    snapshotRef.current = null;
    clearDraft(userKey);
    docCacheRef.current = {};
    jobsRef.current = {};
    setParsed(null); setFile(null); setCfg({}); setReviews({}); setProgress({}); setChecked({}); setQsOver({}); setHideChecked(false);
    setOpenIdx(null); setStep('upload'); setError(''); setRestoredAt(null); setCutoff(todayISO());
  };
  const discard = () => { if (window.confirm('Discard this CES draft, including all your review edits?')) reset(); };

  // Bring an opened candidate's name to the top of the list. Runs after render,
  // so the previously open card has already collapsed and positions are final.
  useEffect(() => {
    if (!hydrated || step !== 'review' || openIdx == null) return undefined;
    const frame = requestAnimationFrame(() => {
      const body = bodyRef.current;
      const card = cardRefs.current[openIdx];
      if (!body || !card) return;
      const top = body.scrollTop + card.getBoundingClientRect().top - body.getBoundingClientRect().top - 8;
      body.scrollTo({ top, behavior: 'smooth' });
    });
    return () => cancelAnimationFrame(frame);
  }, [openIdx, step, hydrated]);

  // Review finished candidates while the queue keeps running in the background.
  const reviewNow = (i) => { setOpenIdx(i); setStep('review'); };
  const doneList = toAnalyze.filter(i => progress[i]?.state === 'done');
  const activeList = toAnalyze.filter(i => ['queued', 'working'].includes(progress[i]?.state));
  const currentIdx = toAnalyze.find(i => progress[i]?.state === 'working');

  const retry = (i) => enqueue([i]);
  const rerun = (i) => {
    delete docCacheRef.current[i]; // read the files again, they may have been replaced
    delete jobsRef.current[i];
    setChecked(c => ({ ...c, [i]: false })); // new AI result replaces what was checked
    enqueue([i]);
  };
  const toggleChecked = (i) => setChecked(c => ({ ...c, [i]: !c[i] }));
  const checkedCount = Object.values(checked).filter(Boolean).length;

  // ── review edits ──
  const upd = (idx, fn) => setReviews(r => ({ ...r, [idx]: fn(r[idx]) }));
  const updRow = (idx, section, id, patch) => upd(idx, rv => ({ ...rv, [section]: rv[section].map(x => (x.id === id ? { ...x, ...patch } : x)) }));
  const samePosition = (a, b) => upper(a.position).trim() === upper(b.position).trim() && upper(a.office).trim() === upper(b.office).trim();
  // Keep "present position" and the matching ongoing work-experience row in step.
  const setRowStatus = (idx, id, status) => upd(idx, rv => {
    const row = rv.experience.find(x => x.id === id);
    return {
      ...rv,
      experience: rv.experience.map(x => (x.id === id ? { ...x, status } : x)),
      presentPosition: row?.isOngoing && samePosition(row, rv.presentPosition) ? { ...rv.presentPosition, status } : rv.presentPosition
    };
  });
  const setPresentStatus = (idx, status) => upd(idx, rv => ({
    ...rv,
    presentPosition: { ...rv.presentPosition, status },
    experience: rv.experience.map(x => (x.isOngoing && samePosition(x, rv.presentPosition) ? { ...x, status } : x))
  }));
  const delRow = (idx, section, id) => upd(idx, rv => ({ ...rv, [section]: rv[section].filter(x => x.id !== id) }));
  const addRow = (idx, section, blank) => upd(idx, rv => ({ ...rv, mode: 'filled', [section]: [...rv[section], { id: nid(), include: true, issue: '', evidence: 'Added manually', ...blank }] }));

  // ── step 4: download ──
  const download = async () => {
    const names = (list) => list.map(i => parsed.candidates[i].name).join('\n');
    const noStatus = parsed.candidates.map((_, i) => i).filter(i => reviews[i] && missingStatus(reviews[i]));
    const noRating = parsed.candidates.map((_, i) => i).filter(i => reviews[i] && ipcrUnapplied(reviews[i]));
    const noEduPick = basis ? parsed.candidates.map((_, i) => i).filter(i => reviews[i]?.mode === 'filled' && !reviews[i].eduPick && scoresFor(reviews[i], cutoff, basis).edu.needsInput) : [];
    const certLines = parsed.candidates.map((c, i) => {
      const n = reviews[i] ? certificateProblems(reviews[i]).length : 0;
      return n ? `${c.name}: ${n}` : '';
    }).filter(Boolean);
    const warnings = [
      certLines.length ? `PDS trainings INCLUDED without a confirmed certificate:\n${certLines.join('\n')}` : '',
      noRating.length ? `No IPCR rating is applied (check the IPCR and tick the Final Average Rating) for:\n${names(noRating)}` : '',
      unfinished.length ? `AI analysis is NOT finished for:\n${names(unfinished)}` : '',
      noEduPick.length ? `Education points need your choice (partial doctoral units — set it in the MSPP score preview) for:\n${names(noEduPick)}` : '',
      noStatus.length ? `Work experience STATUS is still blank for:\n${names(noStatus)}` : ''
    ].filter(Boolean);
    if (warnings.length && !window.confirm(`${warnings.join('\n\n')}\n\nDownload anyway?`)) return;
    setBusy(true);
    setError('');
    try {
      const model = {
        cutoffDate: cutoff,
        candidates: parsed.candidates.map((sc, i) => {
          const rv = reviews[i] || emptyReview('blank');
          if (rv.mode !== 'filled') return toPayload(sc, rv);
          // CER sheet: education + performance points, experience / training in excess of the QS minimum.
          const sco = scoresFor(rv, cutoff, basis);
          return toPayload(sc, rv, { education: sco.edu.pts, performance: sco.perf.pts, experience: sco.experience.excess, training: sco.training.excess });
        })
      };
      const { blob, disposition, notes } = await withRetry(() => cesToolAPI.generate(file, model));
      const m = /filename="?([^";]+)"?/.exec(disposition);
      const name = m ? m[1] : 'CES filled.xlsx';
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url; a.download = name; document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
      if (notes) window.alert(notes);
    } catch (e) {
      let msg = e.message;
      if (e.response?.data instanceof Blob) { try { msg = JSON.parse(await e.response.data.text()).message || msg; } catch { /* ignore */ } }
      setError(msg || 'Could not build the Excel file.');
    } finally {
      setBusy(false);
    }
  };

  const close = async () => {
    await flushDraft(); // reopening the tool continues from here
    onClose();
  };

  // ─── render ────────────────────────────────────────────────────────────────

  const steps = [['upload', 'Upload', Upload], ['analyze', 'AI analysis', Sparkles], ['review', 'Review & include', ClipboardCheck]];

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-2 sm:p-4" role="dialog" aria-modal="true" aria-labelledby="ces-tool-title">
      <div className="bg-white rounded-2xl shadow-2xl w-full max-w-6xl max-h-[95vh] flex flex-col overflow-hidden">
        {/* header */}
        <div className="flex items-center justify-between px-5 py-3 border-b bg-gradient-to-r from-teal-700 to-teal-500 text-white">
          <div className="flex items-center gap-2">
            <FileSpreadsheet className="w-5 h-5" />
            <h2 id="ces-tool-title" className="font-bold text-base">CES Tool — fill the Candidate Evaluation Sheet</h2>
          </div>
          <button onClick={close} className="p-1 rounded hover:bg-white/20" aria-label="Close"><X className="w-5 h-5" /></button>
        </div>
        <div className="flex items-center gap-2 px-5 py-2 border-b bg-gray-50 text-xs">
          {steps.map(([k, label, Icon], i) => (
            <React.Fragment key={k}>
              {i > 0 && <ChevronRight className="w-3 h-3 text-gray-300" />}
              <span className={`inline-flex items-center gap-1 font-semibold ${step === k ? 'text-teal-700' : 'text-gray-400'}`}><Icon className="w-3.5 h-3.5" />{label}</span>
            </React.Fragment>
          ))}
          <ChevronRight className="w-3 h-3 text-gray-300" />
          <span className="inline-flex items-center gap-1 font-semibold text-gray-400"><Download className="w-3.5 h-3.5" />Download</span>
        </div>

        {/* body */}
        {/* what is being worked on: visible in every step */}
        {parsed && (
          <dl className="shrink-0 grid grid-cols-2 sm:grid-cols-[2fr_1.5fr_2fr] gap-x-4 gap-y-1 px-5 py-2 border-b bg-teal-50 text-xs">
            {[
              ['Position', `${parsed.vacancy?.position || parsed.meta.position || '—'}${(parsed.vacancy?.salaryGrade || parsed.meta.salaryGrade) ? ` (SG ${parsed.vacancy?.salaryGrade || parsed.meta.salaryGrade})` : ''}`],
              ['Item No.', parsed.meta.itemNumber || '—'],
              [parsed.vacancy?.assignment ? 'Assignment' : 'Office (from workbook)', parsed.vacancy?.assignment || parsed.meta.office || '—']
            ].map(([label, value]) => (
              <div key={label} className="min-w-0 last:col-span-2 sm:last:col-span-1">
                <dt className="text-[10px] font-bold uppercase tracking-wide text-teal-700">{label}</dt>
                <dd className="font-semibold text-gray-900 break-words uppercase">{value}</dd>
              </div>
            ))}
          </dl>
        )}

        {/* live progress while reviewing */}
        {step === 'review' && activeList.length > 0 && (
          <div className="shrink-0 flex flex-wrap items-center gap-2 px-5 py-1.5 border-b bg-blue-50 text-blue-900 text-xs" role="status">
            <Loader2 className="w-3.5 h-3.5 animate-spin" />
            <span>
              <b>{doneList.length} of {toAnalyze.length}</b> ready.
              {currentIdx != null && <> Now analyzing <b>{parsed.candidates[currentIdx].name}</b>{progress[currentIdx].msg ? ` — ${progress[currentIdx].msg}` : ''}</>}
            </span>
            <button onClick={() => setStep('analyze')} className="ml-auto font-semibold underline">View queue</button>
          </div>
        )}

        <div ref={bodyRef} className="flex-1 overflow-y-auto px-5 py-4">
          {restoredAt && parsed && (
            <div className="mb-3 flex flex-wrap items-center gap-2 rounded-lg border border-blue-200 bg-blue-50 text-blue-800 text-xs px-3 py-2">
              <History className="w-4 h-4" />
              <span>Continued from your saved draft ({new Date(restoredAt).toLocaleString('en-PH')}).</span>
              <button onClick={discard} className="ml-auto font-semibold underline">Discard and start over</button>
            </div>
          )}
          {draftWarning && <div className="mb-3 rounded-lg border border-amber-200 bg-amber-50 text-amber-900 text-xs px-3 py-2">This browser could not save a recovery draft (private window or full storage). Keep this window open until you download.</div>}
          {!hydrated && <div className="text-center py-8 text-sm text-gray-500"><Loader2 className="w-4 h-4 animate-spin inline mr-1" />Checking for a saved draft…</div>}
          {error && <div className="mb-3 rounded-lg border border-red-200 bg-red-50 text-red-700 text-sm px-3 py-2">{error}</div>}

          {/* STEP 1 */}
          {hydrated && step === 'upload' && !parsed && (
            <div className="max-w-xl mx-auto text-center py-8">
              <p className="text-sm text-gray-600 mb-4">
                Upload the position's Excel workbook (the one with the <b>CES</b> and <b>CER</b> sheets). It is read in memory only — <b>nothing is saved</b> on the server. A recovery draft stays in this browser for up to 24 hours.
              </p>
              <input ref={fileInputRef} type="file" accept=".xlsx" className="hidden" onChange={e => { handleFile(e.target.files?.[0]); e.target.value = ''; }} />
              <button onClick={() => fileInputRef.current?.click()} disabled={busy}
                className="inline-flex items-center gap-2 px-5 py-3 rounded-xl bg-teal-600 text-white font-semibold hover:bg-teal-700 disabled:opacity-60">
                {busy ? <Loader2 className="w-4 h-4 animate-spin" /> : <Upload className="w-4 h-4" />}
                {busy ? 'Reading workbook…' : 'Choose .xlsx file'}
              </button>
            </div>
          )}

          {step === 'upload' && parsed && (
            <div>
              <div className="text-xs text-gray-500 mb-3">File: {parsed.fileName}</div>

              <div className="grid sm:grid-cols-2 gap-4 mb-4">
                <div>
                  <label className="block text-xs font-bold text-gray-600 mb-1">Cut-off date for “present” positions</label>
                  <input type="date" value={cutoff} onChange={e => setCutoff(e.target.value)} className={inputCls} />
                  <p className="text-[11px] text-gray-500 mt-1">Ongoing positions are counted up to this date in the “To” column (e.g. the closing/evaluation date).</p>
                </div>
                <div>
                  <div className="text-xs font-bold text-gray-600 mb-1">Documents the AI may read</div>
                  <div className="flex flex-wrap gap-x-3 gap-y-1">
                    {parsed.docFields.map(df => (
                      <label key={df.key} className="inline-flex items-center gap-1 text-xs text-gray-700">
                        <input type="checkbox" className="accent-teal-600" checked={docKeys.has(df.key)}
                          onChange={e => setDocKeys(s => { const n = new Set(s); e.target.checked ? n.add(df.key) : n.delete(df.key); return n; })} />
                        {df.label}{!df.core && <span className="text-gray-400"> (optional)</span>}
                      </label>
                    ))}
                  </div>
                </div>
              </div>

              <div className="overflow-x-auto border rounded-xl">
                <table className="w-full text-xs">
                  <thead className="bg-gray-50 text-gray-600">
                    <tr><th className="p-2 text-left">#</th><th className="p-2 text-left">Candidate in sheet</th><th className="p-2 text-left">Sheet status</th><th className="p-2 text-left">Matched system candidate</th><th className="p-2 text-left">Documents on file</th><th className="p-2 text-left">What to do</th></tr>
                  </thead>
                  <tbody>
                    {parsed.candidates.map((sc, i) => {
                      const db = parsed.dbCandidates.find(d => d.id === cfg[i]?.dbId);
                      return (
                        <tr key={i} className="border-t align-top">
                          <td className="p-2 font-semibold">{sc.number}</td>
                          <td className="p-2 font-medium">{sc.name}</td>
                          <td className="p-2">
                            {sc.status === 'filled' && <Badge tone="green">Already filled</Badge>}
                            {sc.status === 'blank' && <Badge tone="amber">Blank</Badge>}
                            {sc.status === 'jkt_absent' && <Badge tone="gray">Did not take JKT</Badge>}
                          </td>
                          <td className="p-2">
                            <select className={inputCls} value={cfg[i]?.dbId || ''} onChange={e => setCfg(c => ({ ...c, [i]: { ...c[i], dbId: e.target.value } }))}>
                              <option value="">— not matched —</option>
                              {parsed.dbCandidates.map(d => <option key={d.id} value={d.id}>{d.fullName}</option>)}
                            </select>
                          </td>
                          <td className="p-2">
                            <div className="flex flex-wrap gap-1">
                              {db ? parsed.docFields.filter(df => df.core || db.docs[df.key]).map(df => (
                                db.links?.[df.key]
                                  ? <a key={df.key} href={db.links[df.key]} target="_blank" rel="noopener noreferrer" title={`Open ${df.label}`} className="hover:underline"><Badge tone="green">{SHORT_LABELS[df.key]} ↗</Badge></a>
                                  : <Badge key={df.key} tone={db.docs[df.key] ? 'green' : 'red'}>{SHORT_LABELS[df.key]}</Badge>
                              )) : <span className="text-gray-400">—</span>}
                            </div>
                          </td>
                          <td className="p-2">
                            <select className={inputCls} value={cfg[i]?.handling} onChange={e => setCfg(c => ({ ...c, [i]: { ...c[i], handling: e.target.value } }))}>
                              <option value="analyze" disabled={!cfg[i]?.dbId}>Analyze with AI{!cfg[i]?.dbId ? ' (match required)' : ''}</option>
                              <option value="keep">{sc.status === 'filled' ? 'Keep existing entries' : 'Leave blank'}</option>
                              <option value="jkt">Did not take JKT</option>
                              <option value="blank">Leave blank</option>
                            </select>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
              <p className="text-[11px] text-gray-500 mt-2">Candidates already filled in the sheet default to “keep existing”. Choose “Analyze with AI” to re-extract them.</p>
            </div>
          )}

          {/* STEP 2 */}
          {step === 'analyze' && (
            <div className="max-w-2xl mx-auto">
              <p className="text-sm text-gray-600 mb-3">Reading documents and extracting data, one candidate at a time. You can <b>review finished candidates now</b>; the rest keep running. Temporary failures are retried automatically. If this window or the browser closes, reopen the CES Tool to continue.</p>
              {failed.length > 1 && (
                <button onClick={() => enqueue(failed)} className="mb-2 text-xs text-teal-700 font-semibold inline-flex items-center gap-1"><RefreshCw className="w-3 h-3" />Retry all {failed.length} failed</button>
              )}
              {toAnalyze.map(i => {
                const p = progress[i] || { state: 'queued' };
                const db = parsed.dbCandidates.find(d => d.id === cfg[i]?.dbId);
                return (
                  <div key={i} className="border rounded-lg px-3 py-2 mb-2 text-sm">
                    <div className="flex items-center justify-between gap-3">
                      <div>
                        <div className="font-medium flex items-center gap-2">{parsed.candidates[i].name}{checked[i] && <Badge tone="green">Checked ✓</Badge>}</div>
                        {p.msg && p.state !== 'error' && <div className="text-xs text-gray-500">{p.msg}</div>}
                      </div>
                      {p.state === 'queued' && <Badge>Queued</Badge>}
                      {p.state === 'working' && <Loader2 className="w-4 h-4 animate-spin text-teal-600" />}
                      {p.state === 'done' && (
                        <div className="flex items-center gap-2">
                          <button onClick={() => reviewNow(i)} className="px-2.5 py-1 text-xs font-semibold rounded-lg bg-teal-600 text-white hover:bg-teal-700">Review now</button>
                          <CheckCircle2 className="w-5 h-5 text-green-600" />
                        </div>
                      )}
                      {p.state === 'error' && <Badge tone="red">Failed</Badge>}
                    </div>
                    {p.state === 'error' && (
                      <div className="mt-1">
                        <div className="text-[11px] text-red-600 break-words">{p.msg}</div>
                        <div className="flex gap-3 mt-1">
                          <button onClick={() => retry(i)} className="text-[11px] text-teal-700 font-semibold inline-flex items-center gap-1"><RefreshCw className="w-3 h-3" />Retry</button>
                        </div>
                      </div>
                    )}
                    {p.state === 'done' && reviews[i] && certificateProblems(reviews[i]).length > 0 && (
                      <div className="mt-1 text-[11px] font-semibold text-red-700 inline-flex items-center gap-1"><AlertTriangle className="w-3 h-3" />{certificateProblems(reviews[i]).length} PDS training(s) without a confirmed certificate</div>
                    )}
                    {p.state === 'done' && reviews[i] && ipcrUnapplied(reviews[i]) && (
                      <div className="mt-1 text-[11px] font-semibold text-amber-800 flex items-center gap-1"><AlertTriangle className="w-3 h-3" />IPCR rating needs your check</div>
                    )}
                    {(p.state === 'done' || p.state === 'error') && <div className="mt-1.5"><DocButtons db={db} docsRead={reviews[i]?.docsRead} /></div>}
                  </div>
                );
              })}
            </div>
          )}

          {/* STEP 3 */}
          {step === 'review' && parsed && (
            <div>
              <div className="rounded-lg bg-amber-50 border border-amber-200 text-amber-900 text-xs px-3 py-2 mb-3">
                Everything the AI found is listed below. <b>Untick</b> what should not appear in the CES, edit any value, or add rows. Dates are shown exactly as read; empty dates need your input. The AI can make mistakes — compare against the actual documents.
              </div>
              {basis && (
                <div className="border border-teal-200 rounded-xl mb-3 overflow-hidden">
                  <button onClick={() => setShowScores(v => !v)} className="w-full flex items-center justify-between px-3 py-2 bg-teal-50 text-left text-sm font-bold text-teal-900">
                    <span className="flex items-center gap-2">{showScores ? <ChevronDown className="w-4 h-4" /> : <ChevronRight className="w-4 h-4" />}MSPP score preview — Education, Performance, Training, Experience</span>
                    <span className="text-[11px] font-normal text-teal-700">DENR MSPP 2019, Section F · max {MSPP_MAX.education + MSPP_MAX.performance + MSPP_MAX.training + MSPP_MAX.experience} of 100</span>
                  </button>
                  {showScores && (
                    <div className="p-3">
                      <div className="grid sm:grid-cols-3 gap-3 mb-2">
                        <div>
                          <label className="block text-[11px] font-bold text-gray-600 mb-0.5">Minimum education (QS)</label>
                          <select className={inputCls} value={basis.eduLevel} onChange={e => setQsOver(o => ({ ...o, eduLevel: e.target.value }))}>
                            {EDU_REQUIRED_LEVELS.map(l => <option key={l.level} value={l.level}>{l.label}</option>)}
                          </select>
                          <div className="text-[10px] text-gray-500 mt-0.5 normal-case">Workbook QS: {parsed.meta.qs?.education || '—'}</div>
                        </div>
                        <div>
                          <label className="block text-[11px] font-bold text-gray-600 mb-0.5">Minimum experience (years)</label>
                          <input type="number" min="0" step="0.25" className={inputCls} value={qsOver.years ?? (basis.defaults.years ?? '')} placeholder="type the QS minimum" onChange={e => setQsOver(o => ({ ...o, years: e.target.value }))} />
                          <div className="text-[10px] text-gray-500 mt-0.5 normal-case">Workbook QS: {parsed.meta.qs?.experience || '—'}{basis.defaults.years == null && qsOver.years === undefined ? ' — not detected, assuming 0' : ''}</div>
                        </div>
                        <div>
                          <label className="block text-[11px] font-bold text-gray-600 mb-0.5">Minimum training (hours)</label>
                          <input type="number" min="0" step="1" className={inputCls} value={qsOver.hours ?? (basis.defaults.hours ?? '')} placeholder="type the QS minimum" onChange={e => setQsOver(o => ({ ...o, hours: e.target.value }))} />
                          <div className="text-[10px] text-gray-500 mt-0.5 normal-case">Workbook QS: {parsed.meta.qs?.training || '—'}{basis.defaults.hours == null && qsOver.hours === undefined ? ' — not detected, assuming 0' : ''}</div>
                        </div>
                      </div>
                      <div className="overflow-x-auto">
                        <table className="w-full text-[11px] border">
                          <thead className="bg-gray-50 text-gray-600">
                            <tr>
                              <th className="p-1.5 text-left">Candidate</th>
                              <th className="p-1.5 text-left">Education <span className="font-normal">(/{MSPP_MAX.education})</span></th>
                              <th className="p-1.5 text-left">Performance <span className="font-normal">(/{MSPP_MAX.performance})</span></th>
                              <th className="p-1.5 text-left">Training <span className="font-normal">(/{MSPP_MAX.training})</span></th>
                              <th className="p-1.5 text-left">Experience <span className="font-normal">(/{MSPP_MAX.experience})</span></th>
                              <th className="p-1.5 text-right">Subtotal <span className="font-normal">(/65)</span></th>
                            </tr>
                          </thead>
                          <tbody>
                            {parsed.candidates.map((sc, idx) => {
                              const rv = reviews[idx];
                              if (!rv || rv.mode !== 'filled') return null;
                              if (['queued', 'working'].includes(progress[idx]?.state)) return (
                                <tr key={idx} className="border-t"><td className="p-1.5 font-medium">{sc.number}. {sc.name}</td><td colSpan={5} className="p-1.5 text-gray-500">Waiting for AI…</td></tr>
                              );
                              const sco = scoresFor(rv, cutoff, basis);
                              return (
                                <tr key={idx} className="border-t align-top">
                                  <td className="p-1.5 font-medium">{sc.number}. {sc.name}</td>
                                  <td className="p-1.5 min-w-[13rem]">
                                    <select className={inputCls} value={rv.eduPick || ''} onChange={e => upd(idx, r => ({ ...r, eduPick: e.target.value }))} aria-label="Education points">
                                      <option value="">Auto: {sco.edu.auto ? sco.edu.label : EDU_OPTIONS.find(o => o.key === 'none').label}</option>
                                      {EDU_OPTIONS.map(o => <option key={o.key} value={o.key}>{o.label} — {o.pts}</option>)}
                                    </select>
                                    <div className="mt-0.5 font-bold text-teal-800">{fmt(sco.edu.pts)} pts{!sco.edu.auto && <span className="font-normal text-gray-500"> (set by you)</span>}</div>
                                    {sco.edu.auto && sco.edu.notes.map((n, i) => <div key={i} className="text-amber-700 normal-case">{n}</div>)}
                                  </td>
                                  <td className="p-1.5">
                                    {sco.perf.rating ? <>Rating {sco.perf.rating}{sco.perf.averaged ? ' (average)' : ''}</> : <span className="text-gray-500">N/A</span>}
                                    <div className="mt-0.5 font-bold text-teal-800">{fmt(sco.perf.pts)} pts</div>
                                  </td>
                                  <td className="p-1.5">
                                    {fmt(sco.training.total)} hrs − {fmt(sco.training.min)} min = {fmt(sco.training.excess)} excess
                                    <div className="text-gray-500">({fmt(sco.training.excess)} ÷ 80) × 8 · CER col. R = {fmt(sco.training.excess)}</div>
                                    <div className="mt-0.5 font-bold text-teal-800">{fmt(sco.training.pts)} pts</div>
                                  </td>
                                  <td className="p-1.5">
                                    {fmt(sco.experience.total)} yrs − {fmt(sco.experience.min)} min = {fmt(sco.experience.excess)} excess
                                    <div className="text-gray-500">({fmt(sco.experience.excess)} ÷ 8) × 15 · CER col. Q = {fmt(sco.experience.excess)}</div>
                                    <div className="mt-0.5 font-bold text-teal-800">{fmt(sco.experience.pts)} pts</div>
                                  </td>
                                  <td className="p-1.5 text-right text-sm font-bold text-gray-900">{fmt(sco.sum)}</td>
                                </tr>
                              );
                            })}
                          </tbody>
                        </table>
                      </div>
                      <p className="text-[10px] text-gray-500 mt-2 normal-case">
                        Education, training and experience earn points only <b>in excess of the QS minimum</b>. Performance: 5.00 = 30 · 4.76–4.99 = 15 · 4.26–4.75 = 10 · 4.00–4.25 = 5 · no IPCR rating (N/A) or below 4.00 = 0. Training is capped at 8 and experience at 15. Written exam, psychosocial, potential and awards are not part of this preview. The download fills the <b>CER</b> sheet: D present position, E education, F performance, Q experience and R training (both in excess of the QS minimum, which the sheet's own formulas turn into points). Check the education points: they depend on how the degree and units were written in the PDS.
                      </p>
                    </div>
                  )}
                </div>
              )}
              <div className="flex flex-wrap items-center gap-3 mb-3 text-xs">
                <span className="font-semibold text-gray-700">{checkedCount} of {parsed.candidates.length} checked</span>
                <label className="inline-flex items-center gap-1 text-gray-700">
                  <input type="checkbox" className="accent-teal-600" checked={hideChecked} onChange={e => setHideChecked(e.target.checked)} />Hide checked candidates
                </label>
                {checkedCount > 0 && <button onClick={() => { if (window.confirm('Clear all “checked” marks?')) setChecked({}); }} className="font-semibold text-gray-500 underline">Clear marks</button>}
              </div>
              {stoppedList.length + failed.length > 0 && (
                <button onClick={() => enqueue([...stoppedList, ...failed])} className="mb-3 text-xs text-teal-700 font-semibold inline-flex items-center gap-1"><RefreshCw className="w-3 h-3" />Continue AI analysis for {stoppedList.length + failed.length} unfinished candidate(s)</button>
              )}
              {parsed.candidates.map((sc, idx) => {
                const rv = reviews[idx];
                if (!rv) return null;
                if (hideChecked && checked[idx] && openIdx !== idx) return null;
                const open = openIdx === idx;
                const tot = totalsFor(rv, cutoff);
                const handling = cfg[idx]?.handling;
                const db = parsed.dbCandidates.find(d => d.id === cfg[idx]?.dbId);
                const running = ['queued', 'working'].includes(progress[idx]?.state);
                return (
                  <div key={idx} ref={el => { cardRefs.current[idx] = el; }} className={`border rounded-xl mb-3 overflow-hidden ${checked[idx] ? 'border-green-400' : ''}`}>
                    <div className={`flex items-stretch ${checked[idx] ? 'bg-green-50' : 'bg-gray-50'}`}>
                    <button onClick={() => setOpenIdx(open ? null : idx)} className={`flex-1 min-w-0 flex items-center justify-between px-3 py-2 text-left ${checked[idx] ? 'hover:bg-green-100' : 'hover:bg-gray-100'}`}>
                      <span className="flex items-center gap-2 text-sm font-semibold">
                        {open ? <ChevronDown className="w-4 h-4" /> : <ChevronRight className="w-4 h-4" />}
                        {sc.number}. {sc.name}
                        {checked[idx] && <Badge tone="green">Checked ✓</Badge>}
                        {handling === 'jkt' && <Badge>Did not take JKT</Badge>}
                        {(handling === 'blank') && <Badge tone="amber">Blank</Badge>}
                        {rv.fromAI && <Badge tone="blue">AI draft</Badge>}
                        {!rv.fromAI && rv.mode === 'filled' && <Badge tone="green">Existing</Badge>}
                        {progress[idx]?.state === 'error' && <Badge tone="red">AI failed</Badge>}
                        {running && <Badge tone="blue">{progress[idx].state === 'queued' ? 'In queue' : 'Analyzing…'}</Badge>}
                        {progress[idx]?.state === 'done' && <Badge tone="green">Ready</Badge>}
                        {missingStatus(rv) && <Badge tone="amber">Check status</Badge>}
                        {!running && certificateProblems(rv).length > 0 && <Badge tone="red">{certificateProblems(rv).length} no certificate / check</Badge>}
                        {!running && ipcrUnapplied(rv) && <Badge tone="amber">Check IPCR</Badge>}
                      </span>
                      {!running && rv.mode === 'filled' && <span className="text-xs text-gray-500">{tot.yrs} yrs · {tot.hrs} hrs</span>}
                    </button>
                    {!running && (
                      <button onClick={() => toggleChecked(idx)} aria-pressed={!!checked[idx]}
                        title={checked[idx] ? 'Remove the checked mark' : 'Mark this candidate as checked'}
                        className={`shrink-0 inline-flex items-center gap-1 px-3 text-xs font-semibold border-l ${checked[idx] ? 'bg-green-600 text-white hover:bg-green-700' : 'text-teal-700 hover:bg-teal-50'}`}>
                        <CheckCircle2 className="w-4 h-4" />{checked[idx] ? 'Checked' : 'Mark checked'}
                      </button>
                    )}
                    </div>

                    {open && (
                      <div className="px-3 py-2 border-t bg-teal-50/40">
                        <DocButtons title="Check against source:" db={db} docsRead={rv.docsRead} folderUrl={sc.nameUrl} />
                        {!db && <div className="text-[11px] text-gray-500">No matched system candidate, so no document links.</div>}
                        {progress[idx]?.msg && progress[idx]?.state !== 'done' && <div className={`text-[11px] mt-1 ${progress[idx].state === 'error' ? 'text-red-600' : 'text-gray-600'}`}>{progress[idx].msg}</div>}
                      </div>
                    )}

                    {/* No editing while queued: the AI result would overwrite it. */}
                    {open && running && (
                      <div className="p-3 text-sm text-gray-600 flex items-center gap-2">
                        <Loader2 className="w-4 h-4 animate-spin text-teal-600" />
                        {progress[idx].state === 'queued' ? 'Waiting in the queue.' : 'Being analyzed now.'} This candidate opens for review when finished.
                      </div>
                    )}

                    {open && !running && rv.mode !== 'filled' && (
                      <div className="p-3 text-sm text-gray-600">
                        {rv.mode === 'jkt' ? 'This row will read “DID NOT TAKE THE JOB KNOWLEDGE TEST”.' : 'This candidate will be left blank.'}
                        <button onClick={() => addRow(idx, 'experience', { position: '', office: '', status: '', from: '', to: '', isOngoing: false })}
                          className="block mt-2 text-xs font-semibold text-teal-700">Fill in manually instead</button>
                      </div>
                    )}

                    {open && !running && rv.mode === 'filled' && (
                      <div className="p-3">
                        {(rv.warnings.length > 0 || rv.unavailableDocs.length > 0) && (
                          <div className="rounded-lg bg-amber-50 border border-amber-200 p-2 text-xs text-amber-900 mb-2">
                            {rv.unavailableDocs.length > 0 && <div>Could not read: {rv.unavailableDocs.map(d => d.label).join(', ')}</div>}
                            {rv.warnings.map((w, i) => <div key={i}>• {w}</div>)}
                          </div>
                        )}

                        <SectionTitle>Present position</SectionTitle>
                        <DocButtons db={db} keys={['personalDataSheet', 'workExperienceSheet']} />
                        <div className="grid grid-cols-3 gap-2">
                          {['position', 'office'].map(k => (
                            <input key={k} className={inputCls} placeholder={k} value={rv.presentPosition[k]} onChange={e => upd(idx, r => ({ ...r, presentPosition: { ...r.presentPosition, [k]: e.target.value } }))} />
                          ))}
                          <StatusSelect value={rv.presentPosition.status} onChange={v => setPresentStatus(idx, v)} />
                        </div>

                        <SectionTitle onAdd={() => addRow(idx, 'education', { degree: '', yearOrUnits: '' })}>Educational attainment</SectionTitle>
                        <DocButtons db={db} keys={['personalDataSheet', 'diploma', 'transcriptOfRecords']} />
                        {rv.education.map(e => (
                          <RowShell key={e.id} include={e.include} onToggle={() => updRow(idx, 'education', e.id, { include: !e.include })} onDelete={() => delRow(idx, 'education', e.id)} issue={e.issue} evidence={e.evidence} tone={e.issue ? 'amber' : ''}>
                            <div className="grid grid-cols-[1fr_9rem] gap-2">
                              <input className={inputCls} placeholder="Degree" value={e.degree} onChange={ev => updRow(idx, 'education', e.id, { degree: ev.target.value })} />
                              <input className={inputCls} placeholder="Year / no. of units" value={e.yearOrUnits} onChange={ev => updRow(idx, 'education', e.id, { yearOrUnits: ev.target.value })} />
                            </div>
                          </RowShell>
                        ))}

                        <SectionTitle onAdd={() => addRow(idx, 'experience', { position: '', office: '', status: '', from: '', to: '', isOngoing: false })}>Professional / work experience</SectionTitle>
                        <DocButtons db={db} keys={['personalDataSheet', 'workExperienceSheet', 'certificateOfEmployment']} />
                        {rv.experience.map(x => {
                          const yrs = yearsBetween(x.from, x.isOngoing ? cutoff : x.to);
                          const incomplete = !x.from || (!x.to && !x.isOngoing);
                          return (
                            <RowShell key={x.id} include={x.include} onToggle={() => updRow(idx, 'experience', x.id, { include: !x.include })} onDelete={() => delRow(idx, 'experience', x.id)} issue={x.issue || (incomplete ? 'Date missing — fill in From/To' : '')} evidence={x.evidence} tone={x.issue || incomplete ? 'amber' : ''}>
                              <div className="grid grid-cols-3 gap-2 mb-1">
                                <input className={inputCls} placeholder="Position" value={x.position} onChange={e => updRow(idx, 'experience', x.id, { position: e.target.value })} />
                                <input className={inputCls} placeholder="Office" value={x.office} onChange={e => updRow(idx, 'experience', x.id, { office: e.target.value })} />
                                <StatusSelect value={x.status} onChange={v => setRowStatus(idx, x.id, v)} />
                              </div>
                              <div className="flex flex-wrap items-center gap-2">
                                <input type="date" className={inputCls + ' !w-36'} value={x.from} onChange={e => updRow(idx, 'experience', x.id, { from: e.target.value })} />
                                <span className="text-gray-400 text-xs">to</span>
                                <input type="date" className={inputCls + ' !w-36'} value={x.isOngoing ? cutoff : x.to} disabled={x.isOngoing} onChange={e => updRow(idx, 'experience', x.id, { to: e.target.value })} />
                                <label className="inline-flex items-center gap-1 text-xs"><input type="checkbox" className="accent-teal-600" checked={x.isOngoing} onChange={e => updRow(idx, 'experience', x.id, { isOngoing: e.target.checked })} />Present</label>
                                <span className="text-xs font-semibold text-gray-700">{yrs != null ? `${yrs} yrs` : '—'}</span>
                                {x.isGovernment === false && <Badge tone="gray">Non-government</Badge>}
                                {x.statusAsWritten && upper(x.statusAsWritten) !== x.status && <span className="text-[11px] text-gray-500">Document says: {x.statusAsWritten}</span>}
                              </div>
                            </RowShell>
                          );
                        })}
                        <div className="text-xs font-semibold text-gray-700 text-right">Total experience: {tot.yrs} yrs</div>

                        <SectionTitle onAdd={() => addRow(idx, 'eligibility', { name: '' })}>Eligibility</SectionTitle>
                        <DocButtons db={db} keys={['personalDataSheet', 'proofOfEligibility', 'professionalLicense']} />
                        {rv.eligibility.length === 0 && <div className="text-xs text-gray-500 mb-1">None found — the sheet will show “NONE”.</div>}
                        {rv.eligibility.map(e => (
                          <RowShell key={e.id} include={e.include} onToggle={() => updRow(idx, 'eligibility', e.id, { include: !e.include })} onDelete={() => delRow(idx, 'eligibility', e.id)} issue={e.issue} evidence={e.evidence} tone={e.issue ? 'amber' : ''}>
                            <input className={inputCls} placeholder="e.g. CS Professional, Forester" value={e.name} onChange={ev => updRow(idx, 'eligibility', e.id, { name: ev.target.value })}
                              onBlur={ev => updRow(idx, 'eligibility', e.id, { name: standardizeEligibility(ev.target.value).name })} />
                          </RowShell>
                        ))}

                        <SectionTitle onAdd={() => addRow(idx, 'trainings', { title: '', from: '', to: '', hours: '', kind: 'training', role: 'participant' })}>Training programs attended</SectionTitle>
                        <DocButtons db={db} keys={['personalDataSheet', 'certificates']} />
                        {certificateProblems(rv).length > 0 && (
                          <div className="rounded-lg border border-red-300 bg-red-50 text-red-800 text-xs px-3 py-2 my-1.5" role="alert">
                            <div className="font-bold flex items-center gap-1"><AlertTriangle className="w-3.5 h-3.5" />Warning: {certificateProblems(rv).length} included PDS training(s) without a confirmed certificate</div>
                            <ul className="list-disc ml-5 mt-1 uppercase">
                              {certificateProblems(rv).map(t => <li key={t.id}>{t.title} <span className="normal-case">— {t.certNote}</span></li>)}
                            </ul>
                          </div>
                        )}
                        {rv.trainings.map(t => {
                          const flag = t.role === 'speaker_or_facilitator' ? ['Speaker / facilitator — not training received', 'red']
                            : t.kind === 'orientation' ? ['Orientation — check if it counts', 'amber']
                            : t.kind === 'conference' ? ['Conference — check if it counts', 'amber']
                            : t.kind === 'self_paced_online' ? ['Self-paced / online', 'amber'] : null;
                          const noHrs = !Number(t.hours);
                          return (
                            <RowShell key={t.id} include={t.include} onToggle={() => updRow(idx, 'trainings', t.id, { include: !t.include })} onDelete={() => delRow(idx, 'trainings', t.id)}
                              issue={t.issue || (t.hoursEstimated ? 'Hours estimated — verify with certificate' : '') || (noHrs ? 'Hours not stated' : '')} evidence={t.evidence} tone={flag || noHrs || t.issue || needsCertificateWarning(t) ? 'amber' : ''}>
                              <input className={inputCls + ' mb-1'} placeholder="Title" value={t.title} onChange={e => updRow(idx, 'trainings', t.id, { title: e.target.value })} />
                              <div className="flex flex-wrap items-center gap-2">
                                <input type="date" className={inputCls + ' !w-36'} value={t.from} onChange={e => updRow(idx, 'trainings', t.id, { from: e.target.value })} />
                                <span className="text-gray-400 text-xs">to</span>
                                <input type="date" className={inputCls + ' !w-36'} value={t.to} onChange={e => updRow(idx, 'trainings', t.id, { to: e.target.value })} />
                                <input type="number" min="0" className={inputCls + ' !w-20'} placeholder="Hrs" value={t.hours} onChange={e => updRow(idx, 'trainings', t.id, { hours: e.target.value })} />
                                <span className="text-xs text-gray-500">hrs</span>
                                {flag && <Badge tone={flag[1]}>{flag[0]}</Badge>}
                                {t.certStatus === 'found' && <Badge tone="green">{t.certNote}</Badge>}
                                {needsCertificateWarning(t) && (
                                  <>
                                    <Badge tone={t.certStatus === 'missing' ? 'red' : 'amber'}>{t.certNote}</Badge>
                                    <button type="button" onClick={() => updRow(idx, 'trainings', t.id, { certStatus: 'found', certNote: 'Certificate confirmed by reviewer' })}
                                      className="text-[11px] font-semibold text-teal-700 underline">I checked: certificate exists</button>
                                  </>
                                )}
                              </div>
                            </RowShell>
                          );
                        })}
                        <div className="text-xs font-semibold text-gray-700 text-right">Total training hours: {tot.hrs}</div>

                        <SectionTitle onAdd={() => addRow(idx, 'performance', { period: '', rating: '' })} addLabel="Add rating">Performance (IPCR)</SectionTitle>
                        <DocButtons db={db} keys={['ipcr']} />
                        {!ipcrApplies(rv) && (
                          <div className="rounded border border-amber-200 bg-amber-50 text-amber-900 text-xs px-2 py-1 mb-1.5">
                            IPCR is <b>not applied</b>: it counts only when the candidate is currently <b>PERMANENT</b> or <b>CASUAL</b> and employed to present (a work experience row ticked, marked “Present”, with either status).
                          </div>
                        )}
                        {ipcrUnapplied(rv) && (
                          <div className="rounded border border-red-300 bg-red-50 text-red-800 text-xs px-2 py-1 mb-1.5" role="alert">
                            <b>No rating applied.</b> {rv.performance.length ? 'Open the IPCR, then tick the Final Average Rating below (correct it if needed).' : 'The Final Average Rating could not be read. Open the IPCR and use “Add rating”.'}
                          </div>
                        )}
                        {rv.performance.length === 0 && <div className="text-xs text-gray-500 mb-1">No IPCR rating found.</div>}
                        {rv.performance.map(p => (
                          <RowShell key={p.id} include={p.include} onToggle={() => updRow(idx, 'performance', p.id, { include: !p.include })} onDelete={() => delRow(idx, 'performance', p.id)} issue={p.issue} evidence={p.evidence} tone={p.issue ? 'amber' : ''}>
                            <div className="flex items-center gap-2">
                              <input className={inputCls} placeholder="Rating period" value={p.period} onChange={e => updRow(idx, 'performance', p.id, { period: e.target.value })} />
                              <input type="text" inputMode="decimal" className={inputCls + ' !w-32'} placeholder="Rating" value={p.rating} onChange={e => updRow(idx, 'performance', p.id, { rating: e.target.value, verified: undefined, evidence: 'Edited manually' })} />
                              {p.adjectival && <Badge>{p.adjectival}</Badge>}
                              {rv.fromAI && p.verified !== undefined && <Badge tone={p.verified ? 'green' : 'red'}>{p.verified ? 'Matches label' : 'Unconfirmed'}</Badge>}
                            </div>
                          </RowShell>
                        ))}
                        <div className="flex items-center justify-end gap-3 text-xs mt-1">
                          <label className="inline-flex items-center gap-1"><input type="radio" className="accent-teal-600" checked={rv.perfMode === 'average'} onChange={() => upd(idx, r => ({ ...r, perfMode: 'average' }))} />Average of ticked</label>
                          <label className="inline-flex items-center gap-1"><input type="radio" className="accent-teal-600" checked={rv.perfMode === 'each'} onChange={() => upd(idx, r => ({ ...r, perfMode: 'each' }))} />List each</label>
                          <span className="font-semibold text-gray-700">Sheet will show: {performanceFinal(rv).join(', ') || 'N/A'}</span>
                        </div>

                        <SectionTitle>Other info</SectionTitle>
                        <input className={inputCls} placeholder="N/A" value={rv.otherInfo} onChange={e => upd(idx, r => ({ ...r, otherInfo: e.target.value }))} />

                        {handling === 'analyze' && (
                          <button onClick={() => rerun(idx)}
                            className="mt-4 inline-flex items-center gap-1 text-xs font-semibold text-teal-700"><RefreshCw className="w-3 h-3" />Re-run AI for this candidate (replaces edits above)</button>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* footer */}
        <div className="flex items-center justify-between gap-2 px-5 py-3 border-t bg-gray-50">
          <div className="text-[11px] text-gray-500 hidden sm:block">Draft only — finalize manually in Excel. Not stored on the server; a recovery copy stays in this browser for up to 24 hours.</div>
          <div className="flex items-center gap-2 ml-auto">
            {step === 'upload' && parsed && (
              <>
                <button onClick={reset} className="px-3 py-1.5 text-sm rounded-lg border bg-white hover:bg-gray-100">Choose another file</button>
                {toAnalyze.length > 0 ? (
                  <button onClick={runAnalysis} disabled={docKeys.size === 0} className="inline-flex items-center gap-1.5 px-4 py-1.5 text-sm font-semibold rounded-lg bg-teal-600 text-white hover:bg-teal-700 disabled:opacity-50">
                    <Sparkles className="w-4 h-4" />Analyze {toAnalyze.length} candidate{toAnalyze.length > 1 ? 's' : ''}
                  </button>
                ) : (
                  <button onClick={() => { seedReviews(); setStep('review'); }}
                    className="px-4 py-1.5 text-sm font-semibold rounded-lg bg-teal-600 text-white hover:bg-teal-700">Continue to review</button>
                )}
              </>
            )}
            {step !== 'upload' && activeList.length > 0 && (
              <button onClick={stopAndReview} className="px-3 py-1.5 text-sm rounded-lg border bg-white hover:bg-gray-100">Stop analysis</button>
            )}
            {step === 'analyze' && !analysisFinished && doneList.length > 0 && (
              <button onClick={() => reviewNow(doneList[0])} className="px-4 py-1.5 text-sm font-semibold rounded-lg bg-teal-600 text-white hover:bg-teal-700">Review finished ({doneList.length})</button>
            )}
            {step === 'analyze' && analysisFinished && (
              <button onClick={() => { setOpenIdx(toAnalyze[0] ?? 0); setStep('review'); }} className="px-4 py-1.5 text-sm font-semibold rounded-lg bg-teal-600 text-white hover:bg-teal-700">Review extracted data</button>
            )}
            {step !== 'upload' && parsed && <button onClick={discard} className="px-3 py-1.5 text-sm rounded-lg border border-red-200 bg-white text-red-700 hover:bg-red-50">Discard draft</button>}
            {step === 'review' && (
              <button onClick={download} disabled={busy} className="inline-flex items-center gap-1.5 px-4 py-1.5 text-sm font-semibold rounded-lg bg-teal-600 text-white hover:bg-teal-700 disabled:opacity-60">
                {busy ? <Loader2 className="w-4 h-4 animate-spin" /> : <Download className="w-4 h-4" />}Download filled Excel
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}