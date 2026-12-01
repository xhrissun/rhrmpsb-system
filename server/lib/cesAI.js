// server/lib/cesAI.js
//
// Extracts the raw facts that go into the CES (Candidate Evaluation Sheet)
// from a candidate's already-extracted, already-redacted document text:
// Personal Data Sheet, Work Experience Sheet, Certificates, IPCR (plus
// optional supporting documents).
//
// Like server/lib/aiEvaluation.js this module NEVER writes to the database
// and never sees the candidate's name — only redacted text plus a
// non-identifying case reference. Everything it returns is a DRAFT that the
// Secretariat ticks/unticks and edits in the CES Tool before an Excel file is
// produced.

import { fetchGeminiWithFallback } from './aiEvaluation.js';

const ITEM_PROPS = {
  evidence: { type: 'STRING', description: 'Very short source note, e.g. "PDS p.3" or "Certificate". Max ~12 words.' },
  issue: { type: 'STRING', description: 'Empty string if the entry is clean. Otherwise ONE short phrase telling the reviewer what to verify (e.g. "only month/year stated", "hours not stated", "dates overlap with another position").' }
};

const DATE_DESC = 'ISO date yyyy-mm-dd copied from the document. If the document gives only a month/year or year, or no date, return an empty string and explain in "issue". NEVER invent a day or month.';

