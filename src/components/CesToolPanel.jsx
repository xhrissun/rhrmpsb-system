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
// Nothing here is saved to the database or localStorage — closing the panel
// discards the uploaded file and every extracted value.

import React, { useState, useRef, useMemo, useCallback } from 'react';
import { Upload, FileSpreadsheet, Sparkles, ClipboardCheck, Download, X, Loader2, AlertTriangle, Plus, Trash2, ChevronDown, ChevronRight, CheckCircle2, RefreshCw } from 'lucide-react';
import { cesToolAPI } from '../utils/api';
import { extractTextClientSide } from '../utils/clientTextExtraction';

// ─── pure helpers ─────────────────────────────────────────────────────────────

let uid = 0;
const nid = () => `r${++uid}`;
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
    presentPosition: sc.presentPosition,
    education: sc.education.map(e => ({ id: nid(), include: true, ...e, issue: '', evidence: 'Existing entry in sheet' })),
    experience: sc.experience.map(x => ({ id: nid(), include: true, ...x, issue: '', evidence: 'Existing entry in sheet' })),
    eligibility: sc.eligibility.map(name => ({ id: nid(), include: true, name, issue: '', evidence: 'Existing entry in sheet' })),
    trainings: sc.trainings.map(t => ({ id: nid(), include: true, ...t, kind: 'training', role: 'participant', issue: '', evidence: 'Existing entry in sheet' })),
    performance: sc.performance.map(p => ({ id: nid(), include: true, period: '', rating: Number(p) || 0, issue: '', evidence: 'Existing entry in sheet' })),
    perfMode: 'each',
    otherInfo: sc.otherInfo === 'N/A' ? '' : sc.otherInfo
  };
}

// AI extraction result -> editable review model with sensible default ticks.
function reviewFromAI(r) {
  const perf = (r.performance || []).map((p, i) => ({
    id: nid(), include: i < 2 && p.rating > 0, period: p.period || '', rating: p.rating || 0,
    adjectival: p.adjectival || '', issue: p.issue || '', evidence: p.evidence || ''
  }));
  return {
    ...emptyReview('filled'),
    fromAI: true,
    presentPosition: {
      position: r.presentPosition?.position || '', office: r.presentPosition?.office || '', status: r.presentPosition?.status || ''
    },
    education: (r.education || []).map(e => ({ id: nid(), include: true, degree: e.degree, yearOrUnits: e.yearOrUnits, issue: e.issue, evidence: e.evidence })),
    experience: (r.workExperience || []).map(x => ({
      id: nid(), include: true, position: x.position, office: x.office, status: x.status,
      from: x.from, to: x.to, isOngoing: !!x.isOngoing, isGovernment: x.isGovernment, issue: x.issue, evidence: x.evidence
    })),
    eligibility: (r.eligibility || []).map(e => ({ id: nid(), include: true, name: e.name, issue: e.issue, evidence: e.evidence })),
    trainings: (r.trainings || []).map(t => ({
      id: nid(),
      // Trainings the candidate DELIVERED (speaker/resource person) are not training received → off by default.
      include: t.role !== 'speaker_or_facilitator',
      title: t.title, from: t.from, to: t.to, hours: t.hours || '', hoursEstimated: t.hoursEstimated,
      kind: t.kind, role: t.role, issue: t.issue, evidence: t.evidence
    })),
    performance: perf,
    perfMode: 'average',
    warnings: r.warnings || [],
    unavailableDocs: r.unavailableDocs || []
  };
}

function performanceFinal(rv) {
  const picked = rv.performance.filter(p => p.include && Number(p.rating) > 0).map(p => Number(p.rating));
  if (!picked.length) return [];
  if (rv.perfMode === 'each') return picked;
  return [Math.round(picked.reduce((a, b) => a + b, 0) / picked.length * 1000) / 1000];
}

function totalsFor(rv, cutoff) {
  let yrs = 0;
  for (const x of rv.experience.filter(x => x.include)) {
    const y = yearsBetween(x.from, x.isOngoing ? cutoff : x.to);
    if (y) yrs += y;
  }
  const hrs = rv.trainings.filter(t => t.include).reduce((a, t) => a + (Number(t.hours) || 0), 0);
  return { yrs: Math.round(yrs * 100) / 100, hrs };
}

