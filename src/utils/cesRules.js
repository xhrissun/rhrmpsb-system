// src/utils/cesRules.js
//
// The Secretariat's CES encoding rules, applied in code so they do not depend
// on the AI following instructions. Pure functions only (no React, no DOM).

export const GOV_STATUSES = ['PERMANENT', 'CASUAL', 'CONTRACTUAL'];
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

const OTHER_STATUS_RE = /TEMPORARY|CO[- ]?TERM|ELECTIVE|ELECTED|SUBSTITUTE|PROVISIONAL|PROJECT|EMERGENCY|INTERN|VOLUNTEER|STUDENT|HONORAR|CONSULTANT|APPRENTICE|TRAINEE|PROBATION|SEASONAL|PART[- ]?TIME/;

// Returns { status, note }. status is PERMANENT | CASUAL | CONTRACTUAL | PRIVATE,
// or '' when it is government work whose status could not be determined. An
// undetected government status is deliberately NOT turned into PRIVATE.
export function classifyStatus({ raw = '', position = '', isGovernment, govService = '' } = {}) {
  let s = clean(raw);
  if (/^(N\/?A|NONE|NOT STATED|-+)$/.test(s)) s = '';
  // Some WES entries only state it beside the title: "FOREST RANGER (CASUAL)".
  if (!s) {
    const tag = /\(([^)]*)\)/g;
    const pos = clean(position);
    let m;
    while ((m = tag.exec(pos))) {
      if (COS_RE.test(m[1]) || govStatusIn(m[1])) { s = m[1]; break; }
    }
    if (!s && /\bJOB[- ]ORDER\b|\bCONTRACT OF SERVICE\b/.test(pos)) s = 'JOB ORDER';
  }

  if (COS_RE.test(s)) return { status: 'PRIVATE', note: '' };

  const gs = String(govService || '').toUpperCase().charAt(0); // Y | N | ''
  const found = govStatusIn(s);

  if (gs === 'N') {
    return {
      status: 'PRIVATE',
      note: found && isGovernment !== false ? `Document says "${s}" but Gov't Service is "N" — verify in PDS` : ''
    };
  }
  if (isGovernment === false) {
    if (gs === 'Y') return { status: '', note: 'Gov\'t Service is "Y" but employer looks private — check PDS' };
    return { status: 'PRIVATE', note: '' };
  }
  if (found) return { status: found, note: '' };
  if (/\bREGULAR\b/.test(s) && (isGovernment === true || gs === 'Y')) {
    return { status: 'PERMANENT', note: 'Document says "REGULAR" — confirm it is a permanent appointment' };
  }
  if (OTHER_STATUS_RE.test(s)) {
    return { status: 'PRIVATE', note: `Document says "${s}" — not Permanent/Casual/Contractual, so shown as PRIVATE` };
  }
  return { status: '', note: 'Status not detected — check PDS work experience and WES' };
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

// IPCR counts only for someone with an ongoing PERMANENT government job.
export const isCurrentlyPermanent = (experience = []) =>
  experience.some(x => x.include !== false && x.isOngoing && upper(x.status) === 'PERMANENT');