export const CES_RESPONSE_SCHEMA = {
  type: 'OBJECT',
  properties: {
    presentPosition: {
      type: 'OBJECT',
      description: 'The candidate\'s CURRENT (most recent, ongoing) position as per the PDS/WES. Empty strings if none can be determined.',
      properties: {
        position: { type: 'STRING' },
        office: { type: 'STRING' },
        status: { type: 'STRING', description: 'Status of appointment of that current job exactly as written (look in BOTH the PDS work experience row and the WES). Empty if not stated.' }
      },
      required: ['position', 'office', 'status']
    },
    education: {
      type: 'ARRAY',
      description: 'Highest relevant education first. Include college/graduate degrees (and senior high/vocational ONLY if that is the highest or required by the QS).',
      items: {
        type: 'OBJECT',
        properties: {
          degree: { type: 'STRING', description: 'Degree/course name as written, e.g. "BACHELOR OF SCIENCE IN FORESTRY". For incomplete studies write e.g. "MASTER IN PUBLIC ADMINISTRATION (UNITS EARNED)".' },
          yearOrUnits: { type: 'STRING', description: 'Year graduated (e.g. "2011") for completed degrees, or "NN units" for incomplete/ongoing studies. Empty if not stated.' },
          ...ITEM_PROPS
        },
        required: ['degree', 'yearOrUnits', 'evidence', 'issue']
      }
    },
    workExperience: {
      type: 'ARRAY',
      description: 'Every position in the Work Experience Sheet / PDS work experience, MOST RECENT FIRST. One entry per position/appointment.',
      items: {
        type: 'OBJECT',
        properties: {
          position: { type: 'STRING' },
          office: { type: 'STRING', description: 'Department/agency/office.' },
          status: { type: 'STRING', description: 'Status of appointment exactly as written for THIS position (e.g. "Permanent", "Casual", "Contractual", "Job Order", "COS"). Taken from the PDS "Status of Appointment" column, or the WES / certificate of employment if written there. Empty only if none of them states it.' },
          govService: { type: 'STRING', enum: ['Y', 'N', 'not_stated'], description: 'The PDS "Gov\'t Service (Y/N)" column for this row.' },
          from: { type: 'STRING', description: DATE_DESC },
          to: { type: 'STRING', description: DATE_DESC + ' Empty if the position is ongoing ("present").' },
          isOngoing: { type: 'BOOLEAN', description: 'true if the document says "present"/"to date"/has no end date for the current job.' },
          isGovernment: { type: 'BOOLEAN', description: 'true if the EMPLOYER is a Philippine government agency, whatever the appointment status: national agencies and their offices (e.g. DENR, PENRO, CENRO, EMB, MGB), LGUs, state universities and colleges, government corporations. Judge by the place of work.' },
          ...ITEM_PROPS
        },
        required: ['position', 'office', 'status', 'from', 'to', 'isOngoing', 'govService', 'isGovernment', 'evidence', 'issue']
      }
    },
    eligibility: {
      type: 'ARRAY',
      description: 'Civil service eligibilities and professional licenses actually evidenced (PDS Civil Service Eligibility section, Proof of Eligibility, Professional License).',
      items: {
        type: 'OBJECT',
        properties: {
          name: { type: 'STRING', description: 'Standard short name only: "CS PROFESSIONAL", "CS SUB-PROFESSIONAL", or the PROFESSION for board/RA 1080 licenses, e.g. "FORESTER", "AGRICULTURIST", "CIVIL ENGINEER". Never "board exam in ..." or "licensure examination for ...".' },
          ...ITEM_PROPS
        },
        required: ['name', 'evidence', 'issue']
      }
    },
    trainings: {
      type: 'ARRAY',
      description: 'Every training/seminar/learning event listed in the PDS "Learning and Development" section and/or shown by Certificates. De-duplicate the same event appearing in both. MOST RECENT FIRST.',
      items: {
        type: 'OBJECT',
        properties: {
          title: { type: 'STRING', description: 'Full title as written.' },
          from: { type: 'STRING', description: DATE_DESC },
          to: { type: 'STRING', description: DATE_DESC + ' Same as "from" for one-day events.' },
          hours: { type: 'NUMBER', description: 'Number of hours AS STATED in the PDS or certificate. 0 if not stated anywhere.' },
          hoursEstimated: { type: 'BOOLEAN', description: 'true ONLY if hours were not stated and you estimated (weekdays x 8, events of 10 calendar days or fewer, in-person/synchronous only). Otherwise false.' },
          role: { type: 'STRING', enum: ['participant', 'speaker_or_facilitator', 'unclear'], description: 'speaker_or_facilitator if the candidate delivered/resource-personed the session rather than attended it.' },
          kind: { type: 'STRING', enum: ['training', 'orientation', 'conference', 'self_paced_online', 'other'], description: 'Classify the event. "orientation" = informational orientation/briefing; "conference" = conference/convention/summit; "self_paced_online" = MOOC/e-learning/asynchronous.' },
          source: { type: 'STRING', enum: ['pds', 'certificate', 'both'], description: '"both" ONLY if you can actually see a certificate for this event in the Certificates document AND it is listed in the PDS. "pds" = in the PDS with no certificate in the Certificates document. "certificate" = certificate only.' },
          certificateTitle: { type: 'STRING', description: 'For "both" or "certificate": the event title copied exactly as printed ON THE CERTIFICATE (not the PDS wording). Empty string for "pds".' },
          ...ITEM_PROPS
        },
        required: ['title', 'from', 'to', 'hours', 'hoursEstimated', 'role', 'kind', 'source', 'certificateTitle', 'evidence', 'issue']
      }
    },
    performance: {
      type: 'ARRAY',
      description: 'One entry per IPCR rating period (one per IPCR form), MOST RECENT FIRST. Never one entry per indicator, output, function or category.',
      items: {
        type: 'OBJECT',
        properties: {
          period: { type: 'STRING', description: 'e.g. "Jan-Jun 2025" or "CY 2024"; empty if unclear.' },
          rating: { type: 'STRING', description: 'The "Final Average Rating" printed on the IPCR, copied digit for digit with ALL decimal places (e.g. "4.875", "4.500"). Never round, shorten or compute it. Empty if not legible or not printed.' },
          adjectival: { type: 'STRING', description: 'e.g. "Outstanding" if written; else empty.' },
          ...ITEM_PROPS
        },
        required: ['period', 'rating', 'adjectival', 'evidence', 'issue']
      }
    },
    warnings: {
      type: 'ARRAY',
      items: { type: 'STRING' },
      description: 'Short checklist for the reviewer: missing/illegible documents, conflicts between documents, anything that could not be extracted.'
    }
  },
  required: ['presentPosition', 'education', 'workExperience', 'eligibility', 'trainings', 'performance', 'warnings']
};

