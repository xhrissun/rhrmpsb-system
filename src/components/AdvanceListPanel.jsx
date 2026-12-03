// src/components/AdvanceListPanel.jsx
//
// Advance List Tool: upload the advance list -> AI fills the blank PLACE OF
// ASSIGNMENT AND PRESENT POSITION cells -> check/edit -> download.

import React, { useState, useRef } from 'react';
import { X, Upload, Sparkles, Download, Loader2, ExternalLink, Square } from 'lucide-react';
import { cesToolAPI, advanceListAPI } from '../utils/api';
import { extractTextClientSide } from '../utils/clientTextExtraction';
import { classifyStatus, upper } from '../utils/cesRules';
import { withRetry, errorMessage } from '../utils/cesRetry';

const EXTRACT_OPTIONS = { maxChars: 100000, pageByPage: true, maxOcrPages: 15, formattedValues: true };
const SHORT = { personalDataSheet: 'PDS', workExperienceSheet: 'WES' };

// Filled values are remembered in this tab so a reload does not lose finished work.
const storeKey = (name) => `advanceList:${name}`;
const loadSaved = (name) => { try { return JSON.parse(sessionStorage.getItem(storeKey(name))) || {}; } catch { return {}; } };
const save = (name, v) => { try { sessionStorage.setItem(storeKey(name), JSON.stringify(v)); } catch { /* optional */ } };

