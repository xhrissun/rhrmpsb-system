// src/utils/cesRules.js
//
// The Secretariat's CES encoding rules, applied in code so they do not depend
// on the AI following instructions. Pure functions only (no React, no DOM).

export const GOV_STATUSES = ['PERMANENT', 'CASUAL', 'CONTRACTUAL', 'TEMPORARY', 'COTERMINOUS'];
export const STATUS_OPTIONS = [...GOV_STATUSES, 'PRIVATE'];

export const upper = (v) => String(v ?? '').toLocaleUpperCase('en-PH');

const clean = (v) => upper(v).replace(/\./g, '').replace(/[_\s]+/g, ' ').trim();

// ─── status of appointment ────────────────────────────────────────────────────

const COS_RE = /\bJOB[- ]?ORDER\b|\bCONTRACT[- ]OF[- ]SERVICE\b|\bCONTRACT FOR SERVICE\b|\bCOS\b|\bJO\b|\bMOA\b|\bSERVICE CONTRACT(OR)?\b/;

function govStatusIn(s) {
  if (/\bPERM(ANENT)?\b/.test(s)) return 'PERMANENT';
  if (/\bCASUAL\b|\bCAS\b/.test(s)) return 'CASUAL';
  if (/\bCONTRACTUAL\b|\bCONTRACT[- ]?PS\b|\bCONT\b/.test(s)) return 'CONTRACTUAL';
  return '';
}

// Other kinds of government appointment: shown as what they are, never PRIVATE.
const OTHER_APPOINTMENTS = [
  [/TEMPORARY|\bTEMP\b/, 'TEMPORARY'],
  [/CO[- ]?TERM/, 'COTERMINOUS'],
  [/ELECTIVE|ELECTED/, 'ELECTIVE'],
  [/SUBSTITUTE/, 'SUBSTITUTE'],
  [/PROVISIONAL/, 'PROVISIONAL']
];
// Engagements that are not government service even inside a government office.
const NOT_SERVICE_RE = /CONSULTANT|CONSULTANCY|VOLUNTEER|\bINTERN(SHIP)?\b|STUDENT|\bOJT\b|APPRENTICE|TRAINEE/;

// ─── government employer ──────────────────────────────────────────────────────

// Offices recognised as government regardless of what the AI concluded.
const GOV_OFFICE_RE = new RegExp([
  'DENR', 'DEPARTMENT OF ENVIRONMENT', 'ENVIRONMENT AND NATURAL RESOURCES', 'PENRO', 'CENRO', 'NAMRIA',
  'MINES AND GEOSCIENCES BUREAU', 'ENVIRONMENTAL MANAGEMENT BUREAU', 'BIODIVERSITY MANAGEMENT BUREAU',
  'FOREST MANAGEMENT BUREAU', 'LAND MANAGEMENT BUREAU', 'ECOSYSTEMS RESEARCH',
  'DEPARTMENT OF (AGRICULTURE|AGRARIAN|EDUCATION|HEALTH|FINANCE|JUSTICE|LABOR|TOURISM|TRADE|SCIENCE|SOCIAL WELFARE|PUBLIC WORKS|THE INTERIOR|INTERIOR|BUDGET|TRANSPORTATION|ENERGY|NATIONAL DEFENSE|FOREIGN AFFAIRS|INFORMATION AND|HUMAN SETTLEMENTS|MIGRANT)',
  'DEPED', 'DPWH', 'DILG', 'DSWD', 'DOST', 'BFAR', 'BUREAU OF (INTERNAL REVENUE|CUSTOMS|FISHERIES|PLANT INDUSTRY|ANIMAL INDUSTRY|FIRE|JAIL)',
  'COMMISSION ON (AUDIT|ELECTIONS|HIGHER EDUCATION|HUMAN RIGHTS)', 'CIVIL SERVICE COMMISSION', 'PHILIPPINE STATISTICS AUTHORITY',
  'NATIONAL IRRIGATION ADMINISTRATION', 'LAGUNA LAKE DEVELOPMENT AUTHORITY', 'PHILIPPINE COCONUT AUTHORITY', 'NATIONAL COMMISSION ON INDIGENOUS',
  'LGU', 'LOCAL GOVERNMENT UNIT', '(MUNICIPAL|CITY|PROVINCIAL|BARANGAY) GOVERNMENT', 'GOVERNMENT OF (THE )?(PROVINCE|CITY|MUNICIPALITY)',
  'MUNICIPALITY OF', 'PROVINCE OF', 'SANGGUNIANG?', 'OFFICE OF THE (PRESIDENT|VICE PRESIDENT|OMBUDSMAN|MAYOR|GOVERNOR|PROVINCIAL|CITY|MUNICIPAL)',
  'STATE (UNIVERSITY|COLLEGE)', 'UNIVERSITY OF THE PHILIPPINES'
].map(x => `\\b(?:${x})\\b`).join('|'));
// "ABC Corp - DENR project contractor" is not a government office.
const PRIVATE_FIRM_RE = /\b(INC|INCORPORATED|CORP|CORPORATION|COMPANY|CO|LTD|LLC|OPC|ENTERPRISES?|FOUNDATION|COOPERATIVE|AGENCY SERVICES|MANPOWER)\b/;