function normalizeForPrompt(text) {
  if (!text) return '';
  return text.split('\n').map(l => l.replace(/[ \t]+/g, ' ').trimEnd()).join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

function buildPrompt({ caseRef, vacancyInfo, documentTexts, unavailableDocs, today }) {
  const docs = documentTexts.length
    ? documentTexts.map(d => `--- Document: ${d.label} ---\n${d.text}`).join('\n\n')
    : '(no usable document text was extracted)';
  const missing = unavailableDocs.length
    ? `\nThese documents could not be read and must be treated as absent evidence: ${unavailableDocs.map(d => d.label).join(', ')}.`
    : '';

  return `You are helping the Secretariat of a Philippine government Recruitment, Selection and Placement Board fill in the "Candidate Evaluation Sheet" (CES). Your job is ONLY to extract facts from the candidate documents below into structured data. A human will review every entry (and tick/untick what to include) before anything is written to the Excel sheet.

Names, birth dates, addresses and ID numbers were redacted from the text on purpose.

CASE REFERENCE: ${caseRef}
POSITION APPLIED FOR: ${vacancyInfo.position || '(unknown)'} (SG ${vacancyInfo.salaryGrade || '?'})
TODAY: ${today}
${missing}

SOURCES (use all that are present; they often repeat each other — de-duplicate):
- Personal Data Sheet (CS Form 212): educational background, civil service eligibility, work experience (page 2), learning & development (page 3).
- Work Experience Sheet: detailed list of positions with dates and status of appointment.
- Certificates: training/seminar certificates (title, dates, hours).
- IPCR: Individual Performance Commitment and Review — final/average numerical rating per rating period.
- Diploma / TOR / Proof of Eligibility / License / Certificate of Employment, if provided, to confirm the above.

RULES
1. Copy facts; do not invent. If a value is not in the documents, leave it empty (or 0 for hours/rating) and say why in "issue".
2. Dates: PDS dates are usually mm/dd/yyyy — return ISO yyyy-mm-dd. If only a month and year or just a year is given, return "" for that date and note it in "issue" — never guess a day.
3. Work experience: one entry per position/appointment, most recent first. The current job has isOngoing=true and an empty "to". When the Work Experience Sheet and the PDS disagree on dates for the same job, prefer the Work Experience Sheet and mention the conflict in "issue". Flag overlapping positions in "issue".
3a. STATUS OF APPOINTMENT is mandatory to look for. The Work Experience Sheet usually does NOT state it; the PDS "V. WORK EXPERIENCE" table does, in the columns: Inclusive Dates (From, To) | Position Title | Department/Agency/Office | [Monthly Salary | Salary/Job/Pay Grade, older forms only] | Status of Appointment | Gov't Service (Y/N). For EVERY job, find the matching PDS row (same position, office and dates) and copy its status and Y/N into that entry, even when the other details come from the WES. Also check PDS continuation sheets, text beside the WES position title, and certificates of employment.
3b. Text extracted from tables can be scattered: "|" marks a column break, and a wrapped cell can put the status or Y/N on the line just above or below the rest of its row. OCR may misspell words (e.g. "Contractua1"). Read neighbouring lines together before concluding a status is missing.
3c. Do not infer a status from the job title, salary or Y/N flag. Successive appointments with different statuses are separate entries. Copy "Temporary" or "Coterminous" as written.
3d. isGovernment describes the EMPLOYER and you SHOULD infer it from the place of work: any DENR office (Regional Office, PENRO, CENRO, bureaus), other government agency, LGU or state university is government, even if the status is missing, Temporary, Coterminous or Job Order. A private company working on a government project is not government.
4. Trainings: list each event ONCE. Prefer hours stated on the Certificate; otherwise the PDS. If hours are stated nowhere but exact start/end dates are given and the event is 10 calendar days or fewer and in-person, estimate (weekdays Mon-Fri inclusive x 8), set hoursEstimated=true and say so in "issue". Do not estimate for self-paced/online/long-running courses — use 0 and write "hours not stated" in "issue". Classify "kind" and "role" honestly (an orientation is not a training; a conference is not a training; serving as speaker/resource person/facilitator is not training received) but still LIST them so the reviewer can decide.
5. Education: list degrees completed and any graduate units claimed. If the PDS claims a degree/units but no Diploma/TOR supports it, still list it and put "not supported by Diploma/TOR" in "issue" ONLY if a Diploma/TOR was provided or listed as unavailable — otherwise leave issue empty.
6. Eligibility: list only eligibilities/licenses evidenced in the documents. If none, return an empty list. Put "validity/expiry unclear" in "issue" for a license without a visible validity date.
4a. Certificate check: the reviewer is warned about PDS trainings without a certificate, so "source" must be accurate. A certificate matches only if it is for the same event (title and dates agree, allowing wording or OCR differences). A similar topic on different dates is NOT a match. The PDS itself is never evidence of a certificate.
7a. An IPCR contains many numbers: Q/E/T scores per indicator, indicator averages, subtotals for Strategic/Core/Support functions, weighted scores, a total overall rating and a rating scale. NONE of these is the answer. Only the value labelled "Final Average Rating" (or "Final Rating") may be returned. If you cannot read that labelled value, leave rating empty.
7. Performance: list every IPCR rating period you can read, most recent first, with its Final Average Rating exactly as printed (all decimals, no rounding). It is normally near the end of the form; do not use an individual indicator's score or a category subtotal. If only an adjectival rating is shown, leave rating empty and note it.
8. Keep text in the same capitalization style as the document; the app will uppercase it later.
9. "warnings": short checklist items for the reviewer. Do not repeat per-entry "issue" notes.

CANDIDATE DOCUMENTS (extracted text, redacted)
${docs}

Respond ONLY with JSON matching the schema.`;
}

// documentTexts: [{ key, label, text }]  (already redacted)
export async function extractCesDataWithAI({ caseRef, vacancyInfo = {}, documentTexts, unavailableDocs = [] }) {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) throw new Error('GEMINI_API_KEY environment variable is not set');

  // Size guard. PDS, WES and IPCR are filled in first so a long certificates
  // bundle can never push out the documents that carry status and ratings.
  const MAX_TOTAL_CHARS = 400_000;
  const PRIORITY = ['personalDataSheet', 'workExperienceSheet', 'ipcr'];
  const rank = (k) => (PRIORITY.includes(k) ? PRIORITY.indexOf(k) : PRIORITY.length);
  const normalized = documentTexts.map(d => ({ ...d, text: normalizeForPrompt(d.text) }));
  let total = 0;
  const kept = [];
  const dropped = [];
  for (const d of [...normalized].sort((a, b) => rank(a.key) - rank(b.key) || a.text.length - b.text.length)) {
    if (total + d.text.length > MAX_TOTAL_CHARS) { dropped.push({ key: d.key, label: d.label }); continue; }
    total += d.text.length;
    kept.push(d);
  }

  const today = new Date().toISOString().slice(0, 10);
  const prompt = buildPrompt({ caseRef, vacancyInfo, documentTexts: kept, unavailableDocs: [...unavailableDocs, ...dropped], today });

  const makeBody = (maxOutputTokens) => ({
    contents: [{ role: 'user', parts: [{ text: prompt }] }],
    generationConfig: {
      temperature: 0.1,
      responseMimeType: 'application/json',
      responseSchema: CES_RESPONSE_SCHEMA,
      maxOutputTokens
    }
  });

  const run = async (maxTokens) => {
    const { response, modelUsed, errText, allModelsExhausted } = await fetchGeminiWithFallback(makeBody(maxTokens), apiKey);
    if (!response.ok) {
      const raw = (errText ?? await response.text().catch(() => '')).slice(0, 500).split(apiKey).join('[REDACTED]');
      if (allModelsExhausted || response.status === 503 || response.status === 429) {
        throw new Error(`Gemini is temporarily overloaded (${response.status}). Please try again in a minute. ${raw}`);
      }
      throw new Error(`Gemini API error (${response.status}) [model: ${modelUsed}]: ${raw}`);
    }
    const data = await response.json();
    const finish = data?.candidates?.[0]?.finishReason;
    const text = data?.candidates?.[0]?.content?.parts?.map(p => p.text).join('') || '';
    return { text, finish, modelUsed };
  };

  // Trainings lists can be long — start generous, retry once bigger if cut off.
  let { text, finish, modelUsed } = await run(16384);
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    if (finish === 'MAX_TOKENS') {
      ({ text, modelUsed } = await run(32768));
      try { parsed = JSON.parse(text); } catch { /* fall through */ }
    }
    if (!parsed) throw new Error('The AI response could not be read as structured data. Please try again.');
  }

  return {
    ...parsed,
    droppedForSize: dropped,
    modelUsed,
    promptSent: prompt
  };
}