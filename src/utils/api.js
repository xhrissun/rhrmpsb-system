// src/utils/api.js
import axios from 'axios';


// API Configuration
const API_BASE_URL = import.meta.env.PROD 
  ? 'https://rhrmpsb-system.onrender.com/api' 
  : 'http://localhost:5001/api';

// Origin of the backend without the /api suffix — used by the connectivity
// probe in authErrors.js (the server's /ping route lives at the root).
export const API_ORIGIN = API_BASE_URL.replace(/\/api$/, '');

// Per-request timeout for the pre-login auth calls only. Without a timeout a
// stuck request leaves the spinner running forever. 60s is long enough to
// ride out a Render cold start (~30-50s) but short enough to give the user
// a real, actionable message instead of an endless spinner.
export const AUTH_REQUEST_TIMEOUT_MS = 60000;
const AUTH_REQ = { timeout: AUTH_REQUEST_TIMEOUT_MS };

// Create axios instance
const api = axios.create({
  baseURL: API_BASE_URL,
  headers: {
    'Content-Type': 'application/json',
  },
});

// Optional: base URL of the Cloudflare Worker that proxies AI-evaluate
// document bytes (see cloudflare-worker/README.md). Cloudflare doesn't
// bill for outbound bandwidth the way Render does, so routing the actual
// document transfer through it instead of Render avoids racking up
// Render's bandwidth quota/overage across thousands of candidates. If this
// env var isn't set, aiEvaluateFetchDocument below falls back to fetching
// through Render directly (fine for local dev; brings back the bandwidth
// cost in production, so make sure it's configured there).
const DOC_PROXY_BASE = import.meta.env.VITE_DOC_PROXY_BASE || '';
const docProxyApi = DOC_PROXY_BASE
  ? axios.create({ baseURL: DOC_PROXY_BASE })
  : null;

// Same bearer-token attachment as the main `api` instance — the Worker
// forwards this header straight to Render's own auth check, so it needs
// to look identical to what Render expects.
if (docProxyApi) {
  docProxyApi.interceptors.request.use((config) => {
    const token = localStorage.getItem('authToken');
    if (token) {
      config.headers.Authorization = `Bearer ${token}`;
    }
    return config;
  });
}

// Request interceptor to add auth token
api.interceptors.request.use(
  (config) => {
    const token = localStorage.getItem('authToken');
    if (token) {
      config.headers.Authorization = `Bearer ${token}`;
    }
    // Sent on every request (harmless if the route doesn't look at it) so
    // GET /auth/trusted-devices can flag which entry is "this device"
    // without a separate round trip. Same secret used by POST /auth/login
    // to skip OTP — see authAPI.login below.
    const deviceToken = localStorage.getItem('deviceToken');
    if (deviceToken) {
      config.headers['X-Device-Token'] = deviceToken;
    }
    return config;
  },
  (error) => {
    return Promise.reject(error);
  }
);

// Endpoints that are called BEFORE a session exists — a 401 from any of
// these means "the credentials/code you just submitted were wrong," not
// "your existing session expired." The interceptor below used to treat
// every 401 identically, which meant a wrong password or a wrong OTP
// digit triggered the same "session expired" handling as a real expired
// token: clearing localStorage and forcing window.location.href to
// /login — an actual full browser navigation that reloaded the entire
// SPA and wiped the error message before the person could even read it.
// Requests to these paths are left alone here; their own try/catch in
// Login.jsx shows the error inline instead.
const PRE_AUTH_ENDPOINTS = [
  '/auth/login',
  '/auth/verify-otp',
  '/auth/resend-otp',
  '/auth/verify-credentials',
  '/auth/forgot-password',
  '/auth/set-password',
];

function isPreAuthEndpoint(url) {
  return !!url && PRE_AUTH_ENDPOINTS.some(path => url.includes(path));
}