export function isGovernmentOffice(office) {
  const s = clean(office).replace(/-/g, ' ');
  return GOV_OFFICE_RE.test(s) && !PRIVATE_FIRM_RE.test(s);
}

// Returns { status, note }. status is a government appointment status, PRIVATE,
// or '' when it is government work whose status could not be determined.
// A government job is PRIVATE only when the documents show an engagement that is
// not government service (job order, contract of service, consultant, etc.).
export function classifyStatus({ raw = '', position = '', office = '', isGovernment, govService = '' } = {}) {
  let s = clean(raw);
  if (/^(N\/?A|NONE|NOT STATED|-+)$/.test(s)) s = '';
  if (s === 'PRIVATE') s = ''; // says nothing about the appointment itself
  // Some WES entries only state it beside the title: "FOREST RANGER (CASUAL)".
  if (!s) {
    const tag = /\(([^)]*)\)/g;
    const pos = clean(position);
    let m;
    while ((m = tag.exec(pos))) {
      if (COS_RE.test(m[1]) || govStatusIn(m[1]) || OTHER_APPOINTMENTS.some(([re]) => re.test(m[1]))) { s = m[1]; break; }
    }
    if (!s && /\bJOB[- ]ORDER\b|\bCONTRACT OF SERVICE\b/.test(pos)) s = 'JOB ORDER';
  }

  if (COS_RE.test(s)) return { status: 'PRIVATE', note: `Document says "${s}" — not government service, so shown as PRIVATE` };

  const gs = String(govService || '').toUpperCase().charAt(0); // Y | N | ''
  const knownGov = isGovernmentOffice(office);
  const government = knownGov || isGovernment === true || (gs === 'Y' && isGovernment !== false);

  if (!government) {
    if (isGovernment === false) {
      if (gs === 'Y') return { status: '', note: 'Gov\'t Service is "Y" but employer looks private — check PDS' };
      return { status: 'PRIVATE', note: '' };
    }
    if (gs === 'N') return { status: 'PRIVATE', note: '' };
  }

  // Government employer (or employer type unknown) from here on.
  if (NOT_SERVICE_RE.test(s)) return { status: 'PRIVATE', note: `Document says "${s}" — not government service, so shown as PRIVATE` };

  const found = govStatusIn(s) || OTHER_APPOINTMENTS.find(([re]) => re.test(s))?.[1] || '';
  // The Y/N column is easy to misread (especially by OCR), so it never overrides
  // a written appointment status or turns a government office into PRIVATE.
  const flagNote = gs === 'N' ? 'Gov\'t Service reads "N" for a government office — verify in PDS (if Job Order/COS, choose PRIVATE)' : '';
  if (found) return { status: found, note: flagNote };
  if (/\bREGULAR\b/.test(s) && government) {
    return { status: 'PERMANENT', note: 'Document says "REGULAR" — confirm it is a permanent appointment' };
  }
  return { status: '', note: flagNote || (s ? `Unrecognized status "${s}" — check PDS` : 'Status not detected — check PDS work experience and WES') };
}

