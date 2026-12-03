// server/routes.js
import express from 'express';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import crypto from 'crypto';
import mongoose from 'mongoose';
import { parse } from 'csv-parse/sync';
import rateLimit from 'express-rate-limit';
import { User, Vacancy, Candidate, Competency, Rating, RatingLog, PublicationRange, InterviewSession, PDFCache, SystemSettings, AiEvaluationLog, AiEvaluationJob, ChatMessage, ChatRead, QueueEntry, Room, prepareCandidateResponse } from './models.js';
import { broadcastChatMessage, notifyMention, getIO, LIVE_ROOM, RATINGS_ROOM } from './lib/socket.js';

import { evaluateCandidateWithAI } from './lib/aiEvaluation.js';
import { fetchDriveFile, extractDriveFileId } from './lib/googleDrive.js';
import { redactCandidateText } from './lib/redact.js';
import { registerCesRoutes } from './lib/cesTool.js';
import { registerAdvanceListRoutes } from './lib/advanceList.js';
import { sendOtpEmail, sendPasswordSetupEmail, sendPasswordResetEmail, sendDeviceTrustedEmail } from './lib/email.js';

// ── Two-factor / password-reset security constants ────────────────────────────
const OTP_EXPIRY_MINUTES        = 10;   // login OTP validity window
const OTP_RESEND_COOLDOWN_SEC   = 60;   // minimum gap between OTP re-sends
const OTP_MAX_ATTEMPTS          = 5;    // wrong-code attempts before OTP is invalidated
const PASSWORD_RESET_EXPIRY_MIN = 60;   // self-service "forgot password" link validity
const PASSWORD_SETUP_EXPIRY_HRS = 24;   // admin-triggered "set your password" invite validity
const MAX_FAILED_LOGIN_ATTEMPTS = 5;    // failed password attempts before temporary lockout
const ACCOUNT_LOCK_MINUTES      = 15;   // lockout duration once the threshold above is hit
const DEVICE_TOKEN_EXPIRY_DAYS  = 30;   // "remember this device" window; slides forward on each use
const MAX_TRUSTED_DEVICES       = 10;   // per user — oldest is evicted beyond this so the list can't grow unbounded

// SHA-256 hash used for OTP codes and reset/setup tokens — these are single-use,
// short-lived, high-entropy secrets, so a fast hash (rather than bcrypt) is the
// industry-standard choice: it still means the raw secret is never at rest in
// the database, while comparisons stay cheap enough to rate-limit separately.
const sha256 = (value) => crypto.createHash('sha256').update(String(value)).digest('hex');

// Generates a numeric one-time code (login OTP), zero-padded to 6 digits.
const generateOtp = () => String(crypto.randomInt(0, 1000000)).padStart(6, '0');

// Generates a URL-safe, high-entropy token for password setup/reset links.
const generateSecureToken = () => crypto.randomBytes(32).toString('hex');

// Constant-time string comparison to avoid timing side-channels when
// checking hashed OTPs/tokens against user-supplied values.
const timingSafeEqualHex = (a, b) => {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
  } catch {
    return false;
  }
};

// Minimal industry-standard password policy: 8+ chars with a mix of
// character classes. Rejects the most common weak patterns without being
// so strict that it becomes unusable for end users typing on mobile.
const isStrongPassword = (password) => {
  if (typeof password !== 'string' || password.length < 8) return false;
  const classes = [/[a-z]/, /[A-Z]/, /[0-9]/, /[^A-Za-z0-9]/].filter((re) => re.test(password)).length;
  return classes >= 3;
};

const PASSWORD_POLICY_MESSAGE =
  'Password must be at least 8 characters and include at least 3 of: lowercase letters, uppercase letters, numbers, symbols.';

// Masks an email for display during the 2FA step, e.g. "jo***@example.com".
const maskEmail = (email) => {
  const [local, domain] = String(email).split('@');
  if (!domain) return email;
  const visible = local.slice(0, Math.min(2, local.length));
  return `${visible}${'*'.repeat(Math.max(local.length - visible.length, 3))}@${domain}`;
};

// Best-effort, dependency-free User-Agent summary used to label trusted
// devices (e.g. "Chrome on Windows"). Not meant to be exhaustive — just
// enough for a person to recognize "that's my phone" / "that's my laptop"
// on the Manage Devices screen.
const describeUserAgent = (ua) => {
  if (!ua) return 'Unknown device';
  const browser =
    /Edg\//.test(ua) ? 'Edge' :
    /OPR\//.test(ua) ? 'Opera' :
    /Chrome\//.test(ua) ? 'Chrome' :
    /Firefox\//.test(ua) ? 'Firefox' :
    /Safari\//.test(ua) ? 'Safari' : 'Browser';
  const os =
    /Android/.test(ua) ? 'Android' :
    /iPhone|iPad|iPod/.test(ua) ? 'iOS' :
    /Mac OS X/.test(ua) ? 'macOS' :
    /Windows/.test(ua) ? 'Windows' :
    /Linux/.test(ua) ? 'Linux' : 'Unknown OS';
  return `${browser} on ${os}`;
};

// Key used in the SystemSettings collection for the admin on/off toggle.
// Defaults to DISABLED (fail closed) until an admin explicitly turns it on.
const AI_EVALUATION_SETTINGS_KEY = 'aiEvaluation';

// Admin on/off switch for email OTP (two-factor) at login. Unlike the AI toggle
// this defaults to ON (fail closed): OTP stays required until an admin
// explicitly turns it off in System Settings.
const OTP_REQUIRED_SETTINGS_KEY = 'otpRequired';

const router = express.Router();

// ── Auth rate limiters ────────────────────────────────────────────────────────
// All limits are per client IP. Every 429 carries a machine-readable `code` and
// `retryAfterSeconds` so the login screens can tell "too many requests from
// your connection" apart from "wrong password" / "account locked", and log the
// event server-side (a rate-limited request never reaches the route handler,
// so without this it leaves no trace at all).
const buildAuthLimiter = (max, message) => rateLimit({
  windowMs: 15 * 60 * 1000,
  max,
  standardHeaders: true,
  legacyHeaders: false,
  handler: (req, res) => {
    const resetMs = req.rateLimit?.resetTime ? new Date(req.rateLimit.resetTime).getTime() : Date.now() + 15 * 60 * 1000;
    const retryAfterSeconds = Math.max(1, Math.ceil((resetMs - Date.now()) / 1000));
    console.warn(`[rate-limit] 429 ${req.method} ${req.originalUrl} ip=${req.ip} xff="${req.headers['x-forwarded-for'] || ''}"`);
    res.status(429).json({ message, code: 'RATE_LIMITED', retryAfterSeconds });
  }
});

// loginLimiter: guards the unauthenticated login endpoint (strict)
const loginLimiter = buildAuthLimiter(20, 'Too many login attempts. Please wait 15 minutes before trying again.');
// verifyLimiter: guards verify-password (user is already authenticated, more lenient)
const verifyLimiter = buildAuthLimiter(30, 'Too many verification attempts. Please wait 15 minutes before trying again.');
// otpVerifyLimiter: guards OTP verification (post-password, still unauthenticated)
const otpVerifyLimiter = buildAuthLimiter(20, 'Too many verification attempts. Please wait 15 minutes before trying again.');
// otpResendLimiter: guards OTP resend requests
const otpResendLimiter = buildAuthLimiter(10, 'Too many code requests. Please wait before requesting another code.');
// forgotPasswordLimiter: guards the unauthenticated forgot-password request endpoint
const forgotPasswordLimiter = buildAuthLimiter(5, 'Too many password reset requests. Please wait 15 minutes before trying again.');
// setPasswordLimiter: guards the token-based set/reset-password submission endpoint
const setPasswordLimiter = buildAuthLimiter(10, 'Too many attempts. Please wait 15 minutes before trying again.');

// F-15 FIX: Stricter limiter for bulk export/report endpoints — prevents data exfiltration loops.
const exportLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: 'Too many export requests. Please wait 15 minutes before trying again.' }
});

// AI evaluation is expensive (Drive fetches + a Gemini call per document set) —
// keep it tightly rate limited, per-candidate/on-demand usage only.
const aiEvaluateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: 'Too many AI evaluation requests. Please wait a few minutes before trying again.' }
});

// ── Authentication middleware ─────────────────────────────────────────────────
const authMiddleware = async (req, res, next) => {
  const token = req.headers.authorization?.split(' ')[1];
  if (!token) return res.status(401).json({ message: 'No token provided' });
  // Only a bad/expired token (or a deleted user) is a 401, because the client signs the person out on
  // ANY 401. A database hiccup used to land in the same catch-all and came back as 401 too, which logged
  // active raters out whenever Mongo was slow or the server was under memory pressure. Those now get 503.
  let decoded;
  try {
    decoded = jwt.verify(token, process.env.JWT_SECRET);
  } catch {
    return res.status(401).json({ message: 'Invalid token' });
  }
  // Purpose-scoped tokens (e.g. the pending-2FA token issued mid-login)
  // must never be usable as a real session token.
  if (decoded.purpose) return res.status(401).json({ message: 'Invalid token' });
  try {
    req.user = await User.findById(decoded.id).select('-password');
    if (!req.user) return res.status(401).json({ message: 'Invalid token' });
    // ── Sliding expiry: re-issue a fresh token on every authenticated request ──
    // This resets the idle clock so active users are never kicked out.
    // They only get logged out after 8h of true inactivity.
    const freshToken = jwt.sign({ id: req.user._id }, process.env.JWT_SECRET, { expiresIn: '8h' });
    res.setHeader('X-Refresh-Token', freshToken);
    next();
  } catch (err) {
    console.error('[authMiddleware] user lookup failed:', err?.message);
    res.status(503).json({ message: 'Service temporarily unavailable. Please retry.' });
  }
};

// ── Shared CSV escape utility (DRY - was duplicated 4x) ──────────────────────
const escapeCsvValue = (value) => {
  if (value == null) return '';
  const s = String(value);
  if (s.includes(',') || s.includes('"') || s.includes('\n') || s.includes('\r')) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
};

// ── CSV parser ────────────────────────────────────────────────────────────────
const parseCSV = (buffer) => {
  try {
    // FIX: Validate file is text before parsing
    const csvString = buffer
      .toString('utf8')
      .replace(/\r\n/g, '\n')
      .replace(/\uFEFF/g, '')
      .trim();
    return parse(csvString, {
      columns: true,
      skip_empty_lines: true,
      trim: true,
      relax_column_count: true,
      bom: true,
      cast: (value) => (typeof value === 'string' ? value.trim() : value),
    });
  } catch (error) {
    throw new Error('Failed to parse CSV: ' + error.message);
  }
};

// ── CSV file type validation ──────────────────────────────────────────────────
const validateCsvFile = (file) => {
  const allowedMimes = ['text/csv', 'application/csv', 'text/plain', 'application/vnd.ms-excel'];
  const isValidMime = allowedMimes.some(m => file.mimetype.includes(m));
  const isValidName = file.name.toLowerCase().endsWith('.csv');
  if (!isValidMime && !isValidName) {
    throw new Error('Only CSV files are accepted.');
  }
};

// ── CSV status resolver ────────────────────────────────────────────────────────
// The Candidate.status schema field only accepts: general_list, long_list,
// for_review, disqualified. "Late" applicants are tracked separately via the
// isLateApplicant boolean. This lets the CSV `status` column accept "late"
// (or "general_list-late" style values) as a convenience — it gets split into
// the real status plus the isLateApplicant flag before the doc is built.
const VALID_CANDIDATE_STATUSES = ['general_list', 'long_list', 'for_review', 'disqualified'];
const resolveStatusAndLate = (rawStatus) => {
  const normalized = String(rawStatus || '').trim().toLowerCase().replace(/\s+/g, '_');
  if (!normalized) return { status: 'general_list', isLateApplicant: false };
  if (normalized === 'late' || normalized === 'late_applicant') {
    return { status: 'general_list', isLateApplicant: true };
  }
  if (VALID_CANDIDATE_STATUSES.includes(normalized)) {
    return { status: normalized, isLateApplicant: false };
  }
  // Unrecognized value — fall back to general_list rather than let it hit
  // Mongoose enum validation and crash the whole import.
  return { status: 'general_list', isLateApplicant: false };
};

// ── Fuzzy-match helpers ───────────────────────────────────────────────────────
const normalizeCompetencyName = (name) =>
  name.trim().toUpperCase().replace(/\s+/g, ' ').replace(/[^A-Z0-9\s()\/]/g, '').trim();

const stringSimilarity = (a, b) => {
  const na = normalizeCompetencyName(a);
  const nb = normalizeCompetencyName(b);
  if (na === nb) return 1.0;
  const longer  = na.length >= nb.length ? na : nb;
  const shorter = na.length >= nb.length ? nb : na;
  if (longer.length === 0) return 1.0;
  const m = Array.from({ length: shorter.length + 1 }, (_, i) =>
    Array.from({ length: longer.length + 1 }, (__, j) => (i === 0 ? j : j === 0 ? i : 0))
  );
  for (let i = 1; i <= shorter.length; i++) {
    for (let j = 1; j <= longer.length; j++) {
      m[i][j] = shorter[i-1] === longer[j-1]
        ? m[i-1][j-1]
        : 1 + Math.min(m[i-1][j-1], m[i][j-1], m[i-1][j]);
    }
  }
  return (longer.length - m[shorter.length][longer.length]) / longer.length;
};

const SIMILARITY_THRESHOLD = 0.85;

// ── In-memory upload log store ────────────────────────────────────────────────
// NOTE: These logs are cleared on server restart. For production persistence,
// consider migrating to a MongoDB collection with a TTL index.
const _uploadLogs = {};

const pruneOldLogs = () => {
  const cutoff = Date.now() - 60 * 60 * 1000;
  for (const key of Object.keys(_uploadLogs)) {
    if (_uploadLogs[key].uploadedAt.getTime() < cutoff) delete _uploadLogs[key];
  }
};

// ── User input allowlist for update ──────────────────────────────────────────
const USER_UPDATE_ALLOWED = [
  'name', 'email', 'userType', 'raterType', 'position', 'designation',
  'administrativePrivilege', 'assignedVacancies', 'assignedAssignment', 'assignedItemNumbers'
];

// F-06 FIX: Allowlists for vacancy and competency updates — prevent mass assignment.
const VACANCY_CREATE_ALLOWED = [
  'itemNumber', 'position', 'assignment', 'salaryGrade', 'qualifications', 'publicationRangeId', 'requiresPreEmploymentExam'
];
const VACANCY_UPDATE_ALLOWED = [
  'itemNumber', 'position', 'assignment', 'salaryGrade', 'qualifications', 'requiresPreEmploymentExam'
];
const COMPETENCY_WRITE_ALLOWED = [
  'name', 'type', 'vacancyId', 'vacancyIds', 'isFixed'
];

// ── Candidate response projection (MEMORY FIX) ───────────────────────────────
// Two fields on candidateSchema are large and grow without bound relative to
// the rest of the document:
//
//   extractedDocumentCache — up to ~6,000 chars of extracted text per
//     document type (MAX_EXTRACTED_CHARS in clientTextExtraction.js), across
//     up to 11 document types, so ~66KB of pure text per candidate.
//   lastAiEvaluation.result — the entire Gemini draft payload (Mixed).
//
// Both exist ONLY so the server can avoid re-extracting/re-evaluating; no
// client screen reads either one (the AI panel gets its data from
// GET /candidates/:id/ai-evaluate/cached, which reads lastAiEvaluation
// server-side). Shipping them on every candidate-list response meant a few
// hundred candidates could cost 100MB+ of transient heap per request once
// Mongoose hydration and JSON.stringify are both counted.
//
// Excluding them here is invisible to the frontend and is the single biggest
// win available. The AI-evaluate routes deliberately do NOT use this
// projection — they fetch the full document because they genuinely need the
// cache.
const CANDIDATE_CLIENT_PROJECTION = '-extractedDocumentCache -lastAiEvaluation';

// Rating rows are returned lean (plain objects, no Mongoose hydration) and without the embedded auditLog
// array, which no screen reads. Hydrated rating docs + two populates per row were the biggest per-request
// heap cost on the rater screens (every candidate click fetches the rater's full rating history).
const RATING_CLIENT_PROJECTION = '-auditLog -__v';


// ═══════════════════════════════════════════════════════════════════════════
// AUTH ROUTES
// ═══════════════════════════════════════════════════════════════════════════