// Response interceptor to handle auth errors and sliding token refresh
api.interceptors.response.use(
  (response) => {
    // ── Sliding expiry: if server issued a fresh token, swap it silently ──
    const refreshed = response.headers['x-refresh-token'];
    if (refreshed) {
      localStorage.setItem('authToken', refreshed);
    }
    return response;
  },
  (error) => {
    if (error.response?.status === 401 && !isPreAuthEndpoint(error.config?.url)) {
      // ── Check if the rater has unsaved ratings in progress ───────────────
      // The RaterView sets this flag whenever ratings are pending submission.
      // We read it here (before clearing localStorage) to decide how to handle
      // the session expiry without silently discarding the rater's work.
      const userId = (() => { try { return JSON.parse(localStorage.getItem('user'))?._id; } catch { return null; } })();
      const unsavedKey = userId ? `rater_${userId}_hasUnsavedRatings` : null;
      const hasUnsaved = unsavedKey && sessionStorage.getItem(unsavedKey) === 'true';

      if (hasUnsaved) {
        // ── Ratings are in progress — do NOT hard-redirect immediately. ────
        // Instead mark the session as expired and let RaterView show a modal
        // so the rater can copy their notes before being redirected.
        sessionStorage.setItem('auth_session_expired', 'true');
        // Dispatch a custom event so RaterView can react without polling
        window.dispatchEvent(new CustomEvent('auth:sessionExpired'));
        // Still reject so the original call fails gracefully
        return Promise.reject(error);
      }

      // No unsaved work — safe to clear and redirect immediately
      localStorage.removeItem('authToken');
      localStorage.removeItem('user');
      localStorage.removeItem('rater_selectedAssignment');
      localStorage.removeItem('rater_selectedPosition');
      localStorage.removeItem('rater_selectedItemNumber');
      localStorage.removeItem('rater_selectedCandidate');
      localStorage.removeItem('secretariat_selectedAssignment');
      localStorage.removeItem('secretariat_selectedPosition');
      localStorage.removeItem('secretariat_selectedItemNumber');
      localStorage.removeItem('secretariat_selectedCandidate');
      localStorage.removeItem('admin_activeTab');
      const basePath = import.meta.env.PROD ? '/rhrmpsb-system' : '';
      window.location.href = `${basePath}/login`;
    }
    return Promise.reject(error);
  }
);

// ── Keep-alive: export a function RaterView calls on mount/unmount ────────
// Pings GET /auth/me every 7 hours to refresh the token while the rater page
// is open, preventing the 8h idle expiry from ever being reached in practice.
let _keepAliveTimer = null;
export function startAuthKeepAlive() {
  if (_keepAliveTimer) return; // already running
  const SEVEN_HOURS = 7 * 60 * 60 * 1000;
  _keepAliveTimer = setInterval(async () => {
    try {
      await api.get('/auth/me'); // any authenticated endpoint — just refreshes the token
    } catch {
      // If this fails with 401 the response interceptor above handles it
    }
  }, SEVEN_HOURS);
}
export function stopAuthKeepAlive() {
  if (_keepAliveTimer) { clearInterval(_keepAliveTimer); _keepAliveTimer = null; }
}

// Auth API
export const authAPI = {
  // credentials: { email, password, deviceToken? } — deviceToken (from
  // localStorage, if this browser was previously "remembered") lets the
  // server skip OTP entirely; see the requiresOtp flag in the response.
  login: async (credentials) => {
    const response = await api.post('/auth/login', credentials, AUTH_REQ);
    return response.data;
  },
  // Safe credential check for in-app re-authentication gates: verifies
  // email/password only (no session token, no OTP email) and uses a bare
  // axios call so a wrong password (401) does NOT trigger the global
  // interceptor that wipes localStorage and redirects.
  loginSafe: async (credentials) => {
    const response = await axios.post(`${API_BASE_URL}/auth/verify-credentials`, credentials, {
      headers: { 'Content-Type': 'application/json' },
    });
    return response.data;
  },
  register: async (userData) => {
    const response = await api.post('/auth/register', userData);
    return response.data;
  },
  getCurrentUser: async () => {
    const response = await api.get('/auth/me');
    return response.data;
  },
  // NEW: Verify password method
  verifyPassword: async (userId, password) => {
    const response = await api.post('/auth/verify-password', { userId, password });
    return response.data.isValid;
  },
  // ── Two-factor authentication (email OTP) ──────────────────────────────────
  // Step 2 of login: exchange the pendingToken from login() + the emailed
  // code for a real session token/user. rememberDevice, when true, has the
  // server register this browser as trusted so future logins can skip OTP
  // (see authAPI.login / the deviceToken field) — the server returns a
  // deviceToken to store for that.
  verifyOtp: async (pendingToken, otp, rememberDevice) => {
    const response = await api.post('/auth/verify-otp', { pendingToken, otp, rememberDevice }, AUTH_REQ);
    return response.data;
  },
  resendOtp: async (pendingToken) => {
    const response = await api.post('/auth/resend-otp', { pendingToken }, AUTH_REQ);
    return response.data;
  },
  // ── Trusted device management ("remember this device") ─────────────────────
  getTrustedDevices: async () => {
    const response = await api.get('/auth/trusted-devices');
    return response.data;
  },
  revokeTrustedDevice: async (deviceId) => {
    const response = await api.delete(`/auth/trusted-devices/${deviceId}`);
    return response.data;
  },
  revokeAllTrustedDevices: async () => {
    const response = await api.delete('/auth/trusted-devices');
    return response.data;
  },
  // ── Forgot / set password (self-service, and admin invite links) ───────────
  forgotPassword: async (email) => {
    const response = await api.post('/auth/forgot-password', { email }, AUTH_REQ);
    return response.data;
  },
  setPassword: async (uid, token, newPassword) => {
    const response = await api.post('/auth/set-password', { uid, token, newPassword }, AUTH_REQ);
    return response.data;
  },
};