// ─── eligibility ──────────────────────────────────────────────────────────────

// Order matters: the more specific pattern must come first.
const ELIGIBILITY_RULES = [
  [/BARANGAY HEALTH WORKER|\bBHW\b|RA ?7883/, 'BARANGAY HEALTH WORKER ELIGIBILITY'],
  [/BARANGAY NUTRITION|\bBNS\b|PD ?1569/, 'BARANGAY NUTRITION SCHOLAR ELIGIBILITY'],
  [/BARANGAY|\bBOE\b/, 'BARANGAY OFFICIAL ELIGIBILITY'],
  [/HONOR GRADUATE|PD ?907/, 'HONOR GRADUATE ELIGIBILITY (PD 907)'],
  [/DRIVER'?S? LICEN[SC]E/, "DRIVER'S LICENSE"],
  [/SKILLS? ELIGIBILITY|\bMC ?(NO )?11\b/, 'SKILLS ELIGIBILITY (CSC MC 11)'],
  [/CAREER (SERVICE )?EXECUTIVE|\bCESE?\b|\bCSEE\b/, 'CAREER SERVICE EXECUTIVE ELIGIBILITY'],

  [/AGRICULTUR\w*( AND | & )BIO-? ?SYSTEMS? ENGIN/, 'AGRICULTURAL AND BIOSYSTEMS ENGINEER'],
  [/AGRICULTURAL ENGIN/, 'AGRICULTURAL ENGINEER'],
  [/FISHER(Y|IES)/, 'FISHERIES PROFESSIONAL'],
  [/AGRICULTUR/, 'AGRICULTURIST'],
  [/FOREST(ER|RY)S?\b/, 'FORESTER'],
  [/ENVIRONMENTAL PLANN/, 'ENVIRONMENTAL PLANNER'],
  [/GEODETIC/, 'GEODETIC ENGINEER'],
  [/GEOLOG/, 'GEOLOGIST'],
  [/MINING ENGIN/, 'MINING ENGINEER'],
  [/METALLURGICAL ENGIN/, 'METALLURGICAL ENGINEER'],
  [/CHEMICAL ENGIN/, 'CHEMICAL ENGINEER'],
  [/CHEMICAL TECHNICIAN/, 'CHEMICAL TECHNICIAN'],
  [/\bCHEMIST/, 'CHEMIST'],
  [/CIVIL ENGIN/, 'CIVIL ENGINEER'],
  [/SANITARY ENGIN/, 'SANITARY ENGINEER'],
  [/MECHANICAL ENGIN/, 'MECHANICAL ENGINEER'],
  [/ELECTRONICS( AND COMMUNICATIONS?)? ENGIN/, 'ELECTRONICS ENGINEER'],
  [/ELECTRICAL ENGIN/, 'ELECTRICAL ENGINEER'],
  [/MASTER ELECTRICIAN/, 'REGISTERED MASTER ELECTRICIAN'],
  [/MASTER PLUMBER/, 'MASTER PLUMBER'],
  [/LANDSCAPE ARCHITECT/, 'LANDSCAPE ARCHITECT'],
  [/ARCHITECT(URE)?\b/, 'ARCHITECT'],
  [/CERTIFIED PUBLIC ACCOUNTANT|\bCPA\b|ACCOUNTAN(CY|T)/, 'CERTIFIED PUBLIC ACCOUNTANT'],
  [/PROFESSIONAL TEACHER|\bLET\b|\bPBET\b|LICEN[SC]URE (EXAM\w* )?FOR TEACHERS/, 'PROFESSIONAL TEACHER'],
  [/PSYCHOMETRI/, 'PSYCHOMETRICIAN'],
  [/PSYCHOLOG/, 'PSYCHOLOGIST'],
  [/LIBRARIAN/, 'LIBRARIAN'],
  [/SOCIAL WORK/, 'SOCIAL WORKER'],
  [/CRIMINOLOG/, 'CRIMINOLOGIST'],
  [/VETERINAR/, 'VETERINARIAN'],
  [/MIDWIFE|MIDWIFERY/, 'MIDWIFE'],
  [/\bNURS(E|ING)\b/, 'NURSE'],
  [/MEDICAL TECHNOLOG/, 'MEDICAL TECHNOLOGIST'],
  [/\bBAR\b|ATTORNEY|\bLAWYER/, 'BAR'],

  [/SUB[- ]?PROF/, 'CS SUB-PROFESSIONAL'],
  [/(CAREER SERVICE|CIVIL SERVICE|\bCSC?\b|\bCSE\b|\bCSP\b).*PROFESSIONAL|PROFESSIONAL.*(CAREER SERVICE|CIVIL SERVICE)|^(CS )?PROFESSIONAL( ELIGIBILITY| LEVEL)?$|SECOND[- ]LEVEL ELIGIBILITY/, 'CS PROFESSIONAL']
];

// Returns { name, recognized }.
export function standardizeEligibility(value) {
  const s = clean(value);
  if (!s) return { name: '', recognized: true };
  if (s === 'NONE' || s === 'N/A') return { name: 'NONE', recognized: true };
  const hit = ELIGIBILITY_RULES.find(([re]) => re.test(s));
  return hit ? { name: hit[1], recognized: true } : { name: upper(value).trim(), recognized: false };
}

// ─── IPCR ─────────────────────────────────────────────────────────────────────

const RATING_RE = /^\d{1,2}(\.\d{1,10})?$/;

// Keeps the rating as the exact string printed on the form ("4.500" stays "4.500").
export function ratingString(v) {
  const s = String(v ?? '').trim();
  return RATING_RE.test(s) && Number(s) > 0 ? s : '';
}

// Average using integer arithmetic. Never rounds: a non-terminating result
// (possible with 3+ ratings) is cut off, not rounded up.
export function exactAverage(values) {
  const list = values.map(ratingString).filter(Boolean);
  if (!list.length) return '';
  if (list.length === 1) return list[0];
  const decimals = list.map(s => (s.split('.')[1] || '').length);
  const maxDec = Math.max(...decimals);
  const scaled = list.map((s, i) => BigInt(s.replace('.', '')) * 10n ** BigInt(maxDec - decimals[i]));
  const places = Math.min(10, maxDec + 3);
  const q = (scaled.reduce((a, b) => a + b, 0n) * 10n ** BigInt(places - maxDec)) / BigInt(list.length);
  const digits = q.toString().padStart(places + 1, '0');
  const frac = digits.slice(-places).replace(/0+$/, '').padEnd(maxDec, '0');
  return frac ? `${digits.slice(0, -places)}.${frac}` : digits.slice(0, -places);
}

// IPCR counts only for someone with an ongoing PERMANENT or CASUAL job.
export const IPCR_STATUSES = ['PERMANENT', 'CASUAL'];
export const isIpcrEligible = (experience = []) =>
  experience.some(x => x.include !== false && x.isOngoing && IPCR_STATUSES.includes(upper(x.status).trim()));

// ─── IPCR: the Final Average Rating, located by its label ─────────────────────

// Tolerates common OCR slips (I read as 1 or l). "|" is a table-column break.
const FINAL_LABEL_RE = /F[I1L]NA[L1I][\s|:]*(?:(?:AVERAGE|AVE\.?)(?:[\s|]*(?:NUMERICAL[\s|]*)?RAT[I1L]NG)?|(?:NUMERICAL[\s|]*)?RAT[I1L]NG)/i;
// A rating has a decimal point, is 1 to 5, and is not a weight such as "4.5%".
const RATING_TOKEN_RE = /(?<![\d.,])[1-5]\.\d{1,10}(?![\d%]|\.\d|\s*%)/g;
const ratingTokens = (s) => (String(s).match(RATING_TOKEN_RE) || []).filter(v => Number(v) <= 5);
// A neighbouring line counts only if it is basically just the value (and its adjective).
const isValueLine = (s) => String(s)
  .replace(RATING_TOKEN_RE, '')
  .replace(/OUTSTANDING|VERY\s+SATISFACTORY|UNSATISFACTORY|SATISFACTORY|POOR|ADJECTIVAL|NUMERICAL|RATING/gi, '')
  .replace(/[^A-Za-z]/g, '').length <= 3;

// Returns one entry per labelled place:
// { page, line, values: [ratings found there], value: '' if none or ambiguous }
export function findFinalAverageRatings(text) {
  const lines = String(text || '').split('\n');
  const out = [];
  let page = null;
  for (let i = 0; i < lines.length; i++) {
    const marker = /^\[Page (\d+)\]$/.exec(lines[i].trim());
    if (marker) { page = Number(marker[1]); continue; }
    const label = FINAL_LABEL_RE.exec(lines[i]);
    if (!label) continue;
    let source = lines[i];
    let values = ratingTokens(lines[i].slice(label.index + label[0].length));
    if (!values.length) values = ratingTokens(lines[i].slice(0, label.index));
    // The value may sit just below the label, or just above it (centred table cell).
    for (const offset of [1, 2, -1]) {
      if (values.length) break;
      const near = lines[i + offset];
      if (near != null && isValueLine(near) && ratingTokens(near).length) {
        values = ratingTokens(near);
        source = offset > 0 ? `${lines[i]} / ${near}` : `${near} / ${lines[i]}`;
      }
    }
    if (!values.length) continue; // e.g. the label mentioned in a sentence
    const unique = [...new Set(values)];
    out.push({ page, line: source.replace(/\s+/g, ' ').trim().slice(0, 200), values: unique, value: unique.length === 1 ? unique[0] : '' });
  }
  return out;
}

const sameNumber = (a, b) => Number(a) === Number(b);

// Reconciles what the AI reported with the labelled values in the document.
// A rating is pre-ticked ONLY when it is the value beside the label; otherwise
// the reviewer has to open the IPCR and tick it.
// ai: [{ period, rating, adjectival, issue, evidence }] most recent first.
export function resolveIpcrRatings(ai = [], text = '', { ocr = false } = {}) {
  const found = findFinalAverageRatings(text);
  const clearValues = [...new Set(found.map(f => f.value).filter(Boolean))];
  const claimed = new Set();
  const note = (...n) => n.filter(Boolean).join(' · ');
  const ocrNote = ocr ? 'Read from a scan (OCR) — compare every digit' : '';
  const where = (f) => `Beside "Final Average Rating"${f.page ? ` (page ${f.page})` : ''}: ${f.line}`;

  const rows = ai.map(p => {
    const rating = ratingString(p.rating);
    // Prefer the document's own digits ("4.500", not the AI's "4.5").
    const hit = rating ? found.find(f => f.value && sameNumber(f.value, rating)) : null;
    if (hit) claimed.add(hit.value);
    let issue = p.issue || '';
    if (rating && !hit) {
      issue = note(issue, clearValues.length
        ? `NOT the value beside "Final Average Rating" (document shows ${clearValues.join(', ')}) — not applied`
        : '"Final Average Rating" value could not be confirmed in the text — open the IPCR, then tick if correct');
    }
    return {
      period: p.period || '', adjectival: p.adjectival || '', rating: hit ? hit.value : rating,
      verified: !!hit, issue: note(issue, hit ? ocrNote : ''), evidence: hit ? where(hit) : (p.evidence || '')
    };
  }).filter(r => r.rating);

  // Labelled values the AI missed.
  for (const f of found) {
    if (!f.value || claimed.has(f.value)) continue;
    claimed.add(f.value);
    rows.push({ period: '', adjectival: '', rating: f.value, verified: true, missedByAi: true, issue: note('Period not identified by AI', ocrNote), evidence: where(f) });
  }

  // Pre-tick the latest rating only. Never fall back to an older one.
  let tick = -1;
  if (rows.length && rows[0].verified && !rows[0].missedByAi) tick = 0;
  else if (!ai.some(p => ratingString(p.rating)) && clearValues.length === 1) tick = rows.findIndex(r => r.verified);
  return rows.map((r, i) => ({ ...r, include: i === tick }));
}

// ─── trainings: PDS entries versus Certificates ───────────────────────────────

const GENERIC_WORDS = new Set(['TRAINING', 'SEMINAR', 'WORKSHOP', 'ORIENTATION', 'CONFERENCE', 'COURSE', 'PROGRAM', 'PROGRAMME', 'CERTIFICATE', 'WITH', 'FROM', 'THAT', 'THIS']);
const wordsOf = (s) => upper(s).replace(/[^A-Z0-9]+/g, ' ').split(' ').filter(Boolean);
const keyWords = (title) => [...new Set(wordsOf(title).filter(w => w.length >= 4 && !GENERIC_WORDS.has(w)))];

// Best single page: share of the title's distinctive words that appear on it.
export function findTitleOnPages(title, text) {
  const words = keyWords(title);
  if (!words.length || !text) return { score: 0, page: null, words: words.length };
  const parts = String(text).split(/^\[Page (\d+)\]$/m);
  const pages = parts.length > 1
    ? Array.from({ length: (parts.length - 1) / 2 }, (_, i) => ({ page: Number(parts[2 * i + 1]), text: parts[2 * i + 2] }))
    : [{ page: null, text }];
  let best = { score: 0, page: null, words: words.length };
  for (const p of pages) {
    const have = new Set(wordsOf(p.text));
    const score = words.filter(w => have.has(w)).length / words.length;
    if (score > best.score) best = { score, page: p.page, words: words.length };
  }
  return best;
}

// training: { source: 'pds'|'certificate'|'both', title, certificateTitle }
// certs: { available, incomplete, text }
// Returns { certStatus, certNote }. certStatus:
//   ''             not a PDS training, nothing to check
//   'found'        certificate located
//   'missing'      listed in PDS, no certificate found
//   'check'        uncertain, reviewer should look
//   'unverifiable' no readable Certificates file
export function checkCertificate(training, certs) {
  if (training.source === 'certificate') return { certStatus: '', certNote: '' };
  if (!certs.available) return { certStatus: 'unverifiable', certNote: 'No readable Certificates file — cannot verify' };
  const onPage = (m) => (m.page ? ` (page ${m.page})` : '');
  if (training.source === 'both') {
    const quoted = findTitleOnPages(training.certificateTitle || training.title, certs.text);
    return quoted.score >= 0.6
      ? { certStatus: 'found', certNote: `Certificate found${onPage(quoted)}` }
      : { certStatus: 'check', certNote: 'AI reports a certificate, but its title was not located in the Certificates text — verify' };
  }
  const similar = findTitleOnPages(training.title, certs.text);
  if (similar.words >= 3 && similar.score >= 0.8) {
    return { certStatus: 'check', certNote: `AI found no certificate, but similar wording is in the Certificates file${onPage(similar)} — verify` };
  }
  if (certs.incomplete) return { certStatus: 'check', certNote: 'No certificate found, but the Certificates file was not read completely — verify' };
  return { certStatus: 'missing', certNote: 'In PDS but NOT found in the Certificates' };
}

export const needsCertificateWarning = (t) => ['missing', 'check', 'unverifiable'].includes(t.certStatus);
// ─── MSPP scoring (DENR Merit Selection and Promotion Plan, 2019 — Section F) ──
// Criteria computed from CES data (max points): Education 12, Performance 30,
// Training 8, Experience 15. Written exam, psychosocial, potential and awards
// come from elsewhere and are NOT computed here.
//
// Education / training / experience only earn points IN EXCESS of the minimum
// in the position's Qualification Standards (QS).

export const MSPP_MAX = { education: 12, performance: 30, training: 8, experience: 15 };

// level = how far above a bachelor's degree the attainment sits, to compare with the QS requirement.
export const EDU_OPTIONS = [
  { key: 'none',              label: 'No points (nothing in excess of the minimum)', pts: 0,  level: 0 },
  { key: 'bachelor',          label: "Bachelor's degree",                              pts: 3,  level: 1 },
  { key: 'certificate',       label: 'Certificate / Diploma course',                   pts: 5,  level: 1.5 },
  { key: 'master_lt12',       label: "Master's — less than 12 units",                  pts: 1,  level: 1.6 },
  { key: 'master_12',         label: "Master's — 12 to 23 units",                      pts: 3,  level: 1.6 },
  { key: 'master_24',         label: "Master's — 24 to 35 units",                      pts: 6,  level: 1.6 },
  { key: 'master_36',         label: "Master's — 36 units or more",                    pts: 9,  level: 1.6 },
  { key: 'master',            label: "Master's degree (completed)",                    pts: 10, level: 2 },
  { key: 'doctoral_lt25',     label: 'Doctoral — less than 25% of units completed',    pts: 6,  level: 2.6 },
  { key: 'doctoral_25_75',    label: 'Doctoral — 25% to 75% of units completed',       pts: 8,  level: 2.6 },
  { key: 'doctoral_gt75',     label: 'Doctoral — more than 75% of units completed',    pts: 10, level: 2.6 },
  { key: 'doctoral',          label: 'Doctoral degree (completed)',                    pts: 12, level: 3 }
];
const EDU_BY_KEY = Object.fromEntries(EDU_OPTIONS.map(o => [o.key, o]));
export const EDU_REQUIRED_LEVELS = [
  { level: 0, label: 'Below bachelor (e.g. 2 years college)' },
  { level: 1, label: "Bachelor's degree" },
  { level: 2, label: "Master's degree" },
  { level: 3, label: 'Doctoral degree' }
];

const round2 = (n) => Math.round((n + Number.EPSILON) * 100) / 100;

// Minimums written in the workbook's QS cells (CES!M4..M7). null = could not be read -> reviewer types it.
export function parseQsMinimums(qs = {}) {
  const none = (s) => /\b(none|n\/a|not required|no\s+\w*\s*required)\b/i.test(s);
  const exp = String(qs.experience || '').trim();
  const trn = String(qs.training || '').trim();
  const edu = String(qs.education || '').trim();

  let years = null;
  if (exp) {
    if (none(exp)) years = 0;
    else {
      const y = /(\d+(?:\.\d+)?)\s*\)?\s*(?:years?|yrs?)/i.exec(exp);
      const m = /(\d+(?:\.\d+)?)\s*\)?\s*months?/i.exec(exp);
      if (y) years = Number(y[1]);
      else if (m) years = round2(Number(m[1]) / 12);
    }
  }
  let hours = null;
  if (trn) {
    if (none(trn)) hours = 0;
    else {
      const h = /(\d+(?:\.\d+)?)\s*\)?\s*(?:hours?|hrs?)/i.exec(trn);
      if (h) hours = Number(h[1]);
    }
  }
  const eduLevel = /doctor|ph\.?\s?d/i.test(edu) ? 3 : /master/i.test(edu) ? 2 : /bachelor/i.test(edu) ? 1 : 0;
  return { years, hours, eduLevel };
}