// Step 1 of login: verify email/password, then email a one-time code and
// return a short-lived "pending" token (NOT a session token — it cannot be
// used to call any authenticated route) that must be exchanged for a real
// session via POST /auth/verify-otp.
router.post('/auth/login', loginLimiter, async (req, res) => {
  const { email, password, deviceToken } = req.body;
  if (!email || !password) {
    return res.status(400).json({ message: 'Email and password are required' });
  }
  try {
    const user = await User.findOne({ email: email.trim().toLowerCase() })
      .select('+password +failedLoginAttempts +lockUntil +lastFailedLoginAt');
    // Generic message for both "no such user" and "wrong password" — avoids
    // leaking which emails are registered.
    if (!user) return res.status(401).json({ message: 'Invalid credentials', code: 'INVALID_CREDENTIALS' });

    if (user.lockUntil && user.lockUntil > new Date()) {
      const retryAfterSeconds = Math.ceil((user.lockUntil - new Date()) / 1000);
      const minutesLeft = Math.ceil(retryAfterSeconds / 60);
      return res.status(423).json({
        message: `Account temporarily locked due to repeated failed attempts. Try again in ${minutesLeft} minute(s).`,
        code: 'ACCOUNT_LOCKED',
        retryAfterSeconds
      });
    }

    if (user.mustSetPassword) {
      return res.status(403).json({
        message: 'Please set your password using the link sent to your email before signing in. Contact your administrator if you need it resent.',
        code: 'MUST_SET_PASSWORD'
      });
    }

    const isMatch = await bcrypt.compare(password, user.password);
    if (!isMatch) {
      // Failures only count toward a lockout if they happen within one lock
      // window of each other — otherwise five typos spread over weeks would
      // eventually lock someone out of a perfectly healthy account.
      const windowMs = ACCOUNT_LOCK_MINUTES * 60 * 1000;
      const stale = !user.lastFailedLoginAt || (Date.now() - user.lastFailedLoginAt.getTime()) > windowMs;
      const attempts = (stale ? 0 : (user.failedLoginAttempts || 0)) + 1;
      const update = { failedLoginAttempts: attempts, lastFailedLoginAt: new Date() };
      if (attempts >= MAX_FAILED_LOGIN_ATTEMPTS) {
        update.lockUntil = new Date(Date.now() + windowMs);
        update.failedLoginAttempts = 0;
        await User.findByIdAndUpdate(user._id, update);
        console.warn(`[auth] account locked for ${ACCOUNT_LOCK_MINUTES}m after ${MAX_FAILED_LOGIN_ATTEMPTS} wrong passwords: userId=${user._id} ip=${req.ip}`);
        // Tell them NOW that the account is locked, instead of a plain
        // "Invalid credentials" that silently locks it and leaves them
        // guessing why the correct password then keeps failing.
        return res.status(423).json({
          message: `Too many wrong passwords. This account is now locked for ${ACCOUNT_LOCK_MINUTES} minutes.`,
          code: 'ACCOUNT_LOCKED',
          retryAfterSeconds: ACCOUNT_LOCK_MINUTES * 60
        });
      }
      await User.findByIdAndUpdate(user._id, update);
      return res.status(401).json({ message: 'Invalid credentials', code: 'INVALID_CREDENTIALS' });
    }

    // Successful password check — reset any brute-force counters.
    if (user.failedLoginAttempts || user.lockUntil) {
      await User.findByIdAndUpdate(user._id, { failedLoginAttempts: 0, lockUntil: null, lastFailedLoginAt: null });
    }

    // ── Admin has switched OTP off for everyone (System Settings) ───────────
    // Password was already verified above, so this only removes the second
    // factor — lockout/brute-force protection still applies. Toggling it back
    // on takes effect on the very next login; no restart or redeploy needed.
    const otpRequired = await SystemSettings.getFlag(OTP_REQUIRED_SETTINGS_KEY, true);
    if (!otpRequired) {
      const sessionUser = await User.findByIdAndUpdate(
        user._id,
        { lastLoginAt: new Date(), otpCodeHash: null, otpExpiresAt: null, otpAttempts: 0, otpLastSentAt: null },
        { new: true }
      );
      const token = jwt.sign({ id: user._id }, process.env.JWT_SECRET, { expiresIn: '8h' });
      return res.json({ requiresOtp: false, token, user: sessionUser.toJSON() });
    }

    // ── Skip OTP entirely if a valid, trusted device token was presented ────
    // "Remember this device" (set at OTP-verification time, see POST
    // /auth/verify-otp) lets a returning, already-2FA'd browser sign straight
    // in. A missing/unknown/expired/revoked token just falls through to the
    // normal OTP flow below — this is purely an optional shortcut, never a
    // replacement for the password check above.
    if (deviceToken) {
      const userWithDevices = await User.findById(user._id).select('+trustedDevices');
      const tokenHash = sha256(deviceToken);
      const device = (userWithDevices.trustedDevices || []).find(
        d => d.expiresAt > new Date() && timingSafeEqualHex(tokenHash, d.tokenHash)
      );
      if (device) {
        device.lastUsedAt = new Date();
        device.lastIp = req.ip;
        // Sliding expiry — same idea as the session JWT's refresh below.
        // A device signing in regularly stays trusted; one left idle for
        // the full window falls back to requiring a code again.
        device.expiresAt = new Date(Date.now() + DEVICE_TOKEN_EXPIRY_DAYS * 24 * 60 * 60 * 1000);
        await userWithDevices.save();
        await User.findByIdAndUpdate(user._id, { lastLoginAt: new Date() });
        const token = jwt.sign({ id: user._id }, process.env.JWT_SECRET, { expiresIn: '8h' });
        return res.json({ requiresOtp: false, token, user: userWithDevices.toJSON() });
      }
    }

    // ── Issue OTP for two-factor authentication ────────────────────────────
    const otp = generateOtp();
    await User.findByIdAndUpdate(user._id, {
      otpCodeHash: sha256(otp),
      otpExpiresAt: new Date(Date.now() + OTP_EXPIRY_MINUTES * 60 * 1000),
      otpAttempts: 0,
      otpLastSentAt: new Date()
    });

    try {
      await sendOtpEmail(user.email, user.name, otp, OTP_EXPIRY_MINUTES);
    } catch (emailError) {
      console.error('[POST /auth/login] Failed to send OTP email:', emailError);
      return res.status(502).json({ message: 'Could not send the verification code email. Your password was correct. Please try signing in again in a minute.', code: 'EMAIL_FAILED' });
    }

    // Purpose-scoped, short-lived token — verified separately from the main
    // session JWT (see authMiddleware) so it can never be used to reach any
    // authenticated endpoint on its own.
    const pendingToken = jwt.sign(
      { id: user._id, purpose: '2fa_pending' },
      process.env.JWT_SECRET,
      { expiresIn: `${OTP_EXPIRY_MINUTES}m` }
    );

    res.json({
      requiresOtp: true,
      pendingToken,
      maskedEmail: maskEmail(user.email)
    });
  } catch (error) {
    console.error('[POST /auth/login]', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// Step 2 of login: exchange the pending token + emailed OTP for a real
// session token.
router.post('/auth/verify-otp', otpVerifyLimiter, async (req, res) => {
  const { pendingToken, otp, rememberDevice } = req.body;
  if (!pendingToken || !otp) {
    return res.status(400).json({ message: 'Verification code is required' });
  }
  let decoded;
  try {
    decoded = jwt.verify(pendingToken, process.env.JWT_SECRET);
  } catch {
    return res.status(401).json({ message: 'Your session has expired. Please log in again.' });
  }
  if (decoded.purpose !== '2fa_pending') {
    return res.status(401).json({ message: 'Invalid verification session.' });
  }
  try {
    const user = await User.findById(decoded.id).select('+otpCodeHash +otpExpiresAt +otpAttempts');
    if (!user || !user.otpCodeHash || !user.otpExpiresAt) {
      return res.status(401).json({ message: 'Verification code has expired. Please log in again.' });
    }
    if (user.otpExpiresAt < new Date()) {
      await User.findByIdAndUpdate(user._id, { otpCodeHash: null, otpExpiresAt: null, otpAttempts: 0 });
      return res.status(401).json({ message: 'Verification code has expired. Please log in again.' });
    }
    if ((user.otpAttempts || 0) >= OTP_MAX_ATTEMPTS) {
      await User.findByIdAndUpdate(user._id, { otpCodeHash: null, otpExpiresAt: null, otpAttempts: 0 });
      return res.status(429).json({ message: 'Too many incorrect attempts. Please log in again to receive a new code.' });
    }

    const isMatch = timingSafeEqualHex(sha256(String(otp).trim()), user.otpCodeHash);
    if (!isMatch) {
      await User.findByIdAndUpdate(user._id, { $inc: { otpAttempts: 1 } });
      return res.status(401).json({ message: 'Incorrect verification code' });
    }

    // Success — clear OTP state and issue the real session token.
    await User.findByIdAndUpdate(user._id, {
      otpCodeHash: null, otpExpiresAt: null, otpAttempts: 0, otpLastSentAt: null,
      lastLoginAt: new Date()
    });

    // ── "Remember this device" — register a long-lived trusted-device token ──
    // so future logins from this browser can skip straight past OTP (see the
    // deviceToken check in POST /auth/login). Failure here (e.g. the
    // notification email) must never fail the login itself.
    let deviceToken;
    if (rememberDevice) {
      try {
        deviceToken = generateSecureToken();
        const label = describeUserAgent(req.headers['user-agent']);
        const deviceDoc = await User.findById(user._id).select('+trustedDevices');
        deviceDoc.trustedDevices.push({
          tokenHash: sha256(deviceToken),
          label,
          createdAt: new Date(),
          lastUsedAt: new Date(),
          expiresAt: new Date(Date.now() + DEVICE_TOKEN_EXPIRY_DAYS * 24 * 60 * 60 * 1000),
          lastIp: req.ip
        });
        // Cap the list so repeatedly checking "remember this device" (new
        // browsers, cleared cookies, etc.) can't grow it without bound —
        // evict the oldest entries beyond the limit.
        if (deviceDoc.trustedDevices.length > MAX_TRUSTED_DEVICES) {
          deviceDoc.trustedDevices.sort((a, b) => a.createdAt - b.createdAt);
          deviceDoc.trustedDevices.splice(0, deviceDoc.trustedDevices.length - MAX_TRUSTED_DEVICES);
        }
        await deviceDoc.save();
        sendDeviceTrustedEmail(user.email, user.name, label).catch(e =>
          console.error('[POST /auth/verify-otp] device-trusted email failed:', e)
        );
      } catch (deviceError) {
        console.error('[POST /auth/verify-otp] failed to register trusted device:', deviceError);
        deviceToken = undefined;
      }
    }

    const token = jwt.sign({ id: user._id }, process.env.JWT_SECRET, { expiresIn: '8h' });
    res.json({ token, user: user.toJSON(), ...(deviceToken ? { deviceToken } : {}) });
  } catch (error) {
    console.error('[POST /auth/verify-otp]', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// Resends a fresh OTP against an existing pending login session, respecting
// a cooldown so it can't be used to spam a user's inbox.
router.post('/auth/resend-otp', otpResendLimiter, async (req, res) => {
  const { pendingToken } = req.body;
  if (!pendingToken) return res.status(400).json({ message: 'Missing verification session' });
  let decoded;
  try {
    decoded = jwt.verify(pendingToken, process.env.JWT_SECRET);
  } catch {
    return res.status(401).json({ message: 'Your session has expired. Please log in again.' });
  }
  if (decoded.purpose !== '2fa_pending') {
    return res.status(401).json({ message: 'Invalid verification session.' });
  }
  try {
    const user = await User.findById(decoded.id).select('+otpLastSentAt');
    if (!user) return res.status(401).json({ message: 'Your session has expired. Please log in again.' });

    if (user.otpLastSentAt && (Date.now() - user.otpLastSentAt.getTime()) < OTP_RESEND_COOLDOWN_SEC * 1000) {
      const waitSec = Math.ceil((OTP_RESEND_COOLDOWN_SEC * 1000 - (Date.now() - user.otpLastSentAt.getTime())) / 1000);
      return res.status(429).json({ message: `Please wait ${waitSec}s before requesting another code.` });
    }

    const otp = generateOtp();
    await User.findByIdAndUpdate(user._id, {
      otpCodeHash: sha256(otp),
      otpExpiresAt: new Date(Date.now() + OTP_EXPIRY_MINUTES * 60 * 1000),
      otpAttempts: 0,
      otpLastSentAt: new Date()
    });
    await sendOtpEmail(user.email, user.name, otp, OTP_EXPIRY_MINUTES);
    res.json({ message: 'A new verification code has been sent to your email.' });
  } catch (error) {
    console.error('[POST /auth/resend-otp]', error);
    res.status(500).json({ message: 'Server error' });
  }
});

router.get('/auth/me', authMiddleware, async (req, res) => {
  res.json(req.user);
});

// ── Trusted device management ("remember this device") ──────────────────────
// List the authenticated user's trusted devices. If the caller's raw device
// token is presented via the X-Device-Token header (sent automatically by
// the frontend whenever one is stored — see api.js), the matching entry is
// flagged isCurrent so the Manage Devices screen can highlight "this device".
router.get('/auth/trusted-devices', authMiddleware, async (req, res) => {
  try {
    const user = await User.findById(req.user._id).select('+trustedDevices');
    const rawCurrentToken = req.headers['x-device-token'];
    const currentTokenHash = rawCurrentToken ? sha256(rawCurrentToken) : null;
    const devices = (user.trustedDevices || [])
      .slice()
      .sort((a, b) => new Date(b.lastUsedAt) - new Date(a.lastUsedAt))
      .map(d => ({
        id: d._id,
        label: d.label,
        createdAt: d.createdAt,
        lastUsedAt: d.lastUsedAt,
        expiresAt: d.expiresAt,
        lastIp: d.lastIp,
        isCurrent: !!currentTokenHash && timingSafeEqualHex(currentTokenHash, d.tokenHash)
      }));
    res.json({ devices });
  } catch (error) {
    console.error('[GET /auth/trusted-devices]', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// Revoke every trusted device at once ("sign out all remembered devices").
// Placed before the :deviceId route below only for readability — Express
// distinguishes them by path shape, not declaration order.
router.delete('/auth/trusted-devices', authMiddleware, async (req, res) => {
  try {
    await User.updateOne({ _id: req.user._id }, { $set: { trustedDevices: [] } });
    res.json({ message: 'All trusted devices were removed. Every device, including this one, will need a verification code next time it signs in.' });
  } catch (error) {
    console.error('[DELETE /auth/trusted-devices]', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// Revoke a single trusted device by id.
router.delete('/auth/trusted-devices/:deviceId', authMiddleware, async (req, res) => {
  if (!mongoose.Types.ObjectId.isValid(req.params.deviceId)) {
    return res.status(400).json({ message: 'Invalid device id' });
  }
  try {
    await User.updateOne(
      { _id: req.user._id },
      { $pull: { trustedDevices: { _id: req.params.deviceId } } }
    );
    res.json({ message: 'Device removed. It will need a verification code next time it signs in.' });
  } catch (error) {
    console.error('[DELETE /auth/trusted-devices/:deviceId]', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// Lightweight credential check used ONLY by in-app re-authentication gates
// (e.g. confirming identity before revealing a restricted view) — verifies
// email+password and returns the safe user object, but issues no session
// token and does NOT trigger the OTP flow. Never use this to establish a
// login session.
router.post('/auth/verify-credentials', loginLimiter, async (req, res) => {
  const { email, password } = req.body;
  if (!email || !password) {
    return res.status(400).json({ message: 'Email and password are required' });
  }
  try {
    const user = await User.findOne({ email: email.trim().toLowerCase() })
      .select('+password +lockUntil');
    if (!user) return res.status(401).json({ message: 'Invalid credentials' });
    if (user.lockUntil && user.lockUntil > new Date()) {
      return res.status(423).json({ message: 'Account temporarily locked due to repeated failed attempts.' });
    }
    if (user.mustSetPassword) {
      return res.status(403).json({ message: 'This account has not completed password setup yet.' });
    }
    const isMatch = await bcrypt.compare(password, user.password);
    if (!isMatch) return res.status(401).json({ message: 'Invalid credentials' });
    res.json({ user: user.toJSON() });
  } catch (error) {
    console.error('[POST /auth/verify-credentials]', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// ── Forgot password (self-service) ────────────────────────────────────────────
// Always returns a generic success message, whether or not the email is
// registered, to avoid leaking which addresses have accounts.
router.post('/auth/forgot-password', forgotPasswordLimiter, async (req, res) => {
  const { email } = req.body;
  const generic = { message: 'If an account exists for that email, a password reset link has been sent.' };
  if (!email) return res.status(400).json({ message: 'Email is required' });
  try {
    const user = await User.findOne({ email: String(email).trim().toLowerCase() })
      .select('+passwordResetExpiresAt');
    if (!user) return res.json(generic); // don't reveal existence

    // Double-click / impatient re-request protection: if a reset link was
    // issued less than a minute ago, don't mint a new token — that would
    // silently invalidate the email that is probably still in flight. (Admin
    // invite links live 24h, so they never match this window.)
    const remainingMs = user.passwordResetExpiresAt ? user.passwordResetExpiresAt.getTime() - Date.now() : 0;
    const issuedWithinLastMinute =
      remainingMs > (PASSWORD_RESET_EXPIRY_MIN - 1) * 60 * 1000 &&
      remainingMs <= PASSWORD_RESET_EXPIRY_MIN * 60 * 1000;
    if (issuedWithinLastMinute) return res.json(generic);

    const token = generateSecureToken();
    await User.findByIdAndUpdate(user._id, {
      passwordResetTokenHash: sha256(token),
      passwordResetExpiresAt: new Date(Date.now() + PASSWORD_RESET_EXPIRY_MIN * 60 * 1000)
    });

    // Answer immediately and send in the background: the email provider being
    // slow must never make this request hang (the user would see an endless
    // spinner). Failures are logged so they are no longer invisible.
    res.json(generic);
    sendPasswordResetEmail(user.email, user.name, token, user._id.toString(), PASSWORD_RESET_EXPIRY_MIN)
      .catch((emailError) => {
        console.error(`[POST /auth/forgot-password] reset email FAILED to send for userId=${user._id}:`, emailError.message);
      });
  } catch (error) {
    console.error('[POST /auth/forgot-password]', error);
    // Still return the generic message so the client experience doesn't change.
    if (!res.headersSent) res.json(generic);
  }
});

// ── Set/reset password via emailed token ──────────────────────────────────────
// Shared by both the admin "set your password" invite and the self-service
// "forgot password" flow — both just need a valid uid+token pair.
router.post('/auth/set-password', setPasswordLimiter, async (req, res) => {
  const { uid, token, newPassword } = req.body;
  if (!uid || !token || !newPassword) {
    return res.status(400).json({ message: 'Missing required fields' });
  }
  if (!isStrongPassword(newPassword)) {
    return res.status(400).json({ message: PASSWORD_POLICY_MESSAGE });
  }
  if (!mongoose.Types.ObjectId.isValid(uid)) {
    return res.status(400).json({ message: 'Invalid or expired link' });
  }
  try {
    const user = await User.findById(uid).select('+passwordResetTokenHash +passwordResetExpiresAt');
    if (!user || !user.passwordResetTokenHash || !user.passwordResetExpiresAt) {
      return res.status(400).json({ message: 'Invalid or expired link' });
    }
    if (user.passwordResetExpiresAt < new Date()) {
      return res.status(400).json({ message: 'This link has expired. Please request a new one.' });
    }
    if (!timingSafeEqualHex(sha256(token), user.passwordResetTokenHash)) {
      return res.status(400).json({ message: 'Invalid or expired link' });
    }

    const hashedPassword = await bcrypt.hash(newPassword, 12);
    await User.findByIdAndUpdate(user._id, {
      password: hashedPassword,
      mustSetPassword: false,
      passwordResetTokenHash: null,
      passwordResetExpiresAt: null,
      failedLoginAttempts: 0,
      lockUntil: null,
      lastFailedLoginAt: null,
      otpCodeHash: null,
      otpExpiresAt: null,
      otpAttempts: 0,
      trustedDevices: [] // a changed password invalidates any previously-trusted browsers
    });
    res.json({ message: 'Password set successfully. You can now sign in.' });
  } catch (error) {
    console.error('[POST /auth/set-password]', error);
    res.status(500).json({ message: 'Server error' });
  }
});

router.post('/auth/verify-password', verifyLimiter, authMiddleware, async (req, res) => {
  const { userId, password } = req.body;
  if (!userId || !password) {
    return res.status(400).json({ message: 'userId and password are required' });
  }
  if (req.user._id.toString() !== userId && req.user.userType !== 'admin') {
    return res.status(403).json({ message: 'Access denied' });
  }
  try {
    const user = await User.findById(userId);
    if (!user) return res.status(404).json({ message: 'User not found' });
    const isMatch = await bcrypt.compare(password, user.password);
    res.json({ isValid: isMatch });
  } catch (error) {
    console.error('[POST /auth/verify-password]', error);
    res.status(500).json({ message: 'Server error' });
  }
});


// ═══════════════════════════════════════════════════════════════════════════
// USER ROUTES
// Order: static paths first, then /:id last
// ═══════════════════════════════════════════════════════════════════════════

router.get('/users', authMiddleware, async (req, res) => {
  if (req.user.userType !== 'admin') return res.status(403).json({ message: 'Access denied' });
  try {
    const users = await User.find().select('-password');
    res.json(users);
  } catch (error) {
    console.error('[GET /users]', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// Lightweight ping, called every ~60s by any logged-in tab (see
// App.jsx) purely to update lastSeenAt for the online-users monitor
// below. Deliberately does nothing else — no body, no response payload
// beyond a bare acknowledgement — so it stays cheap enough to call this
// often without meaningfully adding to server load.
router.post('/users/heartbeat', authMiddleware, async (req, res) => {
  try {
    await User.findByIdAndUpdate(req.user.id, { lastSeenAt: new Date() });
    res.json({ ok: true });
  } catch (error) {
    // Non-fatal by design — a missed heartbeat just means this user drops
    // off the online list a little early, not a real error worth surfacing.
    res.json({ ok: false });
  }
});

// A user counts as "online" if they've sent a heartbeat within this
// window — generous enough (3x the ~60s heartbeat interval) to tolerate
// one or two missed beats (a brief network hiccup, a backgrounded tab
// throttling its timers) without falsely showing someone as offline.
const ONLINE_THRESHOLD_MS = 3 * 60 * 1000;

router.get('/users/online', authMiddleware, async (req, res) => {
  if (req.user.userType !== 'admin' && req.user.userType !== 'secretariat') {
    return res.status(403).json({ message: 'Access denied' });
  }
  try {
    const since = new Date(Date.now() - ONLINE_THRESHOLD_MS);
    const online = await User.find({ lastSeenAt: { $gte: since } })
      .select('name userType raterType lastSeenAt')
      .sort({ name: 1 });
    res.json(online);
  } catch (error) {
    console.error('[GET /users/online]', error);
    res.status(500).json({ message: 'Failed to load online users' });
  }
});

// Team Chat channel AND 1-on-1 DMs, both Secretariat + Admin only — same
// audience as the online-users list above. History is loaded over plain
// REST (paginated backward via `before`); real-time delivery of NEW
// messages happens over the WebSocket connection set up in lib/socket.js.
// Sending always goes through the REST endpoint below rather than being
// accepted over the socket too, so it gets the same auth/validation/
// error-handling as every other write in this app for free.
const CHAT_AUDIENCE = (req, res, next) => {
  if (req.user.userType !== 'admin' && req.user.userType !== 'secretariat') {
    return res.status(403).json({ message: 'Access denied' });
  }
  next();
};

// The list of people available to DM or @mention — everyone in the chat
// audience, not just who's currently online (you can start a DM or
// mention someone who's offline right now, same as any real messenger;
// they'll just see it next time they're online).
router.get('/chat/roster', authMiddleware, CHAT_AUDIENCE, async (req, res) => {
  try {
    const roster = await User.find({ userType: { $in: ['admin', 'secretariat'] }, _id: { $ne: req.user._id } })
      .select('name userType')
      .sort({ name: 1 });
    res.json(roster);
  } catch (error) {
    console.error('[GET /chat/roster]', error);
    res.status(500).json({ message: 'Failed to load roster' });
  }
});

// ?with=<userId> → that DM thread. Omitted → the shared Team Chat channel.
router.get('/chat/messages', authMiddleware, CHAT_AUDIENCE, async (req, res) => {
  try {
    const limit = Math.min(parseInt(req.query.limit, 10) || 50, 100);
    const filter = req.query.before ? { createdAt: { $lt: new Date(req.query.before) } } : {};

    if (req.query.with) {
      const otherId = req.query.with;
      filter.$or = [
        { senderId: req.user._id, recipientId: otherId },
        { senderId: otherId, recipientId: req.user._id }
      ];
    } else {
      filter.recipientId = null;
    }

    // Fetched newest-first (for a cheap, index-backed query), then
    // reversed so the response is already in the oldest-to-newest order
    // a chat UI actually wants to render top-to-bottom.
    const messages = await ChatMessage.find(filter)
      .sort({ createdAt: -1 })
      .limit(limit)
      .lean();
    res.json(messages.reverse());
  } catch (error) {
    console.error('[GET /chat/messages]', error);
    res.status(500).json({ message: 'Failed to load chat messages' });
  }
});

router.post('/chat/messages', authMiddleware, CHAT_AUDIENCE, async (req, res) => {
  try {
    const text = (req.body.message || '').trim();
    if (!text) return res.status(400).json({ message: 'Message cannot be empty' });
    if (text.length > 2000) return res.status(400).json({ message: 'Message is too long (max 2000 characters)' });

    let recipientId = null;
    if (req.body.recipientId) {
      const recipient = await User.findById(req.body.recipientId).select('userType');
      if (!recipient || (recipient.userType !== 'admin' && recipient.userType !== 'secretariat')) {
        return res.status(400).json({ message: 'Invalid recipient' });
      }
      recipientId = req.body.recipientId;
    }

    // mentionedUserIds comes straight from the composer's @mention
    // autocomplete — see the note on the schema for why this isn't
    // re-parsed out of the message text server-side. Still validated
    // against the real roster rather than trusted blindly, and — for a
    // DM — silently narrowed to just the recipient, since mentioning
    // anyone else in a private conversation wouldn't make sense (they
    // have no way to see it) and shouldn't notify a third party.
    let mentions = [];
    if (Array.isArray(req.body.mentionedUserIds) && req.body.mentionedUserIds.length > 0) {
      const validRoster = await User.find({
        _id: { $in: req.body.mentionedUserIds },
        userType: { $in: ['admin', 'secretariat'] }
      }).select('_id');
      const validIds = new Set(validRoster.map(u => u._id.toString()));
      mentions = req.body.mentionedUserIds.filter(id => validIds.has(id));
      if (recipientId) mentions = mentions.filter(id => id === recipientId);
    }

    const saved = await ChatMessage.create({
      senderId: req.user._id,
      senderName: req.user.name,
      recipientId,
      message: text,
      mentions
    });
    const payload = saved.toObject();
    broadcastChatMessage(payload); // fan-out to the right room(s), including the sender's own other tabs
    mentions.forEach(userId => notifyMention(userId, payload));
    res.status(201).json(payload);
  } catch (error) {
    console.error('[POST /chat/messages]', error);
    res.status(500).json({ message: 'Failed to send message' });
  }
});

// One row per conversation the current user is part of: the shared Team
// Chat channel (always present) plus one entry per person they've
// exchanged DMs with — each with its last message and unread count, the
// standard "conversation list" shape any messenger's inbox view needs.
router.get('/chat/conversations', authMiddleware, CHAT_AUDIENCE, async (req, res) => {
  try {
    const myId = req.user._id;

    const [reads, dmPartners, lastTeamMsg] = await Promise.all([
      ChatRead.find({ userId: myId }).lean(),
      ChatMessage.aggregate([
        { $match: { recipientId: { $ne: null }, $or: [{ senderId: myId }, { recipientId: myId }] } },
        { $addFields: { otherId: { $cond: [{ $eq: ['$senderId', myId] }, '$recipientId', '$senderId'] } } },
        { $sort: { createdAt: -1 } },
        { $group: { _id: '$otherId', lastMessage: { $first: '$message' }, lastMessageAt: { $first: '$createdAt' }, lastSenderId: { $first: '$senderId' } } }
      ]),
      ChatMessage.findOne({ recipientId: null }).sort({ createdAt: -1 }).lean()
    ]);

    const readByKey = new Map(reads.map(r => [r.conversationKey, r.lastReadAt]));
    const otherIds = dmPartners.map(p => p._id);
    const otherUsers = await User.find({ _id: { $in: otherIds } }).select('name').lean();
    const nameById = new Map(otherUsers.map(u => [u._id.toString(), u.name]));

    const conversations = [];

    conversations.push({
      key: 'team',
      name: 'Team Chat',
      lastMessage: lastTeamMsg?.message || null,
      lastMessageAt: lastTeamMsg?.createdAt || null,
      unreadCount: lastTeamMsg
        ? await ChatMessage.countDocuments({
            recipientId: null,
            senderId: { $ne: myId },
            createdAt: { $gt: readByKey.get('team') || new Date(0) }
          })
        : 0
    });

    for (const p of dmPartners) {
      const key = p._id.toString();
      conversations.push({
        key,
        name: nameById.get(key) || 'Unknown user',
        lastMessage: p.lastMessage,
        lastMessageAt: p.lastMessageAt,
        unreadCount: p.lastSenderId.toString() === myId.toString() ? 0 : await ChatMessage.countDocuments({
          senderId: p._id,
          recipientId: myId,
          createdAt: { $gt: readByKey.get(key) || new Date(0) }
        })
      });
    }

    conversations.sort((a, b) => {
      if (a.key === 'team') return -1;
      if (b.key === 'team') return 1;
      return new Date(b.lastMessageAt || 0) - new Date(a.lastMessageAt || 0);
    });

    res.json(conversations);
  } catch (error) {
    console.error('[GET /chat/conversations]', error);
    res.status(500).json({ message: 'Failed to load conversations' });
  }
});

router.post('/chat/mark-read', authMiddleware, CHAT_AUDIENCE, async (req, res) => {
  try {
    const key = req.body.conversationKey;
    if (!key) return res.status(400).json({ message: 'conversationKey is required' });
    await ChatRead.findOneAndUpdate(
      { userId: req.user._id, conversationKey: key },
      { lastReadAt: new Date() },
      { upsert: true }
    );
    res.json({ ok: true });
  } catch (error) {
    console.error('[POST /chat/mark-read]', error);
    res.status(500).json({ message: 'Failed to mark as read' });
  }
});

router.get('/users/raters', authMiddleware, async (req, res) => {
  // F-08 FIX: Admin gets full rater objects (including _id for management).
  // Non-admin (secretariat) gets assignment fields needed for vacancy filtering
  // but NOT _id, password, or other sensitive fields that could enable IDOR attacks.
  try {
    const raters = await User.findRaters();
    // summary_viewer needs _id to match raters against ratings for PDF signatories
    if (req.user.userType !== 'admin' && req.user.userType !== 'summary_viewer') {
      return res.json(raters.map(r => ({
        name: r.name,
        raterType: r.raterType,
        userType: r.userType,
        position: r.position,
        designation: r.designation,
        assignedVacancies: r.assignedVacancies,
        assignedAssignment: r.assignedAssignment,
        assignedItemNumbers: r.assignedItemNumbers,
      })));
    }
    res.json(raters);
  } catch (error) {
    console.error('[GET /users/raters]', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// Returns all secretariat users with their vacancy assignment metadata.
// Accessible to both secretariat and admin so the Position Statistics panel
// can map item numbers back to the secretariat responsible for them.
router.get('/users/secretariats', authMiddleware, async (req, res) => {
  try {
    const secretariats = await User.findSecretariats();
    // Return safe subset — no passwords, no internal ids exposed to non-admins
    const safeFields = secretariats.map(s => ({
      _id:                s._id,
      name:               s.name,
      position:           s.position,
      designation:        s.designation,
      assignedVacancies:  s.assignedVacancies,
      assignedAssignment: s.assignedAssignment,
      assignedItemNumbers: s.assignedItemNumbers,
      administrativePrivilege: s.administrativePrivilege,
    }));
    res.json(safeFields);
  } catch (error) {
    console.error('[GET /users/secretariats]', error);
    res.status(500).json({ message: 'Server error' });
  }
});

router.post('/users', authMiddleware, async (req, res) => {
  if (req.user.userType !== 'admin') return res.status(403).json({ message: 'Access denied' });
  try {
    const { name, email, password, userType, raterType, position, designation, administrativePrivilege } = req.body;
    if (!name || !email || !password || !userType) {
      return res.status(400).json({ message: 'Missing required fields: name, email, password, userType' });
    }
    if (!isStrongPassword(password)) {
      return res.status(400).json({ message: PASSWORD_POLICY_MESSAGE });
    }
    const existingUser = await User.findOne({ email: email.trim().toLowerCase() });
    if (existingUser) return res.status(400).json({ message: 'User with this email already exists' });

    const hashedPassword = await bcrypt.hash(password, 12);
    const userData = {
      name: name.trim(),
      email: email.trim().toLowerCase(),
      password: hashedPassword,
      userType,
      administrativePrivilege: administrativePrivilege || false
    };
    if (raterType && raterType.trim() !== '') userData.raterType = raterType.trim();
    if (position && position.trim() !== '') userData.position = position.trim();
    if (designation && designation.trim() !== '') userData.designation = designation.trim();

    const user = new User(userData);
    await user.save();
    res.status(201).json(user.toJSON());
  } catch (error) {
    console.error('[POST /users]', error);
    if (error.code === 11000) return res.status(400).json({ message: 'User with this email already exists' });
    if (error.name === 'ValidationError') {
      const messages = Object.values(error.errors).map(err => err.message);
      return res.status(400).json({ message: 'Validation error: ' + messages.join(', ') });
    }
    res.status(500).json({ message: 'Server error during user creation' });
  }
});

router.post('/users/:userId/assign-vacancies', authMiddleware, async (req, res) => {
  if (req.user.userType !== 'admin') return res.status(403).json({ message: 'Access denied' });
  try {
    const { assignmentType, assignedAssignment, assignedItemNumbers } = req.body;
    if (!['none', 'all', 'assignment', 'specific'].includes(assignmentType)) {
      return res.status(400).json({ message: 'Invalid assignment type' });
    }
    const updateData = { assignedVacancies: assignmentType, assignedAssignment: null, assignedItemNumbers: [] };
    if (assignmentType === 'assignment') {
      if (!assignedAssignment || assignedAssignment.trim() === '') {
        return res.status(400).json({ message: 'Assignment is required for assignment-based allocation' });
      }
      updateData.assignedAssignment = assignedAssignment.trim();
    } else if (assignmentType === 'specific') {
      if (!assignedItemNumbers || assignedItemNumbers.length === 0) {
        return res.status(400).json({ message: 'At least one item number is required for specific allocation' });
      }
      updateData.assignedItemNumbers = assignedItemNumbers.filter(item => item && item.trim() !== '');
    }
    const user = await User.findByIdAndUpdate(req.params.userId, updateData, { new: true }).select('-password');
    if (!user) return res.status(404).json({ message: 'User not found' });
    res.json({ message: 'Vacancy assignment updated successfully', user });
  } catch (error) {
    console.error('[POST /users/:userId/assign-vacancies]', error);
    res.status(500).json({ message: process.env.NODE_ENV !== 'production' ? 'Server error: ' + error.message : 'Server error' });
  }
});

router.get('/users/:userId/assigned-vacancies', authMiddleware, async (req, res) => {
  // F-05 FIX: A user may only query their own assignments; admins can query any user.
  const isOwner = req.user._id.toString() === req.params.userId;
  const isAdmin = req.user.userType === 'admin';
  if (!isOwner && !isAdmin) return res.status(403).json({ message: 'Access denied' });
  try {
    const user = await User.findById(req.params.userId).select('-password');
    if (!user) return res.status(404).json({ message: 'User not found' });
    let assignedVacancies = [];
    if (user.assignedVacancies === 'all') {
      assignedVacancies = await Vacancy.find();
    } else if (user.assignedVacancies === 'assignment' && user.assignedAssignment) {
      assignedVacancies = await Vacancy.find({ assignment: user.assignedAssignment });
    } else if (user.assignedVacancies === 'specific' && user.assignedItemNumbers.length > 0) {
      assignedVacancies = await Vacancy.find({ itemNumber: { $in: user.assignedItemNumbers } });
    }
    res.json({
      user: {
        id: user._id, name: user.name,
        assignedVacancies: user.assignedVacancies,
        assignedAssignment: user.assignedAssignment,
        assignedItemNumbers: user.assignedItemNumbers
      },
      vacancies: assignedVacancies
    });
  } catch (error) {
    console.error('[GET /users/:userId/assigned-vacancies]', error);
    res.status(500).json({ message: process.env.NODE_ENV !== 'production' ? 'Server error: ' + error.message : 'Server error' });
  }
});

// Self-service password change — uses /auth/ namespace to avoid any
// collision with the /users/:id pattern entirely.
router.put('/auth/change-password', authMiddleware, async (req, res) => {
  try {
    const { currentPassword, newPassword } = req.body;
    if (!currentPassword) return res.status(400).json({ message: 'Current password is required' });
    if (!isStrongPassword(newPassword)) {
      return res.status(400).json({ message: PASSWORD_POLICY_MESSAGE });
    }
    if (currentPassword === newPassword) {
      return res.status(400).json({ message: 'New password must be different from current password' });
    }
    const user = await User.findById(req.user._id).select('+password');
    if (!user) return res.status(404).json({ message: 'User not found' });
    const isMatch = await bcrypt.compare(currentPassword, user.password);
    if (!isMatch) return res.status(401).json({ message: 'Current password is incorrect' });
    const hashedPassword = await bcrypt.hash(newPassword, 12);
    await User.findByIdAndUpdate(req.user._id, {
      password: hashedPassword,
      failedLoginAttempts: 0,
      lockUntil: null,
      trustedDevices: [] // a changed password invalidates any previously-trusted browsers
    });
    res.json({ message: 'Password changed successfully' });
  } catch (error) {
    console.error('[PUT /auth/change-password]', error);
    res.status(500).json({ message: process.env.NODE_ENV !== 'production' ? 'Server error: ' + error.message : 'Server error' });
  }
});

// Admin-only: directly set any user's password by ID (immediate, no email
// round-trip). Use POST /users/:id/send-password-setup instead when the
// user should choose their own password via an emailed link.
router.put('/users/:id/change-password', authMiddleware, async (req, res) => {
  if (req.user.userType !== 'admin') return res.status(403).json({ message: 'Access denied' });
  try {
    const { newPassword } = req.body;
    if (!isStrongPassword(newPassword)) {
      return res.status(400).json({ message: PASSWORD_POLICY_MESSAGE });
    }
    const user = await User.findById(req.params.id);
    if (!user) return res.status(404).json({ message: 'User not found' });
    const hashedPassword = await bcrypt.hash(newPassword, 12);
    await User.findByIdAndUpdate(req.params.id, {
      password: hashedPassword,
      mustSetPassword: false,
      passwordResetTokenHash: null,
      passwordResetExpiresAt: null,
      failedLoginAttempts: 0,
      lockUntil: null,
      lastFailedLoginAt: null,
      otpCodeHash: null,
      otpExpiresAt: null,
      otpAttempts: 0,
      trustedDevices: [] // a changed password invalidates any previously-trusted browsers
    });
    res.json({ message: `Password updated successfully for ${user.name}`, userName: user.name });
  } catch (error) {
    console.error('[PUT /users/:id/change-password]', error);
    res.status(500).json({ message: process.env.NODE_ENV !== 'production' ? 'Server error: ' + error.message : 'Server error' });
  }
});

// Admin-only: email the user a "set your password" link instead of setting
// one directly. Overwrites the current password with a random, unusable
// value so the account can't be signed into until the user completes setup
// via POST /auth/set-password. Intended for the email-replacement rollout:
// admin edits/replaces a user's email (PUT /users/:id), then calls this to
// invite them to set their own password on the new address.
router.post('/users/:id/send-password-setup', authMiddleware, async (req, res) => {
  if (req.user.userType !== 'admin') return res.status(403).json({ message: 'Access denied' });
  try {
    const user = await User.findById(req.params.id);
    if (!user) return res.status(404).json({ message: 'User not found' });

    const token = generateSecureToken();
    const unusablePassword = await bcrypt.hash(crypto.randomBytes(32).toString('hex'), 12);

    await User.findByIdAndUpdate(user._id, {
      password: unusablePassword,
      mustSetPassword: true,
      passwordResetTokenHash: sha256(token),
      passwordResetExpiresAt: new Date(Date.now() + PASSWORD_SETUP_EXPIRY_HRS * 60 * 60 * 1000),
      failedLoginAttempts: 0,
      lockUntil: null,
      lastFailedLoginAt: null,
      otpCodeHash: null,
      otpExpiresAt: null,
      otpAttempts: 0
    });

    await sendPasswordSetupEmail(user.email, user.name, token, user._id.toString(), PASSWORD_SETUP_EXPIRY_HRS);
    res.json({ message: `Password setup link sent to ${user.email}`, userName: user.name, email: user.email });
  } catch (error) {
    console.error('[POST /users/:id/send-password-setup]', error);
    res.status(500).json({ message: process.env.NODE_ENV !== 'production' ? 'Server error: ' + error.message : 'Server error' });
  }
});

// /:id routes LAST for users
router.put('/users/:id', authMiddleware, async (req, res) => {
  if (req.user.userType !== 'admin') return res.status(403).json({ message: 'Access denied' });
  try {
    // FIX: Only allow whitelisted fields to prevent arbitrary field injection
    const updateData = Object.fromEntries(
      Object.entries(req.body).filter(([k]) => USER_UPDATE_ALLOWED.includes(k))
    );
    if (typeof updateData.email === 'string') {
      const normalizedEmail = updateData.email.trim().toLowerCase();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail)) {
        return res.status(400).json({ message: 'Invalid email address' });
      }
      const existing = await User.findOne({ email: normalizedEmail, _id: { $ne: req.params.id } });
      if (existing) return res.status(400).json({ message: 'Another user with this email already exists' });
      updateData.email = normalizedEmail;
    }
    if (updateData.assignedVacancies === 'all') {
      updateData.assignedAssignment = null;
      updateData.assignedItemNumbers = [];
    } else if (updateData.assignedVacancies === 'assignment') {
      updateData.assignedItemNumbers = [];
    } else if (updateData.assignedVacancies === 'specific') {
      updateData.assignedAssignment = null;
    }
    const user = await User.findByIdAndUpdate(req.params.id, updateData, { new: true }).select('-password');
    if (!user) return res.status(404).json({ message: 'User not found' });
    res.json(user);
  } catch (error) {
    console.error('[PUT /users/:id]', error);
    if (error.code === 11000) return res.status(400).json({ message: 'Another user with this email already exists' });
    res.status(500).json({ message: process.env.NODE_ENV !== 'production' ? 'Server error: ' + error.message : 'Server error' });
  }
});

router.delete('/users/:id', authMiddleware, async (req, res) => {
  if (req.user.userType !== 'admin') return res.status(403).json({ message: 'Access denied' });
  try {
    const user = await User.findByIdAndDelete(req.params.id);
    if (!user) return res.status(404).json({ message: 'User not found' });
    res.json({ message: 'User deleted' });
  } catch (error) {
    console.error('[DELETE /users/:id]', error);
    res.status(500).json({ message: 'Server error' });
  }
});


// ═══════════════════════════════════════════════════════════════════════════
// VACANCY ROUTES
// ═══════════════════════════════════════════════════════════════════════════

router.get('/vacancies', authMiddleware, async (req, res) => {
  try {
    const vacancies = await Vacancy.find();
    res.json(vacancies);
  } catch (error) {
    console.error('[GET /vacancies]', error);
    res.status(500).json({ message: 'Server error' });
  }
});

router.get('/vacancies/assignments', authMiddleware, async (req, res) => {
  try {
    const vacancies = await Vacancy.find({}, 'assignment').lean();
    if (vacancies.length === 0) return res.json([]);
    const assignments = [...new Set(
      vacancies.map(v => v.assignment).filter(a => a && a.trim() !== '').map(a => a.trim())
    )].sort();
    res.json(assignments);
  } catch (error) {
    console.error('[GET /vacancies/assignments]', error);
    res.status(500).json({ message: 'Failed to fetch assignments', error: error.message });
  }
});

router.get('/vacancies/by-publication/:publicationRangeId', authMiddleware, async (req, res) => {
  try {
    const { includeArchived = 'false' } = req.query;
    const query = { publicationRangeId: req.params.publicationRangeId };
    if (includeArchived === 'false') query.isArchived = false;
    const vacancies = await Vacancy.find(query).sort({ itemNumber: 1 });
    res.json(vacancies);
  } catch (error) {
    console.error('[GET /vacancies/by-publication]', error);
    res.status(500).json({ message: process.env.NODE_ENV !== 'production' ? 'Server error: ' + error.message : 'Server error' });
  }
});

router.post('/vacancies/undo-import/:publicationRangeId', authMiddleware, async (req, res) => {
  if (req.user.userType !== 'admin') return res.status(403).json({ message: 'Access denied' });
  try {
    // F-12 FIX: Clamp minutesAgo to 1–60 — prevents wiping historically old records.
    const raw = parseInt(req.body.minutesAgo) || 5;
    const minutesAgo = Math.min(Math.max(raw, 1), 60);
    const cutoffTime = new Date(Date.now() - minutesAgo * 60 * 1000);
    const result = await Vacancy.deleteMany({
      publicationRangeId: req.params.publicationRangeId,
      createdAt: { $gte: cutoffTime },
      isArchived: false,
    });
    res.json({
      message: `Undo successful: Deleted ${result.deletedCount} recently imported vacancies`,
      deletedCount: result.deletedCount,
      cutoffTime,
    });
  } catch (error) {
    console.error('[POST /vacancies/undo-import]', error);
    res.status(500).json({ message: process.env.NODE_ENV !== 'production' ? 'Server error: ' + error.message : 'Server error' });
  }
});

router.post('/vacancies/upload-csv/:publicationRangeId', authMiddleware, async (req, res) => {
  if (req.user.userType !== 'admin') return res.status(403).json({ message: 'Access denied' });
  try {
    if (!req.files || !req.files.csv) return res.status(400).json({ message: 'No file uploaded' });

    // FIX: Validate file type
    try { validateCsvFile(req.files.csv); } catch (e) {
      return res.status(400).json({ message: e.message });
    }

    const publicationRange = await PublicationRange.findById(req.params.publicationRangeId);
    if (!publicationRange) return res.status(404).json({ message: 'Publication range not found' });
    if (publicationRange.isArchived) {
      return res.status(400).json({ message: 'Cannot import to archived publication range' });
    }

    const vacanciesData = parseCSV(req.files.csv.data);

    // Validate required fields first — give clear error instead of crashing
    const invalidRows = [];
    const validRows   = [];
    vacanciesData.forEach((vacancy, index) => {
      const missing = [];
      if (!vacancy.itemNumber || !vacancy.itemNumber.trim()) missing.push('itemNumber');
      if (!vacancy.position   || !vacancy.position.trim())   missing.push('position');
      if (!vacancy.assignment || !vacancy.assignment.trim())  missing.push('assignment');
      if (missing.length > 0) {
        invalidRows.push({ row: index + 2, missingFields: missing });
      } else {
        validRows.push(vacancy);
      }
    });

    if (invalidRows.length > 0) {
      return res.status(400).json({
        message: `${invalidRows.length} row(s) are missing required fields`,
        invalidRows,
        hint: 'Required columns: itemNumber, position, assignment'
      });
    }

    const processedVacancies = validRows.map(vacancy => ({
      itemNumber: vacancy.itemNumber.trim(),
      position:   vacancy.position.trim(),
      assignment: vacancy.assignment.trim(),
      salaryGrade: Number(vacancy.salaryGrade) || 1,
      publicationRangeId: publicationRange._id,
      qualifications: {
        education:   vacancy.education   || '',
        training:    vacancy.training    || '',
        experience:  vacancy.experience  || '',
        eligibility: vacancy.eligibility || ''
      }
    }));

    const existingItemNumbers = await Vacancy.find({
      publicationRangeId: publicationRange._id, isArchived: false
    }).distinct('itemNumber');
    const existingSet = new Set(existingItemNumbers);
    const duplicates  = processedVacancies.filter(v => existingSet.has(v.itemNumber));
    if (duplicates.length > 0) {
      return res.status(400).json({
        message: 'Duplicate item numbers found in this publication range',
        duplicates: duplicates.map(d => d.itemNumber)
      });
    }

    // Batch lookup — single query instead of one per row
    const itemNums = processedVacancies.map(v => v.itemNumber);
    const archivedVacancies = await Vacancy.find({
      itemNumber: { $in: itemNums },
      publicationRangeId: publicationRange._id,
      isArchived: true
    });
    const archivedMap = new Map(archivedVacancies.map(v => [v.itemNumber, v]));

    const unarchived = [];
    const toInsert   = [];

    for (const v of processedVacancies) {
      const archivedVacancy = archivedMap.get(v.itemNumber);
      if (archivedVacancy) {
        await Vacancy.findByIdAndUpdate(archivedVacancy._id, {
          isArchived: false, archivedAt: null, archivedBy: null
        });
        await Competency.updateMany(
          { $or: [{ vacancyId: archivedVacancy._id }, { vacancyIds: archivedVacancy._id }] },
          { $set: { isArchived: false, archivedAt: null, archivedBy: null } }
        );
        unarchived.push(v.itemNumber);
      } else {
        toInsert.push(v);
      }
    }

    if (toInsert.length > 0) await Vacancy.insertMany(toInsert);

    res.json({
      message: `Vacancies uploaded successfully. ${toInsert.length} created, ${unarchived.length} unarchived.`,
      created: toInsert.length, unarchived: unarchived.length, unarchivedItemNumbers: unarchived
    });
  } catch (error) {
    console.error('[POST /vacancies/upload-csv]', error);
    res.status(500).json({ message: 'Failed to upload CSV: ' + error.message });
  }
});

router.get('/vacancies/:id', authMiddleware, async (req, res) => {
  try {
    const vacancy = await Vacancy.findById(req.params.id);
    if (!vacancy) return res.status(404).json({ message: 'Vacancy not found' });
    res.json(vacancy);
  } catch (error) {
    console.error('[GET /vacancies/:id]', error);
    res.status(500).json({ message: 'Server error' });
  }
});

router.post('/vacancies', authMiddleware, async (req, res) => {
  if (req.user.userType !== 'admin') return res.status(403).json({ message: 'Access denied' });
  try {
    // F-06 FIX: Only allowlisted fields accepted — no mass assignment.
    const vacancyData = Object.fromEntries(
      Object.entries(req.body).filter(([k]) => VACANCY_CREATE_ALLOWED.includes(k))
    );
    vacancyData.qualifications = {
      education:   req.body.qualifications?.education   || '',
      training:    req.body.qualifications?.training    || '',
      experience:  req.body.qualifications?.experience  || '',
      eligibility: req.body.qualifications?.eligibility || ''
    };
    vacancyData.requiresPreEmploymentExam = req.body.requiresPreEmploymentExam === true;
    const vacancy = new Vacancy(vacancyData);
    await vacancy.save();
    res.json(vacancy);
  } catch (error) {
    console.error('[POST /vacancies]', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// Bulk-toggle "Requires pre-employment examination" across many items at
// once, so an admin doesn't have to open the full edit modal for each item
// just to flip one checkbox — see BulkPreEmploymentExamModal in
// AdminView.jsx. Registered ahead of PUT /vacancies/:id purely for
// readability; Express wouldn't actually confuse the two regardless of
// order, since this path has an extra segment (/vacancies/bulk/...) that
// :id (a single segment) can never match.
router.put('/vacancies/bulk/pre-employment-exam', authMiddleware, async (req, res) => {
  if (req.user.userType !== 'admin') return res.status(403).json({ message: 'Access denied' });
  try {
    const updates = Array.isArray(req.body.updates) ? req.body.updates : [];
    if (updates.length === 0) {
      return res.status(400).json({ message: 'No updates provided' });
    }
    const ops = updates
      .filter(u => u && u.id)
      .map(u => ({
        updateOne: {
          filter: { _id: u.id },
          update: { $set: { requiresPreEmploymentExam: u.requiresPreEmploymentExam === true } }
        }
      }));
    if (ops.length === 0) {
      return res.status(400).json({ message: 'No valid updates provided' });
    }
    const result = await Vacancy.bulkWrite(ops, { ordered: false });
    res.json({ modifiedCount: result.modifiedCount ?? 0 });
  } catch (error) {
    console.error('[PUT /vacancies/bulk/pre-employment-exam]', error);
    res.status(500).json({ message: process.env.NODE_ENV !== 'production' ? 'Server error: ' + error.message : 'Server error' });
  }
});

router.put('/vacancies/:id', authMiddleware, async (req, res) => {
  if (req.user.userType !== 'admin') return res.status(403).json({ message: 'Access denied' });
  try {
    // F-06 FIX: Only allowlisted fields accepted — no mass assignment.
    const updateData = Object.fromEntries(
      Object.entries(req.body).filter(([k]) => VACANCY_UPDATE_ALLOWED.includes(k))
    );
    if (req.body.qualifications) {
      updateData.qualifications = {
        education:   req.body.qualifications?.education   || '',
        training:    req.body.qualifications?.training    || '',
        experience:  req.body.qualifications?.experience  || '',
        eligibility: req.body.qualifications?.eligibility || ''
      };
    }
    if ('requiresPreEmploymentExam' in req.body) {
      updateData.requiresPreEmploymentExam = req.body.requiresPreEmploymentExam === true;
    }
    const vacancy = await Vacancy.findByIdAndUpdate(req.params.id, updateData, { new: true });
    if (!vacancy) return res.status(404).json({ message: 'Vacancy not found' });
    res.json(vacancy);
  } catch (error) {
    console.error('[PUT /vacancies/:id]', error);
    res.status(500).json({ message: 'Server error' });
  }
});

router.delete('/vacancies/:id', authMiddleware, async (req, res) => {
  if (req.user.userType !== 'admin') return res.status(403).json({ message: 'Access denied' });
  try {
    const vacancy = await Vacancy.findByIdAndDelete(req.params.id);
    if (!vacancy) return res.status(404).json({ message: 'Vacancy not found' });
    res.json({ message: 'Vacancy deleted' });
  } catch (error) {
    console.error('[DELETE /vacancies/:id]', error);
    res.status(500).json({ message: 'Server error' });
  }
});

router.post('/vacancies/:vacancyId/clone-to-publication/:publicationRangeId', authMiddleware, async (req, res) => {
  if (req.user.userType !== 'admin') return res.status(403).json({ message: 'Access denied' });
  try {
    const sourceVacancy = await Vacancy.findById(req.params.vacancyId);
    if (!sourceVacancy) return res.status(404).json({ message: 'Source vacancy not found' });
    const targetPublicationRange = await PublicationRange.findById(req.params.publicationRangeId);
    if (!targetPublicationRange) return res.status(404).json({ message: 'Target publication range not found' });
    if (targetPublicationRange.isArchived) {
      return res.status(400).json({ message: 'Cannot clone to archived publication range' });
    }
    const existingVacancy = await Vacancy.findOne({
      itemNumber: sourceVacancy.itemNumber,
      publicationRangeId: targetPublicationRange._id,
      isArchived: false
    });
    if (existingVacancy) {
      return res.status(400).json({
        message: `Vacancy with item number ${sourceVacancy.itemNumber} already exists in ${targetPublicationRange.name}`
      });
    }
    const clonedVacancy = new Vacancy({
      itemNumber: sourceVacancy.itemNumber,
      position:   sourceVacancy.position,
      assignment: sourceVacancy.assignment,
      salaryGrade: sourceVacancy.salaryGrade,
      publicationRangeId: targetPublicationRange._id,
      qualifications: {
        education:   sourceVacancy.qualifications?.education   || '',
        training:    sourceVacancy.qualifications?.training    || '',
        experience:  sourceVacancy.qualifications?.experience  || '',
        eligibility: sourceVacancy.qualifications?.eligibility || ''
      },
      isArchived: false, archivedAt: null, archivedBy: null
    });
    await clonedVacancy.save();

    const sourceCompetencies = await Competency.find({
      $or: [{ vacancyId: sourceVacancy._id }, { vacancyIds: sourceVacancy._id }]
    });
    const clonedCompetencies = [];
    for (const comp of sourceCompetencies) {
      if (!comp.isFixed) {
        const clonedComp = new Competency({
          name: comp.name, type: comp.type, isFixed: false,
          vacancyId:  comp.vacancyIds && comp.vacancyIds.length > 1 ? null : clonedVacancy._id,
          vacancyIds: comp.vacancyIds && comp.vacancyIds.length > 1 ? [clonedVacancy._id] : []
        });
        await clonedComp.save();
        clonedCompetencies.push(clonedComp);
      }
    }
    res.json({
      message: `Vacancy cloned successfully to ${targetPublicationRange.name}`,
      clonedVacancy, competenciesCloned: clonedCompetencies.length,
      sourcePublicationRange: sourceVacancy.publicationRangeId,
      targetPublicationRange: targetPublicationRange._id
    });
  } catch (error) {
    console.error('[POST /vacancies/:id/clone-to-publication]', error);
    res.status(500).json({ message: process.env.NODE_ENV !== 'production' ? 'Server error: ' + error.message : 'Server error' });
  }
});


// ═══════════════════════════════════════════════════════════════════════════
// CANDIDATE ROUTES
// ═══════════════════════════════════════════════════════════════════════════

router.get('/candidates', authMiddleware, async (req, res) => {
  try {
    // F-09 FIX: Raters only see candidates for their assigned item numbers.
    // Admin and secretariat see all candidates.
    if (req.user.userType === 'rater') {
      let filter = {};
      if (req.user.assignedVacancies === 'specific' && req.user.assignedItemNumbers?.length > 0) {
        filter.itemNumber = { $in: req.user.assignedItemNumbers };
      } else if (req.user.assignedVacancies === 'assignment' && req.user.assignedAssignment) {
        const vacancies = await Vacancy.find({ assignment: req.user.assignedAssignment }, 'itemNumber');
        filter.itemNumber = { $in: vacancies.map(v => v.itemNumber) };
      } else if (req.user.assignedVacancies === 'none') {
        return res.json([]); // No assignments — return nothing
      }
      // assignedVacancies === 'all': no filter, rater sees everything
      const candidates = await Candidate.find(filter)
        .select(CANDIDATE_CLIENT_PROJECTION)
        .lean();
      return res.json(prepareCandidateResponse(candidates));
    }
    const candidates = await Candidate.find()
      .select(CANDIDATE_CLIENT_PROJECTION)
      .lean();
    res.json(prepareCandidateResponse(candidates));
  } catch (error) {
    console.error('[GET /candidates]', error);
    res.status(500).json({ message: 'Server error' });
  }
});

router.get('/candidates/export-summary-csv', exportLimiter, authMiddleware, async (req, res) => {
  try {
    // Only export candidates belonging to active (non-archived) publication ranges
    const activeRanges = await PublicationRange.find({ isArchived: false }, '_id');
    const activeRangeIds = activeRanges.map(r => r._id);

    // MEMORY FIX: exclude the large/unbounded fields (see CANDIDATE_CLIENT_PROJECTION
    // above) before sorting. Without this, Mongo has to hold full documents
    // (which can carry 100KB+ each from extractedDocumentCache/lastAiEvaluation)
    // in memory to sort by fullName, which blows the 32MB in-memory sort limit
    // and 500s once there are enough candidates. .lean() + .allowDiskUse(true)
    // are added as extra headroom.
    const candidates = await Candidate.find(
      { publicationRangeId: { $in: activeRangeIds }, isArchived: false }
    )
      .select(CANDIDATE_CLIENT_PROJECTION)
      .sort({ fullName: 1 })
      .allowDiskUse(true)
      .lean();
    if (candidates.length === 0) return res.status(404).json({ message: 'No candidates found for export' });

    const vacancies = await Vacancy.find({ publicationRangeId: { $in: activeRangeIds } }, 'itemNumber position assignment');
    const itemNumberToPosition = {};
    const itemNumberToAssignment = {};
    vacancies.forEach(v => {
      itemNumberToPosition[v.itemNumber] = v.position;
      itemNumberToAssignment[v.itemNumber] = v.assignment;
    });

    const headers = [
      'Full Name', 'Gender', 'Assignment', 'Item Number', 'Position Applied',
      'Status', 'Education Comments', 'Training Comments',
      'Experience Comments', 'Eligibility Comments',
      'Govt Agency', 'Govt Position', 'Govt Employment Status', 'Govt Employment Period',
      'Govt Employment End Date', 'Pre-Assessment Exam Consideration', 'Govt Remarks'
    ];
    const rows = candidates.map(c => [
      c.fullName || '', c.gender || '', itemNumberToAssignment[c.itemNumber] || 'N/A',
      c.itemNumber || '', itemNumberToPosition[c.itemNumber] || 'N/A', c.status || '',
      c.comments?.education || '', c.comments?.training || '',
      c.comments?.experience || '', c.comments?.eligibility || '',
      c.governmentEmployment?.agency           || '',
      c.governmentEmployment?.position         || '',
      c.governmentEmployment?.status           || '',
      c.governmentEmployment?.employmentPeriod === 'present'        ? 'Present Employment'  :
      c.governmentEmployment?.employmentPeriod === 'within_2_years' ? 'Within Last 2 Years' : '',
      c.governmentEmployment?.employmentEndDate
        ? new Date(c.governmentEmployment.employmentEndDate).toLocaleDateString('en-PH', { year: 'numeric', month: 'short', day: 'numeric' })
        : '',
      c.governmentEmployment?.preAssessmentExam === 'more_than_6_months' ? 'More than 6 Months' :
      c.governmentEmployment?.preAssessmentExam === 'less_than_6_months' ? 'Less than 6 Months' : '',
      c.governmentEmployment?.remarks          || ''
    ]);

    const csvContent = [headers, ...rows].map(r => r.map(escapeCsvValue).join(',')).join('\n');
    const filename = `candidates_summary_${new Date().toISOString().split('T')[0]}.csv`;
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.send('\ufeff' + csvContent);
  } catch (error) {
    console.error('[GET /candidates/export-summary-csv]', error);
    res.status(500).json({ message: process.env.NODE_ENV !== 'production' ? 'Server error: ' + error.message : 'Server error' });
  }
});

router.get('/candidates/export-csv', exportLimiter, authMiddleware, async (req, res) => {
  try {
    const { itemNumber, assignment, position } = req.query;
    let filter = {};
    if (itemNumber) {
      filter.itemNumber = itemNumber;
    } else if (position && assignment) {
      const vacancies = await Vacancy.find({ assignment, position }, 'itemNumber');
      filter.itemNumber = { $in: vacancies.map(v => v.itemNumber) };
    } else if (assignment) {
      const vacancies = await Vacancy.find({ assignment }, 'itemNumber');
      filter.itemNumber = { $in: vacancies.map(v => v.itemNumber) };
    }

    const candidates = await Candidate.find(filter)
      .populate('commentsHistory.commentedBy', 'name')
      .select(CANDIDATE_CLIENT_PROJECTION)
      .sort({ fullName: 1 })
      .lean();
    if (candidates.length === 0) return res.status(404).json({ message: 'No candidates found for export' });

    // This CSV reads c.age directly rather than going through toJSON, so the
    // same live-age rule has to be applied explicitly now that it's lean.
    prepareCandidateResponse(candidates);

    const getLastCommenterInfo = (candidate, field) => {
      // Lean docs return the raw stored document: a candidate created before
      // commentsHistory existed has no such key at all, where a hydrated doc
      // would have substituted the schema default []. Guard explicitly.
      const fieldHistory = (candidate.commentsHistory || [])
        .filter(h => h.field === field)
        .sort((a, b) => new Date(b.commentedAt) - new Date(a.commentedAt));
      if (fieldHistory.length > 0) {
        return {
          name: fieldHistory[0].commentedBy?.name || 'Unknown',
          date: new Date(fieldHistory[0].commentedAt).toLocaleString('en-US', {
            year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit'
          })
        };
      }
      return { name: 'N/A', date: 'N/A' };
    };

    const headers = [
      'Full Name', 'Item Number', 'Gender', 'Date of Birth', 'Age', 'Eligibility', 'Status',
      'Education Comments', 'Education Last Updated By', 'Education Last Updated At',
      'Training Comments', 'Training Last Updated By', 'Training Last Updated At',
      'Experience Comments', 'Experience Last Updated By', 'Experience Last Updated At',
      'Eligibility Comments', 'Eligibility Last Updated By', 'Eligibility Last Updated At',
      'Professional License', 'Letter of Intent', 'Personal Data Sheet',
      'Work Experience Sheet', 'Proof of Eligibility', 'Certificates', 'IPCR',
      'Certificate of Employment', 'Diploma', 'Transcript of Records',
      'Govt Agency', 'Govt Position', 'Govt Employment Status', 'Govt Employment Period',
      'Govt Employment End Date', 'Pre-Assessment Exam Consideration', 'Govt Remarks'
    ];

    const rows = candidates.map(c => {
      const edu   = getLastCommenterInfo(c, 'education');
      const train = getLastCommenterInfo(c, 'training');
      const exp   = getLastCommenterInfo(c, 'experience');
      const elig  = getLastCommenterInfo(c, 'eligibility');
      return [
        c.fullName || '', c.itemNumber || '', c.gender || '',
        c.dateOfBirth ? new Date(c.dateOfBirth).toLocaleDateString() : '',
        c.age || '', c.eligibility || '', c.status || '',
        c.comments?.education || '', edu.name, edu.date,
        c.comments?.training  || '', train.name, train.date,
        c.comments?.experience|| '', exp.name,  exp.date,
        c.comments?.eligibility||'', elig.name, elig.date,
        c.professionalLicense||'', c.letterOfIntent||'', c.personalDataSheet||'',
        c.workExperienceSheet||'', c.proofOfEligibility||'', c.certificates||'',
        c.ipcr||'', c.certificateOfEmployment||'', c.diploma||'', c.transcriptOfRecords||'',
        c.governmentEmployment?.agency           || '',
        c.governmentEmployment?.position         || '',
        c.governmentEmployment?.status           || '',
        c.governmentEmployment?.employmentPeriod === 'present'       ? 'Present Employment'  :
        c.governmentEmployment?.employmentPeriod === 'within_2_years'? 'Within Last 2 Years' : '',
        c.governmentEmployment?.employmentEndDate
          ? new Date(c.governmentEmployment.employmentEndDate).toLocaleDateString('en-PH', { year: 'numeric', month: 'short', day: 'numeric' })
          : '',
        c.governmentEmployment?.preAssessmentExam === 'more_than_6_months' ? 'More than 6 Months' :
        c.governmentEmployment?.preAssessmentExam === 'less_than_6_months' ? 'Less than 6 Months' : '',
        c.governmentEmployment?.remarks          || ''
      ];
    });

    const csvContent = [headers, ...rows].map(r => r.map(escapeCsvValue).join(',')).join('\n');
    const timestamp  = new Date().toISOString().split('T')[0];
    const filename   = itemNumber
      ? `candidates_${itemNumber.replace(/[^a-zA-Z0-9]/g, '_')}_${timestamp}.csv`
      : `candidates_export_${timestamp}.csv`;
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.send('\ufeff' + csvContent);
  } catch (error) {
    console.error('[GET /candidates/export-csv]', error);
    res.status(500).json({ message: process.env.NODE_ENV !== 'production' ? 'Server error: ' + error.message : 'Server error' });
  }
});

router.get('/candidates/item/:itemNumber', authMiddleware, async (req, res) => {
  try {
    const itemNumber = decodeURIComponent(req.params.itemNumber);
    const { includeArchived = 'false' } = req.query;
    const query = { itemNumber };
    if (includeArchived === 'false') query.isArchived = false;
    const candidates = await Candidate.find(query)
      .populate('commentsHistory.commentedBy', 'name userType')
      .populate('statusHistory.changedBy', 'name userType')
      .select(CANDIDATE_CLIENT_PROJECTION)
      .sort({ fullName: 1 })
      .lean();
    res.json(prepareCandidateResponse(candidates));
  } catch (error) {
    console.error('[GET /candidates/item/:itemNumber]', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// PERF: batch version of the route above — accepts many item numbers in one
// request instead of the caller firing one GET per item number in parallel
// (SecretariatView's Assignment Summary did exactly this: a Secretariat
// assigned to dozens of items meant dozens of simultaneous round-trips just
// to build one summary) or fetching every candidate in the system and
// filtering client-side (InterviewSummaryGeneratorV2's sibling-item PDF
// export did this — correct, but pulling every candidate everywhere has to
// re-download to find a handful of sibling items).
//
// POST, not GET-with-query-string: a Secretariat with 'all' assignment scope
// can legitimately have a long enough item-number list that it's not worth
// gambling on a URL-length ceiling — the list belongs in a body, not a
// query param, once it's unbounded.
router.post('/candidates/by-item-numbers', authMiddleware, async (req, res) => {
  try {
    const itemNumbers = Array.isArray(req.body.itemNumbers)
      ? [...new Set(req.body.itemNumbers.filter(Boolean))]
      : [];
    if (itemNumbers.length === 0) return res.json([]);

    const query = { itemNumber: { $in: itemNumbers } };
    if (req.body.includeArchived !== true) query.isArchived = false;

    const candidates = await Candidate.find(query)
      .populate('commentsHistory.commentedBy', 'name userType')
      .populate('statusHistory.changedBy', 'name userType')
      .select(CANDIDATE_CLIENT_PROJECTION)
      .sort({ fullName: 1 })
      .lean();
    res.json(prepareCandidateResponse(candidates));
  } catch (error) {
    console.error('[POST /candidates/by-item-numbers]', error);
    res.status(500).json({ message: 'Server error' });
  }
});
// ── PERF: Batch board endpoint — SG-aware rater counts ────────────────────────
// For SG≤14 positions only REGMEM and END-USER ratings count toward completion.
// For SG≥15 all 6 rater types count. raterCount and requiredRaters in the
// response already reflect this so the frontend metrics are correct.
router.get('/candidates/item/:itemNumber/board', authMiddleware, async (req, res) => {
  try {
    const itemNumber = decodeURIComponent(req.params.itemNumber);

    // 1. Candidates + vacancy + rater roster in parallel
    const [candidates, vacancy, allRaters] = await Promise.all([
      Candidate.find({ itemNumber, isArchived: false, status: 'long_list' })
        .select('_id fullName').lean(),
      Vacancy.findOne({ itemNumber, isArchived: false }).select('salaryGrade').lean(),
      User.find({ userType: 'rater' }).select('_id raterType').lean()
    ]);

    const sg = vacancy?.salaryGrade || null;

    // 2. Determine which rater IDs are "required" for this SG
    // SG≤14: only Regular Member + End-User count toward completion.
    // SG≥15: all 6 rater types count.
    const requiredTypes = sg && sg <= 14
      ? new Set(['Regular Member', 'End-User'])
      : new Set(['Chairperson', 'Vice-Chairperson', 'Regular Member', 'DENREU', 'Gender and Development', 'End-User']);
    const requiredRaterIds = new Set(
      allRaters.filter(r => requiredTypes.has(r.raterType)).map(r => r._id.toString())
    );
    const requiredRaters = requiredTypes.size;

    if (!candidates.length) return res.json({ board: [], salaryGrade: sg, requiredRaters });

    const candidateIds = candidates.map(c => c._id);

    // 3. Fetch ALL ratings for these candidates + item in ONE query
    //    Include competencyType so we can compute per-type averages for CER score
    const allRatings = await Rating.find({ candidateId: { $in: candidateIds }, itemNumber })
      .select('candidateId raterId score competencyType interviewDate createdAt').lean();

    // 4. Aggregate per-candidate stats in JS — only count required rater types
    //    Also track per-competency-type score arrays so we can compute the CER
    //    formula on the backend (matching the frontend modal calculation exactly):
    //      psychoSocial = basicAvg * 2          (0-10)
    //      potential    = ((orgAvg + minAvg) / 2) * 2   for SG<18
    //                   = ((orgAvg + leadershipAvg + minAvg) / 3) * 2  for SG>=18
    //      cerScore     = (psychoSocial + potential) / 2  (0-10)
    const COMP_TYPES = ['basic', 'organizational', 'leadership', 'minimum'];
    const statsMap = {};
    for (const r of allRatings) {
      const key = r.candidateId.toString();
      if (!statsMap[key]) {
        statsMap[key] = {
          qualifiedRaterIds: new Set(),
          lastRatedAt: null,
          // per-type score buckets — keyed by competencyType
          typeScores: { basic: [], organizational: [], leadership: [], minimum: [] },
        };
      }
      const s = statsMap[key];
      const raterIdStr = (r.raterId?._id || r.raterId).toString();
      if (requiredRaterIds.has(raterIdStr)) {
        if (r.score > 0) {
          const ct = r.competencyType;
          if (ct && COMP_TYPES.includes(ct)) s.typeScores[ct].push(r.score);
          s.qualifiedRaterIds.add(raterIdStr);
        }
      }
      const d = new Date(r.interviewDate || r.createdAt || 0);
      if (!s.lastRatedAt || d > s.lastRatedAt) s.lastRatedAt = d;
    }

    // 5. Helper: average of an array, 0 if empty
    const avg = arr => arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : 0;

    // 6. Compute CER score (0–10) per candidate — mirrors frontend calculateFinalScores:
    //    psychoSocial = basicAvg * 2
    //    potential    = ((orgAvg + minAvg) / 2) * 2          for SG < 18
    //                 = ((orgAvg + leaderAvg + minAvg) / 3) * 2  for SG >= 18
    //    cerScore     = (psychoSocial + potential) / 2
    const cerForStats = (s) => {
      if (!s) return 0;
      const basicAvg  = avg(s.typeScores.basic);
      const orgAvg    = avg(s.typeScores.organizational);
      const leaderAvg = avg(s.typeScores.leadership);
      const minAvg    = avg(s.typeScores.minimum);
      const psychoSocial = basicAvg * 2;
      const potential = sg && sg >= 18
        ? ((orgAvg + leaderAvg + minAvg) / 3) * 2
        : ((orgAvg + minAvg) / 2) * 2;
      if (psychoSocial === 0 && potential === 0) return 0;
      return Math.round(((psychoSocial + potential) / 2) * 100) / 100;
    };

    const board = candidates.map(c => {
      const s = statsMap[c._id.toString()];
      const cerScore = cerForStats(s);
      return {
        id: c._id,
        name: c.fullName,
        cerScore,
        raterCount: s ? s.qualifiedRaterIds.size : 0,
        lastRatedAt: s ? s.lastRatedAt : null,
      };
    });

    res.json({ board, salaryGrade: sg, requiredRaters });
  } catch (error) {
    console.error('[GET /candidates/item/:itemNumber/board]', error);
    res.status(500).json({ message: 'Server error' });
  }
});


router.get('/candidates/comment-suggestions/:field', authMiddleware, async (req, res) => {
  // F-11 FIX: Secretariat evaluation language must not be visible to raters.
  if (req.user.userType === 'rater') return res.status(403).json({ message: 'Access denied' });
  try {
    const { field } = req.params;
    const { limit = 250 } = req.query;
    const validFields = ['education', 'training', 'experience', 'eligibility'];
    if (!validFields.includes(field)) return res.status(400).json({ message: 'Invalid field' });

    const maxSuggestions = Math.min(Math.max(parseInt(limit) || 100, 1), 500);

    // PERF: Aggregation pipeline — frequency counting runs in the DB engine.
    // Only the top-N strings travel over the wire instead of up to 1,000 full documents.
    const pipeline = [
      { $match: { [`comments.${field}`]: { $exists: true, $ne: '' } } },
      { $project: { comment: `$comments.${field}` } },
      { $group: { _id: '$comment', count: { $sum: 1 } } },
      { $sort: { count: -1 } },
      { $limit: maxSuggestions }
    ];

    const rawSuggestions = await Candidate.aggregate(pipeline);
    const suggestions = rawSuggestions.map(({ _id: comment }) =>
      comment.trim().replace(/\s+/g, ' ')
        .replace(/\s*(,.:;!?)\s*/g, '$1').replace(/([(),.:;!?])+/g, '$1')
        .replace(/[\u200B-\u200D\uFEFF]/g, '').replace(/\u00A0/g, ' ')
        .normalize('NFKC').toUpperCase()
    );
    res.json(suggestions);
  } catch (error) {
    console.error('[GET /candidates/comment-suggestions]', error);
    res.status(500).json({ message: process.env.NODE_ENV !== 'production' ? 'Server error: ' + error.message : 'Server error' });
  }
});

router.get('/candidates/by-publication/:publicationRangeId', authMiddleware, async (req, res) => {
  try {
    const { includeArchived = 'false' } = req.query;
    const query = { publicationRangeId: req.params.publicationRangeId };
    if (includeArchived === 'false') query.isArchived = false;
    const candidates = await Candidate.find(query)
      .populate('commentsHistory.commentedBy', 'name userType')
      .populate('statusHistory.changedBy', 'name userType')
      .select(CANDIDATE_CLIENT_PROJECTION)
      .sort({ fullName: 1 })
      .lean();
    res.json(prepareCandidateResponse(candidates));
  } catch (error) {
    console.error('[GET /candidates/by-publication]', error);
    res.status(500).json({ message: process.env.NODE_ENV !== 'production' ? 'Server error: ' + error.message : 'Server error' });
  }
});

router.post('/candidates/upload-csv/:publicationRangeId', authMiddleware, async (req, res) => {
  if (req.user.userType !== 'admin') return res.status(403).json({ message: 'Access denied' });
  try {
    if (!req.files || !req.files.csv) return res.status(400).json({ message: 'No file uploaded' });
    try { validateCsvFile(req.files.csv); } catch (e) {
      return res.status(400).json({ message: e.message });
    }
    const publicationRange = await PublicationRange.findById(req.params.publicationRangeId);
    if (!publicationRange) return res.status(404).json({ message: 'Publication range not found' });
    if (publicationRange.isArchived) {
      return res.status(400).json({ message: 'Cannot import candidates to archived publication range' });
    }

    const candidatesData = parseCSV(req.files.csv.data);
    const vacancies = await Vacancy.find({ publicationRangeId: publicationRange._id, isArchived: false });
    const itemNumberMap = new Map(vacancies.map(v => [v.itemNumber, v.position]));

    const invalidItems = [];
    const processedCandidates = [];

    for (const candidate of candidatesData) {
      const itemNum = candidate.itemNumber?.trim();
      if (!itemNum || !itemNumberMap.has(itemNum)) {
        invalidItems.push({
          itemNumber: itemNum || 'MISSING',
          candidateName: candidate.fullName,
          reason: !itemNum ? 'Missing item number' : 'Item number not found in this publication range'
        });
        continue;
      }
      const { status: resolvedStatus, isLateApplicant } = resolveStatusAndLate(candidate.status);
      processedCandidates.push({
        fullName: candidate.fullName || '', itemNumber: candidate.itemNumber.trim(),
        gender: candidate.gender || '', dateOfBirth: candidate.dateOfBirth || null,
        age: candidate.age || null, eligibility: candidate.eligibility || '',
        professionalLicense: candidate.professionalLicense || '',
        letterOfIntent: candidate.letterOfIntent || '',
        personalDataSheet: candidate.personalDataSheet || '',
        workExperienceSheet: candidate.workExperienceSheet || '',
        proofOfEligibility: candidate.proofOfEligibility || '',
        certificates: candidate.certificates || '', ipcr: candidate.ipcr || '',
        certificateOfEmployment: candidate.certificateOfEmployment || '',
        diploma: candidate.diploma || '', transcriptOfRecords: candidate.transcriptOfRecords || '',
        status: resolvedStatus, isLateApplicant, publicationRangeId: publicationRange._id,
        comments: {
          education: candidate.educationComments || '', training: candidate.trainingComments || '',
          experience: candidate.experienceComments || '', eligibility: candidate.eligibilityComments || ''
        }
      });
    }

    if (invalidItems.length > 0) {
      return res.status(400).json({
        message: 'Import validation failed', errors: invalidItems,
        validItemNumbers: Array.from(itemNumberMap.keys())
      });
    }

    const insertResult = await Candidate.insertMany(processedCandidates);
    res.json({
      message: `Successfully imported ${insertResult.length} candidates`,
      count: insertResult.length,
      publicationRange: { id: publicationRange._id, name: publicationRange.name }
    });
  } catch (error) {
    console.error('[POST /candidates/upload-csv/:publicationRangeId]', error);
    res.status(500).json({ message: 'Failed to upload CSV: ' + error.message });
  }
});

router.post('/candidates/upload-csv', authMiddleware, async (req, res) => {
  if (req.user.userType !== 'admin') return res.status(403).json({ message: 'Access denied' });
  try {
    if (!req.files || !req.files.csv) return res.status(400).json({ message: 'No file uploaded' });
    try { validateCsvFile(req.files.csv); } catch (e) {
      return res.status(400).json({ message: e.message });
    }
    const candidatesData = parseCSV(req.files.csv.data);
    const processedCandidates = candidatesData.map(candidate => {
      const { status: resolvedStatus, isLateApplicant } = resolveStatusAndLate(candidate.status);
      return {
        fullName: candidate.fullName || '', itemNumber: candidate.itemNumber || '',
        gender: candidate.gender || '', dateOfBirth: candidate.dateOfBirth || null,
        age: candidate.age || null, eligibility: candidate.eligibility || '',
        professionalLicense: candidate.professionalLicense || '',
        letterOfIntent: candidate.letterOfIntent || '',
        personalDataSheet: candidate.personalDataSheet || '',
        workExperienceSheet: candidate.workExperienceSheet || '',
        proofOfEligibility: candidate.proofOfEligibility || '',
        certificates: candidate.certificates || '', ipcr: candidate.ipcr || '',
        certificateOfEmployment: candidate.certificateOfEmployment || '',
        diploma: candidate.diploma || '', transcriptOfRecords: candidate.transcriptOfRecords || '',
        status: resolvedStatus, isLateApplicant,
        comments: {
          education: candidate.educationComments || '', training: candidate.trainingComments || '',
          experience: candidate.experienceComments || '', eligibility: candidate.eligibilityComments || ''
        }
      };
    });
    await Candidate.insertMany(processedCandidates);
    res.json({ message: 'Candidates uploaded successfully' });
  } catch (error) {
    console.error('[POST /candidates/upload-csv]', error);
    res.status(500).json({ message: 'Failed to upload CSV: ' + error.message });
  }
});

router.post('/candidates/undo-import/:publicationRangeId', authMiddleware, async (req, res) => {
  if (req.user.userType !== 'admin') return res.status(403).json({ message: 'Access denied' });
  try {
    // F-12 FIX: Clamp minutesAgo to 1–60 — prevents wiping historically old records.
    const raw = parseInt(req.body.minutesAgo) || 5;
    const minutesAgo = Math.min(Math.max(raw, 1), 60);
    const cutoffTime = new Date(Date.now() - minutesAgo * 60 * 1000);
    const result = await Candidate.deleteMany({
      publicationRangeId: req.params.publicationRangeId,
      createdAt: { $gte: cutoffTime }
    });
    res.json({
      message: `Undo successful: Deleted ${result.deletedCount} recently imported candidates`,
      deletedCount: result.deletedCount, cutoffTime
    });
  } catch (error) {
    console.error('[POST /candidates/undo-import]', error);
    res.status(500).json({ message: process.env.NODE_ENV !== 'production' ? 'Server error: ' + error.message : 'Server error' });
  }
});

// Returns all non-archived candidates that share the same fullName (case-insensitive)
// within a given publication range, excluding the requesting candidate itself.
// Used by the Gov Employment modal to find siblings across item numbers that may
// not be loaded in the secretariat's current filtered view.
router.get('/candidates/siblings', authMiddleware, async (req, res) => {
  if (req.user.userType !== 'admin' && req.user.userType !== 'secretariat') {
    return res.status(403).json({ message: 'Access denied' });
  }
  const { fullName, excludeId, publicationRangeId } = req.query;
  if (!fullName || !fullName.trim()) {
    return res.status(400).json({ message: 'fullName query parameter is required' });
  }
  if (!publicationRangeId) {
    return res.status(400).json({ message: 'publicationRangeId query parameter is required' });
  }
  try {
    const query = {
      publicationRangeId,
      isArchived: false,
      fullName: { $regex: `^${fullName.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, $options: 'i' }
    };
    if (excludeId) query._id = { $ne: excludeId };
    const siblings = await Candidate.find(query)
      .select('_id fullName itemNumber governmentEmployment comments commentsHistory status statusHistory')
      .populate('governmentEmployment.lastUpdatedBy', 'name')
      .populate('commentsHistory.commentedBy', 'name')
      .populate('statusHistory.changedBy', 'name')
      .sort({ itemNumber: 1 })
      .lean();
    // Age is not in this projection, but the array/object defaults still
    // matter — SecretariatView calls sib.commentsHistory.filter() unguarded.
    res.json(prepareCandidateResponse(siblings));
  } catch (error) {
    console.error('[GET /candidates/siblings]', error);
    res.status(500).json({ message: process.env.NODE_ENV !== 'production' ? 'Server error: ' + error.message : 'Server error' });
  }
});

// /:id routes LAST for candidates
router.get('/candidates/:id', authMiddleware, async (req, res) => {
  try {
    const candidate = await Candidate.findById(req.params.id)
      .populate('commentsHistory.commentedBy', 'name userType')
      .populate('statusHistory.changedBy', 'name userType')
      .select(CANDIDATE_CLIENT_PROJECTION)
      .lean();
    if (!candidate) return res.status(404).json({ message: 'Candidate not found' });
    res.json(prepareCandidateResponse(candidate));
  } catch (error) {
    console.error('[GET /candidates/:id]', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// ── AI-assisted Secretariat review draft ──────────────────────────────────────
// Reads the candidate's Drive-linked documents + the vacancy's Qualification
// Standards + the item's required competencies, and asks Gemini to draft the
// four review comments plus a suggested status.
//
// This route is READ-ONLY with respect to the database: it never saves
// anything to the candidate record. The Secretariat reviews the draft in the
// UI and only persists it (edited or not) through the existing
// PUT /candidates/:id / status-update flow.
const CANDIDATE_DOC_FIELDS = [
  { key: 'letterOfIntent',         label: 'Letter of Intent' },
  { key: 'personalDataSheet',      label: 'Personal Data Sheet' },
  { key: 'workExperienceSheet',    label: 'Work Experience Sheet' },
  { key: 'proofOfEligibility',     label: 'Proof of Eligibility' },
  { key: 'professionalLicense',    label: 'Professional License' },
  { key: 'certificates',           label: 'Certificates' },
  { key: 'certificateOfEmployment',label: 'Certificate of Employment' },
  { key: 'diploma',                label: 'Diploma' },
  { key: 'transcriptOfRecords',    label: 'Transcript of Records' },
  { key: 'ipcr',                   label: 'IPCR' }
];

// Free-text QS fields ("0", "None", "N/A", etc.) that all mean "this item
// has no training/experience requirement." Kept as an exact-match set
// rather than a fuzzy regex on purpose — under-matching (missing a real
// "not required" phrasing) just means a few extra documents get scanned,
// which is harmless; over-matching (treating a real requirement as waived)
// would silently skip documents Gemini actually needs, which is the
// failure mode worth avoiding.
const QS_NOT_REQUIRED_VALUES = new Set([
  '', '0', '-', 'none', 'n/a', 'na', 'not required', 'none required',
  'no training required', 'no experience required'
]);
function isQsRequirementWaived(value) {
  return QS_NOT_REQUIRED_VALUES.has(String(value || '').trim().toLowerCase());
}

// When an item's QS has no Training requirement, the Training comment
// Gemini would write is always going to be "not required" — so there's no
// reason to spend time/tokens reading Certificates, which exists only to
// support that one comment. This is the ONLY document ever skipped by
// QS waivers now.
//
// Work Experience Sheet, Certificate of Employment, and IPCR used to be
// skipped too whenever BOTH Training and Experience were waived, on the
// same reasoning — but that broke Government Employment detection (see
// instruction #11 in aiEvaluation.js), which explicitly names these three
// documents as its primary evidence and runs independently of whether
// THIS item's QS happens to require Experience at all. A candidate's
// government-employment/pre-employment-exam status is a fact that always
// needs checking, regardless of this item's Experience requirement, so
// these three now always stay in scope. Only Certificates — which has no
// bearing on anything except the Training comment — is still skippable.
//
// This is the single source of truth for which document types are "in
// scope" for a given vacancy — used both to decide what to fetch when a
// job starts, and later to correctly report which document TYPES were
// genuinely never submitted (as opposed to submitted but intentionally
// not scanned because they're out of scope here).
function getInScopeDocFields(vacancy) {
  const qs = vacancy?.qualifications || {};
  const trainingWaived = isQsRequirementWaived(qs.training);
  return CANDIDATE_DOC_FIELDS.filter(doc => doc.key !== 'certificates' || !trainingWaived);
}

// ── Diagnostics: verify Google service account credentials without touching
// any candidate data. Admin-only. Never returns key material.
router.get('/diagnostics/drive-auth', authMiddleware, async (req, res) => {
  if (req.user.userType !== 'admin') return res.status(403).json({ message: 'Access denied' });

  const raw = process.env.GOOGLE_SERVICE_ACCOUNT_KEY;
  const result = {
    envVarPresent: !!raw,
    envVarLength: raw ? raw.length : 0,
    jsonParses: false,
    hasClientEmail: false,
    hasPrivateKey: false,
    privateKeyLooksWellFormed: false,
    clientEmail: null,
    projectId: null,
    tokenAcquired: false,
    tokenError: null
  };

  if (!raw) {
    return res.json({ ...result, verdict: 'GOOGLE_SERVICE_ACCOUNT_KEY is not set on this server.' });
  }

  let credentials;
  try {
    credentials = JSON.parse(raw);
    result.jsonParses = true;
  } catch (err) {
    return res.json({ ...result, verdict: 'GOOGLE_SERVICE_ACCOUNT_KEY is not valid JSON: ' + err.message });
  }

  result.hasClientEmail = !!credentials.client_email;
  result.hasPrivateKey = !!credentials.private_key;
  result.clientEmail = credentials.client_email || null;
  result.projectId = credentials.project_id || null;

  // A correctly-pasted private key must contain real newlines (after JSON
  // parsing turns \n into actual line breaks) between a BEGIN/END header pair.
  // If pasting mangled the escaping, this either won't be multi-line, or
  // won't have the expected header/footer at all.
  if (credentials.private_key) {
    const pk = credentials.private_key;
    result.privateKeyLooksWellFormed =
      pk.includes('-----BEGIN PRIVATE KEY-----') &&
      pk.includes('-----END PRIVATE KEY-----') &&
      pk.includes('\n');
  }

  if (!result.hasClientEmail || !result.privateKeyLooksWellFormed) {
    return res.json({
      ...result,
      verdict: 'The JSON parses, but the credentials look malformed (missing client_email or a well-formed private_key). This usually means the paste into the env var UI corrupted the private_key\'s escaped newlines or quotes. Re-copy the JSON file contents fresh and re-paste, or use a "secret file" / multiline-safe field if your host offers one instead of a plain text env var.'
    });
  }

  // Actually attempt to mint an OAuth access token — this is the real test.
  try {
    const { google } = await import('googleapis');
    const auth = new google.auth.GoogleAuth({
      credentials,
      scopes: ['https://www.googleapis.com/auth/drive.readonly']
    });
    const client = await auth.getClient();
    const tokenResponse = await client.getAccessToken();
    result.tokenAcquired = !!tokenResponse?.token;
  } catch (err) {
    result.tokenError = err.message;
  }

  if (result.tokenAcquired) {
    result.verdict = `Credentials are valid — obtained an access token for ${result.clientEmail}. If document fetches are still failing, the issue is Drive sharing/permissions (folder not actually shared with this exact email, Shared Drive membership, or an org sharing restriction), not the credentials themselves.`;
  } else {
    result.verdict = `Credentials parsed and looked well-formed, but Google rejected them when requesting an access token: "${result.tokenError}". This confirms the private_key was corrupted during paste (common causes: smart-quotes substituted for straight quotes, literal newlines collapsed to spaces, or the value got truncated). Re-paste the JSON fresh from the original downloaded file.`;
  }

  res.json(result);
});

// Does the redaction + Gemini-call work for one AI evaluation job, once
// the browser has finished submitting text for every document. Never
// awaited by the route handler that triggers it — runs after that
// response has already gone back to the client; GET .../status/:jobId is
// how progress and the eventual result get reported from here on.
//
// Deliberately does NOT touch any raw document bytes: by the time this
// runs, every document has already been downloaded, rasterized (if
// needed), and OCR'd in the BROWSER (see src/utils/clientTextExtraction.js)
// — this function only ever handles plain extracted text, which for even
// a dozen documents is a few hundred KB at most. That's what actually
// removes the OOM risk, rather than just being more careful about how the
// server does that heavy lifting.
async function finalizeAiEvaluationJob(jobId, candidate, vacancy, competencies, user) {
  try {
    const job = await AiEvaluationJob.findById(jobId);
    if (!job) return;

    const usable = job.submittedDocs.filter(d => !d.insufficient);
    const insufficient = job.submittedDocs.filter(d => d.insufficient);

    const unavailableDocs = insufficient.map(doc => ({
      key: doc.key,
      label: doc.label,
      message: doc.error
        ? `Could not extract text: ${doc.error}`
        : doc.method === 'drive-fetch-error'
        ? 'This document could not be downloaded from Google Drive in your browser. It was excluded from the AI draft and needs manual Secretariat review.'
        : doc.method === 'pdf-no-text-layer'
        ? 'This looks like a scanned image with no selectable text, and OCR on the rasterized pages didn\'t recover any readable text either (likely a blank, corrupted, or very low-quality scan). It was excluded from the AI draft and needs manual Secretariat review.'
        : doc.method === 'pdf-rasterize-error'
        ? `Could not process this scanned PDF: ${doc.error}. It needs manual Secretariat review.`
        : doc.method === 'legacy-doc-unsupported'
        ? 'This is an older .doc file (not .docx) — automatic text extraction only supports the newer Word format. Save it as .docx and re-upload, or send it to manual Secretariat review.'
        : 'No usable text could be extracted from this document.'
    }));

    // Document types that have NO link on the candidate record at all —
    // distinct from the ones above, which WERE linked but couldn't be read.
    // Without this, Gemini has no way to tell "this candidate genuinely
    // never submitted a Work Experience Sheet" apart from "one was
    // submitted but the text extraction/OCR failed on it" — both used to
    // just be silently absent from the prompt. Scoped to getInScopeDocFields
    // (not the full CANDIDATE_DOC_FIELDS list) so a document that WAS
    // submitted but is simply irrelevant here — e.g. a Work Experience
    // Sheet when this item's QS has no Training/Experience requirement —
    // never gets misreported as "never submitted."
    const neverLinkedDocs = getInScopeDocFields(vacancy)
      .filter(field => !candidate[field.key])
      .map(field => ({ key: field.key, label: field.label }));

    if (usable.length === 0) {
      await AiEvaluationJob.findByIdAndUpdate(jobId, {
        status: 'error',
        httpStatus: 422,
        message: 'None of the candidate\'s documents had text that could be extracted and redacted for AI review. All documents need manual Secretariat review.',
        unavailableDocuments: unavailableDocs
      });
      return;
    }

    // Redact direct identifiers from the extracted text before it goes
    // anywhere near Gemini. Best-effort — see server/lib/redact.js.
    const documentTexts = usable.map(doc => ({
      key: doc.key,
      label: doc.label,
      name: doc.name,
      text: redactCandidateText(doc.text, candidate)
    }));

    // Non-identifying stand-in for the candidate's name in the prompt.
    const caseRef = `${candidate.itemNumber}-${candidate._id.toString().slice(-6)}`;

    const draft = await evaluateCandidateWithAI({
      caseRef,
      vacancy,
      competencies,
      documentTexts,
      unavailableDocs,
      neverLinkedDocs
    });

    // Best-effort audit trail — never let a logging failure break the
    // actual feature.
    try {
      // promptText is stored purely for human debugging/audit purposes —
      // it doesn't need full fidelity to be useful, and storing the
      // complete prompt for every evaluation (potentially tens of
      // thousands of characters once several documents are involved)
      // across thousands of candidates adds up in the database for no
      // real benefit. Capped here independently of the per-document cap
      // in clientTextExtraction.js, since that cap bounds each document
      // but not the combined total across all of them.
      const MAX_STORED_PROMPT_CHARS = 20000;
      const promptText = draft.promptSent || '';
      const storedPromptText = promptText.length > MAX_STORED_PROMPT_CHARS
        ? promptText.slice(0, MAX_STORED_PROMPT_CHARS) + `\n\n[... truncated for audit-log storage — ${(promptText.length - MAX_STORED_PROMPT_CHARS).toLocaleString()} more characters omitted ...]`
        : promptText;

      await AiEvaluationLog.create({
        candidateId: candidate._id,
        itemNumber: candidate.itemNumber,
        triggeredBy: user.id,
        triggeredByName: user.name || user.username || '',
        modelUsed: draft.modelUsed || '',
        suggestedStatus: draft.suggestedStatus || '',
        documentsSent: documentTexts.map(d => ({ key: d.key, label: d.label, redacted: true })),
        documentsSkipped: [
          ...unavailableDocs.map(d => ({ key: d.key, label: d.label, reason: d.message })),
          ...neverLinkedDocs.map(d => ({ key: d.key, label: d.label, reason: 'No document of this type on file for this candidate' }))
        ],
        promptText: storedPromptText
      });
    } catch (logErr) {
      console.warn('[AI evaluate] Failed to write audit log:', logErr.message);
    }

    await AiEvaluationJob.findByIdAndUpdate(jobId, {
      status: 'done',
      stage: 'done',
      result: {
        candidateId: candidate._id,
        itemNumber: candidate.itemNumber,
        generatedAt: new Date(),
        ...draft
      }
    });

    // Persist both caches now that the evaluation succeeded:
    //  1. Extracted document text — reused by any FUTURE evaluation for
    //     this candidate (any position) as long as each document's own
    //     link hasn't changed since. Merged in rather than overwritten
    //     outright, so a document type this run didn't touch (out of scope
    //     for THIS item's QS — e.g. Certificates when training isn't
    //     required) keeps whatever a previous run cached for it instead of
    //     being silently lost.
    //  2. This evaluation's own result — shown again if the Secretariat
    //     reopens this exact candidate for this exact item with the same
    //     competencies (see GET .../ai-evaluate/cached below), instead of
    //     being lost the moment they navigate away. Best-effort: caching
    //     is an optimization, not core functionality, so a failure here
    //     doesn't affect the 'done' status already written above.
    try {
      const cacheByKey = new Map((candidate.extractedDocumentCache || []).map(c => [c.key, c]));
      for (const doc of job.submittedDocs) {
        cacheByKey.set(doc.key, {
          key: doc.key,
          documentUrl: candidate[doc.key] || '',
          text: doc.text || '',
          method: doc.method || '',
          insufficient: !!doc.insufficient,
          error: doc.error || '',
          extractedAt: new Date()
        });
      }

      await Candidate.findByIdAndUpdate(candidate._id, {
        extractedDocumentCache: Array.from(cacheByKey.values()),
        lastAiEvaluation: {
          itemNumber: candidate.itemNumber,
          competencyIds: (competencies || []).map(c => c._id),
          result: draft,
          unavailableDocuments: unavailableDocs,
          neverLinkedDocuments: neverLinkedDocs,
          evaluatedAt: new Date(),
          evaluatedBy: user.id
        }
      });
    } catch (cacheErr) {
      console.warn('[AI evaluate] Failed to persist extraction cache / last evaluation:', cacheErr.message);
    }
  } catch (error) {
    console.error('[AI evaluate finalize]', jobId, error);
    // Unlike other routes, we surface the real error message even in
    // production here: it's a Gemini API error string, not user data, and
    // hiding it makes this feature undebuggable from the UI alone.
    await AiEvaluationJob.findByIdAndUpdate(jobId, {
      status: 'error',
      httpStatus: 500,
      message: 'AI evaluation failed: ' + error.message
    }).catch(() => {});
  }
}

// Starts an AI evaluation job. Unlike the old version, this does NOT fetch
// or process any documents itself — it just creates the job and hands the
// browser the list of document keys/labels to work through. The browser
// downloads each one (GET .../document/:jobId/:docKey), extracts its text
// LOCALLY, and posts the result back (POST .../document/:jobId/:docKey).
// Once every document has been submitted, the server redacts + calls
// Gemini (see finalizeAiEvaluationJob) and GET .../status/:jobId reports
// the result — same polling contract the frontend already used.
router.post('/candidates/:id/ai-evaluate', aiEvaluateLimiter, authMiddleware, async (req, res) => {
  if (req.user.userType !== 'admin' && req.user.userType !== 'secretariat') {
    return res.status(403).json({ message: 'Access denied' });
  }

  // Admin kill switch — checked before anything else.
  const aiEvaluationEnabled = await SystemSettings.getFlag(AI_EVALUATION_SETTINGS_KEY, false);
  if (!aiEvaluationEnabled) {
    return res.status(403).json({ message: 'AI-assisted evaluation is currently turned off by an administrator. Ask an admin to enable it under Admin > System Settings.' });
  }

  try {
    const candidate = await Candidate.findById(req.params.id);
    if (!candidate) return res.status(404).json({ message: 'Candidate not found' });

    const vacancy = await Vacancy.findOne({
      itemNumber: candidate.itemNumber,
      publicationRangeId: candidate.publicationRangeId
    });
    if (!vacancy) {
      return res.status(404).json({ message: 'No matching vacancy/Qualification Standards found for this candidate\'s item number.' });
    }

    const competencies = await Competency.findByVacancy(vacancy._id);

    const inScopeDocs = getInScopeDocFields(vacancy).filter(doc => candidate[doc.key]);
    if (inScopeDocs.length === 0) {
      return res.status(400).json({ message: 'This candidate has no uploaded documents relevant to this item\'s Qualification Standards to evaluate.' });
    }

    const forceReextract = req.body?.forceReextract === true;

    // A document's extracted text is reused from the candidate's cache
    // when its OWN link hasn't changed since it was last extracted — that's
    // true regardless of which position it's being evaluated for, since a
    // PDS's content doesn't depend on the item number. Explicitly asking to
    // re-extract (forceReextract) bypasses the cache entirely for this run,
    // and a document whose link DID change is always treated as fresh —
    // the cache entry for the old link is simply not a match.
    const cachedSubmissions = [];
    const docsToFetch = [];
    for (const doc of inScopeDocs) {
      const cacheEntry = !forceReextract && (candidate.extractedDocumentCache || [])
        .find(c => c.key === doc.key && c.documentUrl === candidate[doc.key]);
      if (cacheEntry) {
        cachedSubmissions.push({
          key: doc.key,
          label: doc.label,
          name: doc.label,
          text: cacheEntry.text || '',
          insufficient: !!cacheEntry.insufficient,
          method: cacheEntry.method || 'cached',
          error: cacheEntry.error || ''
        });
      } else {
        docsToFetch.push({ key: doc.key, label: doc.label });
      }
    }

    const job = await AiEvaluationJob.create({
      candidateId: candidate._id,
      triggeredBy: req.user.id,
      status: 'processing',
      stage: docsToFetch.length === 0 ? 'evaluating' : 'processing',
      docsTotal: inScopeDocs.length,
      docsCompleted: cachedSubmissions.length,
      submittedDocs: cachedSubmissions,
      currentDocLabel: docsToFetch.length === 0 ? '' : (docsToFetch[0]?.label || '')
    });

    if (docsToFetch.length === 0) {
      // Every relevant document came from the cache unchanged — there's
      // nothing for the browser to fetch or extract this run. Go straight
      // to the redact + Gemini step, the same one document-submission
      // would normally trigger once the last document lands.
      finalizeAiEvaluationJob(job._id, candidate, vacancy, competencies, req.user);
    }

    // Note: no URLs are returned here — the document-proxy endpoint below
    // re-resolves each key's Drive URL from the candidate record itself,
    // so nothing about where these files live is ever exposed to the
    // browser beyond "download document X for job Y".
    res.status(202).json({
      jobId: job._id,
      docsTotal: inScopeDocs.length,
      docsCompleted: cachedSubmissions.length,
      docs: docsToFetch
    });
  } catch (error) {
    console.error('[POST /candidates/:id/ai-evaluate]', error);
    res.status(500).json({ message: 'Failed to start AI evaluation: ' + error.message });
  }
});

// Proxies ONE document's raw bytes from Google Drive to the browser, which
// is the only reason this server still needs to touch them at all (only
// the service account can authenticate to Drive). No parsing, no
// rasterizing, no OCR happens here — the buffer is decoded from Drive's
// response and sent straight through, then it's out of this process's
// memory the moment the response finishes.
router.get('/candidates/:id/ai-evaluate/document/:jobId/:docKey', authMiddleware, async (req, res) => {
  if (req.user.userType !== 'admin' && req.user.userType !== 'secretariat') {
    return res.status(403).json({ message: 'Access denied' });
  }

  try {
    const job = await AiEvaluationJob.findOne({ _id: req.params.jobId, candidateId: req.params.id });
    if (!job || job.status !== 'processing') {
      return res.status(404).json({ message: 'Evaluation job not found or no longer accepting documents.' });
    }

    const docField = CANDIDATE_DOC_FIELDS.find(d => d.key === req.params.docKey);
    // Only the one URL field is needed here — loading the whole candidate
    // pulled in its extracted-document cache and last AI draft too.
    const candidate = docField
      ? await Candidate.findById(req.params.id).select(docField.key).lean()
      : null;
    if (!docField || !candidate || !candidate[docField.key]) {
      return res.status(404).json({ message: 'Document not found for this candidate.' });
    }

    const file = await fetchDriveFile(candidate[docField.key]);
    // Send the downloaded bytes straight through. This previously encoded to
    // base64 and immediately decoded back, roughly tripling peak memory for
    // every document proxied for no benefit.
    const buffer = file.buffer;
    res.set('Content-Type', file.mimeType || 'application/octet-stream');
    res.set('X-Document-Name', encodeURIComponent(file.name || docField.label));
    res.send(buffer);
  } catch (error) {
    console.error('[GET /candidates/:id/ai-evaluate/document]', error);
    res.status(502).json({ message: error.message || 'Failed to fetch document from Google Drive.' });
  }
});

// Same authorization checks as the byte-proxy route above, but returns
// only the Drive file ID as JSON instead of fetching+streaming the actual
// bytes. This exists so the raw document transfer can happen OUTSIDE
// Render entirely — see cloudflare-worker/worker.js — without moving the
// authorization decision anywhere else. The Worker calls this endpoint
// first, forwarding the browser's own Authorization header unchanged, and
// only proceeds to fetch from Drive if Render says yes. Render remains the
// single source of truth for "is this user allowed to see this document
// for this job" either way; only the (large, bandwidth-costly) byte
// transfer itself moves off Render's network.
router.get('/candidates/:id/ai-evaluate/document-token/:jobId/:docKey', authMiddleware, async (req, res) => {
  if (req.user.userType !== 'admin' && req.user.userType !== 'secretariat') {
    return res.status(403).json({ message: 'Access denied' });
  }

  try {
    const job = await AiEvaluationJob.findOne({ _id: req.params.jobId, candidateId: req.params.id });
    if (!job || job.status !== 'processing') {
      return res.status(404).json({ message: 'Evaluation job not found or no longer accepting documents.' });
    }

    const docField = CANDIDATE_DOC_FIELDS.find(d => d.key === req.params.docKey);
    // Only the one URL field is needed here — loading the whole candidate
    // pulled in its extracted-document cache and last AI draft too.
    const candidate = docField
      ? await Candidate.findById(req.params.id).select(docField.key).lean()
      : null;
    if (!docField || !candidate || !candidate[docField.key]) {
      return res.status(404).json({ message: 'Document not found for this candidate.' });
    }

    const driveFileId = extractDriveFileId(candidate[docField.key]);
    if (!driveFileId) {
      return res.status(422).json({ message: 'Could not determine the Google Drive file ID for this document.' });
    }

    res.json({ driveFileId, label: docField.label });
  } catch (error) {
    console.error('[GET /candidates/:id/ai-evaluate/document-token]', error);
    res.status(500).json({ message: error.message || 'Failed to authorize document access.' });
  }
});

// Called by the browser once it's finished extracting one document's text
// locally. Accumulates results on the job; once every document has been
// submitted, kicks off the redact + Gemini step (finalizeAiEvaluationJob).
router.post('/candidates/:id/ai-evaluate/document/:jobId/:docKey', authMiddleware, async (req, res) => {
  if (req.user.userType !== 'admin' && req.user.userType !== 'secretariat') {
    return res.status(403).json({ message: 'Access denied' });
  }

  try {
    const job = await AiEvaluationJob.findOne({ _id: req.params.jobId, candidateId: req.params.id });
    if (!job || job.status !== 'processing') {
      return res.status(404).json({ message: 'Evaluation job not found or no longer accepting documents.' });
    }

    const docField = CANDIDATE_DOC_FIELDS.find(d => d.key === req.params.docKey);
    if (!docField) return res.status(400).json({ message: 'Unknown document key.' });

    const { text, insufficient, method, error, name } = req.body || {};

    // Idempotent: a retried submission for the same key replaces the
    // earlier one rather than double-counting it.
    const submission = {
      key: docField.key,
      label: docField.label,
      name: name || docField.label,
      text: typeof text === 'string' ? text : '',
      insufficient: !!insufficient,
      method: method || 'unknown',
      error: error || ''
    };

    const alreadySubmitted = job.submittedDocs.some(d => d.key === docField.key);
    const updatedJob = await AiEvaluationJob.findByIdAndUpdate(
      job._id,
      alreadySubmitted
        ? { $set: { 'submittedDocs.$[elem]': submission } }
        : { $push: { submittedDocs: submission } },
      alreadySubmitted
        ? { arrayFilters: [{ 'elem.key': docField.key }], new: true }
        : { new: true }
    );

    const docsCompleted = updatedJob.submittedDocs.length;
    await AiEvaluationJob.findByIdAndUpdate(job._id, { docsCompleted, currentDocLabel: docField.label });

    if (docsCompleted >= updatedJob.docsTotal) {
      const candidate = await Candidate.findById(req.params.id);
      const vacancy = await Vacancy.findOne({
        itemNumber: candidate.itemNumber,
        publicationRangeId: candidate.publicationRangeId
      });
      const competencies = await Competency.findByVacancy(vacancy._id);

      await AiEvaluationJob.findByIdAndUpdate(job._id, { stage: 'evaluating' });
      // Deliberately not awaited — same pattern as before: the response
      // below goes back immediately, GET .../status/:jobId reports the
      // eventual done/error result.
      finalizeAiEvaluationJob(job._id, candidate, vacancy, competencies, req.user);
    }

    res.json({ docsCompleted, docsTotal: updatedJob.docsTotal });
  } catch (error) {
    console.error('[POST /candidates/:id/ai-evaluate/document]', error);
    res.status(500).json({ message: 'Failed to record extracted document text.' });
  }
});

// Returns the last AI evaluation generated for this candidate, but ONLY if
// it's still valid: same item number and the exact same set of
// competencies it was generated against. If the candidate moved to a
// different item, or the competency list for this item changed since (an
// admin edited it), the cached result is considered stale and this
// returns { valid: false } rather than a possibly-outdated evaluation —
// the frontend falls back to showing nothing until the Secretariat runs a
// fresh one. This is what lets a Secretariat reopen a candidate they
// evaluated earlier and immediately see the same comments/flags/
// suggestedStatus without waiting for Gemini again.
router.get('/candidates/:id/ai-evaluate/cached', authMiddleware, async (req, res) => {
  if (req.user.userType !== 'admin' && req.user.userType !== 'secretariat') {
    return res.status(403).json({ message: 'Access denied' });
  }
  try {
    const candidate = await Candidate.findById(req.params.id);
    if (!candidate) return res.status(404).json({ message: 'Candidate not found' });

    const cached = candidate.lastAiEvaluation;
    if (!cached || !cached.result || cached.itemNumber !== candidate.itemNumber) {
      return res.json({ valid: false });
    }

    const vacancy = await Vacancy.findOne({
      itemNumber: candidate.itemNumber,
      publicationRangeId: candidate.publicationRangeId
    });
    if (!vacancy) return res.json({ valid: false });

    const currentCompetencies = await Competency.findByVacancy(vacancy._id);
    const currentIds = new Set(currentCompetencies.map(c => c._id.toString()));
    const cachedIds = (cached.competencyIds || []).map(id => id.toString());
    const sameCompetencies = cachedIds.length === currentIds.size && cachedIds.every(id => currentIds.has(id));

    if (!sameCompetencies) return res.json({ valid: false });

    res.json({
      valid: true,
      draft: {
        ...cached.result,
        unavailableDocuments: cached.unavailableDocuments || [],
        neverLinkedDocuments: cached.neverLinkedDocuments || []
      },
      evaluatedAt: cached.evaluatedAt
    });
  } catch (error) {
    console.error('[GET /candidates/:id/ai-evaluate/cached]', error);
    res.json({ valid: false });
  }
});


// (the browser drives its own progress bar during the per-document
// extraction phase — see SecretariatView.jsx — so this mainly matters
// once every document has been submitted and the job moves to
// 'evaluating'). Returns the same payload shape the old synchronous
// endpoint used to return directly, once status is 'done' or 'error'.
// How long a job can go without a progress update before we treat it as
// abandoned (e.g. the Secretariat closed the tab mid-upload, or the
// finalize step's process died) rather than just slow.
const AI_EVALUATION_JOB_STALE_MS = 3 * 60 * 1000;

router.get('/candidates/:id/ai-evaluate/status/:jobId', authMiddleware, async (req, res) => {
  if (req.user.userType !== 'admin' && req.user.userType !== 'secretariat') {
    return res.status(403).json({ message: 'Access denied' });
  }

  try {
    let job = await AiEvaluationJob.findOne({ _id: req.params.jobId, candidateId: req.params.id });
    if (!job) {
      return res.status(404).json({ message: 'Evaluation job not found (it may have expired — try generating the draft again).' });
    }

    // Self-heal a job nothing is updating anymore — either the finalize
    // step's process died mid-run, or the browser tab that was supposed
    // to be submitting documents went away.
    if (job.status === 'processing' && Date.now() - job.updatedAt.getTime() > AI_EVALUATION_JOB_STALE_MS) {
      job = await AiEvaluationJob.findByIdAndUpdate(job._id, {
        status: 'error',
        httpStatus: 500,
        message: 'AI evaluation stopped unexpectedly (or the browser tab running it was closed) before it finished. Please try generating the draft again.'
      }, { new: true });
    }

    if (job.status === 'error') {
      return res.status(job.httpStatus || 500).json({
        message: job.message,
        unavailableDocuments: job.unavailableDocuments
      });
    }

    res.json({
      status: job.status,
      stage: job.stage,
      docsTotal: job.docsTotal,
      docsCompleted: job.docsCompleted,
      currentDocLabel: job.currentDocLabel,
      result: job.status === 'done' ? job.result : undefined
    });
  } catch (error) {
    console.error('[GET /candidates/:id/ai-evaluate/status/:jobId]', error);
    res.status(500).json({ message: 'Failed to check AI evaluation status.' });
  }
});

// ── AI Evaluation admin toggle ──────────────────────────────────────────────
// GET is available to admin + secretariat so the Secretariat UI can grey out
// the "AI Evaluate" button when it's off. PUT is admin-only.
router.get('/settings/ai-evaluation', authMiddleware, async (req, res) => {
  if (req.user.userType !== 'admin' && req.user.userType !== 'secretariat') {
    return res.status(403).json({ message: 'Access denied' });
  }
  try {
    const enabled = await SystemSettings.getFlag(AI_EVALUATION_SETTINGS_KEY, false);
    res.json({ enabled });
  } catch (error) {
    console.error('[GET /settings/ai-evaluation]', error);
    res.status(500).json({ message: 'Failed to load AI evaluation setting.' });
  }
});

router.put('/settings/ai-evaluation', authMiddleware, async (req, res) => {
  if (req.user.userType !== 'admin') return res.status(403).json({ message: 'Access denied' });
  try {
    const { enabled } = req.body;
    if (typeof enabled !== 'boolean') {
      return res.status(400).json({ message: '"enabled" must be true or false.' });
    }
    await SystemSettings.setFlag(AI_EVALUATION_SETTINGS_KEY, enabled, req.user.id);
    res.json({ enabled });
  } catch (error) {
    console.error('[PUT /settings/ai-evaluation]', error);
    res.status(500).json({ message: 'Failed to update AI evaluation setting.' });
  }
});

// ── OTP (two-factor) admin toggle ───────────────────────────────────────────
// Admin-only for both read and write. Off = every user signs in with just
// email + password; On (default) = emailed one-time code is required.
router.get('/settings/otp', authMiddleware, async (req, res) => {
  if (req.user.userType !== 'admin') return res.status(403).json({ message: 'Access denied' });
  try {
    const enabled = await SystemSettings.getFlag(OTP_REQUIRED_SETTINGS_KEY, true);
    res.json({ enabled });
  } catch (error) {
    console.error('[GET /settings/otp]', error);
    res.status(500).json({ message: 'Failed to load OTP setting.' });
  }
});

router.put('/settings/otp', authMiddleware, async (req, res) => {
  if (req.user.userType !== 'admin') return res.status(403).json({ message: 'Access denied' });
  try {
    const { enabled } = req.body;
    if (typeof enabled !== 'boolean') {
      return res.status(400).json({ message: '"enabled" must be true or false.' });
    }
    await SystemSettings.setFlag(OTP_REQUIRED_SETTINGS_KEY, enabled, req.user.id);
    // Audit trail in the server logs: who changed it, when, from where.
    console.warn(`[settings] OTP requirement set to ${enabled ? 'ON' : 'OFF'} by userId=${req.user.id} ip=${req.ip}`);
    res.json({ enabled });
  } catch (error) {
    console.error('[PUT /settings/otp]', error);
    res.status(500).json({ message: 'Failed to update OTP setting.' });
  }
});

// Admin-only audit view: exactly what has been sent to Gemini, per past
// evaluation, so privacy/redaction can be spot-checked without burning
// another Gemini call. `promptText` here is the literal text that left
// this server for that request (see server/lib/aiEvaluation.js).
router.get('/ai-evaluation-logs', authMiddleware, async (req, res) => {
  if (req.user.userType !== 'admin') return res.status(403).json({ message: 'Access denied' });
  try {
    const limit = Math.min(parseInt(req.query.limit, 10) || 25, 100);
    const filter = {};
    if (req.query.candidateId) filter.candidateId = req.query.candidateId;
    const logs = await AiEvaluationLog.find(filter)
      .sort({ createdAt: -1 })
      .limit(limit)
      .lean();
    res.json(logs);
  } catch (error) {
    console.error('[GET /ai-evaluation-logs]', error);
    res.status(500).json({ message: 'Failed to load AI evaluation logs.' });
  }
});

router.post('/candidates', authMiddleware, async (req, res) => {
  if (req.user.userType !== 'admin') return res.status(403).json({ message: 'Access denied' });
  try {
    if (!req.body.fullName || req.body.fullName.trim() === '') return res.status(400).json({ message: 'Full name is required' });
    if (!req.body.itemNumber || req.body.itemNumber.trim() === '') return res.status(400).json({ message: 'Item number is required' });
    if (!req.body.gender || req.body.gender.trim() === '') return res.status(400).json({ message: 'Gender is required' });

    const candidateData = {
      fullName: req.body.fullName.trim(), itemNumber: req.body.itemNumber.trim(),
      gender: req.body.gender.trim(), dateOfBirth: req.body.dateOfBirth || null,
      age: req.body.age || null, eligibility: req.body.eligibility || '',
      professionalLicense: req.body.professionalLicense || '',
      letterOfIntent: req.body.letterOfIntent || '',
      personalDataSheet: req.body.personalDataSheet || '',
      workExperienceSheet: req.body.workExperienceSheet || '',
      proofOfEligibility: req.body.proofOfEligibility || '',
      certificates: req.body.certificates || '', ipcr: req.body.ipcr || '',
      certificateOfEmployment: req.body.certificateOfEmployment || '',
      diploma: req.body.diploma || '', transcriptOfRecords: req.body.transcriptOfRecords || '',
      status: req.body.status || 'general_list',
      comments: {
        education: req.body.comments?.education || '', training: req.body.comments?.training || '',
        experience: req.body.comments?.experience || '', eligibility: req.body.comments?.eligibility || ''
      }
    };
    const candidate = new Candidate(candidateData);
    await candidate.save();
    res.json(candidate);
  } catch (error) {
    console.error('[POST /candidates]', error);
    if (error.name === 'ValidationError') {
      const messages = Object.values(error.errors).map(err => `${err.path}: ${err.message}`);
      return res.status(400).json({ message: 'Validation error: ' + messages.join(', '), errors: error.errors });
    }
    res.status(500).json({ message: process.env.NODE_ENV !== 'production' ? 'Server error: ' + error.message : 'Server error' });
  }
});

router.put('/candidates/:id', authMiddleware, async (req, res) => {
  if (req.user.userType !== 'admin' && req.user.userType !== 'secretariat') {
    return res.status(403).json({ message: 'Access denied' });
  }
  try {
    const currentCandidate = await Candidate.findById(req.params.id);
    if (!currentCandidate) return res.status(404).json({ message: 'Candidate not found' });

    const updateData = {};
    if (req.body.fullName && req.body.fullName.trim() !== '') updateData.fullName = req.body.fullName.trim();
    if (req.body.itemNumber && req.body.itemNumber.trim() !== '') updateData.itemNumber = req.body.itemNumber.trim();
    if (req.body.gender && req.body.gender.trim() !== '') updateData.gender = req.body.gender.trim();

    const optionalFields = [
      'dateOfBirth', 'age', 'eligibility', 'professionalLicense', 'letterOfIntent',
      'personalDataSheet', 'workExperienceSheet', 'proofOfEligibility', 'certificates',
      'ipcr', 'certificateOfEmployment', 'diploma', 'transcriptOfRecords'
    ];
    optionalFields.forEach(field => {
      if (req.body.hasOwnProperty(field)) {
        updateData[field] = req.body[field] || (['dateOfBirth', 'age'].includes(field) ? null : '');
      }
    });

    if (req.body.hasOwnProperty('status')) {
      const newStatus = req.body.status || 'general_list';
      const oldStatus = currentCandidate.status;
      updateData.status = newStatus;
      if (newStatus !== oldStatus) {
        updateData.$push = updateData.$push || {};
        updateData.$push.statusHistory = {
          oldStatus, newStatus, changedBy: req.user._id,
          changedAt: new Date(), reason: req.body.statusChangeReason || ''
        };
      }
    }

    if (req.body.hasOwnProperty('isLateApplicant')) {
      updateData.isLateApplicant = Boolean(req.body.isLateApplicant);
    }

    if (req.body.hasOwnProperty('governmentEmployment')) {
      updateData.governmentEmployment = {
        agency:            req.body.governmentEmployment?.agency            || '',
        position:          req.body.governmentEmployment?.position          || '',
        status:            req.body.governmentEmployment?.status            || '',
        employmentPeriod:  req.body.governmentEmployment?.employmentPeriod  || '',
        employmentEndDate: req.body.governmentEmployment?.employmentEndDate || null,
        preAssessmentExam: req.body.governmentEmployment?.preAssessmentExam || '',
        remarks:           req.body.governmentEmployment?.remarks           || '',
        lastUpdatedBy:     req.user._id,
        lastUpdatedAt:     new Date()
      };
    }

    if (req.body.comments) {
      const newComments = {
        education:   req.body.comments.education   || '',
        training:    req.body.comments.training    || '',
        experience:  req.body.comments.experience  || '',
        eligibility: req.body.comments.eligibility || ''
      };
      updateData.comments = newComments;
      const historyEntries = [];
      ['education', 'training', 'experience', 'eligibility'].forEach(field => {
        const oldComment = currentCandidate.comments?.[field] || '';
        const newComment = newComments[field] || '';
        // Log every real change, INCLUDING a comment being blanked out
        // (newComment === ''). Whitespace-only differences are not changes.
        // previousComment lets readers tell an initial comment (was blank)
        // from an update (replaced or cleared an existing comment).
        if (newComment.trim() !== oldComment.trim()) {
          historyEntries.push({
            field, comment: newComment, previousComment: oldComment,
            status: updateData.status || currentCandidate.status,
            commentedBy: req.user._id, commentedAt: new Date()
          });
        }
      });
      if (historyEntries.length > 0) {
        updateData.$push = updateData.$push || {};
        updateData.$push.commentsHistory = { $each: historyEntries };
      }
    }

    const candidate = await Candidate.findByIdAndUpdate(req.params.id, updateData, { new: true, runValidators: true })
      .select(CANDIDATE_CLIENT_PROJECTION)
      .populate('commentsHistory.commentedBy', 'name userType')
      .populate('statusHistory.changedBy', 'name userType');
    if (!candidate) return res.status(404).json({ message: 'Candidate not found' });
    res.json(candidate);
  } catch (error) {
    console.error('[PUT /candidates/:id]', error);
    if (error.name === 'ValidationError') {
      const messages = Object.values(error.errors).map(err => `${err.path}: ${err.message}`);
      return res.status(400).json({ message: 'Validation error: ' + messages.join(', '), errors: error.errors });
    }
    res.status(500).json({ message: process.env.NODE_ENV !== 'production' ? 'Server error: ' + error.message : 'Server error' });
  }
});

router.delete('/candidates/:id', authMiddleware, async (req, res) => {
  if (req.user.userType !== 'admin') return res.status(403).json({ message: 'Access denied' });
  try {
    const candidate = await Candidate.findByIdAndDelete(req.params.id);
    if (!candidate) return res.status(404).json({ message: 'Candidate not found' });
    res.json({ message: 'Candidate deleted' });
  } catch (error) {
    console.error('[DELETE /candidates/:id]', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// One-time migration: recompute and persist age for every candidate that has
// dateOfBirth but a null/missing age. Safe to call multiple times.
router.post('/candidates/backfill-ages', authMiddleware, async (req, res) => {
  if (req.user.userType !== 'admin') return res.status(403).json({ message: 'Access denied' });
  try {
    const candidates = await Candidate.find({ dateOfBirth: { $ne: null } });
    let updated = 0;
    const today = new Date();
    for (const c of candidates) {
      const birthDate = new Date(c.dateOfBirth);
      let age = today.getFullYear() - birthDate.getFullYear();
      const m = today.getMonth() - birthDate.getMonth();
      if (m < 0 || (m === 0 && today.getDate() < birthDate.getDate())) age--;
      if (c.age !== age) {
        await Candidate.updateOne({ _id: c._id }, { $set: { age } });
        updated++;
      }
    }
    res.json({ message: `Backfill complete. Updated ${updated} of ${candidates.length} candidates.`, updated, total: candidates.length });
  } catch (error) {
    console.error('[POST /candidates/backfill-ages]', error);
    res.status(500).json({ message: 'Server error' });
  }
});


// ═══════════════════════════════════════════════════════════════════════════
// COMPETENCY ROUTES
// ═══════════════════════════════════════════════════════════════════════════

router.get('/competencies', authMiddleware, async (req, res) => {
  try {
    const competencies = await Competency.find();
    res.json(competencies);
  } catch (error) {
    console.error('[GET /competencies]', error);
    res.status(500).json({ message: 'Server error' });
  }
});

router.get('/competencies/recent-uploads', authMiddleware, async (req, res) => {
  if (req.user.userType !== 'admin') return res.status(403).json({ message: 'Access denied' });
  pruneOldLogs();
  const recent = Object.entries(_uploadLogs)
    .map(([uploadId, log]) => ({
      uploadId, uploadedAt: log.uploadedAt,
      createdCount: log.createdIds.length, mergedCount: log.updatedChanges.length,
    }))
    .sort((a, b) => new Date(b.uploadedAt) - new Date(a.uploadedAt))
    .slice(0, 5);
  res.json(recent);
});

router.get('/competencies/vacancy/:vacancyId', authMiddleware, async (req, res) => {
  try {
    const competencies = await Competency.findByVacancy(req.params.vacancyId);
    res.json(competencies);
  } catch (error) {
    console.error('[GET /competencies/vacancy/:id]', error);
    res.status(500).json({ message: 'Server error' });
  }
});

router.post('/competencies/upload-csv', authMiddleware, async (req, res) => {
  if (req.user.userType !== 'admin') return res.status(403).json({ message: 'Access denied' });
  try {
    if (!req.files?.csv) return res.status(400).json({ message: 'No file uploaded' });
    try { validateCsvFile(req.files.csv); } catch (e) {
      return res.status(400).json({ message: e.message });
    }

    const rows   = parseCSV(req.files.csv.data);
    const errors = [];
    const existingCompetencies = await Competency.find({});

    const uploadLog = {
      uploadedAt: new Date(), uploadedBy: req.user._id,
      createdIds: [], updatedChanges: []
    };
    const results = { created: [], merged: [], skipped: [] };

    for (const row of rows) {
      if (!row.name || !row.type) { errors.push(`Missing name/type: ${JSON.stringify(row)}`); continue; }
      const rowType = row.type.trim().toLowerCase();
      const validTypes = ['basic', 'organizational', 'leadership', 'minimum'];
      if (!validTypes.includes(rowType)) { errors.push(`Invalid type '${row.type}' for: ${row.name}`); continue; }

      const vacancyIds = [];
      if (row.vacancyItemNumbers?.trim()) {
        const itemNumbers = row.vacancyItemNumbers.split(';').map(s => s.trim()).filter(Boolean);
        // FIX: Batch lookup
        const foundVacancies = await Vacancy.find({ itemNumber: { $in: itemNumbers }, isArchived: { $ne: true } });
        const foundMap = new Map(foundVacancies.map(v => [v.itemNumber, v]));
        for (const itemNumber of itemNumbers) {
          const vacancy = foundMap.get(itemNumber);
          if (!vacancy) { errors.push(`Active vacancy '${itemNumber}' not found for: ${row.name}`); continue; }
          vacancyIds.push(vacancy._id.toString());
        }
      }

      const isFixed = row.isFixed === true || row.isFixed?.toString().toLowerCase() === 'true' || row.isFixed === '1';

      const extractLevel = (name) => { const m = name.match(/^\((BAS|INT|ADV|SUP)\)/i); return m ? m[1].toUpperCase() : null; };
      const uploadedLevel = extractLevel(row.name);

      let bestMatch = null, bestScore = 0;
      for (const existing of existingCompetencies) {
        if (existing.type !== rowType) continue;
        const existingLevel = extractLevel(existing.name);
        if (uploadedLevel && existingLevel && uploadedLevel !== existingLevel) continue;
        const score = stringSimilarity(row.name, existing.name);
        if (score >= SIMILARITY_THRESHOLD && score > bestScore) { bestScore = score; bestMatch = existing; }
      }

      if (bestMatch) {
        const existingVacancyIds = [];
        if (Array.isArray(bestMatch.vacancyIds) && bestMatch.vacancyIds.length > 0) {
          bestMatch.vacancyIds.forEach(id => existingVacancyIds.push(id.toString()));
        } else if (bestMatch.vacancyId) {
          existingVacancyIds.push(bestMatch.vacancyId.toString());
        }
        const newVacancyIds = vacancyIds.filter(id => !existingVacancyIds.includes(id));
        if (newVacancyIds.length > 0) {
          uploadLog.updatedChanges.push({
            competencyId: bestMatch._id.toString(),
            previousVacancyIds: [...existingVacancyIds],
            previousVacancyId: bestMatch.vacancyId ? bestMatch.vacancyId.toString() : null,
            addedVacancyIds: newVacancyIds,
          });
          const mergedObjectIds = [...existingVacancyIds, ...newVacancyIds].map(id => new mongoose.Types.ObjectId(id));
          await Competency.findByIdAndUpdate(bestMatch._id, {
            vacancyIds: mergedObjectIds,
            vacancyId: null,
            isArchived: false,      // ← unarchive if it was previously archived
            archivedAt: null,
            archivedBy: null
          });
          results.merged.push({ existingName: bestMatch.name, uploadedName: row.name, similarity: Math.round(bestScore * 100), addedItemCount: newVacancyIds.length });
        } else {
          results.skipped.push({ name: row.name, reason: `Matched '${bestMatch.name}' (${Math.round(bestScore * 100)}% similar) — no new vacancies to add` });
        }
        continue;
      }

      const data = { name: row.name.trim(), type: rowType, isFixed };
      if (vacancyIds.length > 1) {
        data.vacancyIds = vacancyIds.map(id => new mongoose.Types.ObjectId(id));
        data.vacancyId  = null;
      } else if (vacancyIds.length === 1) {
        data.vacancyId  = new mongoose.Types.ObjectId(vacancyIds[0]);
        data.vacancyIds = [];
      } else {
        data.vacancyId = null; data.vacancyIds = [];
      }
      const created = new Competency(data);
      await created.save();
      uploadLog.createdIds.push(created._id.toString());
      results.created.push({ name: row.name });
    }

    if (errors.length > 0) return res.status(400).json({ message: 'CSV validation failed', errors });

    pruneOldLogs();
    const uploadId = `comp_${Date.now()}_${req.user._id}`;
    _uploadLogs[uploadId] = uploadLog;

    return res.json({
      message: `Upload complete: ${results.created.length} created, ${results.merged.length} merged, ${results.skipped.length} skipped`,
      uploadId, results, canUndo: true, undoExpiresIn: '1 hour',
    });
  } catch (error) {
    console.error('[POST /competencies/upload-csv]', error);
    res.status(500).json({ message: 'Failed to upload CSV: ' + error.message });
  }
});

router.post('/competencies/undo-upload/:uploadId', authMiddleware, async (req, res) => {
  if (req.user.userType !== 'admin') return res.status(403).json({ message: 'Access denied' });
  try {
    const log = _uploadLogs[req.params.uploadId];
    if (!log) return res.status(404).json({ message: 'Upload log not found or has expired (logs expire after 1 hour)' });

    let deletedCount = 0, revertedCount = 0;
    if (log.createdIds.length > 0) {
      const result = await Competency.deleteMany({ _id: { $in: log.createdIds.map(id => new mongoose.Types.ObjectId(id)) } });
      deletedCount = result.deletedCount;
    }
    for (const change of log.updatedChanges) {
      const prev = change.previousVacancyIds ?? [];
      let updatePayload;
      if (prev.length > 1) {
        updatePayload = { vacancyIds: prev.map(id => new mongoose.Types.ObjectId(id)), vacancyId: null };
      } else if (prev.length === 1) {
        updatePayload = { vacancyId: new mongoose.Types.ObjectId(prev[0]), vacancyIds: [] };
      } else {
        updatePayload = { vacancyId: change.previousVacancyId ? new mongoose.Types.ObjectId(change.previousVacancyId) : null, vacancyIds: [] };
      }
      await Competency.findByIdAndUpdate(new mongoose.Types.ObjectId(change.competencyId), updatePayload);
      revertedCount++;
    }
    delete _uploadLogs[req.params.uploadId];
    res.json({ message: `Undo successful: ${deletedCount} deleted, ${revertedCount} reverted`, deletedCount, revertedCount });
  } catch (error) {
    console.error('[POST /competencies/undo-upload]', error);
    res.status(500).json({ message: process.env.NODE_ENV !== 'production' ? 'Server error: ' + error.message : 'Server error' });
  }
});

// /:id routes LAST for competencies
router.get('/competencies/:id', authMiddleware, async (req, res) => {
  try {
    const competency = await Competency.findById(req.params.id);
    if (!competency) return res.status(404).json({ message: 'Competency not found' });
    res.json(competency);
  } catch (error) {
    console.error('[GET /competencies/:id]', error);
    res.status(500).json({ message: 'Server error' });
  }
});

router.post('/competencies', authMiddleware, async (req, res) => {
  if (req.user.userType !== 'admin') return res.status(403).json({ message: 'Access denied' });
  try {
    // F-06 FIX: Only allowlisted fields accepted.
    const compData = Object.fromEntries(
      Object.entries(req.body).filter(([k]) => COMPETENCY_WRITE_ALLOWED.includes(k))
    );
    const competency = new Competency(compData);
    await competency.save();
    res.json(competency);
  } catch (error) {
    console.error('[POST /competencies]', error);
    res.status(500).json({ message: 'Server error' });
  }
});

router.put('/competencies/:id', authMiddleware, async (req, res) => {
  if (req.user.userType !== 'admin') return res.status(403).json({ message: 'Access denied' });
  try {
    // F-06 FIX: Only allowlisted fields accepted.
    const compUpdate = Object.fromEntries(
      Object.entries(req.body).filter(([k]) => COMPETENCY_WRITE_ALLOWED.includes(k))
    );
    const competency = await Competency.findByIdAndUpdate(req.params.id, compUpdate, { new: true });
    if (!competency) return res.status(404).json({ message: 'Competency not found' });
    res.json(competency);
  } catch (error) {
    console.error('[PUT /competencies/:id]', error);
    res.status(500).json({ message: 'Server error' });
  }
});

router.delete('/competencies/:id', authMiddleware, async (req, res) => {
  if (req.user.userType !== 'admin') return res.status(403).json({ message: 'Access denied' });
  try {
    const competency = await Competency.findByIdAndDelete(req.params.id);
    if (!competency) return res.status(404).json({ message: 'Competency not found' });
    res.json({ message: 'Competency deleted' });
  } catch (error) {
    console.error('[DELETE /competencies/:id]', error);
    res.status(500).json({ message: 'Server error' });
  }
});


// ═══════════════════════════════════════════════════════════════════════════
// RATING ROUTES
// ═══════════════════════════════════════════════════════════════════════════

router.get('/ratings', authMiddleware, async (req, res) => {
  // F-01 FIX: Only admins may fetch the full ratings collection.
  // Raters must not see other raters' scores — CBS independence requirement.
  if (req.user.userType !== 'admin' && req.user.userType !== 'summary_viewer') return res.status(403).json({ message: 'Access denied' });
  try {
    const ratings = await Rating.find()
      .populate('raterId', 'name raterType')
      .populate('competencyId', 'name type');
    res.json(ratings);
  } catch (error) {
    console.error('[GET /ratings]', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// ── Adapting a colleague's ratings ───────────────────────────────────────────
// Partners may copy each other's ratings for the same candidate + item into their own form, review them,
// and submit as their own: Chairperson <-> Vice-Chairperson, and Regular Member <-> End-User. Nothing is
// saved by the copy itself; the normal submit still applies, and kept-as-is scores are marked in the audit log.
const PEER_PARTNER = {
  'Chairperson': 'Vice-Chairperson', 'Vice-Chairperson': 'Chairperson',
  'Regular Member': 'End-User', 'End-User': 'Regular Member',
};
router.get('/ratings/peers/:candidateId/:itemNumber', authMiddleware, async (req, res) => {
  try {
    const partnerType = PEER_PARTNER[req.user.raterType];
    if (req.user.userType !== 'rater' || !partnerType)
      return res.status(403).json({ message: 'Access denied' });
    const itemNumber = decodeURIComponent(req.params.itemNumber);
    const peers = await User.find({ userType: 'rater', raterType: partnerType, _id: { $ne: req.user._id } }).select('name raterType').lean();
    if (!peers.length) return res.json([]);
    const rows = await Rating.find({ candidateId: req.params.candidateId, itemNumber, raterId: { $in: peers.map(p => p._id) } })
      .select('raterId competencyId competencyType score').lean();
    const byRater = new Map();
    rows.forEach(r => {
      const k = String(r.raterId);
      if (!byRater.has(k)) byRater.set(k, []);
      byRater.get(k).push({ competencyId: String(r.competencyId), competencyType: r.competencyType, score: r.score });
    });
    res.json(peers.filter(p => byRater.has(String(p._id))).map(p => ({
      raterId: String(p._id), name: p.name, raterType: p.raterType,
      count: byRater.get(String(p._id)).length, ratings: byRater.get(String(p._id)),
    })));
  } catch (error) {
    console.error('[GET /ratings/peers]', error);
    res.status(500).json({ message: 'Server error' });
  }
});

router.post('/ratings/submit', authMiddleware, async (req, res) => {
  if (req.user.userType !== 'rater') return res.status(403).json({ message: 'Access denied' });
  try {
    const { ratings, isUpdate = false, adaptedFrom = null } = req.body;
    if (!ratings || ratings.length === 0) return res.status(400).json({ message: 'No ratings provided' });
    if (ratings.some(r => !r.itemNumber)) return res.status(400).json({ message: 'All ratings must include itemNumber' });

    const candidateIds = [...new Set(ratings.map(r => r.candidateId))];
    const itemNumbers  = [...new Set(ratings.map(r => r.itemNumber))];

    const existingRatings = await Rating.find({
      candidateId: { $in: candidateIds }, raterId: req.user._id, itemNumber: { $in: itemNumbers }
    }).select('candidateId competencyId score').lean();
    const hasExistingRatings = existingRatings.length > 0;
    if (hasExistingRatings && !isUpdate) {
      return res.status(409).json({
        message: 'Existing ratings found for this candidate and item number',
        requiresUpdate: true, existingCount: existingRatings.length
      });
    }

    // F-14 FIX: Validate all scores up-front before any DB writes.
    for (const ratingData of ratings) {
      const s = parseInt(ratingData.score);
      if (isNaN(s) || s < 1 || s > 5)
        return res.status(400).json({ message: `Invalid score value: ${ratingData.score}. Must be 1–5.` });
    }

    // PERF-01: Build a lookup map from the already-fetched existingRatings so we
    // never issue extra findOne calls inside the loop. Key = "competencyId:candidateId".
    const existingMap = new Map(
      existingRatings.map(r => [`${r.competencyId}:${r.candidateId}`, r])
    );

    // Scores kept as copied from a colleague are flagged in the audit log (only for the allowed rater types).
    let adaptedMap = null;
    if (adaptedFrom && PEER_PARTNER[req.user.raterType] && String(adaptedFrom) !== String(req.user._id)) {
      const src = await User.findOne({ _id: adaptedFrom, userType: 'rater', raterType: PEER_PARTNER[req.user.raterType] }).select('_id');
      if (src) {
        const srcRows = await Rating.find({ candidateId: { $in: candidateIds }, itemNumber: { $in: itemNumbers }, raterId: src._id }).select('competencyId candidateId score').lean();
        adaptedMap = new Map(srcRows.map(r => [`${r.competencyId}:${r.candidateId}`, r.score]));
      }
    }

    const bulkOps = [], logEntries = [];
    const submittedAt = new Date();
    const ipAddress = req.ip || req.headers['x-forwarded-for'] || req.socket.remoteAddress;
    const userAgent = req.headers['user-agent'];

    for (const ratingData of ratings) {
      const newScore = parseInt(ratingData.score);
      const key = `${ratingData.competencyId}:${ratingData.candidateId}`;
      const existingRating = existingMap.get(key);

      // Skip if score is unchanged — no write needed.
      if (existingRating && existingRating.score === newScore) continue;

      const filter = {
        candidateId: ratingData.candidateId, raterId: req.user._id,
        competencyId: ratingData.competencyId, competencyType: ratingData.competencyType,
        itemNumber: ratingData.itemNumber
      };

      bulkOps.push({
        updateOne: {
          filter,
          update: { $set: { ...filter, score: newScore, submittedAt } },
          upsert: true
        }
      });

      logEntries.push({
        action: existingRating ? 'updated' : 'created',
        candidateId: ratingData.candidateId, raterId: req.user._id,
        itemNumber: ratingData.itemNumber, competencyId: ratingData.competencyId,
        competencyType: ratingData.competencyType, oldScore: existingRating?.score || null, newScore,
        performedBy: req.user._id, ipAddress, userAgent,
        ...(adaptedMap && adaptedMap.get(key) === newScore ? { adaptedFrom } : {})
      });
    }

    // PERF-01: 2 total DB operations regardless of competency count.
    if (bulkOps.length > 0)    await Rating.bulkWrite(bulkOps, { ordered: false });
    if (logEntries.length > 0) await RatingLog.insertMany(logEntries);
    liveChanged({ ratings: true });
    res.json({
      message: hasExistingRatings ? 'Ratings updated successfully' : 'Ratings submitted successfully',
      isUpdate: hasExistingRatings, ratingsProcessed: bulkOps.length, changesLogged: logEntries.length
    });
  } catch (error) {
    console.error('[POST /ratings/submit]', error);
    res.status(500).json({ message: process.env.NODE_ENV !== 'production' ? 'Server error: ' + error.message : 'Server error' });
  }
});

router.get('/ratings/candidate/:candidateId', authMiddleware, async (req, res) => {
  try {
    // F-07 FIX: Raters only see their own ratings for a candidate.
    // Admin and secretariat see all ratings (needed for reporting and compilation).
    if (req.user.userType === 'rater') {
      const ratings = await Rating.find({
        candidateId: req.params.candidateId,
        raterId: req.user._id
      })
        .select(RATING_CLIENT_PROJECTION)
        .populate('competencyId', 'name type')
        .populate('raterId', 'name raterType position designation')
        .lean();
      return res.json(ratings);
    }
    const ratings = await Rating.findByCandidate(req.params.candidateId).select(RATING_CLIENT_PROJECTION).lean();
    res.json(ratings);
  } catch (error) {
    console.error('[GET /ratings/candidate/:id]', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// Batch version of GET /ratings/candidate/:id — one request for many candidates
// instead of one per candidate (which blew through the rate limiter on the
// interview-summary screens). Same visibility rules as the single endpoint.
router.post('/ratings/by-candidates', authMiddleware, async (req, res) => {
  try {
    const ids = Array.isArray(req.body.candidateIds)
      ? [...new Set(req.body.candidateIds.filter(Boolean).map(String))].slice(0, 1000)
      : [];
    if (ids.length === 0) return res.json({});
    const query = { candidateId: { $in: ids } };
    if (req.user.userType === 'rater') query.raterId = req.user._id;
    const ratings = await Rating.find(query)
      .select(RATING_CLIENT_PROJECTION)
      .populate('raterId', 'name raterType position designation')
      .populate('competencyId', 'name type')
      .lean();
    const byCandidate = {};
    ids.forEach(id => { byCandidate[id] = []; });
    ratings.forEach(r => {
      const key = String(r.candidateId);
      (byCandidate[key] || (byCandidate[key] = [])).push(r);
    });
    res.json(byCandidate);
  } catch (error) {
    console.error('[POST /ratings/by-candidates]', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// ── Pending-rating reminders (rater view) ────────────────────────────────────
// Answers: "for which candidates have OTHER raters already submitted ratings
// while I have not?" Powers the reminder panel in RaterView.
//
// CBS independence: the response exposes WHO has rated (display name + rater
// type) but NEVER any score, competency or rating value. Raters can therefore
// be nudged without being able to see or be influenced by anyone's marks.
//
// Scope is re-derived server-side from the caller's own assignment settings —
// the itemNumbers sent by the client are only a hint and are intersected with
// what this rater is actually allowed to see (active, assigned, not suspended).
router.post('/ratings/pending-reminders', authMiddleware, async (req, res) => {
  if (req.user.userType !== 'rater') return res.json({ pending: [] });
  try {
    // The client's list is only a hint; with no list the server uses every active item (the assignment
    // filter below still decides what this rater may actually see).
    const requested = Array.isArray(req.body.itemNumbers)
      ? [...new Set(req.body.itemNumbers.filter(Boolean).map(String))].slice(0, 500)
      : [];

    const me = req.user;
    const mode = me.assignedVacancies || 'none';
    if (mode === 'none') return res.json({ pending: [] });
    const suspended = new Set((me.suspendedItemNumbers || []).map(String));

    // 1. Active vacancies this rater may actually see
    const vacancies = await Vacancy.find({ ...(requested.length ? { itemNumber: { $in: requested } } : {}), isArchived: false })
      .select('itemNumber position assignment salaryGrade').lean();
    const allowed = vacancies.filter(v => {
      if (suspended.has(v.itemNumber)) return false;
      if (mode === 'all') return true;
      if (mode === 'assignment') return !!me.assignedAssignment && v.assignment === me.assignedAssignment;
      if (mode === 'specific') return (me.assignedItemNumbers || []).includes(v.itemNumber);
      return false;
    });
    if (allowed.length === 0) return res.json({ pending: [] });
    const vacancyByItem = Object.fromEntries(allowed.map(v => [v.itemNumber, v]));
    const itemNumbers = Object.keys(vacancyByItem);

    // 2. Long-listed candidates, rater roster, and every rating row (ids only)
    const [candidates, allRaters] = await Promise.all([
      Candidate.find({ itemNumber: { $in: itemNumbers }, isArchived: false, status: 'long_list' })
        .select('_id fullName itemNumber').lean(),
      User.find({ userType: 'rater' }).select('_id name raterType assignedVacancies assignedAssignment assignedItemNumbers suspendedItemNumbers').lean(),
    ]);
    if (candidates.length === 0) return res.json({ pending: [] });

    // One row per (candidate, item, rater) instead of one per competency score:
    // ~15-20x fewer rows pulled into Node, and this runs for every rater every 60 s.
    const ratingRows = await Rating.aggregate([
      { $match: { candidateId: { $in: candidates.map(c => c._id) }, itemNumber: { $in: itemNumbers }, score: { $gt: 0 } } },
      { $group: { _id: { c: '$candidateId', i: '$itemNumber', r: '$raterId' } } },
    ]);

    const raterById = Object.fromEntries(allRaters.map(r => [r._id.toString(), r]));
    const ALL_TYPES = ['Chairperson', 'Vice-Chairperson', 'Regular Member', 'DENREU', 'Gender and Development', 'End-User'];
    const myId = me._id.toString();

    // candidateId|itemNumber -> Set(raterId) — only rows with a real score count
    const ratedMap = new Map();
    for (const g of ratingRows) {
      const key = `${g._id.c}|${g._id.i}`;
      if (!ratedMap.has(key)) ratedMap.set(key, new Set());
      ratedMap.get(key).add(String(g._id.r));
    }

    const pending = [];
    for (const c of candidates) {
      const v = vacancyByItem[c.itemNumber];
      if (!v) continue;
      // Same SG rule as the board endpoint: SG<=14 → only Regular Member + End-User count.
      const requiredTypes = v.salaryGrade <= 14 ? ['Regular Member', 'End-User'] : ALL_TYPES;
      if (!requiredTypes.includes(me.raterType)) continue; // my rating wouldn't count here
      const ratedSet = ratedMap.get(`${c._id}|${c.itemNumber}`) || new Set();
      if (ratedSet.has(myId)) continue;                    // I already rated this one

      const ratedBy = [...ratedSet]
        .map(id => raterById[id])
        .filter(r => r && r.raterType && requiredTypes.includes(r.raterType))
        .map(r => ({ name: r.name, raterType: r.raterType }));
      if (ratedBy.length === 0) continue;                  // nobody started yet → nothing to remind about

      const ratedTypes = new Set(ratedBy.map(r => r.raterType));
      // Ratings already complete for my seat: only one rater per rater type may rate a
      // candidate, so if my type's slot is taken by someone else (or every required slot
      // is filled) there is nothing left for me to do — don't nag.
      if (ratedTypes.has(me.raterType)) continue;
      if (requiredTypes.every(t => ratedTypes.has(t))) continue;
      pending.push({
        salaryGrade: v.salaryGrade,
        // 'panel' = full 6-member panel interview (SG ≥ 15); 'two_rater' = SG ≤ 14 (Regular Member + End-User)
        panelType: v.salaryGrade <= 14 ? 'two_rater' : 'panel',
        candidateId: c._id,
        candidateName: c.fullName,
        itemNumber: c.itemNumber,
        position: v.position,
        assignment: v.assignment,
        ratedBy,
        requiredRaters: requiredTypes.length,
        awaitingTypes: requiredTypes.filter(t => !ratedTypes.has(t)),
        // Other raters who still owe a rating on this candidate (never me, never any score).
        awaitingRaters: requiredTypes
          .filter(t => !ratedTypes.has(t) && t !== me.raterType)   // my own seat is me
          .flatMap(t => expectedRatersForSeat(allRaters, t, v, ratedSet)
            .filter(r => String(r._id) !== myId)
            .map(r => ({ name: r.name, raterType: t }))),
      });
    }

    // "Already rated under another item": the same person (full name, case-insensitive) applying for the SAME
    // position title under a different item number, where I have already submitted ratings. Same matching the
    // rating form's "Copy from Another Item" uses. Item numbers and positions only — never any score.
    if (pending.length > 0) {
      const normName = (n) => String(n || '').replace(/\s+/g, ' ').trim().toUpperCase();
      const normPos = (n) => String(n || '').trim().toUpperCase();
      const names = [...new Set(pending.map(p => p.candidateName).filter(Boolean))];
      const sameNameCands = await Candidate.find({ fullName: { $in: names }, isArchived: false })
        .collation({ locale: 'en', strength: 2 })
        .select('_id fullName itemNumber').lean();
      const others = sameNameCands.filter(c => !pending.some(p => String(p.candidateId) === String(c._id)));
      if (others.length > 0) {
        const [myRows, otherVacs] = await Promise.all([
          Rating.aggregate([
            { $match: { raterId: me._id, candidateId: { $in: others.map(c => c._id) }, score: { $gt: 0 } } },
            { $group: { _id: { c: '$candidateId', i: '$itemNumber' } } },
          ]),
          Vacancy.find({ itemNumber: { $in: [...new Set(others.map(c => c.itemNumber))] }, isArchived: false })
            .select('itemNumber position assignment').lean(),
        ]);
        const iRated = new Set(myRows.map(g => `${g._id.c}|${g._id.i}`));
        const vacByItem = Object.fromEntries(otherVacs.map(v => [v.itemNumber, v]));
        pending.forEach(row => {
          const mine = others.filter(c =>
            normName(c.fullName) === normName(row.candidateName) &&
            c.itemNumber !== row.itemNumber &&
            iRated.has(`${c._id}|${c.itemNumber}`) &&
            vacByItem[c.itemNumber] && normPos(vacByItem[c.itemNumber].position) === normPos(row.position));
          row.ratedOtherItems = mine.map(c => ({ itemNumber: c.itemNumber, assignment: vacByItem[c.itemNumber].assignment || '' }));
        });
      }
      pending.forEach(row => { if (!row.ratedOtherItems) row.ratedOtherItems = []; });
    }

    // Most-rated first = most overdue on my side
    pending.sort((a, b) =>
      b.ratedBy.length - a.ratedBy.length ||
      a.itemNumber.localeCompare(b.itemNumber) ||
      a.candidateName.localeCompare(b.candidateName));
    res.json({ pending });
  } catch (error) {
    console.error('[POST /ratings/pending-reminders]', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// ── "Still need to rate" helpers (shared by the rater reminder and the admin/secretariat panel) ──
const raterInScope = (rater, v) => {
  if ((rater.suspendedItemNumbers || []).includes(v.itemNumber)) return false;
  switch (rater.assignedVacancies) {
    case 'all': return true;
    case 'assignment': return !!rater.assignedAssignment && v.assignment === rater.assignedAssignment;
    case 'specific': return (rater.assignedItemNumbers || []).includes(v.itemNumber);
    default: return false;
  }
};

// Raters actually expected to fill one seat (rater type) on one item. Narrowest match wins: pinned to this
// exact item, else pinned to its place of assignment, else blanket 'all'-scope raters as a last resort —
// otherwise every rater with access to all vacancies would be named on every item.
const expectedRatersForSeat = (raters, type, v, ratedSet) => {
  const eligible = raters.filter(r => r.raterType === type && raterInScope(r, v) && !ratedSet.has(String(r._id)));
  const specific = eligible.filter(r => r.assignedVacancies === 'specific');
  if (specific.length) return specific;
  const byAssignment = eligible.filter(r => r.assignedVacancies === 'assignment');
  return byAssignment.length ? byAssignment : eligible;
};

// ── Everybody's "still need to rate" (admin / secretariat) ───────────────────
// Every active long-listed candidate whose ratings are not complete, with who has rated and, per missing
// seat, which rater(s) still owe a rating. Same completeness rule as Live Stats: SG <= 14 needs Regular
// Member + End-User; SG >= 15 needs all six seats; one rating set per seat. Names/seats only — never scores.
router.get('/ratings/still-need-to-rate', authMiddleware, async (req, res) => {
  if (req.user.userType !== 'admin' && req.user.userType !== 'secretariat') {
    return res.status(403).json({ message: 'Access denied' });
  }
  try {
    const vacancies = await Vacancy.find({ isArchived: false })
      .select('itemNumber position assignment salaryGrade').lean();
    const vacancyByItem = Object.fromEntries(vacancies.map(v => [v.itemNumber, v]));
    const itemNumbers = Object.keys(vacancyByItem);
    const rows = [];

    if (itemNumbers.length > 0) {
      const [candidates, raters, ratedRows] = await Promise.all([
        Candidate.find({ itemNumber: { $in: itemNumbers }, isArchived: false, status: 'long_list' })
          .select('_id fullName itemNumber').lean(),
        User.find({ userType: 'rater' })
          .select('_id name raterType assignedVacancies assignedAssignment assignedItemNumbers suspendedItemNumbers').lean(),
        Rating.aggregate([
          { $match: { itemNumber: { $in: itemNumbers }, score: { $gt: 0 } } },
          { $group: { _id: { c: '$candidateId', i: '$itemNumber', r: '$raterId' } } },
        ]),
      ]);
      const raterById = Object.fromEntries(raters.map(r => [String(r._id), r]));
      const ratedMap = new Map();
      for (const g of ratedRows) {
        const key = `${g._id.c}|${g._id.i}`;
        if (!ratedMap.has(key)) ratedMap.set(key, new Set());
        ratedMap.get(key).add(String(g._id.r));
      }

      for (const c of candidates) {
        const v = vacancyByItem[c.itemNumber];
        if (!v) continue;
        const requiredTypes = v.salaryGrade <= 14 ? ['Regular Member', 'End-User'] : LIVE_ALL_RATER_TYPES;
        const ratedSet = ratedMap.get(`${c._id}|${c.itemNumber}`) || new Set();
        const ratedBy = [...ratedSet].map(id => raterById[id]).filter(r => r && requiredTypes.includes(r.raterType));
        const filledTypes = new Set(ratedBy.map(r => r.raterType));
        const missingTypes = requiredTypes.filter(t => !filledTypes.has(t));
        if (missingTypes.length === 0) continue;   // complete

        rows.push({
          candidateId: String(c._id), candidateName: c.fullName,
          itemNumber: c.itemNumber, position: v.position, assignment: v.assignment, salaryGrade: v.salaryGrade,
          panelType: v.salaryGrade <= 14 ? 'two_rater' : 'panel',
          requiredRaters: requiredTypes.length,
          status: filledTypes.size === 0 ? 'not_started' : 'in_progress',
          ratedBy: ratedBy.map(r => ({ name: r.name, raterType: r.raterType })),
          awaiting: missingTypes.map(type => ({
            raterType: type,
            raters: expectedRatersForSeat(raters, type, v, ratedSet).map(r => ({ id: String(r._id), name: r.name })),
          })),
        });
      }
    }

    rows.sort((a, b) =>
      a.assignment.localeCompare(b.assignment) || a.itemNumber.localeCompare(b.itemNumber) ||
      a.candidateName.localeCompare(b.candidateName));
    res.json({ generatedAt: new Date().toISOString(), candidates: rows });
  } catch (error) {
    console.error('[GET /ratings/still-need-to-rate]', error);
    res.status(500).json({ message: 'Server error' });
  }
});

router.get('/ratings/rater/:raterId', authMiddleware, async (req, res) => {
  // F-02 FIX: A rater may only fetch their own ratings.
  // Admins may fetch any rater's ratings (for reporting / audit).
  const isOwner = req.user._id.toString() === req.params.raterId;
  const isAdmin = req.user.userType === 'admin';
  if (!isOwner && !isAdmin) return res.status(403).json({ message: 'Access denied' });
  try {
    const ratings = await Rating.findByRater(req.params.raterId).select(RATING_CLIENT_PROJECTION).lean();
    res.json(ratings);
  } catch (error) {
    console.error('[GET /ratings/rater/:id]', error);
    res.status(500).json({ message: 'Server error' });
  }
});

router.get('/ratings/check-existing/:candidateId/:itemNumber/:raterType', authMiddleware, async (req, res) => {
  try {
    const { candidateId, itemNumber, raterType } = req.params;
    const decodedItemNumber = decodeURIComponent(itemNumber);
    const ratersOfType = await User.find({ raterType }).select('_id').lean();
    const raterIds = ratersOfType.map(r => r._id);
    const existingRatings = await Rating.find({
      candidateId, itemNumber: decodedItemNumber, raterId: { $in: raterIds }
    }).select('raterId').populate('raterId', 'name raterType').lean();

    if (existingRatings.length > 0) {
      const existingRater = existingRatings[0].raterId;
      return res.json({
        hasExisting: true,
        existingRater: { id: existingRater._id, name: existingRater.name, raterType: existingRater.raterType },
        ratingCount: existingRatings.length
      });
    }
    res.json({ hasExisting: false });
  } catch (error) {
    console.error('[GET /ratings/check-existing]', error);
    res.status(500).json({ message: process.env.NODE_ENV !== 'production' ? 'Server error: ' + error.message : 'Server error' });
  }
});

router.delete('/ratings/candidate/:candidateId/rater/:raterId/item/:itemNumber', authMiddleware, async (req, res) => {
  // F-03 FIX: A rater may only delete their own ratings — identity check added.
  if (req.user.userType !== 'rater' || req.user._id.toString() !== req.params.raterId)
    return res.status(403).json({ message: 'Access denied' });
  try {
    const { candidateId, raterId, itemNumber } = req.params;
    const decodedItemNumber = decodeURIComponent(itemNumber);
    const ratingsToDelete = await Rating.find({ candidateId, raterId, itemNumber: decodedItemNumber });
    const result = await Rating.deleteMany({ candidateId, raterId, itemNumber: decodedItemNumber });
    if (ratingsToDelete.length > 0 && result.deletedCount > 0) {
      const logEntries = ratingsToDelete.map(rating => ({
        action: 'deleted', ratingId: rating._id, candidateId: rating.candidateId,
        raterId: rating.raterId, itemNumber: rating.itemNumber, competencyId: rating.competencyId,
        competencyType: rating.competencyType, oldScore: rating.score, performedBy: req.user._id,
        ipAddress: req.ip || req.headers['x-forwarded-for'] || req.socket.remoteAddress,
        userAgent: req.headers['user-agent']
      }));
      await RatingLog.insertMany(logEntries);
    }
    liveChanged({ ratings: true });
    res.json({ message: 'Ratings reset successfully', deletedCount: result.deletedCount });
  } catch (error) {
    console.error('[DELETE /ratings/candidate/:id/rater/:id/item/:id]', error);
    res.status(500).json({ message: process.env.NODE_ENV !== 'production' ? 'Server error: ' + error.message : 'Server error' });
  }
});

router.delete('/ratings/candidate/:candidateId/rater/:raterId', authMiddleware, async (req, res) => {
  // F-03 FIX: Identity check — rater can only delete their own ratings.
  if (req.user.userType !== 'rater' || req.user._id.toString() !== req.params.raterId)
    return res.status(403).json({ message: 'Access denied' });
  try {
    await Rating.deleteMany({ candidateId: req.params.candidateId, raterId: req.params.raterId });
    liveChanged({ ratings: true });
    res.json({ message: 'Ratings reset successfully' });
  } catch (error) {
    console.error('[DELETE /ratings/candidate/:id/rater/:id]', error);
    res.status(500).json({ message: 'Server error' });
  }
});

router.put('/ratings/:id', authMiddleware, async (req, res) => {
  if (req.user.userType !== 'rater') return res.status(403).json({ message: 'Access denied' });
  try {
    // F-04 FIX: Verify ownership — rater may only update their own ratings.
    const existing = await Rating.findById(req.params.id);
    if (!existing) return res.status(404).json({ message: 'Rating not found' });
    if (existing.raterId.toString() !== req.user._id.toString())
      return res.status(403).json({ message: 'Access denied' });
    // F-04 FIX: Only allow score updates — no other fields writable via this route.
    const newScore = parseInt(req.body.score);
    if (isNaN(newScore) || newScore < 1 || newScore > 5)
      return res.status(400).json({ message: 'Score must be between 1 and 5' });
    const rating = await Rating.findByIdAndUpdate(
      req.params.id, { score: newScore, submittedAt: new Date() }, { new: true }
    );
    liveChanged({ ratings: true });
    res.json(rating);
  } catch (error) {
    console.error('[PUT /ratings/:id]', error);
    res.status(500).json({ message: 'Server error' });
  }
});


// ═══════════════════════════════════════════════════════════════════════════
// REPORT ROUTES
// ═══════════════════════════════════════════════════════════════════════════

router.get('/reports/rating/:candidateId', exportLimiter, authMiddleware, async (req, res) => {
  try {
    const ratings = await Rating.findByCandidate(req.params.candidateId);
    res.json(ratings);
  } catch (error) {
    console.error('[GET /reports/rating/:id]', error);
    res.status(500).json({ message: 'Server error' });
  }
});

router.get('/reports/candidate/:candidateId', exportLimiter, authMiddleware, async (req, res) => {
  try {
    const candidate = await Candidate.findById(req.params.candidateId);
    if (!candidate) return res.status(404).json({ message: 'Candidate not found' });
    res.json(candidate);
  } catch (error) {
    console.error('[GET /reports/candidate/:id]', error);
    res.status(500).json({ message: 'Server error' });
  }
});


// ═══════════════════════════════════════════════════════════════════════════
// RATING LOG ROUTES
// ═══════════════════════════════════════════════════════════════════════════

// ── Lightweight recent-activity endpoint for system-wide notifications ────────
// Only admins and summary_viewers may poll this.
// Uses the indexed createdAt field — never scans the full collection.
router.get('/rating-logs/recent', authMiddleware, async (req, res) => {
  if (req.user.userType !== 'admin' && req.user.userType !== 'summary_viewer') {
    return res.status(403).json({ message: 'Access denied' });
  }
  try {
    // When `since` is omitted the caller wants a hydration load (page/session start):
    // return the last 30 notifications across all time, not just the past minute.
    // When `since` IS provided it's the polling cursor — return everything newer than it.
    const sinceFilter = req.query.since
      ? { createdAt: { $gt: new Date(req.query.since) } }
      : {};

    const logs = await RatingLog.find({
      action: { $in: ['created', 'updated', 'deleted', 'batch_created', 'batch_updated', 'batch_deleted'] },
      ...sinceFilter
    })
      .populate('candidateId', 'fullName')
      .populate('raterId', 'name raterType')
      .select('candidateId raterId itemNumber action createdAt')
      .sort({ createdAt: -1 })
      // FIX: Raise the pre-dedup fetch limit so dedup has enough raw material to
      // produce 30 unique candidate+item pairs. The old limit(30) meant that if the
      // same 2 candidates were each rated 15 times recently, dedup would yield only 2
      // notifications instead of 30. We now fetch up to 300 rows then slice after dedup.
      .limit(req.query.since ? 300 : 300)
      .lean();

    // Deduplicate: one notification per candidate+item combination (most recent wins)
    const seen = new Set();
    const unique = logs.filter(l => {
      const key = `${l.candidateId?._id}_${l.itemNumber}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    }).slice(0, req.query.since ? 50 : 30); // enforce final cap AFTER dedup

    // Enrich with position + assignment from Vacancy (one query, not N)
    const itemNumbers = [...new Set(unique.map(l => l.itemNumber))];
    const vacancies = await Vacancy.find(
      { itemNumber: { $in: itemNumbers }, isArchived: false },
      'itemNumber position assignment'
    ).lean();
    const vacancyMap = {};
    vacancies.forEach(v => { vacancyMap[v.itemNumber] = v; });

    const enriched = unique.map(l => ({
      _id: l._id,
      candidateId: l.candidateId?._id,
      candidateName: l.candidateId?.fullName || 'Unknown',
      raterName: l.raterId?.name || 'Unknown',
      raterType: l.raterId?.raterType || '',
      itemNumber: l.itemNumber,
      position: vacancyMap[l.itemNumber]?.position || '',
      assignment: vacancyMap[l.itemNumber]?.assignment || '',
      action: l.action,
      createdAt: l.createdAt,
    }));

    res.json(enriched);
  } catch (error) {
    console.error('[GET /rating-logs/recent]', error);
    res.status(500).json({ message: 'Server error' });
  }
});

router.get('/rating-logs', authMiddleware, async (req, res) => {
  if (req.user.userType !== 'admin' && !req.user.administrativePrivilege) {
    return res.status(403).json({ message: 'Access denied' });
  }
  try {
    const { candidateId, raterId, itemNumber, action, limit = 100, skip = 0 } = req.query;
    const filter = {};
    if (candidateId) filter.candidateId = candidateId;
    if (raterId)     filter.raterId     = raterId;
    if (itemNumber)  filter.itemNumber  = itemNumber;
    if (action)      filter.action      = action;

    const [logs, total] = await Promise.all([
      RatingLog.find(filter)
        .populate('candidateId', 'fullName itemNumber')
        .populate('raterId', 'name raterType email')
        .populate('performedBy', 'name userType')
        .populate('competencyId', 'name type')
        .sort({ createdAt: -1 }).limit(parseInt(limit)).skip(parseInt(skip)),
      RatingLog.countDocuments(filter)
    ]);
    res.json({ logs, total, limit: parseInt(limit), skip: parseInt(skip) });
  } catch (error) {
    console.error('[GET /rating-logs]', error);
    res.status(500).json({ message: process.env.NODE_ENV !== 'production' ? 'Server error: ' + error.message : 'Server error' });
  }
});

router.get('/rating-logs/stats', authMiddleware, async (req, res) => {
  if (req.user.userType !== 'admin' && !req.user.administrativePrivilege) {
    return res.status(403).json({ message: 'Access denied' });
  }
  try {
    const [stats, raterActivity] = await Promise.all([
      RatingLog.aggregate([{ $group: { _id: '$action', count: { $sum: 1 } } }]),
      RatingLog.aggregate([
        { $group: {
          _id: '$raterId', totalActions: { $sum: 1 },
          created: { $sum: { $cond: [{ $eq: ['$action', 'created'] }, 1, 0] } },
          updated: { $sum: { $cond: [{ $eq: ['$action', 'updated'] }, 1, 0] } },
          deleted: { $sum: { $cond: [{ $eq: ['$action', 'deleted'] }, 1, 0] } }
        }},
        { $lookup: { from: 'users', localField: '_id', foreignField: '_id', as: 'rater' } },
        { $unwind: '$rater' },
        { $project: { raterId: '$_id', raterName: '$rater.name', raterType: '$rater.raterType', totalActions: 1, created: 1, updated: 1, deleted: 1 } },
        { $sort: { totalActions: -1 } }
      ])
    ]);
    res.json({ actionStats: stats, raterActivity });
  } catch (error) {
    console.error('[GET /rating-logs/stats]', error);
    res.status(500).json({ message: process.env.NODE_ENV !== 'production' ? 'Server error: ' + error.message : 'Server error' });
  }
});

router.get('/rating-logs/export-csv', exportLimiter, authMiddleware, async (req, res) => {
  if (req.user.userType !== 'admin' && !req.user.administrativePrivilege) {
    return res.status(403).json({ message: 'Access denied' });
  }
  try {
    const logs = await RatingLog.find()
      .populate('candidateId', 'fullName itemNumber')
      .populate('raterId', 'name raterType email')
      .populate('performedBy', 'name userType')
      .populate('competencyId', 'name type')
      .sort({ createdAt: -1 });

    const headers = [
      'Date & Time', 'Action', 'Rater Name', 'Rater Type', 'Rater Email',
      'Candidate Name', 'Item Number', 'Competency', 'Competency Type',
      'Old Score', 'New Score', 'Performed By', 'IP Address'
    ];
    const rows = logs.map(log => [
      new Date(log.createdAt).toLocaleString('en-US', { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' }),
      log.action.toUpperCase(),
      log.raterId?.name      || 'N/A', log.raterId?.raterType || 'N/A', log.raterId?.email || 'N/A',
      log.candidateId?.fullName || 'N/A', log.itemNumber || 'N/A',
      log.competencyId?.name || 'N/A', log.competencyType || 'N/A',
      log.oldScore ?? 'N/A', log.newScore ?? 'N/A',
      log.performedBy?.name  || 'N/A', log.ipAddress || 'N/A'
    ]);

    const csvContent = [headers, ...rows].map(r => r.map(escapeCsvValue).join(',')).join('\n');
    const filename   = `rating_audit_log_${new Date().toISOString().split('T')[0]}.csv`;
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.send('\ufeff' + csvContent);
  } catch (error) {
    console.error('[GET /rating-logs/export-csv]', error);
    res.status(500).json({ message: process.env.NODE_ENV !== 'production' ? 'Server error: ' + error.message : 'Server error' });
  }
});


// ═══════════════════════════════════════════════════════════════════════════
// PUBLICATION RANGE ROUTES
// ═══════════════════════════════════════════════════════════════════════════

router.get('/publication-ranges', authMiddleware, async (req, res) => {
  try {
    const { includeArchived = 'false' } = req.query;
    const query = includeArchived === 'false' ? { isArchived: false } : {};
    const publicationRanges = await PublicationRange.find(query)
      .populate('archivedBy', 'name email').sort({ startDate: -1 });
    res.json(publicationRanges);
  } catch (error) {
    console.error('[GET /publication-ranges]', error);
    res.status(500).json({ message: process.env.NODE_ENV !== 'production' ? 'Server error: ' + error.message : 'Server error' });
  }
});

router.get('/publication-ranges/active', authMiddleware, async (req, res) => {
  try {
    const publicationRanges = await PublicationRange.findActive();
    res.json(publicationRanges);
  } catch (error) {
    console.error('[GET /publication-ranges/active]', error);
    res.status(500).json({ message: process.env.NODE_ENV !== 'production' ? 'Server error: ' + error.message : 'Server error' });
  }
});

router.get('/publication-ranges/archived', authMiddleware, async (req, res) => {
  try {
    const publicationRanges = await PublicationRange.findArchived()
      .populate('archivedBy', 'name email').sort({ archivedAt: -1 });
    res.json(publicationRanges);
  } catch (error) {
    console.error('[GET /publication-ranges/archived]', error);
    res.status(500).json({ message: process.env.NODE_ENV !== 'production' ? 'Server error: ' + error.message : 'Server error' });
  }
});

router.post('/publication-ranges', authMiddleware, async (req, res) => {
  if (req.user.userType !== 'admin') return res.status(403).json({ message: 'Access denied' });
  try {
    const { name, tags, startDate, endDate, description, isActive } = req.body;
    if (!name || !startDate || !endDate) {
      return res.status(400).json({ message: 'Missing required fields: name, startDate, endDate' });
    }
    const existingRange = await PublicationRange.findOne({ name });
    if (existingRange) return res.status(400).json({ message: 'A publication range with this name already exists' });

    const publicationRange = new PublicationRange({
      name, tags: tags || [], startDate, endDate,
      description: description || '', isActive: isActive !== undefined ? isActive : true
    });
    await publicationRange.save();
    res.status(201).json(publicationRange);
  } catch (error) {
    console.error('[POST /publication-ranges]', error);
    if (error.message.includes('End date must be after start date')) {
      return res.status(400).json({ message: error.message });
    }
    res.status(500).json({ message: process.env.NODE_ENV !== 'production' ? 'Server error: ' + error.message : 'Server error' });
  }
});

router.post('/publication-ranges/:id/archive', authMiddleware, async (req, res) => {
  if (req.user.userType !== 'admin') return res.status(403).json({ message: 'Access denied' });
  try {
    const publicationRange = await PublicationRange.findById(req.params.id);
    if (!publicationRange) return res.status(404).json({ message: 'Publication range not found' });
    if (publicationRange.isArchived) return res.status(400).json({ message: 'Publication range is already archived' });

    const activeVacancies = await Vacancy.find({ publicationRangeId: publicationRange._id, isArchived: false }, 'itemNumber');
    const vacancyItemNumbers = activeVacancies.map(v => v.itemNumber);

    publicationRange.isArchived = true;
    publicationRange.isActive   = false;
    publicationRange.archivedAt = new Date();
    publicationRange.archivedBy = req.user._id;
    await publicationRange.save();

    const [vacancyUpdateResult, candidateUpdateResult] = await Promise.all([
      Vacancy.updateMany({ publicationRangeId: publicationRange._id }, { $set: { isArchived: true, archivedAt: new Date(), archivedBy: req.user._id } }),
      Candidate.updateMany({ publicationRangeId: publicationRange._id }, { $set: { isArchived: true, archivedAt: new Date(), archivedBy: req.user._id } })
    ]);

    let usersUpdated = 0;
    if (vacancyItemNumbers.length > 0) {
      const usersWithSpecific = await User.find({ assignedVacancies: 'specific', assignedItemNumbers: { $in: vacancyItemNumbers } });
      for (const user of usersWithSpecific) {
        const toSuspend = user.assignedItemNumbers.filter(n => vacancyItemNumbers.includes(n));
        const remaining = user.assignedItemNumbers.filter(n => !vacancyItemNumbers.includes(n));
        const newSuspended = [...new Set([...(user.suspendedItemNumbers || []), ...toSuspend])];
        await User.findByIdAndUpdate(user._id, { assignedItemNumbers: remaining, suspendedItemNumbers: newSuspended });
        usersUpdated++;
      }
    }

    res.json({
      message: 'Publication range archived successfully', publicationRange,
      vacanciesArchived: vacancyUpdateResult.modifiedCount,
      candidatesArchived: candidateUpdateResult.modifiedCount,
      assignmentsSuspended: usersUpdated,
      note: 'User vacancy assignments suspended; will restore on unarchive'
    });
  } catch (error) {
    console.error('[POST /publication-ranges/:id/archive]', error);
    res.status(500).json({ message: process.env.NODE_ENV !== 'production' ? 'Server error: ' + error.message : 'Server error' });
  }
});

// FIX: Removed the duplicate unarchive route — only the full version (with assignment restoration) remains
router.post('/publication-ranges/:id/unarchive', authMiddleware, async (req, res) => {
  if (req.user.userType !== 'admin') return res.status(403).json({ message: 'Access denied' });
  try {
    const publicationRange = await PublicationRange.findById(req.params.id);
    if (!publicationRange) return res.status(404).json({ message: 'Publication range not found' });
    if (!publicationRange.isArchived) return res.status(400).json({ message: 'Publication range is not archived' });

    const archivedVacancies = await Vacancy.find({ publicationRangeId: publicationRange._id }, 'itemNumber');
    const vacancyItemNumbers = archivedVacancies.map(v => v.itemNumber);

    publicationRange.isArchived = false;
    publicationRange.archivedAt = null;
    publicationRange.archivedBy = null;
    await publicationRange.save();

    const [vacancyUpdateResult, candidateUpdateResult] = await Promise.all([
      Vacancy.updateMany({ publicationRangeId: publicationRange._id }, { $set: { isArchived: false, archivedAt: null, archivedBy: null } }),
      Candidate.updateMany({ publicationRangeId: publicationRange._id }, { $set: { isArchived: false, archivedAt: null, archivedBy: null } })
    ]);

    let usersRestored = 0;
    if (vacancyItemNumbers.length > 0) {
      const usersWithSuspended = await User.find({ suspendedItemNumbers: { $in: vacancyItemNumbers } });
      for (const user of usersWithSuspended) {
        const toRestore       = (user.suspendedItemNumbers || []).filter(n => vacancyItemNumbers.includes(n));
        const remainingSusp   = (user.suspendedItemNumbers || []).filter(n => !vacancyItemNumbers.includes(n));
        const newAssigned     = [...new Set([...(user.assignedItemNumbers || []), ...toRestore])];
        await User.findByIdAndUpdate(user._id, { assignedItemNumbers: newAssigned, suspendedItemNumbers: remainingSusp });
        usersRestored++;
      }
    }

    res.json({
      message: 'Publication range unarchived successfully', publicationRange,
      vacanciesUnarchived: vacancyUpdateResult.modifiedCount,
      candidatesUnarchived: candidateUpdateResult.modifiedCount,
      assignmentsRestored: usersRestored,
      note: 'User vacancy assignments restored'
    });
  } catch (error) {
    console.error('[POST /publication-ranges/:id/unarchive]', error);
    res.status(500).json({ message: process.env.NODE_ENV !== 'production' ? 'Server error: ' + error.message : 'Server error' });
  }
});

router.get('/publication-ranges/:id/statistics', authMiddleware, async (req, res) => {
  try {
    const publicationRange = await PublicationRange.findById(req.params.id);
    if (!publicationRange) return res.status(404).json({ message: 'Publication range not found' });

    const [vacancyCount, candidateCount, candidatesByStatus] = await Promise.all([
      Vacancy.countDocuments({ publicationRangeId: publicationRange._id }),
      Candidate.countDocuments({ publicationRangeId: publicationRange._id }),
      Candidate.aggregate([
        { $match: { publicationRangeId: publicationRange._id } },
        { $group: { _id: '$status', count: { $sum: 1 } } }
      ])
    ]);

    const statusBreakdown = { general_list: 0, long_list: 0, for_review: 0, disqualified: 0 };
    candidatesByStatus.forEach(item => { statusBreakdown[item._id] = item.count; });

    res.json({
      publicationRange: { id: publicationRange._id, name: publicationRange.name, isArchived: publicationRange.isArchived, isActive: publicationRange.isActive },
      statistics: { totalVacancies: vacancyCount, totalCandidates: candidateCount, candidatesByStatus: statusBreakdown }
    });
  } catch (error) {
    console.error('[GET /publication-ranges/:id/statistics]', error);
    res.status(500).json({ message: process.env.NODE_ENV !== 'production' ? 'Server error: ' + error.message : 'Server error' });
  }
});

// Generic /:id routes LAST
router.get('/publication-ranges/:id', authMiddleware, async (req, res) => {
  try {
    const publicationRange = await PublicationRange.findById(req.params.id).populate('archivedBy', 'name email');
    if (!publicationRange) return res.status(404).json({ message: 'Publication range not found' });
    res.json(publicationRange);
  } catch (error) {
    console.error('[GET /publication-ranges/:id]', error);
    res.status(500).json({ message: process.env.NODE_ENV !== 'production' ? 'Server error: ' + error.message : 'Server error' });
  }
});

router.put('/publication-ranges/:id', authMiddleware, async (req, res) => {
  if (req.user.userType !== 'admin') return res.status(403).json({ message: 'Access denied' });
  try {
    const { name, tags, startDate, endDate, description, isActive } = req.body;
    const publicationRange = await PublicationRange.findById(req.params.id);
    if (!publicationRange) return res.status(404).json({ message: 'Publication range not found' });
    if (publicationRange.isArchived) return res.status(400).json({ message: 'Cannot update archived publication range' });

    if (name && name !== publicationRange.name) {
      const existingRange = await PublicationRange.findOne({ name });
      if (existingRange) return res.status(400).json({ message: 'A publication range with this name already exists' });
    }

    if (name)                publicationRange.name        = name;
    if (tags !== undefined)  publicationRange.tags        = tags;
    if (startDate)           publicationRange.startDate   = startDate;
    if (endDate)             publicationRange.endDate     = endDate;
    if (description !== undefined) publicationRange.description = description;
    if (isActive !== undefined)    publicationRange.isActive    = isActive;

    await publicationRange.save();
    res.json(publicationRange);
  } catch (error) {
    console.error('[PUT /publication-ranges/:id]', error);
    if (error.message.includes('End date must be after start date')) {
      return res.status(400).json({ message: error.message });
    }
    res.status(500).json({ message: process.env.NODE_ENV !== 'production' ? 'Server error: ' + error.message : 'Server error' });
  }
});

router.delete('/publication-ranges/:id', authMiddleware, async (req, res) => {
  if (req.user.userType !== 'admin') return res.status(403).json({ message: 'Access denied' });
  try {
    const publicationRange = await PublicationRange.findById(req.params.id);
    if (!publicationRange) return res.status(404).json({ message: 'Publication range not found' });

    const [vacancyCount, candidateCount] = await Promise.all([
      Vacancy.countDocuments({ publicationRangeId: publicationRange._id }),
      Candidate.countDocuments({ publicationRangeId: publicationRange._id })
    ]);

    if (vacancyCount > 0) {
      return res.status(400).json({ message: `Cannot delete publication range with ${vacancyCount} associated vacancies. Archive instead.` });
    }
    if (candidateCount > 0) {
      return res.status(400).json({ message: `Cannot delete publication range with ${candidateCount} associated candidates. Archive instead.` });
    }

    await PublicationRange.findByIdAndDelete(req.params.id);
    res.json({ message: 'Publication range deleted successfully' });
  } catch (error) {
    console.error('[DELETE /publication-ranges/:id]', error);
    res.status(500).json({ message: process.env.NODE_ENV !== 'production' ? 'Server error: ' + error.message : 'Server error' });
  }
});


// ═══════════════════════════════════════════════════════════════════════════
// INTERVIEW SESSION ROUTES
// Allows raters to save and restore timer + notes for a candidate/item combo.
// PUT  /interview-sessions          — upsert (create or overwrite) the session
// GET  /interview-sessions?candidateId=&itemNumber= — restore a prior session
// ═══════════════════════════════════════════════════════════════════════════

// FIX: Sessions are now persisted in MongoDB via the InterviewSession model.
// Previously used an in-memory Map that was wiped on every server restart (Render
// free-tier spin-down), causing all GET /interview-sessions calls to return 404.

router.put('/interview-sessions', authMiddleware, async (req, res) => {
  if (req.user.userType !== 'rater') return res.status(403).json({ message: 'Access denied' });
  try {
    const { candidateId, itemNumber, elapsedSeconds, notes, finished } = req.body;
    if (!candidateId || !itemNumber) {
      return res.status(400).json({ message: 'candidateId and itemNumber are required' });
    }
    const filter = { raterId: req.user._id, candidateId, itemNumber };
    const update = {
      $set: {
        elapsedMs: typeof elapsedSeconds === 'number' ? elapsedSeconds * 1000 : 0,
        notes: typeof notes === 'string' ? notes : '',
        timerCompleted: finished === true,
        updatedAt: new Date(),
      }
    };
    // The timer saves every few seconds per rater; only a real change (interview started, resumed after a
    // gap, or finished) is worth rebuilding the Live Stats snapshot. Plain elapsed-time ticks are not.
    const before = await InterviewSession.findOneAndUpdate(filter, update, {
      upsert: true,
      new: false,
      setDefaultsOnInsert: true,
    });
    const session = before ? { ...before.toObject(), ...update.$set } : await InterviewSession.findOne(filter);
    const wasLive = before && !before.timerCompleted && Date.now() - new Date(before.updatedAt).getTime() < LIVE_SESSION_ACTIVE_MS;
    if (!before || !wasLive || before.timerCompleted !== update.$set.timerCompleted) liveChanged({ ratings: false });
    res.json({ message: 'Session saved', session });
  } catch (error) {
    console.error('[PUT /interview-sessions]', error);
    res.status(500).json({ message: process.env.NODE_ENV !== 'production' ? 'Server error: ' + error.message : 'Server error' });
  }
});

router.get('/interview-sessions', authMiddleware, async (req, res) => {
  if (req.user.userType !== 'rater') return res.status(403).json({ message: 'Access denied' });
  try {
    const { candidateId, itemNumber } = req.query;
    if (!candidateId || !itemNumber) {
      return res.status(400).json({ message: 'candidateId and itemNumber query parameters are required' });
    }
    const session = await InterviewSession.findOne({
      raterId: req.user._id,
      candidateId,
      itemNumber,
    }).lean();
    if (!session) return res.status(404).json({ message: 'No session found' });
    // Normalise: client expects elapsedSeconds (not elapsedMs) and a `finished` flag
    res.json({
      raterId:        session.raterId,
      candidateId:    session.candidateId,
      itemNumber:     session.itemNumber,
      elapsedSeconds: Math.floor((session.elapsedMs ?? 0) / 1000),
      notes:          session.notes ?? '',
      finished:       session.timerCompleted ?? false,
      savedAt:        session.updatedAt,
    });
  } catch (error) {
    console.error('[GET /interview-sessions]', error);
    res.status(500).json({ message: process.env.NODE_ENV !== 'production' ? 'Server error: ' + error.message : 'Server error' });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// LIVE STATS  (GET /live-stats)
// A read-only, system-wide snapshot for the "Live Stats" page in the navbar:
// who is being rated right now, who has submitted, and how far each item is.
//
// Visible to EVERY authenticated user type. It deliberately exposes only
// names, rater types, timestamps and status — NEVER scores, competency
// ratings or notes — so it cannot influence anyone's independent marks.
//
// "Being rated now" = an unfinished interview-timer session whose autosave
// (every ~30 s while the timer runs) landed in the last 2 minutes and for which
// that rater has not yet submitted ratings.
//
// The result is identical for every viewer, so it is cached for 10 s: a room of
// people polling every 15 s costs the database one computation, not one each.
// ═══════════════════════════════════════════════════════════════════════════
const LIVE_STATS_TTL_MS = 10 * 1000;
const LIVE_SESSION_ACTIVE_MS = 2 * 60 * 1000;
const LIVE_MIN_SITTING_MS = 30 * 1000;   // timer readings under 30 s are ignored (timer not really used)
const LIVE_ALL_RATER_TYPES = ['Chairperson', 'Vice-Chairperson', 'Regular Member', 'DENREU', 'Gender and Development', 'End-User'];
let liveStatsCache = { at: 0, data: null, inflight: null, reuseRatings: false };
// Rooms/queue edits don't change any rating, so the snapshot they trigger reuses the last
// rating aggregation (the heaviest query) instead of scanning every rating again.
let ratedGroupsCache = { at: 0, data: null };
let liveStatsGen = 0;   // bumped by every rooms/queue change
const getRatedGroups = (itemNumbers) => {
  const reuse = liveStatsCache.reuseRatings && ratedGroupsCache.data && Date.now() - ratedGroupsCache.at < 60 * 1000;
  liveStatsCache.reuseRatings = false;
  if (reuse) return Promise.resolve(ratedGroupsCache.data);
  return Rating.aggregate([
    { $match: { itemNumber: { $in: itemNumbers }, score: { $gt: 0 } } },
    { $group: { _id: { c: '$candidateId', i: '$itemNumber', r: '$raterId' }, at: { $max: '$updatedAt' } } },
  ]).then(rows => { ratedGroupsCache = { at: Date.now(), data: rows }; return rows; });
};

const computeLiveStats = async () => {
  const now = Date.now();
  const vacancies = await Vacancy.find({ isArchived: false })
    .select('itemNumber position assignment salaryGrade').lean();
  const vacancyByItem = {};
  vacancies.forEach(v => { vacancyByItem[v.itemNumber] = v; });
  const itemNumbers = Object.keys(vacancyByItem);

  const empty = {
    generatedAt: new Date(now).toISOString(),
    summary: { candidates: 0, complete: 0, inProgress: 0, beingRated: 0, notStarted: 0, ratersOnline: 0, ratersTotal: 0 },
    items: [], raters: [], recent: [], queue: [], rooms: [], completed: [], avgTimes: null,
  };
  if (itemNumbers.length === 0) return empty;

  const [candidates, raters, ratedGroups, sessions, queueEntries, roomDocs, applicantRows, timedSessions] = await Promise.all([
    Candidate.find({ itemNumber: { $in: itemNumbers }, isArchived: false, status: 'long_list' })
      .select('_id fullName itemNumber').lean(),
    User.find({ userType: 'rater' })
      .select('_id name raterType lastSeenAt assignedVacancies assignedAssignment assignedItemNumbers suspendedItemNumbers').lean(),
    // One row per (candidate, item, rater) — never loads individual scores into JS.
    getRatedGroups(itemNumbers),
    InterviewSession.find({ timerCompleted: false, updatedAt: { $gte: new Date(now - LIVE_SESSION_ACTIVE_MS) } })
      .select('raterId candidateId itemNumber elapsedMs updatedAt').lean(),
    QueueEntry.find().sort({ order: 1 }).select('_id candidateId roomId order').lean(),
    Room.find().sort({ order: 1 }).select('_id name').lean(),
    // Everyone still in the running on any active item — used to show "also applied for".
    Candidate.find({ itemNumber: { $in: itemNumbers }, isArchived: false, status: { $ne: 'disqualified' } })
      .select('_id fullName itemNumber').lean(),
    // Timer readings of every sitting on an active item; matched below with the moment that rater submitted.
    InterviewSession.find({ itemNumber: { $in: itemNumbers }, elapsedMs: { $gte: LIVE_MIN_SITTING_MS } })
      .select('raterId candidateId itemNumber elapsedMs').lean(),
  ]);

  // Same person = same full name (case/spacing-insensitive), the same rule the Secretariat screen uses.
  const nameKey = (n) => String(n || '').replace(/\s+/g, ' ').trim().toLowerCase();
  const itemsByName = new Map();   // nameKey -> Set(itemNumber)
  applicantRows.forEach(a => {
    const k = nameKey(a.fullName);
    if (!itemsByName.has(k)) itemsByName.set(k, new Set());
    itemsByName.get(k).add(a.itemNumber);
  });
  const otherItemsFor = (c) => [...(itemsByName.get(nameKey(c.fullName)) || [])]
    .filter(n => n !== c.itemNumber)
    .sort()
    .map(n => ({ itemNumber: n, position: vacancyByItem[n]?.position || '' }));

  const raterById = {};
  raters.forEach(r => { raterById[String(r._id)] = r; });
  const candById = {};
  candidates.forEach(c => { candById[String(c._id)] = c; });

  // candidateId|item -> Map(raterId -> last rated at)
  const ratedMap = new Map();
  ratedGroups.forEach(g => {
    const key = `${g._id.c}|${g._id.i}`;
    if (!ratedMap.has(key)) ratedMap.set(key, new Map());
    ratedMap.get(key).set(String(g._id.r), g.at);
  });

  // Average interview time per rater sitting (the timer reading of a sitting that has been SUBMITTED),
  // windowed by when the rater submitted: last hour, last 8 hours, all time.
  const avgAcc = { lastHour: { sum: 0, count: 0 }, last8Hours: { sum: 0, count: 0 }, allTime: { sum: 0, count: 0 } };
  timedSessions.forEach(se => {
    const at = ratedMap.get(`${se.candidateId}|${se.itemNumber}`)?.get(String(se.raterId));
    if (!at) return;   // not submitted yet
    const secs = se.elapsedMs / 1000;
    const age = now - new Date(at).getTime();
    const add = (k) => { avgAcc[k].sum += secs; avgAcc[k].count += 1; };
    add('allTime');
    if (age <= 8 * 3600 * 1000) add('last8Hours');
    if (age <= 3600 * 1000) add('lastHour');
  });
  const avgTimes = {};
  Object.keys(avgAcc).forEach(k => { avgTimes[k] = { avgSeconds: avgAcc[k].count ? Math.round(avgAcc[k].sum / avgAcc[k].count) : null, count: avgAcc[k].count }; });

  // Active interviews: unfinished, fresh, candidate still long-listed, rater hasn't submitted yet.
  const activeByCand = new Map();   // candidateId|item -> [{rater, elapsedSeconds}]
  const currentByRater = new Map(); // raterId -> most recent active interview
  sessions
    .sort((a, b) => new Date(b.updatedAt) - new Date(a.updatedAt))
    .forEach(se => {
      const rater = raterById[String(se.raterId)];
      const cand = candById[String(se.candidateId)];
      if (!rater || !cand || cand.itemNumber !== se.itemNumber) return;
      const key = `${se.candidateId}|${se.itemNumber}`;
      if (ratedMap.get(key)?.has(String(se.raterId))) return;
      const entry = { rater, elapsedSeconds: Math.floor((se.elapsedMs || 0) / 1000), cand, itemNumber: se.itemNumber };
      if (!activeByCand.has(key)) activeByCand.set(key, []);
      activeByCand.get(key).push(entry);
      if (!currentByRater.has(String(se.raterId))) currentByRater.set(String(se.raterId), entry);
    });

  const inScope = (rater, v) => {
    if ((rater.suspendedItemNumbers || []).includes(v.itemNumber)) return false;
    switch (rater.assignedVacancies) {
      case 'all': return true;
      case 'assignment': return !!rater.assignedAssignment && v.assignment === rater.assignedAssignment;
      case 'specific': return (rater.assignedItemNumbers || []).includes(v.itemNumber);
      default: return false;
    }
  };
  const requiredFor = (v) => (v.salaryGrade <= 14 ? ['Regular Member', 'End-User'] : LIVE_ALL_RATER_TYPES);

  const raterStats = {};
  raters.forEach(r => { raterStats[String(r._id)] = { submitted: 0, assigned: 0, lastAt: null }; });

  const summary = { candidates: 0, complete: 0, inProgress: 0, beingRated: 0, notStarted: 0, ratersOnline: 0, ratersTotal: raters.length };
  const itemMap = {};
  const stateByCand = new Map();   // candidateId -> { status, rated, required }

  candidates.forEach(c => {
    const v = vacancyByItem[c.itemNumber];
    if (!v) return;
    const requiredTypes = requiredFor(v);
    const key = `${c._id}|${c.itemNumber}`;
    const ratedForCand = ratedMap.get(key) || new Map();

    const ratedBy = [];
    const ratedTypes = new Set();
    ratedForCand.forEach((at, raterId) => {
      const r = raterById[raterId];
      if (!r) return;
      if (raterStats[raterId]) {
        raterStats[raterId].submitted += 1;
        if (!raterStats[raterId].lastAt || at > raterStats[raterId].lastAt) raterStats[raterId].lastAt = at;
      }
      if (requiredTypes.includes(r.raterType)) {
        ratedTypes.add(r.raterType);
        ratedBy.push({ name: r.name, raterType: r.raterType, at });
      }
    });

    const interviewing = (activeByCand.get(key) || [])
      .filter(e => requiredTypes.includes(e.rater.raterType) && !ratedTypes.has(e.rater.raterType))
      .map(e => ({ name: e.rater.name, raterType: e.rater.raterType, elapsedSeconds: e.elapsedSeconds }));

    const complete = requiredTypes.every(t => ratedTypes.has(t));
    const status = complete ? 'complete'
      : interviewing.length > 0 ? 'being_rated'
      : ratedBy.length > 0 ? 'in_progress'
      : 'not_started';

    // When the last required rater submitted = when this candidate's ratings were completed.
    const completedAt = complete ? ratedBy.reduce((m, r) => (!m || r.at > m ? r.at : m), null) : null;
    stateByCand.set(String(c._id), { status, rated: ratedBy.length, required: requiredTypes.length, completedAt });

    raters.forEach(r => {
      if (inScope(r, v) && requiredTypes.includes(r.raterType)) raterStats[String(r._id)].assigned += 1;
    });

    summary.candidates += 1;
    if (status === 'complete') summary.complete += 1;
    else if (status === 'being_rated') summary.beingRated += 1;
    else if (status === 'in_progress') summary.inProgress += 1;
    else summary.notStarted += 1;

    if (!itemMap[c.itemNumber]) {
      itemMap[c.itemNumber] = {
        itemNumber: v.itemNumber, position: v.position, assignment: v.assignment, salaryGrade: v.salaryGrade,
        panelType: v.salaryGrade <= 14 ? 'two_rater' : 'panel',
        requiredTypes,
        counts: { total: 0, complete: 0, beingRated: 0, inProgress: 0, notStarted: 0 },
        candidates: [],
      };
    }
    const item = itemMap[c.itemNumber];
    item.counts.total += 1;
    item.counts[status === 'complete' ? 'complete' : status === 'being_rated' ? 'beingRated' : status === 'in_progress' ? 'inProgress' : 'notStarted'] += 1;
    item.candidates.push({
      id: String(c._id), name: c.fullName, status, ratedBy, interviewing,
      otherItems: otherItemsFor(c),
      awaitingTypes: requiredTypes.filter(t => !ratedTypes.has(t)),
    });
  });

  const items = Object.values(itemMap).sort((a, b) =>
    a.assignment.localeCompare(b.assignment) || a.position.localeCompare(b.position) || a.itemNumber.localeCompare(b.itemNumber));
  items.forEach(i => i.candidates.sort((a, b) => a.name.localeCompare(b.name)));

  const onlineSince = now - 3 * 60 * 1000;
  const raterRows = raters.map(r => {
    const st = raterStats[String(r._id)];
    const cur = currentByRater.get(String(r._id));
    const online = !!r.lastSeenAt && new Date(r.lastSeenAt).getTime() >= onlineSince;
    if (online) summary.ratersOnline += 1;
    return {
      id: String(r._id), name: r.name, raterType: r.raterType || '', online,
      submitted: st.submitted, assigned: st.assigned, lastSubmittedAt: st.lastAt,
      current: cur ? { candidateName: cur.cand.fullName, itemNumber: cur.itemNumber,
        position: vacancyByItem[cur.itemNumber]?.position || '', elapsedSeconds: cur.elapsedSeconds } : null,
    };
  }).sort((a, b) => (b.online - a.online) || a.name.localeCompare(b.name));

  // Latest submissions feed (one line per rater × candidate)
  const recent = ratedGroups
    .filter(g => raterById[String(g._id.r)] && candById[String(g._id.c)])
    .sort((a, b) => new Date(b.at) - new Date(a.at))
    .slice(0, 12)
    .map(g => ({
      candidateName: candById[String(g._id.c)].fullName,
      itemNumber: g._id.i,
      position: vacancyByItem[g._id.i]?.position || '',
      raterName: raterById[String(g._id.r)].name,
      raterType: raterById[String(g._id.r)].raterType || '',
      at: g.at,
    }));

  // Interview queue: ordered, skipping anyone who is complete or no longer long-listed.
  // `id` is the queue-entry id (used by the manage actions); `status` lets the screen
  // move a candidate from "Up next" to "Now interviewing" on its own.
  const rooms = roomDocs.map(r => ({ id: String(r._id), name: r.name }));
  const roomIds = new Set(rooms.map(r => r.id));
  const queue = [];
  queueEntries.forEach(e => {
    const c = candById[String(e.candidateId)];
    const st = stateByCand.get(String(e.candidateId));
    if (!c || !st || st.status === 'complete') return;
    const v = vacancyByItem[c.itemNumber];
    queue.push({
      id: String(e._id), candidateId: String(c._id), name: c.fullName,
      roomId: e.roomId && roomIds.has(String(e.roomId)) ? String(e.roomId) : null,
      itemNumber: c.itemNumber, position: v?.position || '', assignment: v?.assignment || '',
      otherItems: otherItemsFor(c),
      status: st.status, rated: st.rated, required: st.required,
    });
  });

  // Candidates whose ratings are finished, newest first, each with the room they were queued in
  // (null if none). The screen shows the latest one per room as "Ratings completed" until the next
  // candidate in that room is opened. Queue entries are kept after completion, so the room is known.
  const roomOfCand = {};
  queueEntries.forEach(e => {
    roomOfCand[String(e.candidateId)] = e.roomId && roomIds.has(String(e.roomId)) ? String(e.roomId) : null;
  });
  const completed = [];
  candidates.forEach(c => {
    const st = stateByCand.get(String(c._id));
    if (!st || st.status !== 'complete' || !st.completedAt) return;
    const v = vacancyByItem[c.itemNumber];
    completed.push({
      candidateId: String(c._id), name: c.fullName, itemNumber: c.itemNumber,
      position: v?.position || '', assignment: v?.assignment || '',
      roomId: roomOfCand[String(c._id)] ?? null, at: st.completedAt,
    });
  });
  completed.sort((a, b) => new Date(b.at) - new Date(a.at));
  completed.length = Math.min(completed.length, 40);

  // Header counters on the Live Stats screen: "In progress" = interviews happening right now,
  // "Not started" = candidates waiting in a queue (not the whole long-list).
  summary.inProgress = summary.beingRated;
  summary.notStarted = queue.filter(q => q.status !== 'being_rated').length;

  return { generatedAt: new Date(now).toISOString(), summary, items, raters: raterRows, recent, queue, rooms, completed, avgTimes };
};

const getLiveSnapshot = async () => {
  const now = Date.now();
  if (liveStatsCache.data && now - liveStatsCache.at < LIVE_STATS_TTL_MS) return liveStatsCache.data;
  // Collapse simultaneous cache misses into a single computation.
  if (!liveStatsCache.inflight) {
    // A snapshot that STARTED before a rooms/queue change must not be cached or shared after it:
    // it would show the old queue (e.g. "Queue is empty" right after adding someone).
    const gen = liveStatsGen;
    const p = computeLiveStats()
      .then(data => { if (gen === liveStatsGen) { liveStatsCache.data = data; liveStatsCache.at = Date.now(); } return data; })
      .finally(() => { if (liveStatsCache.inflight === p) liveStatsCache.inflight = null; });
    liveStatsCache.inflight = p;
  }
  return liveStatsCache.inflight;
};

// ── Real-time push ───────────────────────────────────────────────────────────
// Anything that changes what the Live Stats screen shows (ratings, interview timers, rooms, queue) calls
// liveChanged(). The snapshot is rebuilt once and pushed over the WebSocket to every open Live Stats
// screen, instead of each screen waiting for its next poll. Pushes are throttled to one per
// LIVE_PUSH_MIN_MS so a busy session can't flood the server.
const LIVE_PUSH_MIN_MS = 5000;
let livePushTimer = null;
let livePushLast = 0;
let liveComputing = false;
let lastLivePushSig = '';
let liveDirty = false;
// One rebuild at a time: if something changes while a snapshot is being built, build once more afterwards
// (never several heavy rebuilds in parallel, which is what exhausts memory on a small host).
const pushLiveSnapshot = async () => {
  const io = getIO();
  if (!io || !io.sockets.adapter.rooms.get(LIVE_ROOM)?.size) return;   // nobody is watching
  if (liveComputing) { liveDirty = true; return; }
  liveComputing = true;
  try {
    const snap = await getLiveSnapshot();
    // Bandwidth guard: skip the push when nothing a screen would show has changed since the last one sent.
    // generatedAt and elapsedSeconds are ignored: they move every rebuild, and the screens tick timers locally
    // from the last elapsedSeconds, then resync on the 30 s safety poll. Real changes (rating, queue, room,
    // interview start/finish, online status) alter other fields and still go out.
    const sig = crypto.createHash('sha1')
      .update(JSON.stringify(snap, (k, v) => (k === 'generatedAt' || k === 'elapsedSeconds' ? undefined : v)))
      .digest('hex');
    if (sig === lastLivePushSig) return;
    lastLivePushSig = sig;
    io.to(LIVE_ROOM).emit('livestats:update', snap);
  } catch (err) {
    console.error('[live-stats push]', err?.message);
  } finally {
    liveComputing = false;
    if (liveDirty) { liveDirty = false; schedulePush(); }
  }
};
const schedulePush = () => {
  if (livePushTimer) return;
  const wait = Math.max(150, LIVE_PUSH_MIN_MS - (Date.now() - livePushLast));
  livePushTimer = setTimeout(() => { livePushTimer = null; livePushLast = Date.now(); pushLiveSnapshot(); }, wait);
};
// ratings = true when scores changed (re-read them); false for timer/queue-only changes (reuse the last rating scan).
const liveChanged = ({ ratings = true } = {}) => {
  liveStatsGen += 1;
  liveStatsCache.at = 0; liveStatsCache.data = null; liveStatsCache.inflight = null;
  if (ratings) ratedGroupsCache.at = 0; else liveStatsCache.reuseRatings = true;
  schedulePush();
  if (ratings) scheduleRatingsPing();
};

// Tiny nudge (no payload) telling every open rater screen that scores changed, so the "You still need to
// rate" banner refreshes within a second or two instead of waiting for its next poll. Debounced so a burst
// of submissions sends one ping. Raters then re-query their own pending list; nothing about WHO rated or
// any score travels over the socket.
let ratingsPingTimer = null;
const scheduleRatingsPing = () => {
  if (ratingsPingTimer) return;
  ratingsPingTimer = setTimeout(() => {
    ratingsPingTimer = null;
    getIO()?.to(RATINGS_ROOM).emit('ratings:changed');
  }, 700);
};

router.get('/live-stats', authMiddleware, async (req, res) => {
  try {
    res.json(await getLiveSnapshot());
  } catch (error) {
    console.error('[GET /live-stats]', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// ── Rooms + per-room interview queues (admin / secretariat) ──────────────────
// Reads come through GET /live-stats (`rooms` and `queue`). Every write drops the
// live-stats cache so the next poll — and the refresh the client does right after
// a change — sees the new state immediately instead of up to 10 s later.
const requireQueueManager = (req, res, next) => {
  if (req.user.userType !== 'admin' && req.user.userType !== 'secretariat') {
    return res.status(403).json({ message: 'Access denied' });
  }
  next();
};
// Only the rooms/queue routes call this, and they never change ratings — see getRatedGroups.
const dropLiveStatsCache = () => liveChanged({ ratings: false });
const cleanRoomName = (v) => String(v || '').trim().replace(/\s+/g, ' ').slice(0, 60);
const dupMessage = (e) => (e?.code === 11000 ? 'A room with that name already exists' : null);

router.post('/rooms', authMiddleware, requireQueueManager, async (req, res) => {
  try {
    const name = cleanRoomName(req.body.name);
    if (!name) return res.status(400).json({ message: 'Room name is required' });
    const last = await Room.findOne().sort({ order: -1 }).select('order').lean();
    const room = await Room.create({ name, order: (last?.order ?? -1) + 1 });
    dropLiveStatsCache();
    res.json({ id: String(room._id), name: room.name });
  } catch (error) {
    const dup = dupMessage(error);
    if (dup) return res.status(409).json({ message: dup });
    console.error('[POST /rooms]', error);
    res.status(500).json({ message: 'Server error' });
  }
});

router.put('/rooms/:id', authMiddleware, requireQueueManager, async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ message: 'Invalid id' });
    const name = cleanRoomName(req.body.name);
    if (!name) return res.status(400).json({ message: 'Room name is required' });
    const room = await Room.findByIdAndUpdate(req.params.id, { name }, { new: true });
    if (!room) return res.status(404).json({ message: 'Room not found' });
    dropLiveStatsCache();
    res.json({ id: String(room._id), name: room.name });
  } catch (error) {
    const dup = dupMessage(error);
    if (dup) return res.status(409).json({ message: dup });
    console.error('[PUT /rooms/:id]', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// Deleting a room never loses anyone: its queued candidates become "no room assigned"
// and can be moved to another room from the manager.
router.delete('/rooms/:id', authMiddleware, requireQueueManager, async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ message: 'Invalid id' });
    await Promise.all([
      Room.deleteOne({ _id: req.params.id }),
      QueueEntry.updateMany({ roomId: req.params.id }, { $set: { roomId: null } }),
    ]);
    dropLiveStatsCache();
    res.json({ ok: true });
  } catch (error) {
    console.error('[DELETE /rooms/:id]', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// Body: { roomId, candidateIds: [...] } — appended to the end of that room's queue.
//
// With { autoRoom: true } (and no roomId) each candidate goes to the room named after the PLACE OF
// ASSIGNMENT of the item they applied for — the office the End-User rater represents. A room is
// created on the spot when none with that name exists yet (names match ignoring case and spacing).
router.post('/queue', authMiddleware, requireQueueManager, async (req, res) => {
  try {
    const { roomId } = req.body;
    const autoRoom = req.body.autoRoom === true;
    const ids = Array.isArray(req.body.candidateIds) ? [...new Set(req.body.candidateIds.map(String))].slice(0, 1000) : [];
    if (!autoRoom && !mongoose.isValidObjectId(roomId)) return res.status(400).json({ message: 'Choose a room first' });
    if (ids.length === 0 || !ids.every(id => mongoose.isValidObjectId(id))) {
      return res.status(400).json({ message: 'candidateIds must be a non-empty list of candidate ids' });
    }

    if (autoRoom) {
      const [valid, existing] = await Promise.all([
        Candidate.find({ _id: { $in: ids }, isArchived: false, status: 'long_list' }).select('_id itemNumber').lean(),
        QueueEntry.find({ candidateId: { $in: ids } }).select('candidateId').lean(),
      ]);
      const already = new Set(existing.map(e => String(e.candidateId)));
      const fresh = valid.filter(c => !already.has(String(c._id)));
      const vacs = await Vacancy.find({ itemNumber: { $in: [...new Set(fresh.map(c => c.itemNumber))] }, isArchived: false })
        .select('itemNumber assignment').lean();
      const assignmentOf = Object.fromEntries(vacs.map(v => [v.itemNumber, v.assignment]));

      const key = (n) => cleanRoomName(n).toLowerCase();
      let rooms = await Room.find().select('_id name order').lean();
      const roomFor = new Map(rooms.map(r => [key(r.name), r]));
      let nextRoomOrder = rooms.reduce((m, r) => Math.max(m, r.order), -1) + 1;

      const groups = new Map();   // room key -> { name, candidateIds }
      fresh.forEach(c => {
        const name = cleanRoomName(assignmentOf[c.itemNumber]) || 'No place of assignment';
        const k = key(name);
        if (!groups.has(k)) groups.set(k, { name, candidateIds: [] });
        groups.get(k).candidateIds.push(String(c._id));
      });

      const roomsCreated = [];
      const entries = [];
      let added = 0;
      for (const [k, g] of groups) {
        let room = roomFor.get(k);
        if (!room) {
          try {
            const doc = await Room.create({ name: g.name, order: nextRoomOrder++ });
            room = { _id: doc._id, name: doc.name };
            roomsCreated.push({ id: String(doc._id), name: doc.name });
          } catch (e) {
            if (e?.code !== 11000) throw e;
            // someone created it a moment ago — use theirs
            rooms = await Room.find().select('_id name order').lean();
            room = rooms.find(r => key(r.name) === k);
            if (!room) throw e;
          }
          roomFor.set(k, room);
        }
        const last = await QueueEntry.findOne({ roomId: room._id }).sort({ order: -1 }).select('order').lean();
        let order = (last?.order ?? -1) + 1;
        const docs = await QueueEntry.insertMany(g.candidateIds.map(id => ({ roomId: room._id, candidateId: id, order: order++, addedBy: req.user._id })));
        docs.forEach(d => entries.push({ id: String(d._id), candidateId: String(d.candidateId), roomId: String(room._id) }));
        added += g.candidateIds.length;
      }
      dropLiveStatsCache();
      return res.json({ added, roomsCreated, entries });
    }
    const [room, valid, existing, last] = await Promise.all([
      Room.findById(roomId).select('_id').lean(),
      Candidate.find({ _id: { $in: ids }, isArchived: false, status: 'long_list' }).select('_id').lean(),
      QueueEntry.find({ candidateId: { $in: ids } }).select('candidateId').lean(),
      QueueEntry.findOne({ roomId }).sort({ order: -1 }).select('order').lean(),
    ]);
    if (!room) return res.status(404).json({ message: 'Room not found' });
    const already = new Set(existing.map(e => String(e.candidateId)));
    const validSet = new Set(valid.map(v => String(v._id)));
    const toAdd = ids.filter(id => validSet.has(id) && !already.has(id));
    let order = (last?.order ?? -1) + 1;
    let entries = [];
    if (toAdd.length) {
      const docs = await QueueEntry.insertMany(toAdd.map(id => ({ roomId, candidateId: id, order: order++, addedBy: req.user._id })));
      entries = docs.map(d => ({ id: String(d._id), candidateId: String(d.candidateId), roomId: String(roomId) }));
    }
    dropLiveStatsCache();
    res.json({ added: toAdd.length, entries });
  } catch (error) {
    console.error('[POST /queue]', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// Body: { ids: [queueEntryId, ...] } — the desired order of ONE room's queue.
router.put('/queue/order', authMiddleware, requireQueueManager, async (req, res) => {
  try {
    const ids = Array.isArray(req.body.ids) ? req.body.ids.map(String) : [];
    if (ids.length === 0 || !ids.every(id => mongoose.isValidObjectId(id))) {
      return res.status(400).json({ message: 'ids must be a non-empty list of queue entry ids' });
    }
    await QueueEntry.bulkWrite(ids.map((id, i) => ({ updateOne: { filter: { _id: id }, update: { $set: { order: i } } } })));
    dropLiveStatsCache();
    res.json({ ok: true });
  } catch (error) {
    console.error('[PUT /queue/order]', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// Move one queued candidate to the end of another room's queue.
router.put('/queue/:id/room', authMiddleware, requireQueueManager, async (req, res) => {
  try {
    const { roomId } = req.body;
    if (!mongoose.isValidObjectId(req.params.id) || !mongoose.isValidObjectId(roomId)) {
      return res.status(400).json({ message: 'Invalid id' });
    }
    const [room, last] = await Promise.all([
      Room.findById(roomId).select('_id').lean(),
      QueueEntry.findOne({ roomId }).sort({ order: -1 }).select('order').lean(),
    ]);
    if (!room) return res.status(404).json({ message: 'Room not found' });
    await QueueEntry.updateOne({ _id: req.params.id }, { $set: { roomId, order: (last?.order ?? -1) + 1 } });
    dropLiveStatsCache();
    res.json({ ok: true });
  } catch (error) {
    console.error('[PUT /queue/:id/room]', error);
    res.status(500).json({ message: 'Server error' });
  }
});

router.delete('/queue/:id', authMiddleware, requireQueueManager, async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ message: 'Invalid id' });
    await QueueEntry.deleteOne({ _id: req.params.id });
    dropLiveStatsCache();
    res.json({ ok: true });
  } catch (error) {
    console.error('[DELETE /queue/:id]', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// Clears one room's queue (?roomId=...) or, with no roomId, every queue.
router.delete('/queue', authMiddleware, requireQueueManager, async (req, res) => {
  try {
    const filter = req.query.roomId
      ? (mongoose.isValidObjectId(req.query.roomId) ? { roomId: req.query.roomId } : null)
      : {};
    if (!filter) return res.status(400).json({ message: 'Invalid roomId' });
    const result = await QueueEntry.deleteMany(filter);
    dropLiveStatsCache();
    res.json({ removed: result.deletedCount });
  } catch (error) {
    console.error('[DELETE /queue]', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// PDF CACHE ROUTES
// Allows server-side persistence of parsed PDF competency data.
// GET  /pdf-cache/competencies          — retrieve cached parsed data
// POST /pdf-cache/competencies          — store parsed data in DB
// DELETE /pdf-cache/competencies        — clear cache (admin only)
// ═══════════════════════════════════════════════════════════════════════════

router.get('/pdf-cache/competencies', async (req, res) => {
  try {
    // FIX: If a fingerprint query param is supplied, match it exactly so we never
    // serve a stale cache for a different PDF version. Without it, fall back to the
    // most recently created entry (hydration load on first visit).
    const { fingerprint } = req.query;
    const query = fingerprint ? { fingerprint } : {};
    const cached = await PDFCache.findOne(query).sort({ createdAt: -1 });
    if (!cached) {
      return res.status(404).json({ message: 'No cached PDF data found' });
    }
    res.json({
      data: cached.data,
      fingerprint: cached.fingerprint,
      schemaVersion: cached.schemaVersion,
      cachedAt: cached.cachedAt,
      source: cached.source
    });
  } catch (error) {
    console.error('[GET /pdf-cache/competencies]', error);
    res.status(500).json({ message: process.env.NODE_ENV !== 'production' ? 'Server error: ' + error.message : 'Server error' });
  }
});

router.post('/pdf-cache/competencies', authMiddleware, async (req, res) => {
  // Allow any authenticated user to save cache (not just admin)
  // This ensures the PDF is cached on first parse by any user
  if (!req.user) return res.status(401).json({ message: 'Authentication required' });
  try {
    const { data, fingerprint, cachedAt } = req.body;
    if (!data || !fingerprint) {
      return res.status(400).json({ message: 'data and fingerprint are required' });
    }
    if (!Array.isArray(data)) {
      return res.status(400).json({ message: 'data must be an array' });
    }

    // Upsert: replace any existing entry for this fingerprint in-place,
    // or create a new one. Then delete any stale entries with a different
    // fingerprint so the collection never balloons.
    const cached = await PDFCache.findOneAndUpdate(
      { fingerprint },
      {
        $set: {
          data,
          fingerprint,
          schemaVersion: 1,
          cachedAt: cachedAt || Date.now(),
          source: 'client',
          // Reset TTL on every refresh
          expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
        },
      },
      { upsert: true, new: true }
    );

    // Purge all stale cache entries that belong to a different fingerprint
    const purgeResult = await PDFCache.deleteMany({ fingerprint: { $ne: fingerprint } });
    if (purgeResult.deletedCount > 0) {
      console.info(`[POST /pdf-cache/competencies] Purged ${purgeResult.deletedCount} stale cache entry/entries`);
    }

    console.info(`[POST /pdf-cache/competencies] Cached PDF with fingerprint: ${fingerprint}`);
    res.json({ message: 'PDF cache saved (upserted)', cached });
  } catch (error) {
    console.error('[POST /pdf-cache/competencies]', error);
    res.status(500).json({ message: process.env.NODE_ENV !== 'production' ? 'Server error: ' + error.message : 'Server error' });
  }
});

router.delete('/pdf-cache/competencies', authMiddleware, async (req, res) => {
  if (req.user.userType !== 'admin') return res.status(403).json({ message: 'Access denied' });
  try {
    const result = await PDFCache.deleteMany({});
    res.json({ message: 'PDF cache cleared', deletedCount: result.deletedCount });
  } catch (error) {
    console.error('[DELETE /pdf-cache/competencies]', error);
    res.status(500).json({ message: process.env.NODE_ENV !== 'production' ? 'Server error: ' + error.message : 'Server error' });
  }
});

// ── Advance List Tool (Secretariat): fill blank present positions ──
registerAdvanceListRoutes(router, {
  authMiddleware,
  limiter: aiEvaluateLimiter,
  Candidate, SystemSettings, AiEvaluationLog,
  redactCandidateText,
  AI_EVALUATION_SETTINGS_KEY
});

// ── CES Tool (Secretariat): fill the CES sheet of the position workbook from PDS/WES/Certificates/IPCR ──
registerCesRoutes(router, {
  authMiddleware,
  limiter: aiEvaluateLimiter,
  Candidate, Vacancy, SystemSettings, AiEvaluationLog,
  fetchDriveFile, redactCandidateText,
  AI_EVALUATION_SETTINGS_KEY
});

export default router;