// Users API
export const chatAPI = {
  // conversationKey: undefined/'team' for the shared channel, or a user id for a DM
  getMessages: async (conversationKey, before) => {
    const params = {};
    if (before) params.before = before;
    if (conversationKey && conversationKey !== 'team') params.with = conversationKey;
    const response = await api.get('/chat/messages', { params });
    return response.data; // oldest to newest
  },
  sendMessage: async (message, { recipientId = null, mentionedUserIds = [] } = {}) => {
    const response = await api.post('/chat/messages', { message, recipientId, mentionedUserIds });
    return response.data;
  },
  getRoster: async () => {
    const response = await api.get('/chat/roster');
    return response.data; // [{ _id, name, userType }]
  },
  getConversations: async () => {
    const response = await api.get('/chat/conversations');
    return response.data; // [{ key, name, lastMessage, lastMessageAt, unreadCount }]
  },
  markRead: async (conversationKey) => {
    await api.post('/chat/mark-read', { conversationKey });
  },
};

export const usersAPI = {
  getAll: async () => {
    const response = await api.get('/users');
    return response.data;
  },
  getById: async (id) => {
    const response = await api.get(`/users/${id}`);
    return response.data;
  },
  create: async (userData) => {
    const response = await api.post('/users', userData);
    return response.data;
  },
  update: async (id, userData) => {
    const response = await api.put(`/users/${id}`, userData);
    return response.data;
  },
  delete: async (id) => {
    const response = await api.delete(`/users/${id}`);
    return response.data;
  },
  getRaters: async () => {
    const response = await api.get('/users/raters');
    return response.data;
  },
  getSecretariats: async () => {
    const response = await api.get('/users/secretariats');
    return response.data;
  },
  heartbeat: async () => {
    // Fire-and-forget by design from the caller's side — see App.jsx.
    // Failures here are non-fatal (see the route's own comment) so this
    // deliberately doesn't throw/reject in a way that needs handling.
    try {
      await api.post('/users/heartbeat');
    } catch {
      // Ignored — a missed heartbeat just means this tab drops off the
      // online list a little early, not something worth surfacing.
    }
  },
  getOnline: async () => {
    const response = await api.get('/users/online');
    return response.data; // [{ name, userType, raterType, lastSeenAt }]
  },
  exportCSV: async () => {
    const response = await api.get('/users/export-csv', {
      responseType: 'blob'
    });
    return response.data;
  },
  // NEW: Vacancy assignment methods
  assignVacancies: async (userId, assignmentData) => {
    const response = await api.post(`/users/${userId}/assign-vacancies`, assignmentData);
    return response.data;
  },
  getAssignedVacancies: async (userId) => {
    const response = await api.get(`/users/${userId}/assigned-vacancies`);
    return response.data;
  },
  // Add this to your usersAPI object in api.js
  changePassword: async (userId, newPassword) => {
    const response = await api.put(`/users/${userId}/change-password`, { newPassword });
    return response.data;
  },

  changeSelfPassword: async (currentPassword, newPassword) => {
    const response = await api.put('/auth/change-password', { currentPassword, newPassword });
    return response.data;
  },

  // Admin: email the user a "set your password" link instead of setting one
  // directly. Blocks sign-in until the user completes setup.
  sendPasswordSetupLink: async (userId) => {
    const response = await api.post(`/users/${userId}/send-password-setup`);
    return response.data;
  },
};

// Vacancies API
export const vacanciesAPI = {
  getAll: async () => {
    const response = await api.get('/vacancies');
    return response.data;
  },
  getById: async (id) => {
    const response = await api.get(`/vacancies/${id}`);
    return response.data;
  },
  create: async (vacancyData) => {
    const response = await api.post('/vacancies', vacancyData);
    return response.data;
  },
  update: async (id, vacancyData) => {
    const response = await api.put(`/vacancies/${id}`, vacancyData);
    return response.data;
  },
  bulkUpdatePreEmploymentExam: async (updates) => {
    // updates: [{ id, requiresPreEmploymentExam }]
    const response = await api.put('/vacancies/bulk/pre-employment-exam', { updates });
    return response.data; // { modifiedCount }
  },
  delete: async (id) => {
    const response = await api.delete(`/vacancies/${id}`);
    return response.data;
  },
  uploadCSV: async (formData, publicationRangeId) => {
      const response = await api.post(`/vacancies/upload-csv/${publicationRangeId}`, formData, {
        headers: { 'Content-Type': 'multipart/form-data' }
      });
      return response.data;
  },
  exportCSV: async () => {
    const response = await api.get('/vacancies/export-csv', {
      responseType: 'blob'
    });
    return response.data;
  },
  
  getAssignments: async () => {
    const response = await api.get('/vacancies/assignments');
    return response.data;
  },
  getByPublicationRange: async (publicationRangeId, includeArchived = false) => {
    const response = await api.get(
      `/vacancies/by-publication/${publicationRangeId}?includeArchived=${includeArchived}`
    );
    return response.data;
  },

  // ✅ ADD THIS HERE - Clone vacancy to new publication range
  cloneToPublication: async (vacancyId, publicationRangeId) => {
    const response = await api.post(
      `/vacancies/${vacancyId}/clone-to-publication/${publicationRangeId}`
    );
    return response.data;
  },
  undoImport: (publicationRangeId, minutesAgo = 5) =>
    api.post(`/vacancies/undo-import/${publicationRangeId}`, { minutesAgo })
    .then(res => res.data),
};