// One education row ("degree" + "year graduated or no. of units") -> rubric option, or a request for input.
function classifyEducationRow(degree, yearOrUnits) {
  const t = upper(degree);
  const y = String(yearOrUnits ?? '').trim();
  const level = /DOCTOR|PH\.?\s?D\b|\bED\.?\s?D\b|\bDPA\b|\bDBA\b/.test(t) ? 'doctoral'
    : /MASTER|\b(MA|MS|MSC|MPA|MBA|MAED|MPS|MM|MAT|MDM|MFM)\b|\bM\.\s?[AS]\./.test(t) ? 'master'
    : /BACHELOR|\bB\.\s?S\.|\b(AB|BA|BS[A-Z]{0,6}|BEED|BSED)\b/.test(t) ? 'bachelor'
    : /DIPLOMA|CERTIFICATE|ASSOCIATE|VOCATIONAL|TWO[- ]YEAR/.test(t) ? 'certificate'
    : '';
  if (!level) return { key: null, note: 'Degree level not recognized' };

  const isYear = /^(19|20)\d{2}$/.test(y);
  const text = `${t} ${upper(y)}`;
  const unitsIn = /(\d+(?:\.\d+)?)\s*UNITS?/.exec(text);
  const unitsNum = unitsIn ? Number(unitsIn[1]) : (!isYear && /^\d+(\.\d+)?$/.test(y) && Number(y) > 0 && Number(y) <= 250 ? Number(y) : null);
  const partial = unitsNum != null || /\bUNITS?\b|ON-?GOING|\bCAR\b|NON-?GRAD|NOT YET GRAD|THESIS/.test(text);

  if (level === 'bachelor' || level === 'certificate') return { key: partial && level === 'bachelor' ? null : level, note: partial && level === 'bachelor' ? 'Bachelor shown with units only — not counted as completed' : '' };
  if (level === 'master') {
    if (!partial) return { key: 'master', note: '' };
    if (unitsNum == null) return { key: null, note: "Master's units not stated" };
    return { key: unitsNum >= 36 ? 'master_36' : unitsNum >= 24 ? 'master_24' : unitsNum >= 12 ? 'master_12' : 'master_lt12', note: '' };
  }
  // doctoral
  if (!partial) return { key: 'doctoral', note: '' };
  return { key: null, note: 'Doctoral units: choose the % of total units completed', needsInput: true };
}