export default function AdvanceListPanel({ onClose }) {
  const [file, setFile] = useState(null);
  const [data, setData] = useState(null);
  const [values, setValues] = useState({}); // personKey -> { text, note }
  const [status, setStatus] = useState({}); // personKey -> progress / error message
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const stopRef = useRef(false);

  const setValue = (name, key, v) => setValues(prev => { const next = { ...prev, [key]: v }; save(name, next); return next; });

  const upload = async (f) => {
    if (!f) return;
    setBusy('upload'); setError(''); setData(null); setStatus({});
    try {
      const d = await withRetry(() => advanceListAPI.parse(f));
      const saved = loadSaved(f.name);
      // Someone already filled on another row of the same file: copy it, no AI needed.
      for (const p of d.people) if (p.existing && !saved[p.key]) saved[p.key] = { text: p.existing, note: 'Copied from a filled row' };
      setFile(f); setData(d); setValues(saved);
    } catch (e) { setError(errorMessage(e)); }
    setBusy('');
  };

  const fillOne = async (p) => {
    const say = (msg) => setStatus(s => ({ ...s, [p.key]: msg }));
    const shouldStop = () => stopRef.current;
    const onWait = (n, secs) => say(`Busy — retrying in ${secs}s…`);
    try {
      const documents = [];
      const failed = [];
      for (const key of p.docs) {
        say(`Reading ${SHORT[key]}…`);
        try {
          const ex = await withRetry(async () => {
            const { arrayBuffer, mimeType, name } = await cesToolAPI.fetchDocument(p.candidateId, key);
            return extractTextClientSide(arrayBuffer, mimeType, name || SHORT[key], EXTRACT_OPTIONS);
          }, { onWait, shouldStop });
          if (ex.text && !ex.insufficient) documents.push({ key, text: ex.text }); else failed.push(SHORT[key]);
        } catch { failed.push(SHORT[key]); }
        if (shouldStop()) return say('');
      }
      if (!documents.length) throw new Error('PDS / WES could not be read — type it manually.');
      say('Asking AI…');
      const r = await withRetry(() => advanceListAPI.extract(p.candidateId, documents), { onWait, shouldStop });
      if (!r.position && !r.office) throw new Error(r.issue || 'No present position found.');
      const c = classifyStatus({ raw: r.status, position: r.position, office: r.office, isGovernment: r.isGovernment, govService: r.govService === 'not_stated' ? '' : r.govService });
      const text = upper([r.position, r.office, c.status].map(s => String(s || '').trim()).filter(Boolean).join(' | '));
      const note = [r.issue, c.note, failed.length ? `${failed.join(', ')} unreadable` : ''].filter(Boolean).join(' · ');
      setValue(file.name, p.key, { text, note });
      say('');
    } catch (e) {
      say(shouldStop() ? '' : errorMessage(e));
    }
  };

  const fillAll = async () => {
    stopRef.current = false;
    setBusy('fill');
    for (const p of data.people) {
      if (stopRef.current) break;
      if (p.candidateId && !values[p.key]?.text) await fillOne(p); // eslint-disable-line no-await-in-loop
    }
    setBusy('');
  };

  const fillSingle = async (p) => { stopRef.current = false; setBusy('fill'); await fillOne(p); setBusy(''); };

  const download = async () => {
    setBusy('download'); setError('');
    try {
      const rows = data.people.flatMap(p => p.rows.filter(r => !r.existing).map(r => ({ sheet: r.sheet, row: r.row, text: values[p.key]?.text || '' }))).filter(r => r.text.trim());
      const blob = await advanceListAPI.generate(file, rows);
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url; a.download = `${file.name.replace(/\.xlsx$/i, '')} - filled.xlsx`;
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (e) { setError(errorMessage(e)); }
    setBusy('');
  };

  const people = data?.people || [];
  const done = people.filter(p => values[p.key]?.text?.trim());
  const doneRows = done.reduce((n, p) => n + p.blanks, 0);
  const btn = 'inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold text-white disabled:opacity-40';

  return (
    <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-3">
      <div className="bg-white rounded-xl shadow-xl w-full max-w-5xl h-[92vh] flex flex-col">
        <div className="flex items-center justify-between px-4 py-3 border-b">
          <h2 className="font-bold text-gray-800">Advance List Tool</h2>
          <button onClick={() => { stopRef.current = true; onClose(); }} aria-label="Close"><X className="w-5 h-5 text-gray-500" /></button>
        </div>
        <div className="flex flex-wrap items-center gap-2 px-4 py-2 border-b">
          <label className={`${btn} bg-slate-600 cursor-pointer ${busy ? 'opacity-40 pointer-events-none' : ''}`}>
            <Upload className="w-3.5 h-3.5" />Upload .xlsx
            <input type="file" accept=".xlsx" className="hidden" onChange={e => { upload(e.target.files[0]); e.target.value = ''; }} />
          </label>
          {data && <>
            {busy === 'fill'
              ? <button className={`${btn} bg-red-600`} onClick={() => { stopRef.current = true; }}><Square className="w-3.5 h-3.5" />Stop</button>
              : <button className={`${btn} bg-teal-600`} disabled={!!busy} onClick={fillAll}><Sparkles className="w-3.5 h-3.5" />Fill blanks with AI</button>}
            <button className={`${btn} bg-blue-600`} disabled={!!busy && busy !== 'fill' || !done.length} onClick={download}><Download className="w-3.5 h-3.5" />Download filled</button>
            <span className="text-xs text-gray-600">{doneRows} of {data.blankRows} blank rows ready · {done.length} of {people.length} people</span>
          </>}
          {busy && <Loader2 className="w-4 h-4 animate-spin text-gray-500" />}
        </div>
        {error && <div className="mx-4 mt-2 text-xs text-red-700 bg-red-50 rounded p-2">{error}</div>}
        <div className="flex-1 overflow-auto px-4 py-2">
          {!data && <p className="text-sm text-gray-500 mt-4">Upload the advance list. Only blank “Place of Assignment and Present Position” cells are filled. Filled rows and Date of Last Promotion are left alone.</p>}
          {data && !people.length && <p className="text-sm text-gray-500 mt-4">No blank rows. Nothing to fill.</p>}
          {people.map(p => (
            <div key={p.key} className="border-b py-2">
              <div className="flex flex-wrap items-center gap-2 text-xs">
                <span className="font-bold text-gray-800">{p.name}</span>
                <span className="text-gray-400">{p.blanks} row{p.blanks > 1 ? 's' : ''}</span>
                {Object.entries(p.links).map(([k, url]) => (
                  <a key={k} href={url} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 text-teal-700 font-semibold"><ExternalLink className="w-3 h-3" />{SHORT[k]}</a>
                ))}
                {!p.candidateId && <span className="text-red-600">No matching candidate with PDS/WES — type manually</span>}
                {p.candidateId && <button className="text-blue-700 font-semibold disabled:opacity-40" disabled={!!busy} onClick={() => fillSingle(p)}>{values[p.key]?.text ? 'Redo' : 'Fill'}</button>}
                {status[p.key] && <span className="text-amber-700">{status[p.key]}</span>}
              </div>
              <input
                className="uppercase placeholder:normal-case mt-1 w-full border border-gray-300 rounded px-2 py-1 text-xs"
                placeholder="Position | Office | Status"
                value={values[p.key]?.text || ''}
                onChange={e => setValue(file.name, p.key, { ...values[p.key], text: e.target.value })}
              />
              {values[p.key]?.note && <div className="text-[11px] text-amber-800 mt-0.5">{values[p.key].note}</div>}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}