// Candidates API
export const candidatesAPI = {
  getAll: async () => {
    const response = await api.get('/candidates');
    return response.data;
  },
  getById: async (id) => {
    const response = await api.get(`/candidates/${id}`);
    return response.data;
  },
  create: async (candidateData) => {
    const response = await api.post('/candidates', candidateData);
    return response.data;
  },
  update: async (id, candidateData) => {
    const response = await api.put(`/candidates/${id}`, candidateData);
    return response.data;
  },
  delete: async (id) => {
    const response = await api.delete(`/candidates/${id}`);
    return response.data;
  },
  uploadCSV: async (formData) => {
    const response = await api.post('/candidates/upload-csv', formData, {
      headers: {
        'Content-Type': 'multipart/form-data'
      }
    });
    return response.data;
  },
  updateStatus: async (id, status, comments) => {
    const response = await api.put(`/candidates/${id}/status`, { status, comments });
    return response.data;
  },
  // AI-assisted draft — text extraction now happens in the BROWSER (see
  // src/utils/clientTextExtraction.js), not on the server, to eliminate
  // the OOM risk that came from rasterizing/OCR-ing documents on a
  // memory-constrained server instance. The flow is:
  //   1. aiEvaluateStart -> creates a job, returns the list of documents
  //   2. for each doc: aiEvaluateFetchDocument (raw bytes) -> extract
  //      locally -> aiEvaluateSubmitDocument (small text payload)
  //   3. once every doc is submitted, the server redacts + calls Gemini;
  //      aiEvaluateStatus is polled for that final result.
  aiEvaluateStart: async (id, forceReextract = false) => {
    const response = await api.post(`/candidates/${id}/ai-evaluate`, { forceReextract });
    return response.data; // { jobId, docsTotal, docsCompleted, docs: [{key,label}] }
  },
  aiEvaluateFetchDocument: async (id, jobId, docKey) => {
    try {
      // Prefer the Cloudflare Worker (zero Render bandwidth cost) when
      // it's configured; otherwise fall back to fetching through Render
      // directly (works fine, just costs Render bandwidth — acceptable
      // for local dev, not for production at volume).
      const response = docProxyApi
        ? await docProxyApi.get(`/document/${id}/${jobId}/${docKey}`, { responseType: 'arraybuffer' })
        : await api.get(`/candidates/${id}/ai-evaluate/document/${jobId}/${docKey}`, { responseType: 'arraybuffer' });
      const mimeType = response.headers['content-type'] || 'application/octet-stream';
      const nameHeader = response.headers['x-document-name'];
      return {
        arrayBuffer: response.data,
        mimeType,
        name: nameHeader ? decodeURIComponent(nameHeader) : ''
      };
    } catch (error) {
      // With responseType 'arraybuffer', an error response body (which the
      // server sends as JSON) arrives as raw bytes too, not parsed JSON —
      // decode it here so callers can keep reading error.response.data.message
      // the same way they do for every other endpoint.
      const raw = error.response?.data;
      if (raw instanceof ArrayBuffer) {
        try {
          const text = new TextDecoder().decode(raw);
          error.response.data = JSON.parse(text);
        } catch {
          // Not JSON — leave error.response.data as-is.
        }
      }
      throw error;
    }
  },
  aiEvaluateSubmitDocument: async (id, jobId, docKey, payload) => {
    const response = await api.post(`/candidates/${id}/ai-evaluate/document/${jobId}/${docKey}`, payload);
    return response.data; // { docsCompleted, docsTotal }
  },
  aiEvaluateStatus: async (id, jobId) => {
    const response = await api.get(`/candidates/${id}/ai-evaluate/status/${jobId}`);
    return response.data; // { status, stage, docsTotal, docsCompleted, currentDocLabel, result? }
  },
  aiEvaluateGetCached: async (id) => {
    const response = await api.get(`/candidates/${id}/ai-evaluate/cached`);
    return response.data; // { valid, draft?, evaluatedAt? }
  },
  getByItemNumber: async (itemNumber, includeArchived = false) => {
    // Encode the item number to handle special characters
    const encodedItemNumber = encodeURIComponent(itemNumber);
    const params = includeArchived ? '?includeArchived=true' : '';
    const response = await api.get(`/candidates/item/${encodedItemNumber}${params}`);
    return response.data;
  },
  // Batch version — one request for many item numbers, instead of firing
  // one getByItemNumber per item in parallel (or fetching getAll() and
  // filtering client-side). Prefer this over either of those whenever the
  // full set of item numbers needed is known up front.
  getByItemNumbers: async (itemNumbers, includeArchived = false) => {
    if (!itemNumbers || itemNumbers.length === 0) return [];
    const response = await api.post('/candidates/by-item-numbers', { itemNumbers, includeArchived });
    return response.data;
  },
  getBoardByItem: async (itemNumber) => {
    const encodedItemNumber = encodeURIComponent(itemNumber);
    const response = await api.get(`/candidates/item/${encodedItemNumber}/board`);
    return response.data; // { board: [...], salaryGrade: number|null }
  },
  exportCSV: async (filters = {}) => {
    const params = new URLSearchParams();
    if (filters.itemNumber) params.append('itemNumber', filters.itemNumber);
    if (filters.assignment) params.append('assignment', filters.assignment);
    if (filters.position) params.append('position', filters.position);
    
    const response = await api.get(`/candidates/export-csv?${params.toString()}`, {
      responseType: 'blob'
    });
    
    // Get the filename from Content-Disposition header if available
    const contentDisposition = response.headers['content-disposition'];
    let filename = `candidates_export_${new Date().toISOString().split('T')[0]}.csv`;
    
    if (contentDisposition) {
      const filenameMatch = contentDisposition.match(/filename="(.+)"/);
      if (filenameMatch) {
        filename = filenameMatch[1];
      }
    }
    
    // Create blob and trigger download
    const blob = new Blob([response.data], { type: 'text/csv' });
    const url = window.URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    window.URL.revokeObjectURL(url);
    
    return { success: true, filename };
  },

// NEW: Export summary CSV (all candidates, basic info only)
  exportSummaryCSV: async () => {
    const response = await api.get('/candidates/export-summary-csv', {
      responseType: 'blob'
    });
    
    // Get the filename from Content-Disposition header if available
    const contentDisposition = response.headers['content-disposition'];
    let filename = `candidates_summary_${new Date().toISOString().split('T')[0]}.csv`;
    
    if (contentDisposition) {
      const filenameMatch = contentDisposition.match(/filename="(.+)"/);
      if (filenameMatch) {
        filename = filenameMatch[1];
      }
    }
    
    // Create blob and trigger download
    const blob = new Blob([response.data], { type: 'text/csv' });
    const url = window.URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    window.URL.revokeObjectURL(url);
    
    return { success: true, filename };
  },


  // ✅ UPDATED: Comment suggestions with configurable limit
  getCommentSuggestions: async (field, limit = 250) => {
    const response = await api.get(`/candidates/comment-suggestions/${field}?limit=${limit}`);
    return response.data;
  },
  
  getByPublicationRange: async (publicationRangeId, includeArchived = false) => {
    const response = await api.get(
      `/candidates/by-publication/${publicationRangeId}?includeArchived=${includeArchived}`
    );
    return response.data;
  },
  
  uploadCSVWithPublication: async (formData, publicationRangeId) => {
    const response = await api.post(
      `/candidates/upload-csv/${publicationRangeId}`, 
      formData,
      {
        headers: {
          'Content-Type': 'multipart/form-data'
        }
      }
    );
    return response.data;
  },
  
  undoImport: async (publicationRangeId, minutesAgo = 5) => {
    const response = await api.post(
      `/candidates/undo-import/${publicationRangeId}`,
      { minutesAgo }
    );
    return response.data;
  },

  markLate: async (id, isLateApplicant) => {
    const response = await api.put(`/candidates/${id}`, { isLateApplicant });
    return response.data;
  },

  getSiblings: async (fullName, excludeId, publicationRangeId) => {
    const params = new URLSearchParams({ fullName, excludeId, publicationRangeId });
    const response = await api.get(`/candidates/siblings?${params}`);
    return response.data;
  },
};