// Highest education IN EXCESS of the QS requirement. `override` (an EDU_OPTIONS key) wins when set.
export function scoreEducation(rows = [], requiredLevel = 1, override = '') {
  const detected = rows.map(r => ({ degree: r.degree, ...classifyEducationRow(r.degree, r.yearOrUnits) }));
  const notes = detected.filter(d => d.note).map(d => `${d.degree}: ${d.note}`);
  const needsInput = detected.some(d => d.needsInput);
  let pick = EDU_BY_KEY.none;
  for (const d of detected) {
    const o = d.key && EDU_BY_KEY[d.key];
    if (o && o.level > requiredLevel && o.pts > pick.pts) pick = o;
  }
  const chosen = override && EDU_BY_KEY[override] ? EDU_BY_KEY[override] : pick;
  return { key: chosen.key, label: chosen.label, pts: chosen.pts, auto: !override || !EDU_BY_KEY[override], notes, needsInput };
}

// Performance rating of the last rating period -> points (blank/N/A or below 4.00 = 0).
export function performancePoints(rating) {
  const r = Number(rating);
  if (!Number.isFinite(r) || r <= 0) return 0;
  if (r >= 5) return 30;
  if (r >= 4.76) return 15;
  if (r >= 4.26) return 10;
  if (r >= 4) return 5;
  return 0;
}

// Training = (hours in excess of the minimum / 80) x 8% x 100, max 8.
export function trainingPoints(hours, minHours = 0) {
  const total = Number(hours) || 0, min = Number(minHours) || 0;
  const excess = Math.max(0, total - min);
  return { total, min, excess, pts: Math.min(MSPP_MAX.training, round2((excess / 80) * 8)) };
}

// Work experience = (years in excess of the minimum / 8) x 15% x 100, max 15.
export function experiencePoints(years, minYears = 0) {
  const total = Number(years) || 0, min = Number(minYears) || 0;
  const excess = Math.max(0, round2(total - min));
  return { total, min, excess, pts: Math.min(MSPP_MAX.experience, round2((excess / 8) * 15)) };
}