# CES Tool (Secretariat) — setup notes

Adds a **CES Tool** button to the Secretariat page. Flow: upload the position workbook → AI reads each
candidate's PDS / WES / Certificates / IPCR → review & tick what to include → download the filled Excel.

## New / changed files (same paths as the repo)
NEW      server/lib/cesExcel.js        parse + rebuild the CES sheet (ExcelJS, in memory)
NEW      server/lib/cesAI.js           Gemini extraction (schema + prompt)
NEW      server/lib/cesTool.js         API routes /api/ces-tool/*
NEW      src/components/CesToolPanel.jsx   the Upload → Analyze → Review → Download UI
CHANGED  server/lib/aiEvaluation.js    one word: `export` added to fetchGeminiWithFallback
CHANGED  server/routes.js              import + registerCesRoutes(...) just above `export default router`
CHANGED  server/package.json (+lock)   adds "exceljs"
CHANGED  src/utils/api.js              adds cesToolAPI
CHANGED  src/components/SecretariatView.jsx   button + <CesToolPanel/> mount

## Deploy
1. `cd server && npm install`   (installs exceljs)
2. Admin > System Settings: "AI-assisted evaluation" must be ON (same kill switch as the AI evaluator).
3. Redeploy server (Render) and frontend (gh-pages). No new env vars (uses GEMINI_API_KEY already set).

## Notes
- Uploaded workbook is never stored on the server; extraction jobs live in memory for 30 min.
- Recovery draft: the browser (IndexedDB, per user) keeps the workbook, review edits and, only until a
  candidate finishes, the extracted document text. Expires 24 h after the last change; removed by
  "Discard draft" or manual logout. Idle/session timeout keeps it so work can continue after signing in.
- Temporary failures retry automatically; reopening the tool continues an interrupted analysis.
- Document text is redacted (names/DOB/IDs/addresses) before it goes to Gemini — same as the existing evaluator.
- Documents are fetched through Render (/ces-tool/document/...), not the Cloudflare Worker.
- Only the CES sheet is changed. The CER sheet is untouched.
## Encoding rules (src/utils/cesRules.js)
- Text is written in UPPERCASE.
- Status is PERMANENT, CASUAL, CONTRACTUAL, TEMPORARY, COTERMINOUS or PRIVATE. Government employment is
  recognised from the place of work (DENR/PENRO/CENRO and other agencies, LGUs, SUCs). PRIVATE is for
  non-government employers and for Job Order / COS / consultant / volunteer / intern engagements.
  A government office is never PRIVATE just because the Gov't Service column reads "N" (flagged instead).
  Government work with no detectable status stays blank for the reviewer.
- Eligibility uses standard names (CS PROFESSIONAL, CS SUB-PROFESSIONAL, FORESTER, AGRICULTURIST, ...).
- IPCR is applied only when an ongoing work-experience row is PERMANENT or CASUAL. The latest Final Average
  Rating is ticked by default and written with all its decimals (no rounding).
- IPCR: the code locates the value beside "Final Average Rating". A rating is pre-ticked only when the AI's
  latest rating matches it; otherwise nothing is applied and the reviewer is asked to check the IPCR.
- Trainings listed in the PDS without a confirmed certificate raise warnings (per row, per candidate and
  before download). They are not unticked automatically.