// Ratings API
export const ratingsAPI = {
  getAll: async () => {
    const response = await api.get('/ratings');
    return response.data;
  },
  getByCandidate: async (candidateId) => {
    const response = await api.get(`/ratings/candidate/${candidateId}`);
    return response.data;
  },
  // Batch: one request for many candidates → { [candidateId]: Rating[] }
  getByCandidates: async (candidateIds) => {
    if (!candidateIds || candidateIds.length === 0) return {};
    const response = await api.post('/ratings/by-candidates', { candidateIds });
    return response.data;
  },
  // Rater reminder: candidates others have rated but I haven't (names only, never scores)
  // itemNumbers is optional: when empty the server works out the rater's own active items, so the
  // lookup can start the instant the page opens instead of waiting for the vacancy list.
  getPendingReminders: async (itemNumbers = []) => {
    const response = await api.post('/ratings/pending-reminders', { itemNumbers: itemNumbers || [] });
    return response.data;
  },
  // Admin / secretariat: everybody's "still need to rate" — incomplete candidates, who rated, who still owes (no scores).
  getStillNeedToRate: async () => {
    const response = await api.get('/ratings/still-need-to-rate');
    return response.data;
  },
  getByRater: async (raterId) => {
    const response = await api.get(`/ratings/rater/${raterId}`);
    return response.data;
  },
  create: async (ratingData) => {
    const response = await api.post('/ratings', ratingData);
    return response.data;
  },
  update: async (id, ratingData) => {
    const response = await api.put(`/ratings/${id}`, ratingData);
    return response.data;
  },
  delete: async (id) => {
    const response = await api.delete(`/ratings/${id}`);
    return response.data;
  },
  submitRatings: async (ratingsData, isUpdate = false) => {
    const response = await api.post('/ratings/submit', {
      ...ratingsData,
      isUpdate
    });
    return response.data;
  },
  
  // Check existing ratings by item number (for individual rater updates)
  checkExistingRatings: async (candidateId, raterId, itemNumber) => {
    // After F-07, GET /ratings/candidate/:id returns ONLY the rater's own ratings
    // when called by a rater. No need to filter by raterId — all results belong to them.
    // We still filter by itemNumber in case multiple items share the same candidateId.
    const response = await api.get(`/ratings/candidate/${candidateId}`);
    const raterRatings = response.data.filter(rating =>
      rating.itemNumber === itemNumber
    );
    return {
      hasExisting: raterRatings.length > 0,
      count: raterRatings.length,
      ratings: raterRatings
    };
  },
  
  // Colleagues' ratings for the same candidate + item that this rater may adapt (Chairperson, Vice-Chairperson,
  // Regular Member and End-User only; the server enforces it).
  getPeerRatings: async (candidateId, itemNumber) => {
    const response = await api.get(`/ratings/peers/${candidateId}/${encodeURIComponent(itemNumber)}`);
    return response.data;
  },

  // NEW: Check if ratings exist for candidate + item number + rater type (prevent duplicates)
  checkExistingByRaterType: async (candidateId, itemNumber, raterType) => {
    const encodedItemNumber = encodeURIComponent(itemNumber);
    const encodedRaterType = encodeURIComponent(raterType);
    const response = await api.get(
      `/ratings/check-existing/${candidateId}/${encodedItemNumber}/${encodedRaterType}`
    );
    return response.data;
  },
  
  // Reset ratings by item number
  resetRatings: async (candidateId, raterId, itemNumber) => {
    // Encode item number to handle special characters
    const encodedItemNumber = encodeURIComponent(itemNumber);
    const response = await api.delete(
      `/ratings/candidate/${candidateId}/rater/${raterId}/item/${encodedItemNumber}`
    );
    return response.data;
  }
};