function toPayload(sc, rv) {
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
    otherInfo: rv.otherInfo.trim() || 'N/A'
  };
}

// ─── small UI atoms ───────────────────────────────────────────────────────────

const inputCls = 'w-full border border-gray-300 rounded px-2 py-1 text-xs focus:outline-none focus:ring-1 focus:ring-teal-500 bg-white';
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
  const cancelRef = useRef(false);
  const fileInputRef = useRef(null);

  // ── step 1: upload ──
  const handleFile = async (f) => {
    if (!f) return;
    setError('');
    setBusy(true);
    try {
      const data = await cesToolAPI.parse(f);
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

  // ── step 2: analyze ──
  const analyzeOne = useCallback(async (idx) => {
    const sc = parsed.candidates[idx];
    const dbId = cfg[idx].dbId;
    const db = parsed.dbCandidates.find(d => d.id === dbId);
    const set = (state, msg) => setProgress(p => ({ ...p, [idx]: { state, msg } }));
    try {
      const docs = [];
      const wanted = parsed.docFields.filter(df => docKeys.has(df.key));
      for (let i = 0; i < wanted.length; i++) {
        if (cancelRef.current) return;
        const df = wanted[i];
        if (!db.docs[df.key]) continue; // never submitted — AI is told it's absent via missing text
        set('working', `Reading ${df.label} (${i + 1}/${wanted.length})…`);
        try {
          const { arrayBuffer, mimeType, name } = await cesToolAPI.fetchDocument(dbId, df.key);
          const ex = await extractTextClientSide(arrayBuffer, mimeType, name || df.label);
          docs.push({ key: df.key, text: ex.text, insufficient: ex.insufficient, method: ex.method, error: ex.error });
        } catch (e) {
          docs.push({ key: df.key, text: '', insufficient: true, method: 'drive-fetch-error', error: e.response?.data?.message || e.message });
        }
      }
      if (cancelRef.current) return;
      set('working', 'AI is extracting CES data…');
      const { jobId } = await cesToolAPI.startExtract(dbId, docs);
      const started = Date.now();
      // eslint-disable-next-line no-constant-condition
      while (true) {
        if (cancelRef.current) return;
        if (Date.now() - started > 5 * 60 * 1000) throw new Error('Timed out waiting for the AI. Try again.');
        await new Promise(r => setTimeout(r, 3000));
        const s = await cesToolAPI.extractStatus(jobId);
        if (s.status === 'done') {
          setReviews(r => ({ ...r, [idx]: reviewFromAI(s.result) }));
          set('done', '');
          return;
        }
        if (s.status === 'error') throw new Error(s.message || 'AI extraction failed.');
      }
    } catch (e) {
      set('error', e.response?.data?.message || e.message || 'Failed.');
    }
  }, [parsed, cfg, docKeys]);

  const runAnalysis = async () => {
    cancelRef.current = false;
    // Seed non-analyzed candidates (keep/jkt/blank) so the review + export covers everyone.
    const seeded = {};
    parsed.candidates.forEach((sc, i) => {
      const h = cfg[i].handling;
      seeded[i] = h === 'jkt' ? emptyReview('jkt') : h === 'blank' ? emptyReview('blank') : reviewFromSheet(sc);
    });
    setReviews(seeded);
    setProgress(Object.fromEntries(toAnalyze.map(i => [i, { state: 'queued', msg: '' }])));
    setStep('analyze');
    for (const idx of toAnalyze) {
      if (cancelRef.current) break;
      // eslint-disable-next-line no-await-in-loop
      await analyzeOne(idx);
    }
  };

  const analysisFinished = step === 'analyze' && toAnalyze.every(i => ['done', 'error'].includes(progress[i]?.state));

  // ── review edits ──
  const upd = (idx, fn) => setReviews(r => ({ ...r, [idx]: fn(r[idx]) }));
  const updRow = (idx, section, id, patch) => upd(idx, rv => ({ ...rv, [section]: rv[section].map(x => (x.id === id ? { ...x, ...patch } : x)) }));
  const delRow = (idx, section, id) => upd(idx, rv => ({ ...rv, [section]: rv[section].filter(x => x.id !== id) }));
  const addRow = (idx, section, blank) => upd(idx, rv => ({ ...rv, mode: 'filled', [section]: [...rv[section], { id: nid(), include: true, issue: '', evidence: 'Added manually', ...blank }] }));

  // ── step 4: download ──
  const download = async () => {
    setBusy(true);
    setError('');
    try {
      const model = {
        cutoffDate: cutoff,
        candidates: parsed.candidates.map((sc, i) => toPayload(sc, reviews[i] || emptyReview('blank')))
      };
      const { blob, disposition } = await cesToolAPI.generate(file, model);
      const m = /filename="?([^";]+)"?/.exec(disposition);
      const name = m ? m[1] : 'CES filled.xlsx';
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url; a.download = name; document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
    } catch (e) {
      let msg = e.message;
      if (e.response?.data instanceof Blob) { try { msg = JSON.parse(await e.response.data.text()).message || msg; } catch { /* ignore */ } }
      setError(msg || 'Could not build the Excel file.');
    } finally {
      setBusy(false);
    }
  };

  const close = () => { cancelRef.current = true; onClose(); };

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
        <div className="flex-1 overflow-y-auto px-5 py-4">
          {error && <div className="mb-3 rounded-lg border border-red-200 bg-red-50 text-red-700 text-sm px-3 py-2">{error}</div>}

          {/* STEP 1 */}
          {step === 'upload' && !parsed && (
            <div className="max-w-xl mx-auto text-center py-8">
              <p className="text-sm text-gray-600 mb-4">
                Upload the position's Excel workbook (the one with the <b>CES</b> and <b>CER</b> sheets). It is read in memory only — <b>nothing is saved</b> on the server.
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
              <div className="rounded-xl border bg-teal-50/50 p-3 mb-4 text-sm">
                <div className="font-bold text-gray-800">{parsed.meta.position} <span className="font-normal text-gray-500">· SG {parsed.meta.salaryGrade} · {parsed.meta.office}</span></div>
                <div className="text-xs text-gray-500">Item No. {parsed.meta.itemNumber} · File: {parsed.fileName}</div>
              </div>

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
                                <Badge key={df.key} tone={db.docs[df.key] ? 'green' : 'red'}>{df.label.replace('Personal Data Sheet', 'PDS').replace('Work Experience Sheet', 'WES')}</Badge>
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
              <p className="text-sm text-gray-600 mb-3">Reading documents and extracting data. Keep this window open — one candidate at a time.</p>
              {toAnalyze.map(i => {
                const p = progress[i] || { state: 'queued' };
                return (
                  <div key={i} className="flex items-center justify-between border rounded-lg px-3 py-2 mb-2 text-sm">
                    <div>
                      <div className="font-medium">{parsed.candidates[i].name}</div>
                      {p.msg && <div className="text-xs text-gray-500">{p.msg}</div>}
                    </div>
                    {p.state === 'queued' && <Badge>Queued</Badge>}
                    {p.state === 'working' && <Loader2 className="w-4 h-4 animate-spin text-teal-600" />}
                    {p.state === 'done' && <CheckCircle2 className="w-5 h-5 text-green-600" />}
                    {p.state === 'error' && (
                      <div className="text-right">
                        <Badge tone="red">Failed</Badge>
                        <div className="text-[11px] text-red-600 max-w-xs">{p.msg}</div>
                        <button onClick={() => analyzeOne(i)} className="text-[11px] text-teal-700 font-semibold inline-flex items-center gap-1 mt-1"><RefreshCw className="w-3 h-3" />Retry</button>
                      </div>
                    )}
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
              {parsed.candidates.map((sc, idx) => {
                const rv = reviews[idx];
                if (!rv) return null;
                const open = openIdx === idx;
                const tot = totalsFor(rv, cutoff);
                const handling = cfg[idx]?.handling;
                return (
                  <div key={idx} className="border rounded-xl mb-3 overflow-hidden">
                    <button onClick={() => setOpenIdx(open ? null : idx)} className="w-full flex items-center justify-between px-3 py-2 bg-gray-50 hover:bg-gray-100 text-left">
                      <span className="flex items-center gap-2 text-sm font-semibold">
                        {open ? <ChevronDown className="w-4 h-4" /> : <ChevronRight className="w-4 h-4" />}
                        {sc.number}. {sc.name}
                        {handling === 'jkt' && <Badge>Did not take JKT</Badge>}
                        {(handling === 'blank') && <Badge tone="amber">Blank</Badge>}
                        {rv.fromAI && <Badge tone="blue">AI draft</Badge>}
                        {!rv.fromAI && rv.mode === 'filled' && <Badge tone="green">Existing</Badge>}
                        {progress[idx]?.state === 'error' && <Badge tone="red">AI failed</Badge>}
                      </span>
                      {rv.mode === 'filled' && <span className="text-xs text-gray-500">{tot.yrs} yrs · {tot.hrs} hrs</span>}
                    </button>

                    {open && rv.mode !== 'filled' && (
                      <div className="p-3 text-sm text-gray-600">
                        {rv.mode === 'jkt' ? 'This row will read “DID NOT TAKE THE JOB KNOWLEDGE TEST”.' : 'This candidate will be left blank.'}
                        {progress[idx]?.state === 'error' && <div className="text-red-600 text-xs mt-1">{progress[idx].msg}</div>}
                        <button onClick={() => addRow(idx, 'experience', { position: '', office: '', status: '', from: '', to: '', isOngoing: false })}
                          className="block mt-2 text-xs font-semibold text-teal-700">Fill in manually instead</button>
                      </div>
                    )}

                    {open && rv.mode === 'filled' && (
                      <div className="p-3">
                        {(rv.warnings.length > 0 || rv.unavailableDocs.length > 0) && (
                          <div className="rounded-lg bg-amber-50 border border-amber-200 p-2 text-xs text-amber-900 mb-2">
                            {rv.unavailableDocs.length > 0 && <div>Could not read: {rv.unavailableDocs.map(d => d.label).join(', ')}</div>}
                            {rv.warnings.map((w, i) => <div key={i}>• {w}</div>)}
                          </div>
                        )}

                        <SectionTitle>Present position</SectionTitle>
                        <div className="grid grid-cols-3 gap-2">
                          {['position', 'office', 'status'].map(k => (
                            <input key={k} className={inputCls} placeholder={k} value={rv.presentPosition[k]} onChange={e => upd(idx, r => ({ ...r, presentPosition: { ...r.presentPosition, [k]: e.target.value } }))} />
                          ))}
                        </div>

                        <SectionTitle onAdd={() => addRow(idx, 'education', { degree: '', yearOrUnits: '' })}>Educational attainment</SectionTitle>
                        {rv.education.map(e => (
                          <RowShell key={e.id} include={e.include} onToggle={() => updRow(idx, 'education', e.id, { include: !e.include })} onDelete={() => delRow(idx, 'education', e.id)} issue={e.issue} evidence={e.evidence} tone={e.issue ? 'amber' : ''}>
                            <div className="grid grid-cols-[1fr_9rem] gap-2">
                              <input className={inputCls} placeholder="Degree" value={e.degree} onChange={ev => updRow(idx, 'education', e.id, { degree: ev.target.value })} />
                              <input className={inputCls} placeholder="Year / no. of units" value={e.yearOrUnits} onChange={ev => updRow(idx, 'education', e.id, { yearOrUnits: ev.target.value })} />
                            </div>
                          </RowShell>
                        ))}

                        <SectionTitle onAdd={() => addRow(idx, 'experience', { position: '', office: '', status: '', from: '', to: '', isOngoing: false })}>Professional / work experience</SectionTitle>
                        {rv.experience.map(x => {
                          const yrs = yearsBetween(x.from, x.isOngoing ? cutoff : x.to);
                          const incomplete = !x.from || (!x.to && !x.isOngoing);
                          return (
                            <RowShell key={x.id} include={x.include} onToggle={() => updRow(idx, 'experience', x.id, { include: !x.include })} onDelete={() => delRow(idx, 'experience', x.id)} issue={x.issue || (incomplete ? 'Date missing — fill in From/To' : '')} evidence={x.evidence} tone={x.issue || incomplete ? 'amber' : ''}>
                              <div className="grid grid-cols-3 gap-2 mb-1">
                                <input className={inputCls} placeholder="Position" value={x.position} onChange={e => updRow(idx, 'experience', x.id, { position: e.target.value })} />
                                <input className={inputCls} placeholder="Office" value={x.office} onChange={e => updRow(idx, 'experience', x.id, { office: e.target.value })} />
                                <input className={inputCls} placeholder="Status" value={x.status} onChange={e => updRow(idx, 'experience', x.id, { status: e.target.value })} />
                              </div>
                              <div className="flex flex-wrap items-center gap-2">
                                <input type="date" className={inputCls + ' !w-36'} value={x.from} onChange={e => updRow(idx, 'experience', x.id, { from: e.target.value })} />
                                <span className="text-gray-400 text-xs">to</span>
                                <input type="date" className={inputCls + ' !w-36'} value={x.isOngoing ? cutoff : x.to} disabled={x.isOngoing} onChange={e => updRow(idx, 'experience', x.id, { to: e.target.value })} />
                                <label className="inline-flex items-center gap-1 text-xs"><input type="checkbox" className="accent-teal-600" checked={x.isOngoing} onChange={e => updRow(idx, 'experience', x.id, { isOngoing: e.target.checked })} />Present</label>
                                <span className="text-xs font-semibold text-gray-700">{yrs != null ? `${yrs} yrs` : '—'}</span>
                                {x.isGovernment === false && <Badge tone="gray">Non-government</Badge>}
                              </div>
                            </RowShell>
                          );
                        })}
                        <div className="text-xs font-semibold text-gray-700 text-right">Total experience: {tot.yrs} yrs</div>

                        <SectionTitle onAdd={() => addRow(idx, 'eligibility', { name: '' })}>Eligibility</SectionTitle>
                        {rv.eligibility.length === 0 && <div className="text-xs text-gray-500 mb-1">None found — the sheet will show “NONE”.</div>}
                        {rv.eligibility.map(e => (
                          <RowShell key={e.id} include={e.include} onToggle={() => updRow(idx, 'eligibility', e.id, { include: !e.include })} onDelete={() => delRow(idx, 'eligibility', e.id)} issue={e.issue} evidence={e.evidence} tone={e.issue ? 'amber' : ''}>
                            <input className={inputCls} value={e.name} onChange={ev => updRow(idx, 'eligibility', e.id, { name: ev.target.value })} />
                          </RowShell>
                        ))}

                        <SectionTitle onAdd={() => addRow(idx, 'trainings', { title: '', from: '', to: '', hours: '', kind: 'training', role: 'participant' })}>Training programs attended</SectionTitle>
                        {rv.trainings.map(t => {
                          const flag = t.role === 'speaker_or_facilitator' ? ['Speaker / facilitator — not training received', 'red']
                            : t.kind === 'orientation' ? ['Orientation — check if it counts', 'amber']
                            : t.kind === 'conference' ? ['Conference — check if it counts', 'amber']
                            : t.kind === 'self_paced_online' ? ['Self-paced / online', 'amber'] : null;
                          const noHrs = !Number(t.hours);
                          return (
                            <RowShell key={t.id} include={t.include} onToggle={() => updRow(idx, 'trainings', t.id, { include: !t.include })} onDelete={() => delRow(idx, 'trainings', t.id)}
                              issue={t.issue || (t.hoursEstimated ? 'Hours estimated — verify with certificate' : '') || (noHrs ? 'Hours not stated' : '')} evidence={t.evidence} tone={flag || noHrs || t.issue ? 'amber' : ''}>
                              <input className={inputCls + ' mb-1'} placeholder="Title" value={t.title} onChange={e => updRow(idx, 'trainings', t.id, { title: e.target.value })} />
                              <div className="flex flex-wrap items-center gap-2">
                                <input type="date" className={inputCls + ' !w-36'} value={t.from} onChange={e => updRow(idx, 'trainings', t.id, { from: e.target.value })} />
                                <span className="text-gray-400 text-xs">to</span>
                                <input type="date" className={inputCls + ' !w-36'} value={t.to} onChange={e => updRow(idx, 'trainings', t.id, { to: e.target.value })} />
                                <input type="number" min="0" className={inputCls + ' !w-20'} placeholder="Hrs" value={t.hours} onChange={e => updRow(idx, 'trainings', t.id, { hours: e.target.value })} />
                                <span className="text-xs text-gray-500">hrs</span>
                                {flag && <Badge tone={flag[1]}>{flag[0]}</Badge>}
                              </div>
                            </RowShell>
                          );
                        })}
                        <div className="text-xs font-semibold text-gray-700 text-right">Total training hours: {tot.hrs}</div>

                        <SectionTitle onAdd={() => addRow(idx, 'performance', { period: '', rating: '' })} addLabel="Add rating">Performance (IPCR)</SectionTitle>
                        {rv.performance.length === 0 && <div className="text-xs text-gray-500 mb-1">No IPCR rating found.</div>}
                        {rv.performance.map(p => (
                          <RowShell key={p.id} include={p.include} onToggle={() => updRow(idx, 'performance', p.id, { include: !p.include })} onDelete={() => delRow(idx, 'performance', p.id)} issue={p.issue} evidence={p.evidence} tone={p.issue ? 'amber' : ''}>
                            <div className="flex items-center gap-2">
                              <input className={inputCls} placeholder="Rating period" value={p.period} onChange={e => updRow(idx, 'performance', p.id, { period: e.target.value })} />
                              <input type="number" step="0.001" className={inputCls + ' !w-24'} placeholder="Rating" value={p.rating} onChange={e => updRow(idx, 'performance', p.id, { rating: e.target.value })} />
                              {p.adjectival && <Badge>{p.adjectival}</Badge>}
                            </div>
                          </RowShell>
                        ))}
                        <div className="flex items-center justify-end gap-3 text-xs mt-1">
                          <label className="inline-flex items-center gap-1"><input type="radio" className="accent-teal-600" checked={rv.perfMode === 'average'} onChange={() => upd(idx, r => ({ ...r, perfMode: 'average' }))} />Average of ticked</label>
                          <label className="inline-flex items-center gap-1"><input type="radio" className="accent-teal-600" checked={rv.perfMode === 'each'} onChange={() => upd(idx, r => ({ ...r, perfMode: 'each' }))} />List each</label>
                          <span className="font-semibold text-gray-700">Sheet will show: {performanceFinal(rv).join(', ') || '—'}</span>
                        </div>

                        <SectionTitle>Other info</SectionTitle>
                        <input className={inputCls} placeholder="N/A" value={rv.otherInfo} onChange={e => upd(idx, r => ({ ...r, otherInfo: e.target.value }))} />

                        {handling === 'analyze' && (
                          <button onClick={() => { setProgress(p => ({ ...p, [idx]: { state: 'queued', msg: '' } })); cancelRef.current = false; analyzeOne(idx); }}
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
          <div className="text-[11px] text-gray-500 hidden sm:block">Draft only — finalize manually in Excel. Uploaded file and extracted data are not stored.</div>
          <div className="flex items-center gap-2 ml-auto">
            {step === 'upload' && parsed && (
              <>
                <button onClick={() => { setParsed(null); setFile(null); }} className="px-3 py-1.5 text-sm rounded-lg border bg-white hover:bg-gray-100">Choose another file</button>
                {toAnalyze.length > 0 ? (
                  <button onClick={runAnalysis} disabled={docKeys.size === 0} className="inline-flex items-center gap-1.5 px-4 py-1.5 text-sm font-semibold rounded-lg bg-teal-600 text-white hover:bg-teal-700 disabled:opacity-50">
                    <Sparkles className="w-4 h-4" />Analyze {toAnalyze.length} candidate{toAnalyze.length > 1 ? 's' : ''}
                  </button>
                ) : (
                  <button onClick={() => { const seeded = {}; parsed.candidates.forEach((sc, i) => { const h = cfg[i].handling; seeded[i] = h === 'jkt' ? emptyReview('jkt') : h === 'blank' ? emptyReview('blank') : reviewFromSheet(sc); }); setReviews(seeded); setStep('review'); }}
                    className="px-4 py-1.5 text-sm font-semibold rounded-lg bg-teal-600 text-white hover:bg-teal-700">Continue to review</button>
                )}
              </>
            )}
            {step === 'analyze' && !analysisFinished && (
              <button onClick={() => { cancelRef.current = true; setStep('review'); }} className="px-3 py-1.5 text-sm rounded-lg border bg-white hover:bg-gray-100">Stop &amp; review what’s done</button>
            )}
            {step === 'analyze' && analysisFinished && (
              <button onClick={() => { setOpenIdx(toAnalyze[0] ?? 0); setStep('review'); }} className="px-4 py-1.5 text-sm font-semibold rounded-lg bg-teal-600 text-white hover:bg-teal-700">Review extracted data</button>
            )}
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