// Competencies API
export const competenciesAPI = {
  getAll: async () => {
    const response = await api.get('/competencies');
    return response.data;
  },
  getById: async (id) => {
    const response = await api.get(`/competencies/${id}`);
    return response.data;
  },
  create: async (competencyData) => {
    const response = await api.post('/competencies', competencyData);
    return response.data;
  },
  update: async (id, competencyData) => {
    const response = await api.put(`/competencies/${id}`, competencyData);
    return response.data;
  },
  delete: async (id) => {
    const response = await api.delete(`/competencies/${id}`);
    return response.data;
  },
  getByVacancy: async (vacancyId) => {
    const response = await api.get(`/competencies/vacancy/${vacancyId}`);
    return response.data;
  },
  uploadCSV: async (formData) => {
    const response = await api.post('/competencies/upload-csv', formData, {
      headers: {
        'Content-Type': 'multipart/form-data'
      }
    });
    return response.data;
  },
  exportCSV: async () => {
    const response = await api.get('/competencies/export-csv', {
      responseType: 'blob'
    });
    return response.data;
  },
  undoUpload: (uploadId) => api.post(`/competencies/undo-upload/${uploadId}`),
  getRecentUploads: () => api.get('/competencies/recent-uploads'),
};

// Reports API
export const reportsAPI = {
  generateRatingReport: async (candidateId) => {
    const response = await api.get(`/reports/rating/${candidateId}`, {
      responseType: 'blob'
    });
    return response.data;
  },
  getCandidateReport: async (candidateId) => {
    const response = await api.get(`/reports/candidate/${candidateId}`);
    return response.data;
  }
};

// Rating Logs API
export const ratingLogsAPI = {
  getAll: async (filters = {}) => {
    const params = new URLSearchParams();
    if (filters.candidateId) params.append('candidateId', filters.candidateId);
    if (filters.raterId) params.append('raterId', filters.raterId);
    if (filters.itemNumber) params.append('itemNumber', filters.itemNumber);
    if (filters.action) params.append('action', filters.action);
    if (filters.limit) params.append('limit', filters.limit);
    if (filters.skip) params.append('skip', filters.skip);
    
    const response = await api.get(`/rating-logs?${params.toString()}`);
    return response.data;
  },
  
  getStats: async () => {
    const response = await api.get('/rating-logs/stats');
    return response.data;
  },
  
  exportCSV: async () => {
    const response = await api.get('/rating-logs/export-csv', {
      responseType: 'blob'
    });
    
    const contentDisposition = response.headers['content-disposition'];
    let filename = `rating_audit_log_${new Date().toISOString().split('T')[0]}.csv`;
    
    if (contentDisposition) {
      const filenameMatch = contentDisposition.match(/filename="(.+)"/);
      if (filenameMatch) {
        filename = filenameMatch[1];
      }
    }
    
    const blob = new Blob([response.data], { type: 'text/csv' });
    const url = window.URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    window.URL.revokeObjectURL(url);
    
    return { success: true, filename };
  },

  getRecent: async (since) => {
    const params = since ? `?since=${encodeURIComponent(since)}` : '';
    const response = await api.get(`/rating-logs/recent${params}`);
    return response.data;
  },

  // Hydration load: last 30 notifications from all time, newest first.
  // Uses the same /recent endpoint with no `since` — backend returns last 30 in that case.
  getNotifications: async () => {
    const response = await api.get('/rating-logs/recent');
    return response.data;
  }
};

// Publication Ranges API
export const publicationRangesAPI = {
  getAll: async (includeArchived = false) => {
    const response = await api.get(`/publication-ranges?includeArchived=${includeArchived}`);
    return response.data;
  },
  
  getActive: async () => {
    const response = await api.get('/publication-ranges/active');
    return response.data;
  },
  
  getArchived: async () => {
    const response = await api.get('/publication-ranges/archived');
    return response.data;
  },
  
  getById: async (id) => {
    const response = await api.get(`/publication-ranges/${id}`);
    return response.data;
  },
  
  create: async (publicationData) => {
    const response = await api.post('/publication-ranges', publicationData);
    return response.data;
  },
  
  update: async (id, publicationData) => {
    const response = await api.put(`/publication-ranges/${id}`, publicationData);
    return response.data;
  },
  
  delete: async (id) => {
    const response = await api.delete(`/publication-ranges/${id}`);
    return response.data;
  },
  
  archive: async (id) => {
    const response = await api.post(`/publication-ranges/${id}/archive`);
    return response.data;
  },
  
  unarchive: async (id) => {
    const response = await api.post(`/publication-ranges/${id}/unarchive`);
    return response.data;
  },
  
  getStatistics: async (id) => {
    const response = await api.get(`/publication-ranges/${id}/statistics`);
    return response.data;
  }
};

// Interview Sessions API
export const interviewSessionsAPI = {
  // Returns null when no session exists yet (404) — expected for first-time candidates.
  // 404 is handled HERE so it never throws or logs a console error (Axios treats 4xx as exceptions).
  get: async (candidateId, itemNumber) => {
    try {
      const encodedItem = encodeURIComponent(itemNumber);
      const response = await api.get(
        `/interview-sessions?candidateId=${candidateId}&itemNumber=${encodedItem}`
      );
      return response.data;
    } catch (error) {
      // 404 = no prior session; normal on first visit — return null silently.
      if (error.response?.status === 404) return null;
      throw error; // re-throw unexpected errors (network, 5xx)
    }
  },

  // Upsert — safe to call frequently (debounced from the timer component)
  save: async (sessionData) => {
    const response = await api.put('/interview-sessions', sessionData);
    return response.data;
  },

  // Alias used by RaterView and other consumers that call interviewSessionsAPI.upsert(...)
  upsert: async (sessionData) => {
    const response = await api.put('/interview-sessions', sessionData);
    return response.data;
  },
};

// PDF Cache API — server-backed persistence for parsed competency data
export const pdfCacheAPI = {
  // FIX: Accept optional fingerprint — server returns 404 if its cached entry
  // is for a different PDF version, forcing a fresh parse instead of serving stale data.
  get: async (fingerprint) => {
    try {
      const params = fingerprint ? `?fingerprint=${encodeURIComponent(fingerprint)}` : '';
      const response = await api.get(`/pdf-cache/competencies${params}`);
      return response.data; // { data: [...], fingerprint, cachedAt }
    } catch (error) {
      // 404 = cache empty or fingerprint mismatch; return null to trigger re-parse
      if (error.response?.status === 404) return null;
      throw error;
    }
  },

  // Store parsed competencies in server cache (called after successful parse)
  save: async (competencies, fingerprint) => {
    const response = await api.post('/pdf-cache/competencies', {
      data: competencies,
      fingerprint,
      cachedAt: Date.now()
    });
    return response.data;
  },

  // Clear server cache (admin tool after PDF upload)
  clear: async () => {
    const response = await api.delete('/pdf-cache/competencies');
    return response.data;
  }
};

// Admin on/off toggle for the AI-assisted evaluation feature (candidate
// documents are extracted/redacted locally either way, but this lets an
// admin fully disable the Gemini call from the UI without a redeploy).
export const settingsAPI = {
  getAiEvaluationStatus: async () => {
    const response = await api.get('/settings/ai-evaluation');
    return response.data; // { enabled: boolean }
  },
  setAiEvaluationStatus: async (enabled) => {
    const response = await api.put('/settings/ai-evaluation', { enabled });
    return response.data; // { enabled: boolean }
  },
  // Admin-only audit trail of past AI evaluations, including the literal
  // (redacted) text that was sent to Gemini for each one — for privacy
  // spot-checks without needing to regenerate a draft.
  getOtpStatus: async () => {
    const response = await api.get('/settings/otp');
    return response.data; // { enabled } — true = OTP required at login
  },
  setOtpStatus: async (enabled) => {
    const response = await api.put('/settings/otp', { enabled });
    return response.data;
  },
  getAiEvaluationLogs: async (limit = 25) => {
    const response = await api.get('/ai-evaluation-logs', { params: { limit } });
    return response.data;
  }
};

export default api;
// Read-only live snapshot (names + status only, never scores) for every user type
export const liveStatsAPI = {
  get: async () => {
    const response = await api.get('/live-stats');
    return response.data;
  },
};

// Rooms and per-room interview queues (admin / secretariat). Both are read from liveStatsAPI.get().
export const queueAPI = {
  addRoom: async (name) => (await api.post('/rooms', { name })).data,
  renameRoom: async (id, name) => (await api.put(`/rooms/${id}`, { name })).data,
  removeRoom: async (id) => (await api.delete(`/rooms/${id}`)).data,
  add: async (roomId, candidateIds) => (await api.post('/queue', { roomId, candidateIds })).data,
  // Each candidate goes to the room named after their item's place of assignment (room is created if missing).
  addAuto: async (candidateIds) => (await api.post('/queue', { autoRoom: true, candidateIds })).data,
  reorder: async (ids) => (await api.put('/queue/order', { ids })).data,
  move: async (id, roomId) => (await api.put(`/queue/${id}/room`, { roomId })).data,
  remove: async (id) => (await api.delete(`/queue/${id}`)).data,
  clear: async (roomId) => (await api.delete('/queue', { params: roomId ? { roomId } : {} })).data,
};
// ── CES Tool (Secretariat) ────────────────────────────────────────────────────
// Upload the position workbook -> AI reads PDS/WES/Certificates/IPCR -> review
// -> download the filled workbook. Nothing about the uploaded file is stored on
// the server; text extraction from the candidate documents runs in the browser
// (same approach as the AI evaluator, see src/utils/clientTextExtraction.js).
export const cesToolAPI = {
  parse: async (file) => {
    const fd = new FormData();
    fd.append('file', file);
    const response = await api.post('/ces-tool/parse', fd, {
      headers: { 'Content-Type': 'multipart/form-data' },
      timeout: 120000
    });
    return response.data; // { meta, candidates, dbCandidates, docFields, fileName }
  },
  fetchDocument: async (candidateId, docKey) => {
    try {
      const response = await api.get(`/ces-tool/document/${candidateId}/${docKey}`, { responseType: 'arraybuffer', timeout: 120000 });
      const nameHeader = response.headers['x-document-name'];
      return {
        arrayBuffer: response.data,
        mimeType: response.headers['content-type'] || 'application/octet-stream',
        name: nameHeader ? decodeURIComponent(nameHeader) : ''
      };
    } catch (error) {
      const raw = error.response?.data;
      if (raw instanceof ArrayBuffer) {
        try { error.response.data = JSON.parse(new TextDecoder().decode(raw)); } catch { /* not JSON */ }
      }
      throw error;
    }
  },
  startExtract: async (candidateId, documents) => (await api.post('/ces-tool/extract', { candidateId, documents })).data, // { jobId }
  extractStatus: async (jobId) => (await api.get(`/ces-tool/extract/${jobId}`)).data, // { status, result?, message? }
  generate: async (file, model) => {
    const fd = new FormData();
    fd.append('file', file);
    fd.append('model', JSON.stringify(model));
    const response = await api.post('/ces-tool/generate', fd, {
      headers: { 'Content-Type': 'multipart/form-data' },
      responseType: 'blob',
      timeout: 120000
    });
    const notes = response.headers['x-ces-notes'];
    return { blob: response.data, disposition: response.headers['content-disposition'] || '', notes: notes ? decodeURIComponent(notes) : '' };
  }
};

// ── Advance List Tool (Secretariat) ───────────────────────────────────────────
const advanceListForm = (file, extra = {}) => {
  const fd = new FormData();
  fd.append('file', file);
  Object.entries(extra).forEach(([k, v]) => fd.append(k, v));
  return fd;
};
export const advanceListAPI = {
  parse: async (file) => (await api.post('/advance-list/parse', advanceListForm(file), { headers: { 'Content-Type': 'multipart/form-data' }, timeout: 120000 })).data,
  extract: async (candidateId, documents) => (await api.post('/advance-list/extract', { candidateId, documents }, { timeout: 180000 })).data,
  generate: async (file, values) => (await api.post('/advance-list/generate', advanceListForm(file, { values: JSON.stringify(values) }), {
    headers: { 'Content-Type': 'multipart/form-data' }, responseType: 'blob', timeout: 120000
  })).data
};