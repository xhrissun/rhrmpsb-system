// src/components/SecretariatView.jsx
import React, { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import usePersistedState from '../utils/usePersistedState';
import { vacanciesAPI, candidatesAPI, usersAPI, publicationRangesAPI } from '../utils/api';
import { getStatusColor, getStatusLabel, CANDIDATE_STATUS } from '../utils/constants';
import PDFReport, { generateLongListPDF } from './PDFReport';
import { useToast } from '../utils/ToastContext';
import { competenciesAPI } from '../utils/api';
import { COMPETENCY_TYPES } from '../utils/constants';
import CompetencyDetailModal from './CompetencyDetailModal';
import { extractTextClientSide } from '../utils/clientTextExtraction';
import { markBusy, clearBusy } from '../utils/busyTracker';
import ChatPanel from './ChatPanel';
import CesToolPanel from './CesToolPanel';
import AdvanceListPanel from './AdvanceListPanel';

// Visual language for the four candidate statuses, shared by the Update
// Status modal's header/border tinting and its "current status" badge.
// Colors intentionally match the rest of this file's existing status
// conventions (green=long list, yellow=for review, red=disqualified,
// gray=general list) rather than utils/constants.js's getStatusColor,
// which uses blue for long_list — kept separate here so this modal stays
// visually consistent with the status pills used everywhere else in
// SecretariatView (e.g. the sibling propagation panel, table row rings).
const UPDATE_STATUS_MODAL_META = {
  general_list: { label: 'General List', badge: 'bg-gray-100 text-gray-700 border-gray-200',    dot: 'bg-gray-400',   headerBg: 'bg-gray-50',   headerBorder: 'border-gray-200',   ring: 'ring-gray-200' },
  for_review:   { label: 'For Review',   badge: 'bg-yellow-100 text-yellow-800 border-yellow-200', dot: 'bg-yellow-500', headerBg: 'bg-yellow-50', headerBorder: 'border-yellow-200', ring: 'ring-yellow-300' },
  long_list:    { label: 'Long List',    badge: 'bg-green-100 text-green-800 border-green-200',  dot: 'bg-green-500',  headerBg: 'bg-green-50',  headerBorder: 'border-green-200',  ring: 'ring-green-300' },
  disqualified: { label: 'Disqualified', badge: 'bg-red-100 text-red-800 border-red-200',        dot: 'bg-red-500',    headerBg: 'bg-red-50',    headerBorder: 'border-red-200',    ring: 'ring-red-300' }
};

// Comment-history helpers.
// Per field, the FIRST history entry is the initial comment (blank -> comment).
// Every later entry for that field is an UPDATE (comment changed, or blanked
// out). Returns entries oldest-first, each tagged with isInitial / isCleared.
const annotateCommentHistory = (history) => {
  const seenFields = new Set();
  return [...(history || [])]
    .sort((a, b) => new Date(a.commentedAt) - new Date(b.commentedAt))
    .map(entry => {
      const isInitial = !seenFields.has(entry.field);
      seenFields.add(entry.field);
      return { ...entry, isInitial, isCleared: !(entry.comment || '').trim() };
    });
};

// Number of per-field updates made AFTER the initial comment(s).
const getCommentUpdateCount = (candidate) =>
  annotateCommentHistory(candidate?.commentsHistory).filter(e => !e.isInitial).length;

// Error Boundary Component
class SecretariatErrorBoundary extends React.Component {
  constructor(props) {
    super(props);
    this.state = { hasError: false, error: null };
  }

  static getDerivedStateFromError(error) {
    return { hasError: true, error };
  }

  componentDidCatch(error, errorInfo) {
    console.error('SecretariatView Error:', error, errorInfo);
  }

  render() {
    if (this.state.hasError) {
      return (
        <div className="min-h-screen bg-red-50 flex items-center justify-center p-4">
          <div className="bg-white p-6 rounded-lg shadow-lg max-w-md">
            <div className="flex items-center justify-center w-16 h-16 mx-auto mb-4 bg-red-100 rounded-full">
              <svg className="w-8 h-8 text-red-600" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-1.963-1.333-2.732 0L3.732 16c-.77 1.333.192 3 1.732 3z" />
              </svg>
            </div>
            <h2 className="text-xl font-bold text-red-600 mb-2 text-center">Something went wrong</h2>
            <p className="text-gray-700 text-center mb-4">
              An unexpected error occurred. Please refresh the page or contact support if the problem persists.
            </p>
            <div className="flex gap-2">
              <button
                onClick={() => window.location.reload()}
                className="flex-1 bg-red-600 hover:bg-red-700 text-white px-4 py-2 rounded transition-colors"
              >
                Refresh Page
              </button>
              <button
                onClick={() => this.setState({ hasError: false, error: null })}
                className="flex-1 bg-gray-600 hover:bg-gray-700 text-white px-4 py-2 rounded transition-colors"
              >
                Try Again
              </button>
            </div>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

// The fields that actually constitute a government-employment record for
// overwrite-guard purposes. Deliberately excludes lastUpdatedBy/lastUpdatedAt
// (bookkeeping, not data) — two records with identical substance but
// different lastUpdatedAt timestamps should NOT be treated as "different".
const GOVT_EMP_FIELDS = ['agency', 'position', 'status', 'employmentPeriod', 'employmentEndDate', 'preAssessmentExam', 'remarks'];

// True if a government-employment record has any real data in it at all —
// used to tell "this is a genuinely blank record, safe to fill in" apart
// from "this already has something set, so changing it needs confirmation".
function hasMeaningfulGovtEmpData(ge) {
  if (!ge) return false;
  return GOVT_EMP_FIELDS.some(f => {
    const v = ge[f];
    if (!v) return false;
    // employmentEndDate may arrive as a Date object (from the DB) or a
    // yyyy-mm-dd string (from the form) — either way, presence is what
    // matters here, not exact type.
    return true;
  });
}

// True if two government-employment records differ in any field that
// actually matters — used to distinguish "saving the exact same thing
// again" (harmless, no confirmation needed) from "saving something
// genuinely different over existing data" (needs the overwrite guard).
// employmentEndDate is normalized to a plain date string first since one
// side is often a Date object and the other a yyyy-mm-dd string from the
// form, which would otherwise compare unequal even when they're the same day.
function govtEmpDataDiffers(a, b) {
  const normalize = (ge) => {
    const out = {};
    GOVT_EMP_FIELDS.forEach(f => {
      let v = ge?.[f] || '';
      if (f === 'employmentEndDate' && v) {
        v = new Date(v).toISOString().slice(0, 10);
      }
      out[f] = v;
    });
    return out;
  };
  const na = normalize(a);
  const nb = normalize(b);
  return GOVT_EMP_FIELDS.some(f => na[f] !== nb[f]);
}

// Compact, human-readable summary of a government-employment record for
// the overwrite-confirmation dialog — e.g. "DENR-CENRO, Forester, Permanent,
// within 2 years (more than 6 mos)" — so confirming an overwrite means
// actually seeing what's being replaced, not just an abstract "are you sure?".
function summarizeGovtEmp(ge) {
  if (!hasMeaningfulGovtEmpData(ge)) return 'No data set';
  const parts = [];
  if (ge.agency) parts.push(ge.agency);
  if (ge.position) parts.push(ge.position);
  if (ge.status) parts.push(ge.status);
  if (ge.employmentPeriod === 'present') parts.push('present employee');
  else if (ge.employmentPeriod === 'within_2_years') parts.push('within last 2 years');
  if (ge.preAssessmentExam === 'more_than_6_months') parts.push('more than 6 mos');
  else if (ge.preAssessmentExam === 'less_than_6_months') parts.push('less than 6 mos');
  return parts.length > 0 ? parts.join(', ') : 'No data set';
}

// ─── Multi-item application detection ───────────────────────────────────────
// Returns { [candidateId]: [{ _id, itemNumber }] } — for each candidate, the
// OTHER item numbers the same person (same name, same publication range) also
// applied to under the SAME assignment AND SAME position. Only candidates that
// have at least one such sibling appear in the result.
const normName = (s) => (s || '').trim().toLowerCase().replace(/\s+/g, ' ');
const buildMultiItemMap = (candidateList, vacancyList) => {
  const byRangeItem = new Map();
  const byItem = new Map();
  (vacancyList || []).forEach(v => {
    byRangeItem.set(`${String(v.publicationRangeId || '')}|${v.itemNumber}`, v);
    if (!byItem.has(v.itemNumber)) byItem.set(v.itemNumber, v);
  });
  const groups = new Map();
  (candidateList || []).forEach(c => {
    if (c.isArchived) return;
    const rangeId = String(c.publicationRangeId || '');
    const v = byRangeItem.get(`${rangeId}|${c.itemNumber}`) || byItem.get(c.itemNumber);
    if (!v) return;
    const key = [normName(c.fullName), rangeId, normName(v.assignment), normName(v.position)].join('||');
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(c);
  });
  const result = {};
  groups.forEach(group => {
    if (new Set(group.map(g => g.itemNumber)).size < 2) return;
    group.forEach(c => {
      const others = group
        .filter(o => o._id !== c._id && o.itemNumber !== c.itemNumber)
        .map(o => ({ _id: o._id, itemNumber: o.itemNumber }))
        .sort((a, b) => String(a.itemNumber).localeCompare(String(b.itemNumber), undefined, { numeric: true }));
      if (others.length > 0) result[c._id] = others;
    });
  });
  return result;
};

const SecretariatView = ({ user }) => {
  const [vacancies, setVacancies] = useState([]);
  const [candidates, setCandidates] = useState([]);
  const [assignments, setAssignments] = useState([]);
  const [positions, setPositions] = useState([]);
  const [itemNumbers, setItemNumbers] = useState([]);
  const [reportRaters, setReportRaters] = useState([]);
  // ── Deliberation attendance step ────────────────────────────────────────
  // Who actually attended is only knowable at deliberation time — it's a
  // subset of everyone ASSIGNED to the item, never the full assigned list.
  // This modal asks the Secretariat to confirm attendance before any
  // signature blocks are drawn into the report.
  const [showAttendanceModal, setShowAttendanceModal] = useState(false);
  const [attendancePool, setAttendancePool] = useState([]); // everyone assigned (raters + secretariat) who's eligible to be marked present
  const [attendanceLoading, setAttendanceLoading] = useState(false);
  const [selectedAttendeeIds, setSelectedAttendeeIds] = useState(new Set());
  const { showToast } = useToast();
  const [competencies, setCompetencies] = useState([]);
  const [groupedCompetencies, setGroupedCompetencies] = useState({
    basic: [],
    organizational: [],
    leadership: [],
    minimum: [],
  });
  const [showCompetenciesModal, setShowCompetenciesModal] = useState(false);
  const [showCommentHistoryModal, setShowCommentHistoryModal] = useState(false);
  const [commentHistorySnapshot, setCommentHistoryData] = useState(null); // which candidate's history modal is open (the live data is derived below so it never goes stale)
  const [genderFilter, setGenderFilter] = useState(null);

  // Government Employment table filters
  const [govtEmpFilter, setGovtEmpFilter] = useState(null); // null | 'has_data' | 'present' | 'within_2_years' | 'more_than_6_months' | 'less_than_6_months' | 'no_data'

  // Position Statistics panel — fully independent from main table filters
  const [showPositionStats, setShowPositionStats] = useState(false);
  // CES Tool — fills the CES sheet of the position workbook (AI-assisted, nothing saved)
  const [showCesTool, setShowCesTool] = useState(false);
  const [showAdvanceList, setShowAdvanceList] = useState(false);
  const [posStatsLoading, setPosStatsLoading] = useState(false);
  const [posStatsError, setPosStatsError] = useState('');
  // Raw data fetched independently when the modal opens
  const [posStatsAllVacancies, setPosStatsAllVacancies] = useState([]);
  const [posStatsAllCandidates, setPosStatsAllCandidates] = useState([]);
  const [posStatsSecretariats, setPosStatsSecretariats] = useState([]);
  const [posStatsPubRanges, setPosStatsPubRanges] = useState([]);
  // Filter state inside the modal
  const [posStatsFilterPubRange, setPosStatsFilterPubRange] = useState('');
  const [posStatsFilterAssignment, setPosStatsFilterAssignment] = useState('');
  const [posStatsFilterSalaryGrade, setPosStatsFilterSalaryGrade] = useState('');
  const [posStatsFilterSecretariat, setPosStatsFilterSecretariat] = useState('');
  // Sort state
  const [posStatsSortKey, setPosStatsSortKey] = useState('position');
  const [posStatsSortDir, setPosStatsSortDir] = useState('asc');
  // Expanded positions (for per-item breakdown)
  const [posStatsExpanded, setPosStatsExpanded] = useState(new Set());

  // Collapsible filter panel
  const [isFiltersExpanded, setIsFiltersExpanded] = useState(true);

  // Publication Range states
  const [publicationRanges, setPublicationRanges] = useState([]);
  const [selectedPublicationRange, setSelectedPublicationRange] = usePersistedState(
    `secretariat_${user._id}_selectedPublicationRange`, 
    ''
  );
  const [showArchivedRanges, setShowArchivedRanges] = useState(false);

  // Use usePersistedState for dropdown selections.
  // Wrap each setter in useCallback so the reference is stable across renders.
  // Without this, usePersistedState's plain setState changes reference on every
  // render, causing the vacancies useEffect to re-fire after every setCandidates call.
  const [selectedAssignment, _setSelectedAssignment] = usePersistedState(`secretariat_${user._id}_selectedAssignment`, '');
  const [selectedPosition, _setSelectedPosition] = usePersistedState(`secretariat_${user._id}_selectedPosition`, '');
  const [selectedItemNumber, _setSelectedItemNumber] = usePersistedState(`secretariat_${user._id}_selectedItemNumber`, '');
  const [selectedCandidate, _setSelectedCandidate] = usePersistedState(`secretariat_${user._id}_selectedCandidate`, '');
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const setSelectedAssignment = useCallback((v) => _setSelectedAssignment(v), []);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const setSelectedPosition = useCallback((v) => _setSelectedPosition(v), []);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const setSelectedItemNumber = useCallback((v) => _setSelectedItemNumber(v), []);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const setSelectedCandidate = useCallback((v) => _setSelectedCandidate(v), []);

  const [candidateDetails, setCandidateDetails] = useState(null);
  const [vacancyDetails, setVacancyDetails] = useState(null);
  const [showCommentModal, setShowCommentModal] = useState(false);
  const [commentModalMinimized, setCommentModalMinimized] = useState(false); // hides the Update Status modal's content WITHOUT touching selectedCandidate — see closeCommentModal vs minimizeCommentModal below
  const [showViewCommentsModal, setShowViewCommentsModal] = useState(false);
  const [showReportModal, setShowReportModal] = useState(false);
  const [showVacancyModal, setShowVacancyModal] = useState(false);
  const [reportCandidateId, setReportCandidateId] = useState('');
  const [reportItemNumber, setReportItemNumber] = useState('');
  const [viewCandidateData, setViewCandidateData] = useState(null);
  // View-modal enhancements: responsible secretariat, other applications, multi-item marker
  const [secretariatRoster, setSecretariatRoster] = useState(null); // null = not loaded yet
  const [rangeVacancies, setRangeVacancies] = useState([]);          // all vacancies in the selected range (unscoped)
  const [multiItemMap, setMultiItemMap] = useState({});              // candidateId -> [{ _id, itemNumber }]
  const [multiItemPopup, setMultiItemPopup] = useState(null);        // { candidate, others }
  const [viewSiblings, setViewSiblings] = useState([]);
  const [viewSiblingsLoading, setViewSiblingsLoading] = useState(false);
  const [showOtherApps, setShowOtherApps] = useState(false);
  const [expandedOtherAppIds, setExpandedOtherAppIds] = useState(new Set());
  const [comments, setComments] = useState({
    education: '',
    training: '',
    experience: '',
    eligibility: '',
  });
  const [loading, setLoading] = useState(true);        // page-level (vacancies / pub ranges)
  const [candidatesLoading, setCandidatesLoading] = useState(false); // table-level only
  const [error, setError] = useState('');

  // AI-assisted draft (Update Status modal) — draft only, never auto-saved.
  const [aiLoading, setAiLoading] = useState(false);
  const [aiError, setAiError] = useState('');
  const [aiDraft, setAiDraft] = useState(null); // { comments, suggestedStatus, suggestedStatusRationale, flags, unavailableDocuments, neverLinkedDocuments, governmentEmployment }
  const [aiDraftEvaluatedAt, setAiDraftEvaluatedAt] = useState(null); // when this draft was generated — set whether it came from a fresh run or a persisted one
  // Real progress for the currently-running job (polled from the backend —
  // not a fake/indefinite spinner). null while no job is running.
  const [aiProgress, setAiProgress] = useState(null); // { stage, docsCompleted, docsTotal, currentDocLabel }
  const aiPollRef = useRef(null); // interval id, so we can cancel on unmount/candidate change
  const aiBusyKeyRef = useRef(null); // the busyTracker key for whichever AI evaluation is currently running, if any — see handleGenerateAiDraft
  const selectedCandidateRef = useRef(selectedCandidate); // lets the async extraction loop notice a mid-run candidate switch
  // Id of the candidate whose details were MOST RECENTLY requested (set synchronously, before the await).
  // A getById response is only applied if its id still matches — otherwise a slow response for candidate B
  // could overwrite the modal after the Secretariat already moved on to candidate C (or closed the modal).
  const latestDetailsRequestRef = useRef(null);
  const statusSavingRef = useRef(false); // synchronous double-click guard for the Long List / For Review / Disqualify buttons
  const [statusSaving, setStatusSaving] = useState(false);

  const [commentSuggestions, setCommentSuggestions] = useState({
    education: [],
    training: [],
    experience: [],
    eligibility: []
  });

  // Government Employment modal
  const [showGovtEmpModal, setShowGovtEmpModal] = useState(false);
  const [govtEmpCandidate, setGovtEmpCandidate] = useState(null);
  const [govtEmpForm, setGovtEmpForm] = useState({ agency: '', position: '', status: '', employmentPeriod: '', employmentEndDate: '', preAssessmentExam: '', remarks: '' });
  const [govtEmpAiFilled, setGovtEmpAiFilled] = useState(false); // true when the form below was pre-filled from an AI suggestion and still needs human verification before saving
  // Government employment is a fact about the PERSON, not about any one
  // application — defaults to true so saving naturally keeps every one of
  // this person's applications in this publication range in sync, but it's
  // visible and toggleable, never silent. See handleSaveGovtEmp.
  const [propagateToSiblings, setPropagateToSiblings] = useState(true);
  // Set when saving would overwrite EXISTING, DIFFERENT government
  // employment data (on the record being edited, and/or on siblings
  // propagation would touch) — holds { primaryHasConflict, conflictingSiblings }
  // and blocks the actual save until explicitly confirmed. null = no
  // conflict, nothing to confirm. See handleSaveGovtEmp / performGovtEmpSave.
  const [govtEmpOverwriteConfirm, setGovtEmpOverwriteConfirm] = useState(null);
  const [govtEmpLoading, setGovtEmpLoading] = useState(false);
  const [govtEmpCustomPositions, setGovtEmpCustomPositions] = useState([]);
  // Merge built-in positions from POSITIONS.txt with any custom ones added at runtime
  const govtEmpPositions = React.useMemo(
    () => Array.from(new Set([...GOVT_EMP_POSITIONS, ...govtEmpCustomPositions])).sort(),
    [govtEmpCustomPositions]
  );

  // Siblings of the currently-open modal candidate: same fullName, different itemNumber.
  // Fetched from the API on modal open. Shown as suggestion cards in the modal so the
  // secretariat can choose to copy a sibling's data into the form. Save NEVER auto-
  // propagates to siblings -- each must be opened and saved individually.
  const [govtEmpSiblings, setGovtEmpSiblings] = useState([]);

  // Same sibling concept for the Comment modal. Each field has its own individual
  // "Use" button — clicking it copies only that one field, leaving others untouched.
  const [commentSiblings, setCommentSiblings] = useState([]);

  // Which sibling cards in the propagation panel are expanded. Each card is
  // collapsed by default behind an action badge (e.g. "For Review by
  // Clarisse O. Noriel") and only reveals its per-field comments — with
  // "Use" buttons — once clicked open. Keyed by sibling _id.
  const [expandedCommentSiblingIds, setExpandedCommentSiblingIds] = useState(new Set());
  const toggleCommentSiblingExpanded = useCallback((id) => {
    setExpandedCommentSiblingIds(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  }, []);

  // Loading states for sibling fetch — shows a spinner in the panel while the
  // API call is in flight so the user isn't startled by content appearing abruptly.
  const [govtEmpSiblingsLoading, setGovtEmpSiblingsLoading] = useState(false);
  const [commentSiblingsLoading, setCommentSiblingsLoading] = useState(false);

  // Set of candidate _ids that should show the Review badge in the table.
  // Computed after every candidates load + whenever a save clears data.
  // Stored separately so the badge persists even when siblings are outside
  // the current item-number filter and not present in the candidates list.
  const [reviewBadgeIds, setReviewBadgeIds] = useState(new Set());

  // Late applicant marker — persisted to DB via PUT /candidates/:id
  const [lateApplicants, setLateApplicants] = useState(new Set());
  const toggleLateApplicant = useCallback(async (id) => {
    // Optimistic update
    setLateApplicants(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
    try {
      const isNowLate = !lateApplicants.has(id);
      await candidatesAPI.markLate(id, isNowLate);
      // Update the candidates list so re-renders reflect the saved value
      setCandidates(prev => prev.map(c => c._id === id ? { ...c, isLateApplicant: isNowLate } : c));
    } catch (err) {
      // Rollback on failure
      console.error('Failed to save late applicant marker:', err);
      setLateApplicants(prev => {
        const next = new Set(prev);
        if (next.has(id)) next.delete(id); else next.add(id);
        return next;
      });
      showToast('Failed to save late applicant marker.', 'error');
    }
  }, [lateApplicants, showToast]);

  const [statusFilter, setStatusFilter] = useState(null);
  const [lateFilter, setLateFilter] = useState(false);
  const [commentsEditedFilter, setCommentsEditedFilter] = useState(false); // show ONLY candidates with at least one comment UPDATE (after the initial comment)
  // Clears every list-level filter (status cards, gender, govt-employment, late, comments-edited).
  // Called whenever a dropdown selection changes so a new list never inherits the previous list's filters.
  const resetListFilters = useCallback(() => {
    setStatusFilter(null);
    setGenderFilter(null);
    setGovtEmpFilter(null);
    setLateFilter(false);
    setCommentsEditedFilter(false);
  }, []);
  const [showAssignmentSummary, setShowAssignmentSummary] = useState(false);
  const [showCBSManual, setShowCBSManual] = useState(false);
  const [showChangePassword, setShowChangePassword] = useState(false);
  const [cpCurrentPwd, setCpCurrentPwd] = useState('');
  const [cpNewPwd, setCpNewPwd] = useState('');
  const [cpConfirmPwd, setCpConfirmPwd] = useState('');
  const [cpError, setCpError] = useState('');
  const [cpSuccess, setCpSuccess] = useState('');
  const [cpLoading, setCpLoading] = useState(false);
  const [cpShow, setCpShow] = useState(false);
  const [cbsCompetency, setCbsCompetency] = useState(null); // { name, competencyType }
  const [summaryData, setSummaryData] = useState([]);
  const [summaryLoading, setSummaryLoading] = useState(false);

  // STEP 1: Add Required Refs
  const isInitialMount = useRef(true);
  const loadingCandidates = useRef(false);
  const reloadRequested = useRef(false);        // a filter change arrived while a load was in flight
  const loadCandidatesSelfRef = useRef(null);   // lets the loader re-run itself from its own finally block
  const previousFilters = useRef({
    assignment: '',
    position: '',
    itemNumber: '',
    publicationRange: ''
  });

  // Utility Functions with useCallback
  const filterVacanciesByAssignment = useCallback((allVacancies, user) => {
    if (user.administrativePrivilege) {
      return allVacancies;
    }
    switch (user.assignedVacancies) {
      case 'all':
        return allVacancies;
      case 'assignment':
        if (!user.assignedAssignment) return [];
        return allVacancies.filter(vacancy => vacancy.assignment === user.assignedAssignment);
      case 'specific':
        if (!user.assignedItemNumbers || user.assignedItemNumbers.length === 0) return [];
        return allVacancies.filter(vacancy => user.assignedItemNumbers.includes(vacancy.itemNumber));
      default:
        return allVacancies;
    }
  }, []);

  // Always read the open History modal's data from the live candidates list,
  // so a status/comment save shows up in it immediately (no page refresh).
  // Falls back to the snapshot for candidates not in the current list.
  const commentHistoryData = useMemo(() => {
    if (!commentHistorySnapshot) return null;
    return candidates.find(c => c._id === commentHistorySnapshot._id) || commentHistorySnapshot;
  }, [commentHistorySnapshot, candidates]);

  const stats = useMemo(() => {
    const total = candidates.length;
    const longListed = candidates.filter(c => c.status === CANDIDATE_STATUS.LONG_LIST).length;
    const forReview = candidates.filter(c => c.status === CANDIDATE_STATUS.FOR_REVIEW).length;
    const disqualified = candidates.filter(c => c.status === CANDIDATE_STATUS.DISQUALIFIED).length;
    const lateCount = candidates.filter(c => c.isLateApplicant).length;
    const commentsEditedCount = candidates.filter(c => getCommentUpdateCount(c) > 0).length;
    return { total, longListed, forReview, disqualified, lateCount, commentsEditedCount };
  }, [candidates]);

  const genderStats = useMemo(() => {
    let baseFiltered = candidates;
    
    if (statusFilter) {
      baseFiltered = baseFiltered.filter(c => c.status === statusFilter);
    }
    
    const male = baseFiltered.filter(c => 
      c.gender === 'Male' || c.gender === 'MALE/LALAKI'
    ).length;
    const female = baseFiltered.filter(c => 
      c.gender === 'Female' || c.gender === 'FEMALE/BABAE'
    ).length;
    const lgbtqi = baseFiltered.filter(c => 
      c.gender === 'LGBTQI+'
    ).length;
    
    return { male, female, lgbtqi, total: baseFiltered.length };
  }, [candidates, statusFilter]);

  const filteredCandidates = useMemo(() => {
    let filtered = candidates;
    
    if (statusFilter) {
      filtered = filtered.filter(c => c.status === statusFilter);
    }
    
    if (genderFilter) {
      if (genderFilter === 'Male') {
        filtered = filtered.filter(c => c.gender === 'Male' || c.gender === 'MALE/LALAKI');
      } else if (genderFilter === 'Female') {
        filtered = filtered.filter(c => c.gender === 'Female' || c.gender === 'FEMALE/BABAE');
      } else if (genderFilter === 'LGBTQI+') {
        filtered = filtered.filter(c => c.gender === 'LGBTQI+');
      }
    }

    if (govtEmpFilter) {
      filtered = filtered.filter(c => {
        const ge = c.governmentEmployment;
        const hasData = ge && (ge.agency || ge.position || ge.status);
        if (govtEmpFilter === 'has_data')            return hasData;
        if (govtEmpFilter === 'no_data')             return !hasData;
        if (govtEmpFilter === 'present')             return hasData && ge.employmentPeriod === 'present';
        if (govtEmpFilter === 'within_2_years')      return hasData && ge.employmentPeriod === 'within_2_years';
        if (govtEmpFilter === 'more_than_6_months')  return hasData && ge.preAssessmentExam === 'more_than_6_months';
        if (govtEmpFilter === 'less_than_6_months')  return hasData && ge.preAssessmentExam === 'less_than_6_months';
        return true;
      });
    }

    if (lateFilter) {
      filtered = filtered.filter(c => lateApplicants.has(c._id) || c.isLateApplicant);
    }

    if (commentsEditedFilter) {
      filtered = filtered.filter(c => getCommentUpdateCount(c) > 0);
    }
    
    return filtered;
  }, [candidates, statusFilter, genderFilter, govtEmpFilter, lateFilter, lateApplicants, commentsEditedFilter]);

  const loadCandidateDetails = useCallback(async (candidateId) => {
    latestDetailsRequestRef.current = candidateId;
    try {
      const candidate = await candidatesAPI.getById(candidateId);
      // STALE-RESPONSE GUARD: a newer open/close happened while this request was in flight — DROP this result.
      if (latestDetailsRequestRef.current !== candidateId) return;
      setCandidateDetails(candidate);
      setComments(candidate.comments || {
        education: '',
        training: '',
        experience: '',
        eligibility: ''
      });
      const vacancy = vacancies.find(v => v.itemNumber === candidate.itemNumber);
      setVacancyDetails(vacancy || null);
    } catch (error) {
      if (latestDetailsRequestRef.current !== candidateId) return;
      console.error('Failed to load candidate details:', error);
      showToast('Failed to load candidate details.', 'error');
      // Nothing to show: tear the modal down fully so no invisible modal state (or body scroll-lock) is left behind.
      latestDetailsRequestRef.current = null;
      setCandidateDetails(null);
      setShowCommentModal(false);
      setCommentModalMinimized(false);
      setSelectedCandidate('');
      setComments({ education: '', training: '', experience: '', eligibility: '' });
    }
  }, [vacancies, showToast, setSelectedCandidate]);

  const loadCommentSuggestions = useCallback(async () => {
    try {
      const fields = ['education', 'training', 'experience', 'eligibility'];
      const suggestions = {};
      
      for (const field of fields) {
        try {
          suggestions[field] = await candidatesAPI.getCommentSuggestions(field);
        } catch (error) {
          console.error(`Failed to load ${field}:`, error.message);
          suggestions[field] = [];
        }
      }
      
      setCommentSuggestions(suggestions);
    } catch (error) {
      console.error('Failed to load comment suggestions:', error);
      setCommentSuggestions({
        education: [],
        training: [],
        experience: [],
        eligibility: []
      });
    }
  }, []);

  const fetchRatersForVacancy = useCallback(async (itemNumber) => {
    try {
      const allRaters = await usersAPI.getRaters();
      const vacancy = vacancies.find(v => v.itemNumber === itemNumber);
      if (!vacancy) return [];

      const filteredRaters = allRaters.filter(user => {
        if (user.userType !== 'rater') return false;
        switch (user.assignedVacancies) {
          case 'all': return true;
          case 'assignment': return user.assignedAssignment && user.assignedAssignment === vacancy.assignment;
          case 'specific': return user.assignedItemNumbers && user.assignedItemNumbers.includes(itemNumber);
          default: return false;
        }
      });

      const raterTypeOrder = {
        'Chairperson': 1,
        'Vice-Chairperson': 2,
        'End-User': 3,
        'Regular Member': 4,
        'DENREU': 5,
        'Gender and Development': 6
      };
      filteredRaters.sort((a, b) => {
        const aRank = raterTypeOrder[a.raterType] || 999;
        const bRank = raterTypeOrder[b.raterType] || 999;
        return aRank - bRank || a.name.localeCompare(b.name);
      });

      return filteredRaters;
    } catch (error) {
      console.error('Failed to fetch raters:', error);
      showToast('Failed to fetch raters for report.', 'error');
      return [];
    }
  }, [vacancies, showToast]);

  // Mirrors fetchRatersForVacancy's assignment-scoping logic for secretariat
  // staff, since they can attend/sign a deliberation too and use the same
  // assignedVacancies/assignedAssignment/assignedItemNumbers scoping fields.
  const fetchSecretariatForVacancy = useCallback(async (itemNumber) => {
    try {
      const allSecretariat = await usersAPI.getSecretariats();
      const vacancy = vacancies.find(v => v.itemNumber === itemNumber);
      if (!vacancy) return [];

      const filtered = allSecretariat.filter(u => {
        switch (u.assignedVacancies) {
          case 'all': return true;
          case 'assignment': return u.assignedAssignment && u.assignedAssignment === vacancy.assignment;
          case 'specific': return u.assignedItemNumbers && u.assignedItemNumbers.includes(itemNumber);
          default: return false;
        }
      });

      filtered.sort((a, b) => a.name.localeCompare(b.name));
      return filtered;
    } catch (error) {
      console.error('Failed to fetch secretariat:', error);
      showToast('Failed to fetch secretariat staff for report.', 'error');
      return [];
    }
  }, [vacancies, showToast]);

  const loadCompetenciesByItemNumber = useCallback(async (itemNumber) => {
    try {
      const vacancy = vacancies.find(v => v.itemNumber === itemNumber);
      if (vacancy) {
        const competenciesRes = await competenciesAPI.getByVacancy(vacancy._id);
        setCompetencies(competenciesRes);
        const grouped = {
          basic: competenciesRes.filter(c => c.type === COMPETENCY_TYPES.BASIC),
          organizational: competenciesRes.filter(c => c.type === COMPETENCY_TYPES.ORGANIZATIONAL),
          leadership: competenciesRes.filter(c => c.type === COMPETENCY_TYPES.LEADERSHIP),
          minimum: competenciesRes.filter(c => c.type === COMPETENCY_TYPES.MINIMUM)
        };
        setGroupedCompetencies(grouped);
        setShowCompetenciesModal(true);
      }
    } catch (error) {
      console.error('Failed to load competencies:', error);
      showToast('Failed to load competencies.', 'error');
      setCompetencies([]);
      setGroupedCompetencies({
        basic: [],
        organizational: [],
        leadership: [],
        minimum: []
      });
    }
  }, [vacancies, showToast]);

  // ─── Refs for all values accessed inside load callbacks ────────────────────
  // All mutable state that load functions need is stored in refs so the
  // useCallback functions have ZERO state dependencies — their references
  // never change, so no useEffect ever re-fires because a callback recreated.
  const selectedPublicationRangeRef = useRef(selectedPublicationRange);
  const selectedAssignmentRef       = useRef(selectedAssignment);
  const selectedPositionRef         = useRef(selectedPosition);
  const selectedItemNumberRef       = useRef(selectedItemNumber);
  const publicationRangesRef        = useRef([]);
  const vacanciesRef                = useRef([]);
  // Refs for values that change reference on every render (context, props, callbacks)
  const showToastRef                    = useRef(showToast);
  const filterVacanciesByAssignmentRef  = useRef(filterVacanciesByAssignment);
  const userRef                         = useRef(user);
  const showArchivedRangesRef           = useRef(showArchivedRanges);
  const setSelectedPublicationRangeRef  = useRef(setSelectedPublicationRange);

  useEffect(() => { selectedPublicationRangeRef.current       = selectedPublicationRange; }, [selectedPublicationRange]);
  useEffect(() => { selectedAssignmentRef.current             = selectedAssignment; },       [selectedAssignment]);
  useEffect(() => { selectedPositionRef.current               = selectedPosition; },         [selectedPosition]);
  useEffect(() => { selectedItemNumberRef.current             = selectedItemNumber; },       [selectedItemNumber]);
  useEffect(() => { publicationRangesRef.current              = publicationRanges; },        [publicationRanges]);
  useEffect(() => { vacanciesRef.current                      = vacancies; },                [vacancies]);
  useEffect(() => { showToastRef.current                      = showToast; },                [showToast]);
  useEffect(() => { filterVacanciesByAssignmentRef.current    = filterVacanciesByAssignment; }, [filterVacanciesByAssignment]);
  useEffect(() => { userRef.current                           = user; },                     [user]);
  useEffect(() => { showArchivedRangesRef.current             = showArchivedRanges; },       [showArchivedRanges]);
  useEffect(() => { setSelectedPublicationRangeRef.current    = setSelectedPublicationRange; }, [setSelectedPublicationRange]);

  // ─── View modal: load secretariat roster (once) + this candidate's other applications ───
  useEffect(() => {
    if (!showViewCommentsModal || secretariatRoster !== null) return;
    let cancelled = false;
    usersAPI.getSecretariats()
      .then(r => { if (!cancelled) setSecretariatRoster(Array.isArray(r) ? r : []); })
      .catch(() => { if (!cancelled) setSecretariatRoster([]); });
    return () => { cancelled = true; };
  }, [showViewCommentsModal, secretariatRoster]);

  useEffect(() => {
    setShowOtherApps(false);
    setExpandedOtherAppIds(new Set());
    setViewSiblings([]);
    if (!showViewCommentsModal || !viewCandidateData) return;
    const c = viewCandidateData.candidate;
    const pubRangeId = c.publicationRangeId || selectedPublicationRangeRef.current;
    if (!pubRangeId) return;
    let cancelled = false;
    setViewSiblingsLoading(true);
    candidatesAPI.getSiblings(c.fullName, c._id, pubRangeId)
      .then(r => { if (!cancelled) setViewSiblings(Array.isArray(r) ? r : []); })
      .catch(() => { /* non-fatal: button just shows no other applications */ })
      .finally(() => { if (!cancelled) setViewSiblingsLoading(false); });
    return () => { cancelled = true; };
  }, [showViewCommentsModal, viewCandidateData]);

  // Vacancy lookup that isn't limited to this secretariat's assigned items.
  const getVacancyForItem = useCallback((itemNumber, rangeId) => {
    const pool = [...rangeVacancies, ...vacancies];
    return pool.find(v => v.itemNumber === itemNumber && (!rangeId || String(v.publicationRangeId) === String(rangeId)))
      || pool.find(v => v.itemNumber === itemNumber);
  }, [rangeVacancies, vacancies]);

  // ─── loadCandidatesByFilters ─────────────────────────────────────────────
  // ZERO state deps — every value read from refs. This function reference
  // NEVER changes, so nothing re-fires because it was recreated.
  const loadCandidatesByFilters = useCallback(async () => {
    // A load is already running. Do NOT silently drop this call — the dropdowns
    // may have changed since it started. Remember it and re-run when it finishes.
    if (loadingCandidates.current) {
      reloadRequested.current = true;
      return;
    }

    const currentFilters = {
      assignment:       selectedAssignmentRef.current,
      position:         selectedPositionRef.current,
      itemNumber:       selectedItemNumberRef.current,
      publicationRange: selectedPublicationRangeRef.current,
    };

    if (JSON.stringify(currentFilters) === JSON.stringify(previousFilters.current)) return;

    previousFilters.current      = currentFilters;
    loadingCandidates.current    = true;
    setCandidatesLoading(true);

    try {
      const { assignment, position, itemNumber, publicationRange } = currentFilters;
      const currentVacancies = vacanciesRef.current;
      const selectedRange    = publicationRangesRef.current.find(r => r._id === publicationRange);
      const includeArchived  = selectedRange?.isArchived || false;

      let filteredCandidates = [];

      // One request regardless of how many items are selected (was one request
      // PER item number, which exhausted the server's rate limit → 429).
      if (itemNumber) {
        filteredCandidates = await candidatesAPI.getByItemNumber(itemNumber, includeArchived);
      } else {
        let itemNums;
        if (position) {
          itemNums = currentVacancies
            .filter(v => v.assignment === assignment && v.position === position)
            .map(v => v.itemNumber);
        } else if (assignment) {
          itemNums = currentVacancies
            .filter(v => v.assignment === assignment)
            .map(v => v.itemNumber);
        } else {
          itemNums = currentVacancies.map(v => v.itemNumber);
        }
        filteredCandidates = await candidatesAPI.getByItemNumbers(itemNums, includeArchived);
      }

      // If the dropdowns changed while we were fetching, this result is for a
      // selection the user has already left — discard it and reload instead.
      const latestFilters = {
        assignment:       selectedAssignmentRef.current,
        position:         selectedPositionRef.current,
        itemNumber:       selectedItemNumberRef.current,
        publicationRange: selectedPublicationRangeRef.current,
      };
      if (JSON.stringify(latestFilters) !== JSON.stringify(currentFilters)) {
        previousFilters.current = null;
        reloadRequested.current = true;
        return;
      }

      const unique = Array.from(new Map(filteredCandidates.map(c => [c._id, c])).values());
      unique.sort((a, b) => a.fullName.localeCompare(b.fullName));
      setCandidates(unique);

      // Restore late applicant markers from DB
      setLateApplicants(new Set(unique.filter(c => c.isLateApplicant).map(c => c._id)));

      // Compute Review badge IDs.
      // When a single itemNumber is filtered, siblings from other items are not in
      // `unique`. Fetch all candidates for the pub range so we can cross-reference.
      let allForBadge = unique;
      try {
        const pubRange = selectedPublicationRangeRef.current;
        if (currentFilters.itemNumber && pubRange) {
          const allInRange = await candidatesAPI.getByPublicationRange(pubRange, includeArchived);
          allForBadge = Array.from(new Map([...unique, ...allInRange].map(c => [c._id, c])).values());
        }
        const byName = {};
        allForBadge.forEach(c => {
          if (!byName[c.fullName]) byName[c.fullName] = [];
          byName[c.fullName].push(c);
        });
        const hasGovtData = c => c.governmentEmployment &&
          (c.governmentEmployment.agency || c.governmentEmployment.position ||
           c.governmentEmployment.status || c.governmentEmployment.preAssessmentExam);
        const badgeIds = new Set();
        Object.values(byName).forEach(group => {
          if (group.length < 2) return;
          if (!group.some(hasGovtData)) return;
          group.forEach(c => { if (!hasGovtData(c)) badgeIds.add(c._id); });
        });
        setReviewBadgeIds(badgeIds);
      } catch {
        setReviewBadgeIds(new Set());
      }

      // Multi-item marker: candidates who applied to several item numbers of the
      // same position in the same assignment. Uses the unscoped vacancy list for
      // the range so siblings on items outside this secretariat's scope resolve.
      try {
        let vacPool = currentVacancies;
        const pubRange = selectedPublicationRangeRef.current;
        if (pubRange) {
          try {
            const rangeVacs = await vacanciesAPI.getByPublicationRange(pubRange, includeArchived);
            if (Array.isArray(rangeVacs) && rangeVacs.length) vacPool = rangeVacs;
          } catch { /* fall back to scoped vacancies */ }
        }
        setRangeVacancies(vacPool);
        setMultiItemMap(buildMultiItemMap(allForBadge, vacPool));
      } catch {
        setMultiItemMap({});
      }
    } catch (err) {
      console.error('Failed to load candidates:', err);
      setError('Failed to load candidates.');
      showToast('Failed to load candidates', 'error');
      setCandidates([]);
      previousFilters.current = null; // a failed load must not block retrying the same selection
    } finally {
      loadingCandidates.current = false;
      if (reloadRequested.current) {
        reloadRequested.current = false;
        // Keep the spinner up and go again with the latest dropdown values.
        loadCandidatesSelfRef.current?.();
      } else {
        setCandidatesLoading(false);
      }
    }
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  loadCandidatesSelfRef.current = loadCandidatesByFilters;

  // ─── ALL load callbacks have [] deps — every value read from refs ──────────
  // This guarantees these function references NEVER change, so no useEffect
  // ever re-fires simply because a callback was recreated.

  const loadAllActiveVacancies = useCallback(async () => {
    try {
      setLoading(true);
      const vacanciesRes    = await vacanciesAPI.getAll();
      const activeVacancies = vacanciesRes.filter(v => !v.isArchived);
      const filtered        = filterVacanciesByAssignmentRef.current(activeVacancies, userRef.current);
      setVacancies(filtered);
    } catch (err) {
      console.error('Failed to load vacancies:', err);
      setError('Failed to load vacancies. Please refresh the page.');
      showToastRef.current('Failed to load vacancies', 'error');
    } finally {
      setLoading(false);
    }
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const loadPublicationRanges = useCallback(async () => {
    try {
      setLoading(true);
      const ranges = await publicationRangesAPI.getAll(showArchivedRangesRef.current);
      setPublicationRanges(ranges);
      const currentRange = selectedPublicationRangeRef.current;
      if (currentRange && !ranges.find(r => r._id === currentRange)) {
        setSelectedPublicationRangeRef.current('');
        showToastRef.current('Selected publication range is no longer available', 'info');
      }
    } catch (err) {
      console.error('Failed to load publication ranges:', err);
      setError('Failed to load publication ranges. Please refresh the page.');
      showToastRef.current('Failed to load publication ranges', 'error');
    } finally {
      setLoading(false);
    }
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const loadDataForPublicationRange = useCallback(async () => {
    if (!selectedPublicationRangeRef.current) {
      await loadAllActiveVacancies();
      return;
    }
    try {
      setLoading(true);
      const selectedRange   = publicationRangesRef.current.find(r => r._id === selectedPublicationRangeRef.current);
      const includeArchived = selectedRange?.isArchived || false;
      const vacanciesRes    = await vacanciesAPI.getByPublicationRange(selectedPublicationRangeRef.current, includeArchived);
      const filtered        = filterVacanciesByAssignmentRef.current(vacanciesRes, userRef.current);
      setVacancies(filtered);
    } catch (err) {
      console.error('Failed to load data for publication range:', err);
      showToastRef.current('Failed to load publication range data', 'error');
      setError('Failed to load publication range data.');
    } finally {
      setLoading(false);
    }
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // Event Handlers with useCallback
  const handleCommentChange = useCallback((field, value) => {
    setComments(prev => ({ ...prev, [field]: value }));
  }, []);

  useEffect(() => { selectedCandidateRef.current = selectedCandidate; }, [selectedCandidate]);

  const stopAiPolling = useCallback(() => {
    if (aiPollRef.current) {
      clearInterval(aiPollRef.current);
      aiPollRef.current = null;
    }
  }, []);

  const handleGenerateAiDraft = useCallback(async (forceReextract = false) => {
    if (!selectedCandidate) return;
    stopAiPolling();
    setAiLoading(true);
    setAiError('');
    setAiProgress({ stage: 'starting', docsCompleted: 0, docsTotal: 0, currentDocLabel: '' });

    const candidateIdAtStart = selectedCandidate;
    // Marked busy for the ENTIRE operation — document fetch/extract/submit
    // AND the Gemini polling that follows — because both halves would be
    // left permanently stuck if this tab disappeared mid-way (see
    // busyTracker.js). Cleared at every point below that sets
    // aiLoading(false); those are exactly the "this concluded, one way or
    // another" moments.
    const busyKey = `ai-evaluation:${candidateIdAtStart}`;
    aiBusyKeyRef.current = busyKey;
    markBusy(busyKey);

    try {
      const { jobId, docsTotal, docs, docsCompleted: cachedCount } = await candidatesAPI.aiEvaluateStart(candidateIdAtStart, forceReextract);

      // docsCompleted may already be > 0 here — some in-scope documents can
      // come straight from the extraction cache (same document link as last
      // time, not explicitly re-extracted) and never need fetching at all.
      // `docs` only ever lists what THIS run actually needs to download —
      // offsetting by cachedCount keeps "reading document X of Y" honest
      // about the work already done, rather than restarting the count from
      // zero as if nothing had been cached.
      const baseCompleted = cachedCount || 0;

      // Text extraction happens right here, in the browser, one document
      // at a time — see src/utils/clientTextExtraction.js for why this
      // moved off the server entirely (it's what was causing the repeated
      // OOM crashes: rasterizing scanned pages + running OCR is inherently
      // memory-hungry, and there's no way to make that safe on a fixed
      // 512MB server budget no matter how it's sequenced). The server's
      // only role now is proxying the raw bytes from Drive and, once every
      // document below has been submitted, redacting + calling Gemini.
      for (let i = 0; i < docs.length; i++) {
        // The Secretariat switched to a different candidate mid-run —
        // stop touching state for a modal that's no longer showing this job.
        if (candidateIdAtStart !== selectedCandidateRef.current) return;

        const doc = docs[i];
        setAiProgress({ stage: 'processing', docsCompleted: baseCompleted + i, docsTotal, currentDocLabel: doc.label });

        let submission;
        try {
          const { arrayBuffer, mimeType, name } = await candidatesAPI.aiEvaluateFetchDocument(candidateIdAtStart, jobId, doc.key);
          const extracted = await extractTextClientSide(arrayBuffer, mimeType, name || doc.label);
          submission = { ...extracted, name: name || doc.label };
        } catch (docErr) {
          // One document failing to download/extract shouldn't abort the
          // whole evaluation — record it as unavailable and move on, same
          // as the server used to do per-document.
          submission = {
            text: '',
            method: 'drive-fetch-error',
            insufficient: true,
            error: docErr.response?.data?.message || docErr.message || 'Failed to download this document.',
            name: doc.label
          };
        }

        // eslint-disable-next-line no-await-in-loop
        await candidatesAPI.aiEvaluateSubmitDocument(candidateIdAtStart, jobId, doc.key, submission);
        setAiProgress({ stage: 'processing', docsCompleted: baseCompleted + i + 1, docsTotal, currentDocLabel: doc.label });
      }

      if (candidateIdAtStart !== selectedCandidateRef.current) return;
      setAiProgress({ stage: 'evaluating', docsCompleted: docsTotal, docsTotal, currentDocLabel: '' });

      // Every document has been submitted — the server has moved on to
      // redacting + calling Gemini. Poll for that final result the same
      // way as before (this part is unavoidably server-side: it's the
      // one part of this feature that has to touch the model API).
      let consecutiveFailures = 0;
      const pollStartedAt = Date.now();
      const MAX_CONSECUTIVE_FAILURES = 4; // tolerate a few blips before giving up
      const MAX_POLL_DURATION_MS = 5 * 60 * 1000; // just the Gemini call now, not document processing

      aiPollRef.current = setInterval(async () => {
        if (Date.now() - pollStartedAt > MAX_POLL_DURATION_MS) {
          stopAiPolling();
          setAiProgress(null);
          setAiLoading(false);
          clearBusy(busyKey);
          setAiError('AI evaluation is taking much longer than expected. It may still finish in the background — try Generate AI Draft again in a bit to check.');
          return;
        }

        try {
          const status = await candidatesAPI.aiEvaluateStatus(candidateIdAtStart, jobId);
          consecutiveFailures = 0;

          if (status.status === 'done') {
            stopAiPolling();
            setAiDraft(status.result);
            setAiDraftEvaluatedAt(status.result?.generatedAt || new Date().toISOString());
            setAiProgress(null);
            setAiLoading(false);
            clearBusy(busyKey);
            return;
          }

          setAiProgress({
            stage: status.stage,
            docsCompleted: status.docsCompleted || 0,
            docsTotal: status.docsTotal || 0,
            currentDocLabel: status.currentDocLabel || ''
          });
        } catch (pollErr) {
          // A single failed poll can just be a transient network blip —
          // only give up after several in a row.
          consecutiveFailures += 1;
          if (consecutiveFailures < MAX_CONSECUTIVE_FAILURES) return;

          stopAiPolling();
          setAiProgress(null);
          setAiLoading(false);
          clearBusy(busyKey);
          const data = pollErr.response?.data;
          let message = data?.message
            || (pollErr.message === 'Network Error'
              ? 'Lost connection to the server while checking progress. It may still finish in the background — try Generate AI Draft again in a bit.'
              : pollErr.message)
            || 'Failed to generate AI draft.';
          if (data?.unavailableDocuments?.length) {
            const details = data.unavailableDocuments
              .map(d => `${d.label}: ${d.message}`)
              .join(' | ');
            message += `  [${details}]`;
          }
          setAiError(message);
        }
      }, 1500);
    } catch (error) {
      console.error('Failed to generate AI draft:', error);
      setAiProgress(null);
      setAiLoading(false);
      clearBusy(busyKey);
      const data = error.response?.data;
      let message = data?.message || error.message || 'Failed to generate AI draft.';
      if (data?.unavailableDocuments?.length) {
        const details = data.unavailableDocuments.map(d => `${d.label}: ${d.message}`).join(' | ');
        message += `  [${details}]`;
      }
      setAiError(message);
    }
  }, [selectedCandidate, stopAiPolling]);

  // Stop polling if the component unmounts or a different candidate/modal
  // is opened mid-job — otherwise a stale interval keeps hitting the API
  // and could clobber state for whatever's now on screen.
  useEffect(() => {
    return () => stopAiPolling();
  }, [stopAiPolling]);
  useEffect(() => {
    stopAiPolling();
    setAiProgress(null);
    setAiLoading(false);
    // Safety net: if a job was marked busy for whatever candidate this
    // effect is walking away from, it's being abandoned here (the
    // extraction loop's own abort-check will bail out the moment it next
    // checks selectedCandidateRef) — so the busy flag needs to go with it.
    // Under normal use this should rarely fire while a job is actually
    // running, since both the modal's close button and opening a
    // different candidate's modal are guarded against that below — this
    // is a backstop for any path that isn't.
    if (aiBusyKeyRef.current) {
      clearBusy(aiBusyKeyRef.current);
      aiBusyKeyRef.current = null;
    }
    // The draft shown belongs to whichever candidate is selected — without
    // this, switching candidates left the PREVIOUS candidate's AI comments/
    // flags/suggestedStatus on screen until a fresh draft was generated,
    // which risked a Secretariat officer reading one candidate's findings
    // while believing they were looking at another's.
    setAiDraft(null);
    setAiDraftEvaluatedAt(null);

    if (!selectedCandidate) return;
    const candidateIdAtStart = selectedCandidate;
    // A persisted evaluation is only ever loaded here, never auto-run —
    // this simply restores what was already generated and saved for this
    // exact candidate + item number + competency list (see GET
    // .../ai-evaluate/cached), so navigating away and back doesn't lose
    // the comments/flags/suggestedStatus the Secretariat already reviewed.
    candidatesAPI.aiEvaluateGetCached(candidateIdAtStart).then(res => {
      if (candidateIdAtStart !== selectedCandidateRef.current) return; // switched again before this resolved
      if (res?.valid && res.draft) {
        setAiDraft(res.draft);
        setAiDraftEvaluatedAt(res.evaluatedAt || null);
      }
    }).catch(() => {
      // Silent — this is a convenience restore, not a required load. The
      // Secretariat can always just click Generate AI Draft.
    });
  }, [selectedCandidate, stopAiPolling]);

  const applyAiCommentField = useCallback((field) => {
    if (!aiDraft?.comments?.[field]) return;
    setComments(prev => ({ ...prev, [field]: aiDraft.comments[field] }));
  }, [aiDraft]);

  const applyAllAiComments = useCallback(() => {
    if (!aiDraft?.comments) return;
    setComments(prev => ({ ...prev, ...aiDraft.comments }));
  }, [aiDraft]);

  // Full teardown of everything the Update Status modal holds for a candidate. Used after a successful
  // save so NOTHING from the candidate just actioned can leak into the next one opened.
  const resetCommentModalState = useCallback(() => {
    latestDetailsRequestRef.current = null; // any still-in-flight getById is now stale and will be dropped
    setShowCommentModal(false);
    setCommentModalMinimized(false);
    setCommentSiblings([]);
    setCommentSiblingsLoading(false);
    setExpandedCommentSiblingIds(new Set());
    setSelectedCandidate('');
    setCandidateDetails(null);
    setComments({
      education: '',
      training: '',
      experience: '',
      eligibility: ''
    });
    setAiDraft(null);
    setAiDraftEvaluatedAt(null);
    setAiError('');
    setAiLoading(false);
  }, [setSelectedCandidate]);

  const handleStatusUpdate = useCallback(async (status) => {
    if (statusSavingRef.current) return; // already saving — ignore rapid repeat clicks
    // Capture the target ONCE. Everything below uses targetId, never a later-read selectedCandidate.
    const targetId = selectedCandidate;
    // OWNERSHIP GUARD: refuse to save unless the loaded details/comments belong to the candidate being actioned.
    if (!targetId || !candidateDetails || candidateDetails._id !== targetId) {
      showToast('Candidate details are still loading. Please wait a moment and try again.', 'error');
      return;
    }
    statusSavingRef.current = true;
    setStatusSaving(true);
    try {
      const updateData = {
        status,
        comments
      };
      const saved = await candidatesAPI.update(targetId, updateData);
      setCandidates(prev =>
        prev.map(c => (c._id === targetId
          ? {
              ...c,
              status,
              comments,
              // take the server's history so the "Comments Edited" badge/filter updates immediately
              commentsHistory: saved?.commentsHistory ?? c.commentsHistory,
              statusHistory: saved?.statusHistory ?? c.statusHistory
            }
          : c))
      );
      resetCommentModalState();
      showToast('Candidate status updated successfully!', 'success');
    } catch (error) {
      console.error('Failed to update status:', error);
      showToast('Failed to update status: ' + (error.response?.data?.message || error.message), 'error');
    } finally {
      statusSavingRef.current = false;
      setStatusSaving(false);
    }
  }, [comments, selectedCandidate, candidateDetails, resetCommentModalState, showToast]);

  const handleViewComments = useCallback((candidate) => {
    const vacancy = vacancies.find(v => v.itemNumber === candidate.itemNumber);
    setViewCandidateData({ candidate, vacancy });
    setShowViewCommentsModal(true);
  }, [vacancies]);

  const handleViewCommentHistory = useCallback((candidate) => {
    setCommentHistoryData(candidate);
    setShowCommentHistoryModal(true);
  }, []);

  const handleGenerateReport = useCallback(async () => {
    if (!selectedItemNumber) return;
    setAttendanceLoading(true);
    try {
      const [raters, secretariat] = await Promise.all([
        fetchRatersForVacancy(selectedItemNumber),
        fetchSecretariatForVacancy(selectedItemNumber)
      ]);
      // GET /users/raters deliberately omits _id for non-admin (secretariat)
      // callers — see its handler in routes.js, it's an intentional IDOR
      // guard, not an oversight. That means every rater object here has
      // _id === undefined, so it can't be used as this list's selection
      // key: every rater's checkbox would read/write the same "undefined"
      // entry in the Set, which is exactly why checking one checked all of
      // them. This selection is purely client-side (the PDF signatory
      // builder only ever reads name/position/designation off these
      // objects — see PDFReport.jsx), so a synthetic per-row key is both
      // sufficient and the right fix here, rather than touching that
      // security boundary.
      setAttendancePool([
        ...raters.map((u, i) => ({ ...u, roleGroup: 'Rater', _attendeeKey: `rater-${i}` })),
        ...secretariat.map((u, i) => ({ ...u, roleGroup: 'Secretariat', _attendeeKey: `secretariat-${i}` }))
      ]);
      // Nobody starts checked — presence has to be an explicit, deliberate
      // confirmation for each person, not a default that has to be undone.
      setSelectedAttendeeIds(new Set());
      setReportItemNumber(selectedItemNumber);
      setShowAttendanceModal(true);
    } finally {
      setAttendanceLoading(false);
    }
  }, [fetchRatersForVacancy, fetchSecretariatForVacancy, selectedItemNumber]);

  const closeAttendanceModal = useCallback(() => {
    setShowAttendanceModal(false);
    setAttendancePool([]);
    setSelectedAttendeeIds(new Set());
  }, []);

  const toggleAttendee = useCallback((id) => {
    setSelectedAttendeeIds(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  }, []);

  const handleConfirmAttendance = useCallback(() => {
    const selected = attendancePool.filter(u => selectedAttendeeIds.has(u._attendeeKey));
    setReportRaters(selected);
    setReportCandidateId('');
    setShowAttendanceModal(false);
    setShowReportModal(true);
  }, [attendancePool, selectedAttendeeIds]);

  const [longListPDFLoading, setLongListPDFLoading] = useState(false);
  const handleGenerateLongListPDF = useCallback(async () => {
    if (!selectedItemNumber) return;
    try {
      setLongListPDFLoading(true);
      await generateLongListPDF(selectedItemNumber, selectedPublicationRange || null);
      showToast('Longlist PDF generated successfully!', 'success');
    } catch (err) {
      console.error('Failed to generate Longlist PDF:', err);
      showToast('Failed to generate Longlist PDF: ' + err.message, 'error');
    } finally {
      setLongListPDFLoading(false);
    }
  }, [selectedItemNumber, selectedPublicationRange, showToast]);

  const handleViewVacancy = useCallback((itemNumber) => {
    const vacancy = vacancies.find(v => v.itemNumber === itemNumber);
    setVacancyDetails(vacancy);
    setShowVacancyModal(true);
  }, [vacancies]);

  const handleStatusCardClick = useCallback((status) => {
    if (statusFilter === status) {
      setStatusFilter(null);
    } else {
      setStatusFilter(status);
    }
  }, [statusFilter]);

  const openDocumentLink = useCallback((url) => {
    if (url) {
      window.open(url, '_blank', 'noopener,noreferrer');
    }
  }, []);

  const closeCommentModal = useCallback(() => {
    // Defensive backstop: the close button itself is disabled while
    // aiLoading is true (see the modal's header below), but if this ever
    // gets called anyway, minimize instead of actually closing — a real
    // close clears selectedCandidate, which is exactly what would abandon
    // the in-flight job (see the effect that watches selectedCandidate,
    // and busyTracker.js for why that's a real problem, not just a UX one).
    if (aiLoading) {
      setCommentModalMinimized(true);
      return;
    }
    latestDetailsRequestRef.current = null; // drop any still-in-flight getById
    setShowCommentModal(false);
    setCommentModalMinimized(false);
    setCommentSiblings([]);
    setCommentSiblingsLoading(false);
    setExpandedCommentSiblingIds(new Set());
    setSelectedCandidate('');
    setCandidateDetails(null);
    setComments({
      education: '',
      training: '',
      experience: '',
      eligibility: ''
    });
    setAiDraft(null);
    setAiDraftEvaluatedAt(null);
    setAiError('');
    setAiLoading(false);
  }, [aiLoading, setSelectedCandidate]);

  // Hides the Update Status modal WITHOUT touching selectedCandidate, so
  // the AI evaluation's document-fetch loop and Gemini-polling interval —
  // both tied to selectedCandidate staying put — keep running exactly as
  // if the modal were still open. Pairs with the floating indicator
  // rendered near the bottom of this component while minimized.
  const minimizeCommentModal = useCallback(() => {
    setCommentModalMinimized(true);
  }, []);

  const restoreCommentModal = useCallback(() => {
    setCommentModalMinimized(false);
  }, []);

  const closeViewCommentsModal = useCallback(() => {
    setShowViewCommentsModal(false);
    setViewCandidateData(null);
  }, []);

  const closeReportModal = useCallback(() => {
    setShowReportModal(false);
    setReportCandidateId('');
    setReportItemNumber('');
  }, []);

  const closeVacancyModal = useCallback(() => {
    setShowVacancyModal(false);
    // When opened from within the Update Status modal (showCommentModal
    // still true), vacancyDetails is also what that modal's Position card
    // reads from — clearing it here would blank that card out from under
    // the still-open parent. Only clear it when Vacancy Details was opened
    // standalone (from the candidates table).
    if (!showCommentModal) {
      setVacancyDetails(null);
    }
  }, [showCommentModal]);

  const closeCompetenciesModal = useCallback(() => {
    setShowCompetenciesModal(false);
    setCompetencies([]);
    setGroupedCompetencies({
      basic: [],
      organizational: [],
      leadership: [],
      minimum: []
    });
  }, []);

  const closeCommentHistoryModal = useCallback(() => {
    setShowCommentHistoryModal(false);
    setCommentHistoryData(null);
  }, []);

  const openGovtEmpModal = useCallback(async (candidate, aiSuggestion = null) => {
    setGovtEmpCandidate(candidate);
    setGovtEmpSiblings([]); // clear while loading siblings
    // Always init the form from THIS candidate's own saved DB data only.
    // NEVER pre-fill from another candidate's record or pending state.
    const saved = {
      agency:            candidate.governmentEmployment?.agency            || '',
      position:          candidate.governmentEmployment?.position          || '',
      status:            candidate.governmentEmployment?.status            || '',
      employmentPeriod:  candidate.governmentEmployment?.employmentPeriod  || '',
      employmentEndDate: candidate.governmentEmployment?.employmentEndDate
                           ? candidate.governmentEmployment.employmentEndDate.toString().slice(0, 10)
                           : '',
      preAssessmentExam: candidate.governmentEmployment?.preAssessmentExam || '',
      remarks:           candidate.governmentEmployment?.remarks           || ''
    };

    // An AI suggestion (from the AI evaluation draft — see applyAiGovtEmployment)
    // only ever fills fields the Secretariat hasn't already saved a value
    // for — it never overwrites a verified human-entered value. This now
    // includes preAssessmentExam: it turned out to be a plain more/less-
    // than-6-months duration computation from real start/end dates (done
    // in applyAiGovtEmployment with actual JS Date math, not left to
    // Gemini), not the procedural judgment call it was first assumed to
    // be — handleSaveGovtEmp still requires the Secretariat to have a
    // value selected before saving, whether that came from AI or by hand,
    // and the banner below makes clear it still needs a look before saving.
    let form = saved;
    let filledFromAi = false;
    if (aiSuggestion) {
      form = {
        agency:            saved.agency            || aiSuggestion.agency            || '',
        position:          saved.position          || aiSuggestion.position          || '',
        status:            saved.status            || aiSuggestion.status            || '',
        employmentPeriod:  saved.employmentPeriod   || aiSuggestion.employmentPeriod   || '',
        employmentEndDate: saved.employmentEndDate  || aiSuggestion.employmentEndDate  || '',
        preAssessmentExam: saved.preAssessmentExam  || aiSuggestion.preAssessmentExam  || '',
        remarks:           saved.remarks            || aiSuggestion.remarks           || ''
      };
      filledFromAi = Object.keys(form).some(key => form[key] && !saved[key]);
    }
    setGovtEmpForm(form);
    setGovtEmpAiFilled(filledFromAi);
    setShowGovtEmpModal(true);
    // Use candidatesAPI.getSiblings (shared axios instance — correct baseURL + authToken).
    // Fall back to selectedPublicationRangeRef if candidate.publicationRangeId is absent.
    const pubRangeId = candidate.publicationRangeId || selectedPublicationRangeRef.current;
    if (pubRangeId) {
      setGovtEmpSiblingsLoading(true);
      try {
        const siblings = await candidatesAPI.getSiblings(
          candidate.fullName,
          candidate._id,
          pubRangeId
        );
        setGovtEmpSiblings(siblings);
      } catch {
        // Non-fatal: modal still works, propagation panel just stays empty
      } finally {
        setGovtEmpSiblingsLoading(false);
      }
    }
  }, []);

  // Converts the AI evaluation's raw government-employment finding (agency,
  // position, status, and either "ongoing" or a specific end date — see
  // aiEvaluation.js) into the modal's employmentPeriod bucket. Deliberately
  // done here with a real JS Date rather than asking Gemini to classify
  // "present" vs "within_2_years" itself: that bucketing depends on TODAY's
  // date, which the model has no reliable way to reason about precisely.
  // Declared AFTER openGovtEmpModal (not near the other applyAi* helpers
  // above) because it depends on openGovtEmpModal — a useCallback's
  // dependency array is evaluated on every render in source order, so
  // referencing it before its own declaration line throws a temporal-
  // dead-zone ReferenceError ("Cannot access ... before initialization").
  const applyAiGovtEmployment = useCallback(() => {
    const g = aiDraft?.governmentEmployment;
    if (!g?.detected) return;

    // selectedCandidate is only the candidate's _id string (see its
    // useState above) — openGovtEmpModal needs the full candidate object
    // (it reads .fullName, ._id, .publicationRangeId, .governmentEmployment
    // off of it). Passing the bare id string through here previously made
    // every one of those reads silently evaluate to undefined, which is
    // exactly what produced the "/candidates/undefined" CastErrors on both
    // the sibling lookup and the save.
    const candidateObj = candidates.find(c => c._id === selectedCandidate);
    if (!candidateObj) return;

    // The "within last 2 years" window is relative to the ITEM's
    // publication end date, not to today — the same reference point the
    // modal's own manual audit check (further down, comparing
    // govtEmpForm.employmentEndDate against pubEndDate) already uses. Using
    // "today" here would give a different, wrong answer for anything
    // evaluated well after a publication closed, and would disagree with
    // that audit check the moment the Secretariat actually opens the form.
    const pubRangeId = candidateObj.publicationRangeId || selectedPublicationRangeRef.current;
    const referenceDate = publicationRanges.find(r => r._id === pubRangeId)?.endDate
      ? new Date(publicationRanges.find(r => r._id === pubRangeId).endDate)
      : null;

    let employmentPeriod = '';
    let employmentEndDate = '';
    if (g.isOngoing) {
      employmentPeriod = 'present';
    } else if (g.employmentEndDate && referenceDate) {
      const end = new Date(g.employmentEndDate);
      if (!Number.isNaN(end.getTime())) {
        const twoYearsBeforeReference = new Date(referenceDate);
        twoYearsBeforeReference.setFullYear(twoYearsBeforeReference.getFullYear() - 2);
        if (end >= twoYearsBeforeReference && end <= referenceDate) {
          employmentPeriod = 'within_2_years';
          employmentEndDate = g.employmentEndDate;
        }
        // Outside that window — leave employmentPeriod unset; agency/
        // position/status still carry through below for reference.
      }
    }
    // No publication range found for this candidate at all — there's no
    // reference date to measure "within 2 years" against, so this is
    // deliberately left unset rather than guessed against today's date.

    // Duration-based suggestion for "In Consideration of Pre-Assessment
    // Examination" (more_than_6_months / less_than_6_months). This is a
    // plain date computation once a start date is known — not a policy
    // judgment — so it's safe to suggest, same as employmentPeriod above.
    // Computed here with real JS Dates rather than trusting Gemini's own
    // month arithmetic, for the same reason employmentPeriod is.
    let preAssessmentExam = '';
    if (g.employmentStartDate) {
      const start = new Date(g.employmentStartDate);
      const end = g.isOngoing ? new Date() : (g.employmentEndDate ? new Date(g.employmentEndDate) : null);
      if (!Number.isNaN(start.getTime()) && end && !Number.isNaN(end.getTime()) && end >= start) {
        const totalMonths = (end.getFullYear() - start.getFullYear()) * 12 + (end.getMonth() - start.getMonth());
        preAssessmentExam = totalMonths >= 6 ? 'more_than_6_months' : 'less_than_6_months';
      }
    }

    openGovtEmpModal(candidateObj, {
      agency: g.agency || '',
      position: g.position || '',
      // "Not Stated" is a schema-only sentinel (Gemini's structured output
      // rejects an empty string as an enum value) — translate it back to ''
      // here, since that's what the form's own status enum actually uses.
      status: (g.status && g.status !== 'Not Stated') ? g.status : '',
      employmentPeriod,
      employmentEndDate,
      preAssessmentExam,
      remarks: g.evidence ? `AI-detected from documents: ${g.evidence}` : ''
    });
  }, [aiDraft, selectedCandidate, candidates, publicationRanges, openGovtEmpModal]);

  const closeGovtEmpModal = useCallback(() => {
    setShowGovtEmpModal(false);
    setGovtEmpCandidate(null);
    setGovtEmpSiblings([]);
    setGovtEmpSiblingsLoading(false);
    setGovtEmpAiFilled(false);
    setPropagateToSiblings(true);
    setGovtEmpOverwriteConfirm(null);
    setGovtEmpForm({ agency: '', position: '', status: '', employmentPeriod: '', employmentEndDate: '', preAssessmentExam: '', remarks: '' });
  }, []);

  const performGovtEmpSave = useCallback(async () => {
    if (!govtEmpCandidate) return;
    // Determine if the form has any employment data at all.
    // A completely empty form is a valid "clear this record" save — no field is required in that case.
    const formIsEmpty = !govtEmpForm.agency && !govtEmpForm.position && !govtEmpForm.status &&
                        !govtEmpForm.employmentPeriod && !govtEmpForm.employmentEndDate &&
                        !govtEmpForm.preAssessmentExam && !govtEmpForm.remarks;
    // Validate: preAssessmentExam required only when actual employment data is being entered
    if (!formIsEmpty && !govtEmpForm.preAssessmentExam) {
      showToast('Please select an option for "In Consideration of Pre-Assessment Examination" before saving.', 'error');
      return;
    }
    // Validate: employmentEndDate required when Within Last 2 Years
    if (govtEmpForm.employmentPeriod === 'within_2_years' && !govtEmpForm.employmentEndDate) {
      showToast('Employment End Date is required when "Within Last 2 Years" is selected.', 'error');
      return;
    }
    setGovtEmpOverwriteConfirm(null); // clear any confirmation UI that led here
    setGovtEmpLoading(true);
    try {
      const updated = await candidatesAPI.update(govtEmpCandidate._id, {
        governmentEmployment: govtEmpForm
      });

      // Government employment is a fact about the PERSON, not the specific
      // application — when checked (default on, see propagateToSiblings
      // above), the same save is applied to every OTHER item this same
      // person applied to within this publication range too, not just the
      // one record the modal happened to be opened from. Siblings are
      // matched by full name within the same publication range (the exact
      // same identity match the sibling panel above already relies on),
      // so this deliberately does NOT reach across different publication
      // ranges/years, where a name match is far less certain to be the
      // same actual person.
      let propagatedCount = 0;
      if (propagateToSiblings && govtEmpSiblings.length > 0) {
        const results = await Promise.allSettled(
          govtEmpSiblings.map(sib =>
            candidatesAPI.update(sib._id, { governmentEmployment: govtEmpForm })
          )
        );
        const updatedSiblings = new Map();
        results.forEach((r, i) => {
          if (r.status === 'fulfilled') {
            updatedSiblings.set(govtEmpSiblings[i]._id, r.value.governmentEmployment);
            propagatedCount++;
          }
        });
        if (updatedSiblings.size > 0) {
          setCandidates(prev =>
            prev.map(c => updatedSiblings.has(c._id) ? { ...c, governmentEmployment: updatedSiblings.get(c._id) } : c)
          );
        }
        const failedCount = results.length - propagatedCount;
        if (failedCount > 0) {
          showToast(`Saved, but ${failedCount} other application${failedCount > 1 ? 's' : ''} could not be updated — open ${failedCount > 1 ? 'them' : 'it'} individually to retry.`, 'error');
        }
      }

      // Reflect the save in local candidates list immediately
      setCandidates(prev =>
        prev.map(c =>
          c._id === govtEmpCandidate._id
            ? { ...c, governmentEmployment: updated.governmentEmployment }
            : c
        )
      );
      // If data was saved (non-empty), remove this candidate — and any
      // siblings just propagated to — from the Review badge set, since
      // they now have their own govt emp record. If cleared (empty save),
      // the badge would re-appear on next load if data still exists
      // elsewhere -- which is correct.
      const savedHasData = updated.governmentEmployment &&
        (updated.governmentEmployment.agency || updated.governmentEmployment.position ||
         updated.governmentEmployment.status || updated.governmentEmployment.preAssessmentExam);
      if (savedHasData) {
        setReviewBadgeIds(prev => {
          const next = new Set(prev);
          next.delete(govtEmpCandidate._id);
          if (propagateToSiblings) govtEmpSiblings.forEach(sib => next.delete(sib._id));
          return next;
        });
      }
      showToast(
        propagatedCount > 0
          ? `Government employment details saved and applied to ${propagatedCount} other application${propagatedCount > 1 ? 's' : ''}.`
          : 'Government employment details saved.',
        'success'
      );
      closeGovtEmpModal();
    } catch (err) {
      showToast('Failed to save: ' + (err.response?.data?.message || err.message), 'error');
    } finally {
      setGovtEmpLoading(false);
    }
  }, [govtEmpCandidate, govtEmpForm, govtEmpSiblings, propagateToSiblings, closeGovtEmpModal, showToast]);

  // The button in the modal calls THIS, not performGovtEmpSave directly.
  // Runs the same field validations up front (so an invalid form never
  // gets as far as a confirmation dialog), then checks whether saving
  // would overwrite EXISTING, DIFFERENT government employment data —
  // either on the record being edited, or on any sibling this save would
  // propagate to. If so, it stops here and shows that overwrite explicitly
  // for confirmation instead of saving; performGovtEmpSave only actually
  // runs once there's nothing to conflict with, or the Secretariat has
  // explicitly confirmed the overwrite.
  const handleSaveGovtEmp = useCallback(() => {
    if (!govtEmpCandidate) return;

    const formIsEmpty = !govtEmpForm.agency && !govtEmpForm.position && !govtEmpForm.status &&
                        !govtEmpForm.employmentPeriod && !govtEmpForm.employmentEndDate &&
                        !govtEmpForm.preAssessmentExam && !govtEmpForm.remarks;
    if (!formIsEmpty && !govtEmpForm.preAssessmentExam) {
      showToast('Please select an option for "In Consideration of Pre-Assessment Examination" before saving.', 'error');
      return;
    }
    if (govtEmpForm.employmentPeriod === 'within_2_years' && !govtEmpForm.employmentEndDate) {
      showToast('Employment End Date is required when "Within Last 2 Years" is selected.', 'error');
      return;
    }

    const existingPrimary = govtEmpCandidate.governmentEmployment;
    const primaryHasConflict = hasMeaningfulGovtEmpData(existingPrimary) && govtEmpDataDiffers(existingPrimary, govtEmpForm);

    const conflictingSiblings = propagateToSiblings
      ? govtEmpSiblings.filter(sib =>
          hasMeaningfulGovtEmpData(sib.governmentEmployment) && govtEmpDataDiffers(sib.governmentEmployment, govtEmpForm)
        )
      : [];

    if (primaryHasConflict || conflictingSiblings.length > 0) {
      setGovtEmpOverwriteConfirm({ primaryHasConflict, conflictingSiblings });
      return;
    }

    performGovtEmpSave();
  }, [govtEmpCandidate, govtEmpForm, govtEmpSiblings, propagateToSiblings, performGovtEmpSave, showToast]);

  const handleExportCSV = useCallback(async () => {
    try {
      await candidatesAPI.exportCSV({
        itemNumber: selectedItemNumber,
        assignment: selectedAssignment,
        position: selectedPosition
      });
      showToast('CSV exported successfully!', 'success');
    } catch (error) {
      console.error('Export error:', error);
      showToast('Failed to export CSV: ' + error.message, 'error');
    }
  }, [selectedItemNumber, selectedAssignment, selectedPosition, showToast]);

  const handleExportSummaryCSV = useCallback(async () => {
    try {
      await candidatesAPI.exportSummaryCSV();
      showToast('Summary CSV exported successfully!', 'success');
    } catch (error) {
      console.error('Export error:', error);
      showToast('Failed to export summary CSV: ' + error.message, 'error');
    }
  }, [showToast]);

  const loadAssignmentSummaryData = useCallback(async () => {
    setSummaryLoading(true);
    try {
      // 1. Get all active (non-archived) publication ranges
      const activeRanges = await publicationRangesAPI.getActive();

      // 2. For each active range, load vacancies and filter by this user's assignment scope
      let allVacancies = [];
      for (const range of activeRanges) {
        const rangeVacancies = await vacanciesAPI.getByPublicationRange(range._id, false);
        const filtered = filterVacanciesByAssignment(rangeVacancies, user);
        allVacancies = allVacancies.concat(filtered);
      }

      // Deduplicate vacancies by _id
      allVacancies = Array.from(new Map(allVacancies.map(v => [v._id, v])).values());

      if (allVacancies.length === 0) {
        setSummaryData([]);
        return;
      }

      // 3. Load candidates for all vacancies — one batch request instead of
      // firing one GET per item number in parallel (a Secretariat with
      // broad assignment scope could have dozens of items, meaning dozens
      // of simultaneous round-trips just to build this one summary).
      const allItemNumbers = allVacancies.map(v => v.itemNumber);
      const allCandidates = await candidatesAPI.getByItemNumbers(allItemNumbers, false);

      // 4. Build summary grouped by assignment
      const summaryMap = {};
      allVacancies.forEach(v => {
        if (!summaryMap[v.assignment]) {
          summaryMap[v.assignment] = { assignment: v.assignment, positions: {}, totalVacancies: 0 };
        }
        if (!summaryMap[v.assignment].positions[v.position]) {
          summaryMap[v.assignment].positions[v.position] = { position: v.position, itemNumbers: [] };
        }
        summaryMap[v.assignment].positions[v.position].itemNumbers.push(v.itemNumber);
        summaryMap[v.assignment].totalVacancies++;
      });

      const result = Object.values(summaryMap).map(group => {
        const itemNums = allVacancies
          .filter(v => v.assignment === group.assignment)
          .map(v => v.itemNumber);
        const groupCandidates = allCandidates.filter(c => itemNums.includes(c.itemNumber));
        return {
          ...group,
          totalCandidates: groupCandidates.length,
          generalList: groupCandidates.filter(c => c.status === CANDIDATE_STATUS.GENERAL_LIST).length,
          longListed: groupCandidates.filter(c => c.status === CANDIDATE_STATUS.LONG_LIST).length,
          forReview: groupCandidates.filter(c => c.status === CANDIDATE_STATUS.FOR_REVIEW).length,
          disqualified: groupCandidates.filter(c => c.status === CANDIDATE_STATUS.DISQUALIFIED).length,
          lateApplicant: groupCandidates.filter(c => c.isLateApplicant).length,
          positions: Object.values(group.positions).map(pos => {
            const posCandidates = allCandidates.filter(c => pos.itemNumbers.includes(c.itemNumber));
            return {
              ...pos,
              totalCandidates: posCandidates.length,
              generalList: posCandidates.filter(c => c.status === CANDIDATE_STATUS.GENERAL_LIST).length,
              longListed: posCandidates.filter(c => c.status === CANDIDATE_STATUS.LONG_LIST).length,
              forReview: posCandidates.filter(c => c.status === CANDIDATE_STATUS.FOR_REVIEW).length,
              disqualified: posCandidates.filter(c => c.status === CANDIDATE_STATUS.DISQUALIFIED).length,
              lateApplicant: posCandidates.filter(c => c.isLateApplicant).length,
            };
          }),
        };
      }).sort((a, b) => a.assignment.localeCompare(b.assignment));

      setSummaryData(result);
    } catch (error) {
      console.error('Failed to load assignment summary:', error);
      showToast('Failed to load assignment summary', 'error');
      setSummaryData([]);
    } finally {
      setSummaryLoading(false);
    }
  }, [filterVacanciesByAssignment, user, showToast]);

  // ─── Position Statistics: fully independent system-wide data fetch ──────────
  // Fetches ALL active vacancies, ALL active candidates, ALL secretariat users,
  // and ALL publication ranges in one go. Completely decoupled from the main
  // table filters so it always reflects the live state of the whole system.
  const loadPositionStats = useCallback(async () => {
    setPosStatsLoading(true);
    setPosStatsError('');
    try {
      // Parallel fetch: all active vacancies, all non-archived pub ranges,
      // all secretariat users, and all candidates system-wide.
      const [allVacanciesRaw, allPubRanges, allSecretariats, allCandidatesRaw] = await Promise.all([
        vacanciesAPI.getAll(),
        publicationRangesAPI.getAll(false), // active only
        usersAPI.getSecretariats(),
        candidatesAPI.getAll(),
      ]);
      // Only non-archived vacancies matter for active positions
      const activeVacancies = allVacanciesRaw.filter(v => !v.isArchived);
      const activeCandidates = allCandidatesRaw.filter(c => !c.isArchived);
      setPosStatsAllVacancies(activeVacancies);
      setPosStatsAllCandidates(activeCandidates);
      setPosStatsSecretariats(allSecretariats);
      setPosStatsPubRanges(allPubRanges);
    } catch (err) {
      console.error('Failed to load position statistics:', err);
      setPosStatsError('Failed to load statistics. Please try again.');
    } finally {
      setPosStatsLoading(false);
    }
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  // ─── Initial load + showArchivedRanges toggle ────────────────────────────
  // All three load callbacks are stable ([] deps) so this effect only ever
  // re-runs when showArchivedRanges genuinely toggles — never after a
  // candidate update or any other state change.
  useEffect(() => {
    const init = async () => {
      await loadPublicationRanges();
      if (!selectedPublicationRangeRef.current) {
        await loadAllActiveVacancies();
      } else {
        await loadDataForPublicationRange();
      }
    };
    init();
  }, [showArchivedRanges, loadPublicationRanges, loadAllActiveVacancies, loadDataForPublicationRange]);
  // All three callbacks are [] deps so adding them here is safe — they never change.

  // ─── Publication range selection change ──────────────────────────────────
  // loadDataForPublicationRange is [] deps so listing it here is safe.
  useEffect(() => {
    if (isInitialMount.current) {
      isInitialMount.current = false;
      return;
    }
    loadDataForPublicationRange();
  }, [selectedPublicationRange, loadDataForPublicationRange]);

  // ─── Populate dropdowns when vacancies change ───────────────────────────
  // This effect ONLY manages dropdown options and restores persisted selections.
  // It does NOT trigger candidate loading — that is handled by loadCandidatesByFilters
  // which is called directly from the vacancy loaders after setVacancies.
  // loadCandidatesByFilters is stable (zero deps) so safe to list here.
  useEffect(() => {
    if (vacancies.length > 0) {
      const uniqueAssignments = [...new Set(vacancies.map(v => v.assignment))].filter(Boolean).sort();
      setAssignments(uniqueAssignments);

      if (selectedAssignment && uniqueAssignments.includes(selectedAssignment)) {
        const filteredVacancies = vacancies.filter(v => v.assignment === selectedAssignment);
        const uniquePositions   = [...new Set(filteredVacancies.map(v => v.position))].filter(Boolean).sort();
        setPositions(uniquePositions);

        if (selectedPosition && uniquePositions.includes(selectedPosition)) {
          const positionVacancies = filteredVacancies.filter(v => v.position === selectedPosition);
          const uniqueItemNumbers = [...new Set(positionVacancies.map(v => v.itemNumber))].filter(Boolean).sort();
          setItemNumbers(uniqueItemNumbers);

          if (selectedItemNumber && uniqueItemNumbers.includes(selectedItemNumber)) {
            // Restore persisted item-number selection — load its candidates
            loadCandidatesByFilters();
          } else {
            setSelectedItemNumber('');
            setSelectedCandidate('');
            setCandidates([]);
            previousFilters.current = null;
            setCandidateDetails(null);
            setVacancyDetails(null);
          }
        } else {
          setSelectedPosition('');
          setSelectedItemNumber('');
          setSelectedCandidate('');
          setCandidates([]);
            previousFilters.current = null;
          setCandidateDetails(null);
          setVacancyDetails(null);
        }
      } else {
        setSelectedAssignment('');
        setSelectedPosition('');
        setSelectedItemNumber('');
        setSelectedCandidate('');
        setPositions([]);
        setItemNumbers([]);
        setCandidates([]);
            previousFilters.current = null;
        setCandidateDetails(null);
        setVacancyDetails(null);
      }
    } else if (vacancies.length === 0) {
      setAssignments([]);
      setPositions([]);
      setItemNumbers([]);
      setCandidates([]);
            previousFilters.current = null;
      setSelectedAssignment('');
      setSelectedPosition('');
      setSelectedItemNumber('');
      setSelectedCandidate('');
      setCandidateDetails(null);
      setVacancyDetails(null);
    }
  // loadCandidatesByFilters is stable ([] deps) — safe to include without causing loops
  }, [vacancies, selectedAssignment, selectedPosition, selectedItemNumber,
      loadCandidatesByFilters, setSelectedAssignment, setSelectedPosition,
      setSelectedItemNumber, setSelectedCandidate]);

  // Validate selected candidate still exists after filter/vacancy changes
  // NOTE: Do NOT call loadCandidateDetails here — it causes a reload loop every time
  // setCandidates is called (e.g. after handleStatusUpdate). Details are loaded
  // directly in the Update button onClick and in loadCandidatesByFilters.
  useEffect(() => {
    if (candidates.length > 0 && selectedCandidate) {
      if (!candidates.find(c => c._id === selectedCandidate)) {
        setSelectedCandidate('');
        setCandidateDetails(null);
        setComments({
          education: '',
          training: '',
          experience: '',
          eligibility: ''
        });
      }
    }
  }, [candidates, selectedCandidate, setSelectedCandidate]);

  // STEP 7: Add Modal Focus Management
  useEffect(() => {
    // showCommentModal deliberately stays true while the Update Status
    // modal is minimized (see minimizeCommentModal) — the AI evaluation
    // and its effects are tied to selectedCandidate staying set, not to
    // whether the modal is visually showing. Scroll-locking has no such
    // requirement, so it needs its own check: (showCommentModal &&
    // !commentModalMinimized) is "the modal is actually covering the
    // screen right now", which is the only time the page underneath
    // should be prevented from scrolling.
    const anyModalOpen = (showCommentModal && !commentModalMinimized) || showViewCommentsModal || 
                         showReportModal || showVacancyModal || 
                         showCompetenciesModal || showCommentHistoryModal ||
                         showAttendanceModal;
                         
    if (anyModalOpen) {
      document.body.style.overflow = 'hidden';
      return () => {
        document.body.style.overflow = 'unset';
      };
    }
  }, [showCommentModal, commentModalMinimized, showViewCommentsModal, showReportModal, 
      showVacancyModal, showCompetenciesModal, showCommentHistoryModal,
      showAttendanceModal]);

  // Auto-collapse filter panel using IntersectionObserver on a sentinel element.
  // This avoids the scroll-position feedback loop where collapsing the panel
  // shifts the layout, changes window.scrollY, and re-triggers the handler.
  // IntersectionObserver is based on element visibility — immune to layout shifts.
  const sentinelRef = useRef(null);

  useEffect(() => {
    const sentinel = sentinelRef.current;
    if (!sentinel) return;

    const observer = new IntersectionObserver(
      ([entry]) => {
        // Sentinel is visible  → user is near top → expand
        // Sentinel is hidden   → user scrolled past it → collapse
        setIsFiltersExpanded(entry.isIntersecting);
      },
      { threshold: 0, rootMargin: '0px' }
    );

    observer.observe(sentinel);
    return () => observer.disconnect();
  }, []);

  if (loading) {
    return (
      <div className="flex items-center justify-center h-64">
        <div className="animate-spin rounded-full h-32 w-32 border-b-2 border-gray-900"></div>
      </div>
    );
  }

  const currentPublicationRange = publicationRanges.find(r => r._id === selectedPublicationRange);

  return (
    <div className="min-h-screen bg-gradient-to-br from-blue-50 via-white to-indigo-50">
      {/* Header */}
      <div className="sticky top-14 z-40 py-1">
        <div className="max-w-7xl mx-auto px-4">
          <div className="bg-white shadow-sm border border-gray-200 rounded-xl px-4 py-2.5 flex items-center justify-between gap-3">

            {/* Brand */}
            <div className="flex items-center gap-2.5 shrink-0">
              <div className="w-8 h-8 bg-gradient-to-br from-green-500 to-emerald-600 rounded-lg flex items-center justify-center shadow-sm">
                <svg className="w-4 h-4 text-white" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2m-3 7h3m-3 4h3m-6-4h.01M9 16h.01" />
                </svg>
              </div>
              <div className="leading-tight">
                <p className="text-sm font-bold text-gray-900">Secretariat</p>
                <p className="text-xs text-gray-400">{user.name}</p>
              </div>
            </div>

            {/* Action buttons — deliberately kept to one line via horizontal
                scroll rather than flex-wrap. With this many buttons, wrapping
                to a second row happens the moment the viewport gets even
                slightly narrower than "just enough" — a scrollable single
                line stays visually stable regardless of window width, at the
                cost of a thin scrollbar (or a two-finger swipe on trackpads/
                touch) to reach the later buttons on smaller screens. */}
            <div className="flex items-center gap-1.5 flex-nowrap overflow-x-auto pb-0.5 min-w-0 [scrollbar-width:thin]">

              {/* Item-number-gated buttons */}
              {selectedItemNumber && (
                <>
                  <button onClick={handleExportCSV} aria-label="Export CSV"
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold text-white transition-all hover:opacity-90 active:scale-95 shrink-0"
                    style={{ background: 'linear-gradient(135deg,#2563eb,#4f46e5)' }}>
                    <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 10v6m0 0l-3-3m3 3l3-3m2 8H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z" /></svg>
                    Export CSV
                  </button>

                  <button onClick={handleGenerateReport} aria-label="Generate Report" disabled={attendanceLoading}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold text-white transition-all hover:opacity-90 active:scale-95 shrink-0 disabled:opacity-60 disabled:cursor-not-allowed"
                    style={{ background: 'linear-gradient(135deg,#059669,#10b981)' }}>
                    <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z" /></svg>
                    {attendanceLoading ? 'Loading…' : 'Generate Report'}
                  </button>

                  <button
                    onClick={handleGenerateLongListPDF}
                    disabled={longListPDFLoading}
                    aria-label="Generate Longlist PDF"
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold text-white transition-all hover:opacity-90 active:scale-95 shrink-0 disabled:opacity-60 disabled:cursor-not-allowed"
                    style={{ background: 'linear-gradient(135deg,#b45309,#d97706)' }}>
                    {longListPDFLoading ? (
                      <><div className="w-3.5 h-3.5 border-2 border-white border-t-transparent rounded-full animate-spin" />Generating…</>
                    ) : (
                      <>
                        <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2m-6 9l2 2 4-4" /></svg>
                        Longlist PDF
                      </>
                    )}
                  </button>

                  <button onClick={() => { setShowAssignmentSummary(true); loadAssignmentSummaryData(); }} aria-label="Assignment Summary"
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold text-white transition-all hover:opacity-90 active:scale-95 shrink-0"
                    style={{ background: 'linear-gradient(135deg,#0891b2,#06b6d4)' }}>
                    <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 19v-6a2 2 0 00-2-2H5a2 2 0 00-2 2v6a2 2 0 002 2h2a2 2 0 002-2zm0 0V9a2 2 0 012-2h2a2 2 0 012 2v10m-6 0a2 2 0 002 2h2a2 2 0 002-2m0 0V5a2 2 0 012-2h2a2 2 0 012 2v14a2 2 0 01-2 2h-2a2 2 0 01-2-2z" /></svg>
                    Assignment Summary
                  </button>

                  {/* Divider */}
                  <div className="w-px h-5 bg-gray-200 mx-0.5 shrink-0" />
                </>
              )}

              {/* Always-visible buttons */}
              <button onClick={handleExportSummaryCSV} aria-label="Export All Summary"
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold text-white transition-all hover:opacity-90 active:scale-95 shrink-0"
                style={{ background: 'linear-gradient(135deg,#7c3aed,#a855f7)' }}>
                <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 17v-2m3 2v-4m3 4v-6m2 10H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z" /></svg>
                Export All
              </button>

              <button onClick={() => { setShowPositionStats(true); loadPositionStats(); }} aria-label="Position Statistics"
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold text-white transition-all hover:opacity-90 active:scale-95 shrink-0"
                style={{ background: 'linear-gradient(135deg,#0f766e,#14b8a6)' }}>
                <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M16 8v8m-4-5v5m-4-2v2m-2 4h12a2 2 0 002-2V6a2 2 0 00-2-2H6a2 2 0 00-2 2v12a2 2 0 002 2z" /></svg>
                Position Stats
              </button>

              <button onClick={() => setShowCesTool(true)} aria-label="CES Tool"
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold text-white transition-all hover:opacity-90 active:scale-95 shrink-0"
                style={{ background: 'linear-gradient(135deg,#1d4ed8,#3b82f6)' }}>
                <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 17v-2m3 2v-4m3 4v-6m2 10H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z" /></svg>
                CES Tool
              </button>

              <button onClick={() => setShowAdvanceList(true)} aria-label="Advance List Tool"
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold text-white transition-all hover:opacity-90 active:scale-95 shrink-0"
                style={{ background: 'linear-gradient(135deg,#0e7490,#06b6d4)' }}>
                Advance List
              </button>

              <button onClick={() => setShowCBSManual(true)} aria-label="CBS Manual"
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold text-white transition-all hover:opacity-90 active:scale-95 shrink-0"
                style={{ background: 'linear-gradient(135deg,#d97706,#f59e0b)' }}>
                <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 6.253v13m0-13C10.832 5.477 9.246 5 7.5 5S4.168 5.477 3 6.253v13C4.168 18.477 5.754 18 7.5 18s3.332.477 4.5 1.253m0-13C13.168 5.477 14.754 5 16.5 5c1.747 0 3.332.477 4.5 1.253v13C19.832 18.477 18.247 18 16.5 18c-1.746 0-3.332.477-4.5 1.253" /></svg>
                CBS Manual
              </button>

              <div className="w-px h-5 bg-gray-200 mx-0.5 shrink-0" />

              <button onClick={() => { setShowChangePassword(true); setCpError(''); setCpSuccess(''); setCpCurrentPwd(''); setCpNewPwd(''); setCpConfirmPwd(''); }} aria-label="Change Password"
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold text-white transition-all hover:opacity-90 active:scale-95 shrink-0"
                style={{ background: 'linear-gradient(135deg,#475569,#64748b)' }}>
                <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 7a2 2 0 012 2m4 0a6 6 0 01-7.743 5.743L11 17H9v2H7v2H4a1 1 0 01-1-1v-2.586a1 1 0 01.293-.707l5.964-5.964A6 6 0 1121 9z" /></svg>
                Change Password
              </button>

            </div>
          </div>
        </div>
      </div>             

      {/* Sentinel for IntersectionObserver — sits just below the sticky header.
           When this element scrolls out of view the filter panel auto-collapses;
           when it scrolls back into view the panel re-expands. Zero height so it
           never affects layout. */}
      <div ref={sentinelRef} aria-hidden="true" style={{ height: 0, overflow: 'hidden' }} />

      {/* Main Content */}
      <div className="max-w-7xl mx-auto px-4 pb-6">
        {error && (
          <div className="bg-red-100 border border-red-400 text-red-700 px-4 py-3 rounded-lg mb-6">
            {error}
          </div>
        )}

        {/* ── Smart Collapsible Filter Panel ──────────────────────────────────
     Replaces the 4 previous stacked sticky sections.
     Single sticky container: expanded = full controls,
     collapsed = slim summary bar (auto-collapses on scroll down). */}
      <div className="sticky top-[120px] z-40 pb-1">

        {/* EXPANDED PANEL */}
        {isFiltersExpanded && (
          <div className="bg-white rounded-xl shadow-lg border-2 border-gray-200 overflow-hidden">

            {/* Publication Range row */}
            <div className="bg-gradient-to-r from-purple-600 to-indigo-600 px-4 py-3">
              <div className="flex items-center gap-3">
                <div className="flex-1">
                  <label htmlFor="publication-range-select" className="block text-xs font-bold text-purple-100 mb-1">Publication Range</label>
                  <select
                    id="publication-range-select"
                    value={selectedPublicationRange}
                    onChange={(e) => {
                      setSelectedPublicationRange(e.target.value);
                      setSelectedAssignment('');
                      setSelectedPosition('');
                      setSelectedItemNumber('');
                      previousFilters.current = null;
                      resetListFilters();
                    }}
                    aria-label="Filter by publication range"
                    className="w-full px-3 py-2 border-2 border-purple-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-white focus:border-white bg-white text-sm font-medium shadow-sm"
                  >
                    <option value="">All Publication Ranges</option>
                    {publicationRanges.map(range => (
                      <option key={range._id} value={range._id}>
                        {range.name}
                        {range.isArchived ? ' (ARCHIVED)' : ''}
                        {range.isActive ? ' • Active' : ''}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="flex items-end gap-2 shrink-0">
                  <button
                    onClick={() => setShowArchivedRanges(!showArchivedRanges)}
                    aria-label={showArchivedRanges ? 'Hide archived publication ranges' : 'Show archived publication ranges'}
                    aria-pressed={showArchivedRanges}
                    className={`px-3 py-2 rounded-lg text-xs font-bold transition-all shadow-md ${
                      showArchivedRanges
                        ? 'bg-white text-purple-700 hover:bg-gray-100'
                        : 'bg-purple-800 text-white hover:bg-purple-900'
                    }`}
                  >
                    {showArchivedRanges ? 'Hide Archived' : 'Show Archived'}
                  </button>
                  {/* Collapse toggle */}
                  <button
                    onClick={() => setIsFiltersExpanded(false)}
                    aria-label="Collapse filter panel"
                    title="Collapse filters"
                    className="p-2 bg-white/20 hover:bg-white/30 text-white rounded-lg transition-all"
                  >
                    <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 15l7-7 7 7" />
                    </svg>
                  </button>
                </div>
              </div>
              {currentPublicationRange?.isArchived && (
                <div className="mt-2 bg-orange-100 border-l-4 border-orange-500 p-2 rounded">
                  <div className="flex items-center">
                    <svg className="w-4 h-4 text-orange-600 mr-2 shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M20 7l-8-4-8 4m16 0l-8 4m8-4v10l-8 4m0-10L4 7m8 4v10M4 7v10l8 4" />
                    </svg>
                    <div>
                      <p className="text-xs font-bold text-orange-800">Viewing Archived Publication Range</p>
                      <p className="text-xs text-orange-700">All data shown below is from the archived publication range "{currentPublicationRange.name}"</p>
                    </div>
                  </div>
                </div>
              )}
            </div>

            <div className="p-4 space-y-3">
              {/* Dropdowns row */}
              <div className="grid grid-cols-3 gap-3">
                <div>
                  <label htmlFor="assignment-select" className="block text-xs font-bold text-gray-700 mb-1">Assignment</label>
                  <select
                    id="assignment-select"
                    value={selectedAssignment}
                    onChange={(e) => {
                      // New assignment = fresh Position and Item Number choices and a clean filter slate
                      setSelectedAssignment(e.target.value);
                      setSelectedPosition('');
                      setSelectedItemNumber('');
                      setPositions([]);
                      setItemNumbers([]);
                      previousFilters.current = null;
                      resetListFilters();
                    }}
                    aria-label="Filter by assignment"
                    className="w-full px-3 py-2 border-2 border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-green-500 focus:border-green-500 bg-white text-sm font-medium shadow-sm"
                  >
                    <option value="">All Assignments</option>
                    {assignments.map(assignment => (
                      <option key={assignment} value={assignment}>{assignment}</option>
                    ))}
                  </select>
                </div>
                <div>
                  <label htmlFor="position-select" className="block text-xs font-bold text-gray-700 mb-1">Position</label>
                  <select
                    id="position-select"
                    value={selectedPosition}
                    onChange={(e) => {
                      // New position = fresh Item Number choices and a clean filter slate
                      setSelectedPosition(e.target.value);
                      setSelectedItemNumber('');
                      setItemNumbers([]);
                      previousFilters.current = null;
                      resetListFilters();
                    }}
                    aria-label="Filter by position"
                    className="w-full px-3 py-2 border-2 border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-green-500 focus:border-green-500 bg-white text-sm font-medium disabled:bg-gray-100 shadow-sm"
                    disabled={!selectedAssignment}
                  >
                    <option value="">All Positions</option>
                    {positions.map(position => (
                      <option key={position} value={position}>{position}</option>
                    ))}
                  </select>
                </div>
                <div>
                  <label htmlFor="item-number-select" className="block text-xs font-bold text-gray-700 mb-1">Item Number</label>
                  <select
                    id="item-number-select"
                    value={selectedItemNumber}
                    onChange={(e) => {
                      setSelectedItemNumber(e.target.value);
                      previousFilters.current = null;
                      resetListFilters();
                    }}
                    aria-label="Filter by item number"
                    className="w-full px-3 py-2 border-2 border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-green-500 focus:border-green-500 bg-white text-sm font-medium disabled:bg-gray-100 shadow-sm"
                    disabled={!selectedPosition}
                  >
                    <option value="">All Item Numbers</option>
                    {itemNumbers.map(itemNumber => (
                      <option key={itemNumber} value={itemNumber}>{itemNumber}</option>
                    ))}
                  </select>
                </div>
              </div>

              {/* Stats + Gender in one inline row */}
              <div className="flex items-center gap-3 flex-wrap">
                {/* Stat filter buttons */}
                {[
                  { label: 'Total', count: stats.total, status: null, base: 'border-blue-200 bg-blue-50 text-blue-800', active: 'border-blue-500 ring-2 ring-blue-300' },
                  { label: 'Long Listed', count: stats.longListed, status: CANDIDATE_STATUS.LONG_LIST, base: 'border-green-200 bg-green-50 text-green-800', active: 'border-green-500 ring-2 ring-green-300' },
                  { label: 'For Review', count: stats.forReview, status: CANDIDATE_STATUS.FOR_REVIEW, base: 'border-yellow-200 bg-yellow-50 text-yellow-800', active: 'border-yellow-500 ring-2 ring-yellow-300' },
                  { label: 'Disqualified', count: stats.disqualified, status: CANDIDATE_STATUS.DISQUALIFIED, base: 'border-red-200 bg-red-50 text-red-800', active: 'border-red-500 ring-2 ring-red-300' },
                ].map(({ label, count, status, base, active }) => (
                  <button
                    key={label}
                    onClick={() => status === null ? setStatusFilter(null) : handleStatusCardClick(status)}
                    aria-pressed={statusFilter === status}
                    aria-label={`Filter by ${label}`}
                    className={`flex items-center gap-2 px-3 py-2 rounded-lg border-2 cursor-pointer transition-all ${base} ${
                      (statusFilter === status || (status === null && statusFilter === null)) ? active : 'hover:shadow-md'
                    }`}
                  >
                    <span className="text-xl font-bold leading-none">{count}</span>
                    <span className="text-xs font-semibold leading-tight">{label}</span>
                  </button>
                ))}

                {/* Late Applicants — clickable filter button */}
                <button
                  onClick={() => setLateFilter(f => !f)}
                  aria-pressed={lateFilter}
                  aria-label="Filter by Late Applicants"
                  className={`flex items-center gap-2 px-3 py-2 rounded-lg border-2 cursor-pointer transition-all text-red-800 ${
                    lateFilter
                      ? 'border-red-500 bg-red-100 ring-2 ring-red-300'
                      : 'border-red-300 bg-red-50 hover:shadow-md'
                  }`}
                >
                  <span className="text-xl font-bold leading-none">{stats.lateCount}</span>
                  <span className="text-xs font-semibold leading-tight">Late</span>
                </button>

                {/* Comments Edited — clickable filter: candidates with at least one comment UPDATE after the initial comment */}
                <button
                  onClick={() => setCommentsEditedFilter(f => !f)}
                  aria-pressed={commentsEditedFilter}
                  aria-label="Filter by candidates with edited comments"
                  title="Candidates whose comments were updated after the initial comment (changed or cleared) — open History to verify each"
                  className={`flex items-center gap-2 px-3 py-2 rounded-lg border-2 cursor-pointer transition-all text-amber-800 ${
                    commentsEditedFilter
                      ? 'border-amber-500 bg-amber-100 ring-2 ring-amber-300'
                      : 'border-amber-300 bg-amber-50 hover:shadow-md'
                  }`}
                >
                  <span className="text-xl font-bold leading-none">{stats.commentsEditedCount}</span>
                  <span className="text-xs font-semibold leading-tight">Comments Edited</span>
                </button>

                {/* Divider */}
                <div className="w-px h-8 bg-gray-200 shrink-0" />

                {/* Gender filter pills */}
                <span className="text-xs font-bold text-gray-600 whitespace-nowrap">Gender:</span>
                {[
                  { label: `All (${genderStats.total})`, value: null, active: 'bg-gradient-to-r from-blue-600 to-indigo-600 text-white shadow-md' },
                  { label: `Male (${genderStats.male})`, value: 'Male', active: 'bg-gradient-to-r from-blue-600 to-indigo-600 text-white shadow-md' },
                  { label: `Female (${genderStats.female})`, value: 'Female', active: 'bg-gradient-to-r from-pink-600 to-rose-600 text-white shadow-md' },
                  { label: `LGBTQI+ (${genderStats.lgbtqi})`, value: 'LGBTQI+', active: 'bg-gradient-to-r from-purple-600 to-violet-600 text-white shadow-md' },
                ].map(({ label, value, active }) => (
                  <button
                    key={label}
                    onClick={() => setGenderFilter(value)}
                    aria-pressed={genderFilter === value}
                    aria-label={`Show ${label}`}
                    className={`px-3 py-1.5 rounded-lg font-medium text-xs transition-all ${
                      genderFilter === value ? active : 'bg-gray-100 text-gray-700 hover:bg-gray-200'
                    }`}
                  >
                    {label}
                  </button>
                ))}

                {/* Divider */}
                <div className="w-px h-8 bg-gray-200 shrink-0" />

                {/* Govt Employment filter pills */}
                <span className="text-xs font-bold text-gray-600 whitespace-nowrap">Govt Emp:</span>
                {[
                  { label: 'All', value: null,                  active: 'bg-gradient-to-r from-gray-600 to-slate-600 text-white shadow-md' },
                  { label: 'Present',       value: 'present',              active: 'bg-gradient-to-r from-emerald-600 to-green-600 text-white shadow-md' },
                  { label: 'Within 2 Yrs', value: 'within_2_years',       active: 'bg-gradient-to-r from-amber-500 to-yellow-500 text-white shadow-md' },
                  { label: '>6 Months',    value: 'more_than_6_months',   active: 'bg-gradient-to-r from-indigo-600 to-blue-600 text-white shadow-md' },
                  { label: '<6 Months',    value: 'less_than_6_months',   active: 'bg-gradient-to-r from-violet-600 to-purple-600 text-white shadow-md' },
                  { label: 'Has Data',     value: 'has_data',             active: 'bg-gradient-to-r from-teal-600 to-cyan-600 text-white shadow-md' },
                  { label: 'No Data',      value: 'no_data',              active: 'bg-gradient-to-r from-red-500 to-rose-500 text-white shadow-md' },
                ].map(({ label, value, active }) => (
                  <button
                    key={label}
                    onClick={() => setGovtEmpFilter(value)}
                    aria-pressed={govtEmpFilter === value}
                    aria-label={`Filter by govt employment: ${label}`}
                    className={`px-3 py-1.5 rounded-lg font-medium text-xs transition-all ${
                      govtEmpFilter === value ? active : 'bg-gray-100 text-gray-700 hover:bg-gray-200'
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>
          </div>
        )}

        {/* COLLAPSED COMPACT BAR */}
        {!isFiltersExpanded && (
          <div className="bg-white rounded-xl shadow-lg border-2 border-gray-200 px-3 py-2 flex items-center gap-3 flex-wrap">
            {/* Expand button */}
            <button
              onClick={() => setIsFiltersExpanded(true)}
              aria-label="Expand filter panel"
              className="flex items-center gap-1.5 px-3 py-1.5 bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-bold rounded-lg transition-all shadow-sm shrink-0"
            >
              <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
              </svg>
              <span>Filters</span>
            </button>

            {/* Breadcrumb trail of active filters */}
            <div className="flex items-center gap-1 text-xs text-gray-600 flex-1 min-w-0 overflow-hidden">
              {[
                currentPublicationRange?.name || 'All Ranges',
                selectedAssignment || null,
                selectedPosition || null,
                selectedItemNumber || null,
              ].filter(Boolean).map((crumb, i, arr) => (
                <React.Fragment key={i}>
                  {i > 0 && (
                    <svg className="w-3 h-3 text-gray-400 shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5l7 7-7 7" />
                    </svg>
                  )}
                  <span className={`truncate ${i === 0 ? 'font-semibold text-purple-700' : i === arr.length - 1 ? 'font-bold text-gray-900' : 'text-gray-600'}`}>
                    {crumb}
                  </span>
                </React.Fragment>
              ))}
            </div>

            {/* Mini stat pills */}
            <div className="flex items-center gap-1 shrink-0">
              {[
                { label: `All ${stats.total}`, status: null, cls: 'bg-blue-100 text-blue-800', ring: 'ring-2 ring-blue-400' },
                { label: `✓ ${stats.longListed}`, status: CANDIDATE_STATUS.LONG_LIST, cls: 'bg-green-100 text-green-800', ring: 'ring-2 ring-green-400' },
                { label: `⚠ ${stats.forReview}`, status: CANDIDATE_STATUS.FOR_REVIEW, cls: 'bg-yellow-100 text-yellow-800', ring: 'ring-2 ring-yellow-400' },
                { label: `✕ ${stats.disqualified}`, status: CANDIDATE_STATUS.DISQUALIFIED, cls: 'bg-red-100 text-red-800', ring: 'ring-2 ring-red-400' },
              ].map(({ label, status, cls, ring }) => (
                <button
                  key={label}
                  onClick={() => status === null ? setStatusFilter(null) : handleStatusCardClick(status)}
                  aria-pressed={statusFilter === status}
                  className={`px-2 py-1 rounded text-xs font-bold transition-all ${cls} ${
                    (statusFilter === status || (status === null && statusFilter === null)) ? ring : 'hover:opacity-80'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>

            {/* Mini gender pills */}
            <div className="w-px h-5 bg-gray-200 shrink-0" />
            <div className="flex items-center gap-1 shrink-0">
              {[
                { label: 'All', value: null },
                { label: 'M', value: 'Male' },
                { label: 'F', value: 'Female' },
                { label: '🏳️‍🌈', value: 'LGBTQI+' },
              ].map(({ label, value }) => (
                <button
                  key={label}
                  onClick={() => setGenderFilter(value)}
                  aria-pressed={genderFilter === value}
                  aria-label={`Gender filter: ${label}`}
                  className={`px-2 py-1 rounded text-xs font-semibold transition-all ${
                    genderFilter === value ? 'bg-indigo-600 text-white shadow-sm' : 'bg-gray-100 text-gray-600 hover:bg-gray-200'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
            {/* Mini govt emp filter */}
            {govtEmpFilter && (
              <>
                <div className="w-px h-5 bg-gray-200 shrink-0" />
                <button
                  onClick={() => setGovtEmpFilter(null)}
                  className="flex items-center gap-1 px-2 py-1 rounded text-xs font-bold bg-teal-100 text-teal-700 hover:bg-teal-200 transition-all"
                  title="Clear govt employment filter"
                >
                  🏛️ {govtEmpFilter.replace(/_/g, ' ')} ×
                </button>
              </>
            )}
          </div>
        )}
      </div>
      {/* ── End Smart Collapsible Filter Panel ─────────────────────────── */}

        {/* Candidates Table */}
        <div className="bg-white rounded-lg shadow-sm border border-gray-200 overflow-hidden">
          <div className="px-6 py-4 border-b border-gray-200 flex items-center justify-between">
            <div>
              <h3 className="text-lg font-semibold text-gray-900">Candidates</h3>
              <p className="text-sm text-gray-600 mt-1">
                Showing {filteredCandidates.length} candidate{filteredCandidates.length !== 1 ? 's' : ''}
                {statusFilter && ` (${getStatusLabel(statusFilter)})`}
                {genderFilter && ` (${genderFilter})`}
                {govtEmpFilter && ` (Govt: ${govtEmpFilter.replace(/_/g, ' ')})`}
                {currentPublicationRange && ` from ${currentPublicationRange.name}`}
              </p>
            </div>
            {candidatesLoading && (
              <div className="flex items-center gap-2 text-xs text-gray-400 font-medium">
                <div className="animate-spin rounded-full h-4 w-4 border-b-2 border-gray-400"></div>
                Loading…
              </div>
            )}
          </div>

          <div className="overflow-x-auto">
            <table className="w-full">
              <thead className="bg-gray-50">
                <tr>
                  <th className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider w-16">#</th>
                  <th className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">Name</th>
                  <th className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">Position</th>
                  <th className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider w-28">Status</th>
                  <th className="px-6 py-3 text-center text-xs font-medium text-red-500 uppercase tracking-wider w-24">Late</th>
                  <th className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider w-32">Actions</th>
                </tr>
              </thead>
              <tbody className="bg-white divide-y divide-gray-200">
                {filteredCandidates.map((candidate, index) => {
                  const vacancy = vacancies.find(v => v.itemNumber === candidate.itemNumber);
                  const isLate = lateApplicants.has(candidate._id);
                  return (
                    <tr key={candidate._id} className={`transition-all duration-150 ${
                      isLate
                        ? 'bg-red-50 hover:bg-red-100 border-l-4 border-red-500'
                        : candidate.isArchived
                          ? 'bg-gray-100 opacity-60 hover:bg-gray-200'
                          : 'hover:bg-gradient-to-r hover:from-blue-50 hover:to-indigo-50'
                    }`}>
                      <td className="px-6 py-4 whitespace-nowrap text-sm text-gray-500">{index + 1}</td>
                      <td className="px-6 py-4 max-w-[220px]">
                        <div className="flex items-center">
                          <div className="flex-shrink-0 h-8 w-8">
                            <div className={`h-8 w-8 rounded-full ${candidate.isArchived ? 'bg-gray-400' : 'bg-gradient-to-br from-blue-500 to-indigo-600'} flex items-center justify-center`}>
                              <span className="text-xs font-medium text-white">
                                {candidate.fullName.charAt(0)}
                              </span>
                            </div>
                          </div>
                          <div className="ml-3">
                            <div className="text-sm font-medium text-gray-900 flex items-center gap-2 break-words min-w-0 flex-wrap">
                              <button
                                type="button"
                                onClick={() => handleViewComments(candidate)}
                                aria-label={`View comments for ${candidate.fullName}`}
                                className="text-left font-medium text-blue-700 hover:text-blue-900 hover:underline transition-colors focus:outline-none focus:underline"
                              >
                                {candidate.fullName}
                              </button>
                              {candidate.isArchived && (
                                <span className="px-2 py-0.5 bg-orange-100 text-orange-800 text-xs font-bold rounded">
                                  ARCHIVED
                                </span>
                              )}
                              {/* Multi-item marker: same position + assignment, several item numbers */}
                              {multiItemMap[candidate._id]?.length > 0 && (
                                <button
                                  type="button"
                                  onClick={() => setMultiItemPopup({ candidate, others: multiItemMap[candidate._id] })}
                                  title={`Also applied to ${multiItemMap[candidate._id].length} other item number${multiItemMap[candidate._id].length > 1 ? 's' : ''} for this position — click to see`}
                                  aria-label={`${candidate.fullName} also applied to ${multiItemMap[candidate._id].length} other item numbers for this position`}
                                  className="shrink-0 inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full bg-fuchsia-100 text-fuchsia-700 border border-fuchsia-200 text-[10px] font-bold hover:bg-fuchsia-200 transition-colors focus:outline-none focus:ring-2 focus:ring-fuchsia-400"
                                >
                                  <svg className="w-3 h-3 shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2.5} d="M8 7v8a2 2 0 002 2h6M8 7V5a2 2 0 012-2h4.586a1 1 0 01.707.293l4.414 4.414a1 1 0 01.293.707V15a2 2 0 01-2 2h-2M8 7H6a2 2 0 00-2 2v10a2 2 0 002 2h8a2 2 0 002-2v-2" />
                                  </svg>
                                  +{multiItemMap[candidate._id].length} item{multiItemMap[candidate._id].length > 1 ? 's' : ''}
                                </button>
                              )}
                              {/* Review badge: driven by reviewBadgeIds computed on load, works across all filter levels */}
                              {reviewBadgeIds.has(candidate._id) && (
                                <button
                                  type="button"
                                  onClick={() => openGovtEmpModal(candidate)}
                                  title="A sibling application has govt employment data - open to review and optionally apply it"
                                  className="shrink-0 inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full bg-amber-100 text-amber-700 text-[10px] font-bold hover:bg-amber-200 transition-colors focus:outline-none focus:ring-2 focus:ring-amber-400 animate-pulse"
                                >
                                  <svg className="w-3 h-3 shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2.5} d="M12 9v2m0 4h.01M10.29 3.86L1.82 18a2 2 0 001.71 3h16.94a2 2 0 001.71-3L13.71 3.86a2 2 0 00-3.42 0z" />
                                  </svg>
                                  Review
                                </button>
                              )}
                              {/* 6-months tenure badge */}
                              {(() => {
                                const ge = candidate.governmentEmployment;
                                const hasData = ge && (ge.agency || ge.position || ge.status);
                                if (!hasData || !ge.preAssessmentExam) return null;
                                const isMore = ge.preAssessmentExam === 'more_than_6_months';
                                return (
                                  <span
                                    title={isMore ? 'Pre-assessment: More than 6 months in govt service' : 'Pre-assessment: Less than 6 months in govt service'}
                                    className={`shrink-0 inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full text-[10px] font-bold ${
                                      isMore
                                        ? 'bg-indigo-100 text-indigo-700 border border-indigo-200'
                                        : 'bg-violet-100 text-violet-700 border border-violet-200'
                                    }`}
                                  >
                                    <svg className="w-2.5 h-2.5 shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z" />
                                    </svg>
                                    {isMore ? '>6 mos' : '<6 mos'}
                                  </span>
                                );
                              })()}
                              {/* Government Employee indicator */}
                              {(() => {
                                const ge = candidate.governmentEmployment;
                                const isGovtEmp = ge && (ge.agency || ge.position || ge.status);
                                const isPresent = isGovtEmp && ge.employmentPeriod === 'present';
                                const isRecent  = isGovtEmp && ge.employmentPeriod === 'within_2_years';
                                const iconColor = isPresent ? 'text-emerald-600'
                                                : isRecent  ? 'text-amber-500'
                                                : isGovtEmp ? 'text-indigo-400'
                                                : 'text-gray-300 hover:text-gray-400';
                                const tooltip = isPresent ? `Present Govt Employee — ${ge.agency || ''}${ge.position ? ' · ' + ge.position : ''}${ge.status ? ' · ' + ge.status : ''}`
                                              : isRecent  ? `Within Last 2 Years — ${ge.agency || ''}${ge.position ? ' · ' + ge.position : ''}${ge.status ? ' · ' + ge.status : ''}`
                                              : isGovtEmp ? `Govt Employee — ${ge.agency || ''}${ge.position ? ' · ' + ge.position : ''}`
                                              : 'Set government employment details';
                                return (
                                  <button
                                    type="button"
                                    onClick={() => openGovtEmpModal(candidate)}
                                    title={tooltip}
                                    aria-label={tooltip}
                                    className="shrink-0 focus:outline-none focus:ring-2 focus:ring-offset-1 focus:ring-indigo-400 rounded-full transition-transform hover:scale-110"
                                  >
                                    <svg
                                      xmlns="http://www.w3.org/2000/svg"
                                      viewBox="0 0 24 24"
                                      className={`w-4 h-4 transition-colors ${iconColor}`}
                                      fill={isGovtEmp ? 'currentColor' : 'none'}
                                      stroke="currentColor"
                                      strokeWidth={isGovtEmp ? 0 : 1.5}
                                    >
                                      <path strokeLinecap="round" strokeLinejoin="round" d="M12 3L2 9h2v10h3v-6h3v6h4v-6h3v6h3V9h2L12 3z" />
                                      <rect x="10" y="15" width="4" height="4" />
                                    </svg>
                                  </button>
                                );
                              })()}
                            </div>
                            <div className="text-xs text-gray-500">{candidate.gender} • Age: {(() => {
                              if (candidate.age != null) return candidate.age;
                              if (candidate.dateOfBirth) {
                                const today = new Date(), b = new Date(candidate.dateOfBirth);
                                let a = today.getFullYear() - b.getFullYear();
                                const m = today.getMonth() - b.getMonth();
                                if (m < 0 || (m === 0 && today.getDate() < b.getDate())) a--;
                                return a;
                              }
                              return 'N/A';
                            })()}</div>
                          </div>
                        </div>
                      </td>
                      <td className="px-6 py-4 text-sm max-w-[200px]">
                        <button
                          type="button"
                          onClick={() => handleViewVacancy(candidate.itemNumber)}
                          aria-label={`View vacancy details for ${candidate.itemNumber}`}
                          className="text-left break-words whitespace-normal text-blue-700 hover:text-blue-900 hover:underline transition-colors focus:outline-none focus:underline font-medium"
                          title={vacancy?.position}
                        >
                          {vacancy?.position || 'N/A'}
                        </button>
                      </td>
                      <td className="px-6 py-4 whitespace-nowrap">
                        <span className={`px-2 py-1 rounded-full text-xs font-medium ${getStatusColor(candidate.status)}`}>
                          {getStatusLabel(candidate.status)}
                        </span>
                      </td>
                      {/* Late Applicant toggle */}
                      <td className="px-6 py-4 whitespace-nowrap text-center">
                        <label
                          className="inline-flex flex-col items-center gap-1 cursor-pointer group"
                          title={isLate ? 'Marked as Late Applicant — click to remove' : 'Mark as Late Applicant'}
                        >
                          <input
                            type="checkbox"
                            checked={isLate}
                            onChange={() => toggleLateApplicant(candidate._id)}
                            className="sr-only"
                          />
                          <span className={`w-5 h-5 rounded-full border-2 flex items-center justify-center transition-all duration-150
                            ${isLate
                              ? 'border-red-500 bg-red-500'
                              : 'border-gray-300 bg-white group-hover:border-red-400'}`}
                          >
                            {isLate && (
                              <svg className="w-3 h-3 text-white" fill="currentColor" viewBox="0 0 24 24">
                                <circle cx="12" cy="12" r="6" />
                              </svg>
                            )}
                          </span>
                          {isLate && (
                            <span className="text-[10px] font-bold text-red-600 uppercase tracking-wide leading-none">Late</span>
                          )}
                        </label>
                      </td>
                      <td className="px-6 py-4 whitespace-nowrap text-sm font-medium">
                        <div className="flex space-x-2">
                          {(() => {
                            const updateCount = getCommentUpdateCount(candidate);
                            return (
                              <button
                                onClick={() => handleViewCommentHistory(candidate)}
                                aria-label={`View comment history for ${candidate.fullName}`}
                                className={`${updateCount > 0 ? 'bg-amber-600 hover:bg-amber-700 ring-2 ring-amber-300' : 'bg-purple-600 hover:bg-purple-700'} text-white px-2 py-1 rounded text-xs transition-colors duration-200 flex items-center gap-1`}
                                title={updateCount > 0
                                  ? `Comments updated ${updateCount} time(s) after the initial comment — click to verify`
                                  : 'View Comment History'}
                              >
                                History
                                {updateCount > 0 && (
                                  <span className="bg-white text-amber-700 rounded-full px-1.5 text-[10px] font-bold leading-4">
                                    {updateCount}
                                  </span>
                                )}
                              </button>
                            );
                          })()}
                          {/* Only show Update button for non-archived candidates */}
                          {!candidate.isArchived && (
                            <button
                              onClick={async () => {
                                // An AI evaluation running for a DIFFERENT
                                // candidate must finish (or be watched) before
                                // starting another — switching selectedCandidate
                                // here would abandon that job (see the effect
                                // that watches it, and busyTracker.js). Same
                                // candidate, already minimized → just restore
                                // instead of re-running every fetch below.
                                if (aiLoading && selectedCandidate && selectedCandidate !== candidate._id) {
                                  showToast('An AI evaluation is still running for another candidate. Open it from the minimized panel to view progress before starting a new one.', 'error');
                                  return;
                                }
                                if (selectedCandidate === candidate._id && showCommentModal) {
                                  restoreCommentModal();
                                  return;
                                }
                                // CLEAR PREVIOUS CANDIDATE'S STATE FIRST — the modal only renders once
                                // candidateDetails is set again by the load below, so it can never show
                                // (or save) the previous candidate's comments for this one.
                                setCandidateDetails(null);
                                setComments({ education: '', training: '', experience: '', eligibility: '' });
                                setSelectedCandidate(candidate._id);
                                loadCandidateDetails(candidate._id);
                                loadCommentSuggestions();
                                setCommentSiblings([]); // clear while loading
                                setExpandedCommentSiblingIds(new Set());
                                setAiDraft(null);
                                setAiDraftEvaluatedAt(null);
                                setAiError('');
                                setShowCommentModal(true);
                                setCommentModalMinimized(false);
                                // Fetch siblings for propagation panel
                                const pubRangeId = candidate.publicationRangeId || selectedPublicationRangeRef.current;
                                if (pubRangeId) {
                                  setCommentSiblingsLoading(true);
                                  try {
                                    const siblings = await candidatesAPI.getSiblings(
                                      candidate.fullName,
                                      candidate._id,
                                      pubRangeId
                                    );
                                    setCommentSiblings(siblings);
                                  } catch {
                                    // Non-fatal: modal still works, propagation panel just stays empty
                                  } finally {
                                    setCommentSiblingsLoading(false);
                                  }
                                }
                              }}
                              aria-label={`Update status for ${candidate.fullName}`}
                              className="bg-blue-600 hover:bg-blue-700 text-white px-2 py-1 rounded text-xs transition-colors duration-200"
                            >
                              Update
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>

            {filteredCandidates.length === 0 && (
              <div className="text-center py-12">
                <div className="w-16 h-16 mx-auto mb-4 bg-gray-100 rounded-full flex items-center justify-center">
                  <svg className="w-8 h-8 text-gray-400" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M17 20h5v-2a3 3 0 00-5.356-1.857M17 20H7m10 0v-2c0-.656-.126-1.283-.356-1.857M7 20H2v-2a3 3 0 015.356-1.857M7 20v-2c0-.656.126-1.283.356-1.857m0 0a5.002 5.002 0 019.288 0M15 7a3 3 0 11-6 0 3 3 0 016 0zm6 3a2 2 0 11-4 0 2 2 0 014 0zM7 10a2 2 0 11-4 0 2 2 0 014 0z" />
                  </svg>
                </div>
                <h3 className="text-lg font-medium text-gray-900 mb-2">No candidates found</h3>
                <p className="text-gray-500">
                  {statusFilter 
                    ? `No candidates with status "${getStatusLabel(statusFilter)}".` 
                    : 'No candidates match the selected criteria.'}
                </p>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Modals */}
      {multiItemPopup && (() => {
        const { candidate: mc, others } = multiItemPopup;
        const rangeId = mc.publicationRangeId;
        const here = getVacancyForItem(mc.itemNumber, rangeId);
        return (
          <div className="fixed inset-0 bg-black bg-opacity-40 flex items-center justify-center p-4" style={{ zIndex: 60 }} role="dialog" aria-modal="true" aria-labelledby="multi-item-title" onClick={() => setMultiItemPopup(null)}>
            <div className="bg-white rounded-xl shadow-2xl w-full max-w-md max-h-[85vh] flex flex-col" onClick={e => e.stopPropagation()}>
              <div className="px-5 py-4 bg-fuchsia-600 text-white rounded-t-xl relative">
                <button onClick={() => setMultiItemPopup(null)} aria-label="Close" className="absolute top-2.5 right-3 text-white/80 hover:text-white text-xl leading-none">×</button>
                <h3 id="multi-item-title" className="text-base font-bold pr-6 break-words">{mc.fullName}</h3>
                <p className="text-xs opacity-90 mt-0.5 break-words">
                  Applied to {others.length + 1} item numbers for the same position
                  {here ? ` · ${here.position} · ${here.assignment}` : ''}
                </p>
              </div>
              <div className="p-4 overflow-y-auto space-y-2">
                <div className="flex items-center justify-between rounded-lg border border-fuchsia-300 bg-fuchsia-50 px-3 py-2">
                  <span className="font-mono text-sm font-bold text-fuchsia-800">{mc.itemNumber}</span>
                  <span className="text-[10px] font-bold uppercase tracking-wide text-fuchsia-700">This row</span>
                </div>
                {others.map(o => (
                  <div key={o._id} className="flex items-center justify-between rounded-lg border border-gray-200 bg-white px-3 py-2">
                    <span className="font-mono text-sm font-semibold text-gray-800">{o.itemNumber}</span>
                    <span className="text-[10px] font-semibold uppercase tracking-wide text-gray-400">Also applied</span>
                  </div>
                ))}
              </div>
              <div className="px-5 py-3 border-t border-gray-100 flex justify-end">
                <button onClick={() => setMultiItemPopup(null)} className="px-4 py-1.5 rounded-lg bg-gray-100 hover:bg-gray-200 text-gray-700 text-sm font-semibold transition-colors">Close</button>
              </div>
            </div>
          </div>
        );
      })()}

      {showViewCommentsModal && viewCandidateData && (() => {
        const { candidate, vacancy } = viewCandidateData;
        const comments = candidate.comments || {};
        
        // Determine header style and status text based on candidate status
        let headerStyle = '';
        let displayStatus = getStatusLabel(candidate.status);
        
        if (candidate.status === CANDIDATE_STATUS.FOR_REVIEW) {
          headerStyle = 'bg-amber-500 text-gray-900';
        } else if (candidate.status === CANDIDATE_STATUS.DISQUALIFIED) {
          headerStyle = 'bg-red-500 text-white';
        } else if (candidate.status === CANDIDATE_STATUS.LONG_LIST) {
          headerStyle = 'bg-green-500 text-white';
        } else {
          headerStyle = 'bg-gray-500 text-white';
        }

        // Derive status accent colors for the new design
        const statusAccent =
          candidate.status === CANDIDATE_STATUS.LONG_LIST    ? { ring: 'ring-green-500',  dot: 'bg-green-500',  badge: 'bg-green-100 text-green-800',  label: 'text-green-700'  } :
          candidate.status === CANDIDATE_STATUS.FOR_REVIEW   ? { ring: 'ring-amber-400',  dot: 'bg-amber-400',  badge: 'bg-amber-100 text-amber-800',   label: 'text-amber-700'  } :
          candidate.status === CANDIDATE_STATUS.DISQUALIFIED ? { ring: 'ring-red-500',    dot: 'bg-red-500',    badge: 'bg-red-100 text-red-800',       label: 'text-red-700'    } :
                                                               { ring: 'ring-gray-400',   dot: 'bg-gray-400',   badge: 'bg-gray-100 text-gray-700',     label: 'text-gray-600'   };

        const COMMENT_FIELDS = [
          { key: 'education',   label: 'Education',   icon: 'M12 14l9-5-9-5-9 5 9 5z M12 14l6.16-3.422a12.083 12.083 0 01.665 6.479A11.952 11.952 0 0012 20.055a11.952 11.952 0 00-6.824-2.998 12.078 12.078 0 01.665-6.479L12 14z' },
          { key: 'training',    label: 'Training',    icon: 'M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2' },
          { key: 'experience',  label: 'Experience',  icon: 'M21 13.255A23.931 23.931 0 0112 15c-3.183 0-6.22-.62-9-1.745M16 6V4a2 2 0 00-2-2h-4a2 2 0 00-2 2v2m4 6h.01M5 20h14a2 2 0 002-2V8a2 2 0 00-2-2H5a2 2 0 00-2 2v10a2 2 0 002 2z' },
          { key: 'eligibility', label: 'Eligibility', icon: 'M9 12l2 2 4-4m5.618-4.016A11.955 11.955 0 0112 2.944a11.955 11.955 0 01-8.618 3.04A12.02 12.02 0 003 9c0 5.591 3.824 10.29 9 11.622 5.176-1.332 9-6.03 9-11.622 0-1.042-.133-2.052-.382-3.016z' },
        ];

        const DOCS = [
          { key: 'letterOfIntent',         label: 'Letter of Intent',        abbr: 'LOI',  color: 'bg-blue-50 text-blue-700 border-blue-200'    },
          { key: 'personalDataSheet',       label: 'Personal Data Sheet',     abbr: 'PDS',  color: 'bg-emerald-50 text-emerald-700 border-emerald-200' },
          { key: 'workExperienceSheet',     label: 'Work Experience Sheet',   abbr: 'WES',  color: 'bg-violet-50 text-violet-700 border-violet-200'   },
          { key: 'proofOfEligibility',      label: 'Proof of Eligibility',    abbr: 'POE',  color: 'bg-yellow-50 text-yellow-700 border-yellow-200'   },
          { key: 'professionalLicense',     label: 'Professional License',    abbr: 'LIC',  color: 'bg-teal-50 text-teal-700 border-teal-200'        },
          { key: 'certificates',            label: 'Certificates',            abbr: 'CERT', color: 'bg-indigo-50 text-indigo-700 border-indigo-200'   },
          { key: 'certificateOfEmployment', label: 'Certificate of Employment', abbr: 'COE', color: 'bg-cyan-50 text-cyan-700 border-cyan-200'       },
          { key: 'diploma',                 label: 'Diploma',                 abbr: 'DIP',  color: 'bg-pink-50 text-pink-700 border-pink-200'        },
          { key: 'transcriptOfRecords',     label: 'Transcript of Records',   abbr: 'TOR',  color: 'bg-rose-50 text-rose-700 border-rose-200'        },
          { key: 'ipcr',                    label: 'IPCR',                    abbr: 'IPCR', color: 'bg-orange-50 text-orange-700 border-orange-200'  },
        ];

        // Derive banner bg color from status
        const bannerBg =
          candidate.status === CANDIDATE_STATUS.LONG_LIST    ? 'bg-green-600'  :
          candidate.status === CANDIDATE_STATUS.FOR_REVIEW   ? 'bg-amber-500'  :
          candidate.status === CANDIDATE_STATUS.DISQUALIFIED ? 'bg-red-600'    :
                                                               'bg-gray-600';
        const bannerText =
          candidate.status === CANDIDATE_STATUS.FOR_REVIEW ? 'text-gray-900' : 'text-white';

        // ── Responsible secretariat(s) for this item number ──
        const modalVacancy = vacancy || getVacancyForItem(candidate.itemNumber, candidate.publicationRangeId);
        const responsibleSecretariats = (secretariatRoster || []).filter(sec => {
          switch (sec.assignedVacancies) {
            case 'all':        return true;
            case 'assignment': return !!sec.assignedAssignment && !!modalVacancy && sec.assignedAssignment === modalVacancy.assignment;
            case 'specific':   return (sec.assignedItemNumbers || []).includes(candidate.itemNumber);
            default:           return false;
          }
        });

        // ── Government employment data ──
        const fmtDate = (d) => d ? new Date(d).toLocaleDateString('en-PH', { year: 'numeric', month: 'short', day: 'numeric' }) : '';
        const geSummary = (g) => {
          g = g || {};
          const has = !!(g.agency || g.position || g.status || g.employmentPeriod || g.preAssessmentExam || g.remarks);
          return {
            has,
            rows: [
              { label: 'Agency',   value: g.agency },
              { label: 'Position', value: g.position },
              { label: 'Status',   value: g.status },
              { label: 'Period',   value: g.employmentPeriod === 'present' ? 'Present employment'
                                        : g.employmentPeriod === 'within_2_years' ? `Within last 2 years${g.employmentEndDate ? ` (ended ${fmtDate(g.employmentEndDate)})` : ''}` : '' },
              { label: 'Pre-assessment', value: g.preAssessmentExam === 'more_than_6_months' ? 'More than 6 months in govt service'
                                        : g.preAssessmentExam === 'less_than_6_months' ? 'Less than 6 months in govt service' : '' },
            ].filter(r => r.value),
            remarks: g.remarks || '',
            updatedBy: g.lastUpdatedBy && typeof g.lastUpdatedBy === 'object' ? g.lastUpdatedBy.name : '',
            updatedAt: fmtDate(g.lastUpdatedAt),
          };
        };
        const candidateGe = geSummary(candidate.governmentEmployment);
        const otherAppCount = viewSiblings.length;

        return (
          <div className="fixed inset-0 bg-black bg-opacity-40 backdrop-blur-sm flex items-center justify-center z-50 p-4" role="dialog" aria-modal="true" aria-labelledby="view-comments-title">
            <div className="bg-white rounded-2xl shadow-2xl w-full max-w-4xl flex flex-col max-h-[92vh]">

              {/* ── Colored Banner Header ── */}
              <div className={`${bannerBg} ${bannerText} rounded-t-2xl px-6 pt-5 pb-4 shrink-0 relative`}>
                {/* Close button */}
                <button
                  onClick={closeViewCommentsModal}
                  aria-label="Close comments modal"
                  className={`absolute top-3 right-3 w-8 h-8 flex items-center justify-center rounded-lg transition-colors
                    ${candidate.status === CANDIDATE_STATUS.FOR_REVIEW
                      ? 'text-gray-700 hover:bg-amber-400'
                      : 'text-white/80 hover:text-white hover:bg-white/20'}`}
                >
                  <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
                  </svg>
                </button>

                {/* Centered name + subtitle */}
                <div className="text-center pr-6">
                  <h2 id="view-comments-title" className="text-2xl font-extrabold leading-tight tracking-wide break-words">
                    {candidate.fullName}
                  </h2>
                  {/* Status badge + archived */}
                  <div className="flex items-center justify-center gap-2 mt-2 flex-wrap">
                    <span className={`text-xs font-bold px-3 py-0.5 rounded-full
                      ${candidate.status === CANDIDATE_STATUS.FOR_REVIEW
                        ? 'bg-amber-700/20 text-gray-900'
                        : 'bg-white/20 text-white'}`}>
                      {displayStatus}
                    </span>
                    {candidate.isArchived && (
                      <span className="text-xs font-bold px-3 py-0.5 rounded-full bg-white/20">Archived</span>
                    )}
                  </div>
                  {/* Assignment · Position · SG · Item Number — all in the banner, no truncation */}
                  {vacancy && (
                    <p className={`text-sm font-medium mt-1.5 opacity-90 break-words leading-snug ${bannerText}`}>
                      {vacancy.assignment} · {vacancy.position} · SG {vacancy.salaryGrade} · {candidate.itemNumber}
                    </p>
                  )}
                </div>
              </div>

              {/* ── Scrollable body ── */}
              <div className="flex-1 overflow-y-auto">

                {/* Meta strip */}
                <div className="px-6 py-4 bg-gray-50 border-b border-gray-100 flex flex-wrap gap-x-10 gap-y-3 text-sm">
                  <div>
                    <p className="text-xs font-medium text-gray-400 uppercase tracking-wide mb-0.5">Gender</p>
                    <p className="font-semibold text-gray-800 whitespace-nowrap">{candidate.gender || '—'}</p>
                  </div>
                  <div>
                    <p className="text-xs font-medium text-gray-400 uppercase tracking-wide mb-0.5">Age</p>
                    <p className="font-semibold text-gray-800 whitespace-nowrap">{candidate.age || '—'}</p>
                  </div>
                  <div>
                    <p className="text-xs font-medium text-gray-400 uppercase tracking-wide mb-0.5">Eligibility</p>
                    <p className="font-semibold text-gray-800 whitespace-nowrap">{candidate.eligibility || '—'}</p>
                  </div>
                </div>

                {/* Documents */}
                <div className="px-6 py-4 border-b border-gray-100">
                  <p className="text-xs font-semibold text-gray-400 uppercase tracking-wide mb-2">Documents</p>
                  <div className="flex flex-wrap gap-1.5">
                    {DOCS.map(doc => (
                      <button
                        key={doc.key}
                        onClick={() => candidate[doc.key] && openDocumentLink(candidate[doc.key])}
                        aria-label={`Open ${doc.label}`}
                        disabled={!candidate[doc.key]}
                        title={doc.label}
                        className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border text-xs font-semibold transition-all
                          ${candidate[doc.key]
                            ? `${doc.color} hover:shadow-sm hover:scale-105 cursor-pointer`
                            : 'bg-gray-50 text-gray-300 border-gray-100 cursor-not-allowed'
                          }`}
                      >
                        {candidate[doc.key] && (
                          <svg className="w-3 h-3" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M10 6H6a2 2 0 00-2 2v10a2 2 0 002 2h10a2 2 0 002-2v-4M14 4h6m0 0v6m0-6L10 14" />
                          </svg>
                        )}
                        {doc.abbr}
                      </button>
                    ))}
                  </div>
                </div>

                {/* Comment fields */}
                <div className="px-6 py-5 grid grid-cols-1 md:grid-cols-2 gap-4">
                  {COMMENT_FIELDS.map(field => {
                    const hasContent = !!comments[field.key];
                    return (
                      <div key={field.key} className={`rounded-xl border p-4 ${hasContent ? 'bg-white border-gray-200' : 'bg-gray-50 border-gray-100'}`}>
                        <div className="flex items-center gap-2 mb-2">
                          <div className={`w-6 h-6 rounded-md flex items-center justify-center ${hasContent ? 'bg-indigo-100' : 'bg-gray-100'}`}>
                            <svg className={`w-3.5 h-3.5 ${hasContent ? 'text-indigo-600' : 'text-gray-400'}`} fill="none" stroke="currentColor" viewBox="0 0 24 24">
                              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d={field.icon} />
                            </svg>
                          </div>
                          <span className={`text-xs font-bold uppercase tracking-wide ${hasContent ? 'text-gray-700' : 'text-gray-400'}`}>{field.label}</span>
                        </div>
                        {hasContent
                          ? <p className="text-sm text-gray-800 leading-relaxed">{comments[field.key]}</p>
                          : <p className="text-xs text-gray-400 italic">No comment provided.</p>
                        }
                      </div>
                    );
                  })}
                </div>

                {/* Assigned secretariat */}
                <div className="px-6 py-4 border-t border-b border-gray-100">
                  <p className="text-xs font-semibold text-gray-400 uppercase tracking-wide mb-2">Assigned Secretariat</p>
                  {secretariatRoster === null ? (
                    <p className="text-gray-400 text-xs italic">Loading…</p>
                  ) : responsibleSecretariats.length > 0 ? (
                    <div className="flex flex-wrap gap-1.5">
                      {responsibleSecretariats.map(sec => (
                        <span key={String(sec._id)} className="inline-flex items-center px-2.5 py-1 rounded-full bg-indigo-50 text-indigo-700 border border-indigo-200 text-xs font-semibold">
                          {sec.name}
                        </span>
                      ))}
                    </div>
                  ) : (
                    <p className="text-sm font-semibold text-gray-400">Unassigned</p>
                  )}
                </div>

                {/* Government employment data */}
                <div className="px-6 py-4 border-b border-gray-100">
                  <div className="flex items-center justify-between mb-2">
                    <p className="text-xs font-semibold text-gray-400 uppercase tracking-wide">Government Employment</p>
                    {!candidate.isArchived && (
                      <button
                        type="button"
                        onClick={() => { closeViewCommentsModal(); openGovtEmpModal(candidate); }}
                        className="text-xs font-semibold text-indigo-600 hover:text-indigo-800 hover:underline"
                      >
                        {candidateGe.has ? 'Edit' : 'Add details'}
                      </button>
                    )}
                  </div>
                  {candidateGe.has ? (
                    <div className="rounded-xl border border-gray-200 bg-white p-4">
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-6 gap-y-2 text-sm">
                        {candidateGe.rows.map(r => (
                          <div key={r.label}>
                            <p className="text-[10px] font-medium text-gray-400 uppercase tracking-wide">{r.label}</p>
                            <p className="font-semibold text-gray-800 break-words">{r.value}</p>
                          </div>
                        ))}
                      </div>
                      <div className="mt-3 pt-3 border-t border-gray-100">
                        <p className="text-[10px] font-medium text-gray-400 uppercase tracking-wide mb-0.5">Remarks</p>
                        {candidateGe.remarks
                          ? <p className="text-sm text-gray-800 leading-relaxed whitespace-pre-wrap">{candidateGe.remarks}</p>
                          : <p className="text-xs text-gray-400 italic">No remarks.</p>}
                      </div>
                      {(candidateGe.updatedBy || candidateGe.updatedAt) && (
                        <p className="text-[10px] text-gray-400 mt-2">
                          Last updated{candidateGe.updatedBy ? ` by ${candidateGe.updatedBy}` : ''}{candidateGe.updatedAt ? ` on ${candidateGe.updatedAt}` : ''}
                        </p>
                      )}
                    </div>
                  ) : (
                    <p className="text-xs text-gray-400 italic">No government employment data recorded.</p>
                  )}
                </div>

                {/* Other applications */}
                <div className="px-6 py-4 border-b border-gray-100">
                  <button
                    type="button"
                    onClick={() => setShowOtherApps(v => !v)}
                    disabled={viewSiblingsLoading || otherAppCount === 0}
                    aria-expanded={showOtherApps}
                    className={`inline-flex items-center gap-2 px-3 py-1.5 rounded-lg border text-xs font-semibold transition-all
                      ${otherAppCount > 0
                        ? 'bg-fuchsia-50 text-fuchsia-700 border-fuchsia-200 hover:bg-fuchsia-100 cursor-pointer'
                        : 'bg-gray-50 text-gray-400 border-gray-100 cursor-not-allowed'}`}
                  >
                    {viewSiblingsLoading
                      ? 'Checking other applications…'
                      : otherAppCount > 0
                        ? `${showOtherApps ? 'Hide' : 'View'} other applications (${otherAppCount})`
                        : 'No other applications'}
                  </button>

                  {showOtherApps && otherAppCount > 0 && (
                    <div className="mt-3 space-y-2">
                      {viewSiblings.map(sib => {
                        const sv = getVacancyForItem(sib.itemNumber, candidate.publicationRangeId);
                        const samePosition = !!sv && !!modalVacancy && sv.position === modalVacancy.position && sv.assignment === modalVacancy.assignment;
                        const expanded = expandedOtherAppIds.has(sib._id);
                        const sibGe = geSummary(sib.governmentEmployment);
                        return (
                          <div key={sib._id} className="rounded-xl border border-gray-200 bg-white">
                            <div className="flex flex-wrap items-center gap-2 px-3 py-2">
                              <span className="font-mono text-sm font-bold text-gray-800">{sib.itemNumber}</span>
                              {sv && <span className="text-xs text-gray-600 break-words min-w-0">{sv.position} · {sv.assignment}</span>}
                              {samePosition && (
                                <span className="text-[10px] font-bold px-1.5 py-0.5 rounded-full bg-fuchsia-100 text-fuchsia-700">Same position</span>
                              )}
                              <span className={`ml-auto px-2 py-0.5 rounded-full text-[10px] font-medium ${getStatusColor(sib.status)}`}>{getStatusLabel(sib.status)}</span>
                              <button
                                type="button"
                                onClick={() => setExpandedOtherAppIds(prev => {
                                  const next = new Set(prev);
                                  next.has(sib._id) ? next.delete(sib._id) : next.add(sib._id);
                                  return next;
                                })}
                                className="text-xs font-semibold text-indigo-600 hover:text-indigo-800 hover:underline"
                              >
                                {expanded ? 'Hide details' : 'Comments & govt data'}
                              </button>
                            </div>
                            {expanded && (
                              <div className="px-3 pb-3 pt-1 border-t border-gray-100 space-y-2 text-sm">
                                {['education', 'training', 'experience', 'eligibility'].map(k => (
                                  <div key={k}>
                                    <p className="text-[10px] font-bold text-gray-400 uppercase tracking-wide">{k}</p>
                                    {sib.comments?.[k]
                                      ? <p className="text-gray-800 leading-relaxed">{sib.comments[k]}</p>
                                      : <p className="text-xs text-gray-400 italic">No comment provided.</p>}
                                  </div>
                                ))}
                                <div>
                                  <p className="text-[10px] font-bold text-gray-400 uppercase tracking-wide">Government employment</p>
                                  {sibGe.has ? (
                                    <p className="text-gray-800 leading-relaxed">
                                      {sibGe.rows.map(r => `${r.label}: ${r.value}`).join(' · ')}
                                      {sibGe.remarks ? ` · Remarks: ${sibGe.remarks}` : ''}
                                    </p>
                                  ) : <p className="text-xs text-gray-400 italic">None recorded.</p>}
                                </div>
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              </div>

              {/* ── Footer ── */}
              <div className="px-6 py-4 border-t border-gray-100 flex justify-end shrink-0">
                <button
                  onClick={closeViewCommentsModal}
                  aria-label="Close comments modal"
                  className="px-5 py-2 rounded-lg bg-gray-100 hover:bg-gray-200 text-gray-700 text-sm font-semibold transition-colors"
                >
                  Close
                </button>
              </div>

            </div>
          </div>
        );
      })()}

      {/* Comment History Modal */}
      {showCommentHistoryModal && commentHistoryData && (
        <div className="fixed inset-0 bg-gray-600 bg-opacity-50 overflow-y-auto h-full w-full z-50" role="dialog" aria-modal="true" aria-labelledby="comment-history-title">
          <div className="relative top-8 mx-auto border w-11/12 max-w-5xl shadow-lg rounded-lg bg-white max-h-[90vh] overflow-y-auto">
            <div className="bg-gradient-to-r from-purple-600 to-indigo-600 px-6 py-4 rounded-t-lg">
              <div className="flex justify-between items-center">
                <div>
                  <h2 id="comment-history-title" className="text-2xl font-bold text-white">Comment History</h2>
                  <p className="text-purple-100 mt-1">{commentHistoryData.fullName}</p>
                  {commentHistoryData.isArchived && (
                    <p className="text-sm mt-1 bg-orange-200 text-orange-900 px-3 py-1 rounded inline-block">ARCHIVED</p>
                  )}
                </div>
                <button
                  onClick={closeCommentHistoryModal}
                  aria-label="Close comment history modal"
                  className="text-white hover:text-gray-200 text-2xl font-bold"
                >
                  ×
                </button>
              </div>
            </div>
            
            <div className="p-6">
              {/* Status History Section */}
              {commentHistoryData.statusHistory && commentHistoryData.statusHistory.length > 0 && (
                <div className="mb-6">
                  <h3 className="text-lg font-semibold text-gray-900 mb-3 flex items-center">
                    <svg className="w-5 h-5 mr-2 text-purple-600" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 12l2 2 4-4m6 2a9 9 0 11-18 0 9 9 0 0118 0z" />
                    </svg>
                    Status Change History
                  </h3>
                  <div className="space-y-3">
                    {commentHistoryData.statusHistory
                      .sort((a, b) => new Date(b.changedAt) - new Date(a.changedAt))
                      .map((entry, index) => (
                        <div key={index} className="border-l-4 border-indigo-500 bg-indigo-50 p-4 rounded-r-lg">
                          <div className="flex justify-between items-start">
                            <div className="flex items-center space-x-3">
                              <span className={`px-2 py-1 rounded-full text-xs font-medium ${
                                entry.oldStatus === 'long_list' ? 'bg-green-100 text-green-800' :
                                entry.oldStatus === 'for_review' ? 'bg-yellow-100 text-yellow-800' :
                                entry.oldStatus === 'disqualified' ? 'bg-red-100 text-red-800' :
                                'bg-gray-100 text-gray-800'
                              }`}>
                                {entry.oldStatus?.replace('_', ' ').toUpperCase() || 'NEW'}
                              </span>
                              <svg className="w-4 h-4 text-gray-400" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M13 7l5 5m0 0l-5 5m5-5H6" />
                              </svg>
                              <span className={`px-2 py-1 rounded-full text-xs font-medium ${
                                entry.newStatus === 'long_list' ? 'bg-green-100 text-green-800' :
                                entry.newStatus === 'for_review' ? 'bg-yellow-100 text-yellow-800' :
                                entry.newStatus === 'disqualified' ? 'bg-red-100 text-red-800' :
                                'bg-gray-100 text-gray-800'
                              }`}>
                                {entry.newStatus?.replace('_', ' ').toUpperCase()}
                              </span>
                            </div>
                            <div className="text-right text-xs text-gray-500">
                              <div className="font-semibold text-gray-700">
                                {entry.changedBy?.name || 'Unknown User'}
                              </div>
                              <div>
                                {new Date(entry.changedAt).toLocaleString('en-US', {
                                  year: 'numeric',
                                  month: 'short',
                                  day: 'numeric',
                                  hour: '2-digit',
                                  minute: '2-digit'
                                })}
                              </div>
                            </div>
                          </div>
                          {entry.reason && (
                            <p className="text-gray-700 text-sm mt-2 italic">
                              Reason: {entry.reason}
                            </p>
                          )}
                        </div>
                      ))}
                  </div>
                </div>
              )}

              {/* Comments History Section */}
              {commentHistoryData.commentsHistory && commentHistoryData.commentsHistory.length > 0 && (
                <div>
                  <h3 className="text-lg font-semibold text-gray-900 mb-3 flex items-center">
                    <svg className="w-5 h-5 mr-2 text-purple-600" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M7 8h10M7 12h4m1 8l-4-4H5a2 2 0 01-2-2V6a2 2 0 012-2h14a2 2 0 012 2v8a2 2 0 01-2 2h-3l-4 4z" />
                    </svg>
                    Comment History
                  </h3>
                  <div className="space-y-4">
                    {annotateCommentHistory(commentHistoryData.commentsHistory)
                      .reverse() /* newest first */
                      .map((entry, index) => (
                        <div key={index} className="border-l-4 border-purple-500 bg-gray-50 p-4 rounded-r-lg">
                          <div className="flex justify-between items-start mb-2">
                            <div className="flex items-center space-x-3">
                              <span className={`px-3 py-1 rounded-full text-xs font-bold ${
                                entry.field === 'education' ? 'bg-blue-100 text-blue-800' :
                                entry.field === 'training' ? 'bg-green-100 text-green-800' :
                                entry.field === 'experience' ? 'bg-purple-100 text-purple-800' :
                                'bg-yellow-100 text-yellow-800'
                              }`}>
                                {entry.field.toUpperCase()}
                              </span>
                              <span className={`px-2 py-1 rounded-full text-xs font-semibold ${
                                entry.isInitial ? 'bg-emerald-100 text-emerald-800' :
                                entry.isCleared ? 'bg-red-100 text-red-800' :
                                'bg-amber-100 text-amber-800'
                              }`}>
                                {entry.isInitial ? 'INITIAL' : entry.isCleared ? 'CLEARED' : 'UPDATED'}
                              </span>
                              <span className={`px-2 py-1 rounded-full text-xs font-medium ${
                                entry.status === 'long_list' ? 'bg-green-100 text-green-800' :
                                entry.status === 'for_review' ? 'bg-yellow-100 text-yellow-800' :
                                entry.status === 'disqualified' ? 'bg-red-100 text-red-800' :
                                'bg-gray-100 text-gray-800'
                              }`}>
                                {entry.status?.replace('_', ' ').toUpperCase()}
                              </span>
                            </div>
                            <div className="text-right text-xs text-gray-500">
                              <div className="font-semibold text-gray-700">
                                {entry.commentedBy?.name || 'Unknown User'}
                              </div>
                              <div>
                                {new Date(entry.commentedAt).toLocaleString('en-US', {
                                  year: 'numeric',
                                  month: 'short',
                                  day: 'numeric',
                                  hour: '2-digit',
                                  minute: '2-digit'
                                })}
                              </div>
                            </div>
                          </div>
                          {entry.isCleared ? (
                            <p className="text-gray-500 text-sm mt-2 italic">Comment was blanked out.</p>
                          ) : (
                            <p className="text-gray-800 text-sm mt-2 leading-relaxed">{entry.comment}</p>
                          )}
                          {!entry.isInitial && entry.previousComment && (
                            <p className="text-gray-500 text-xs mt-2 leading-relaxed">
                              <span className="font-semibold">Previously:</span> {entry.previousComment}
                            </p>
                          )}
                        </div>
                      ))}
                  </div>
                </div>
              )}

              {/* No History Message */}
              {(!commentHistoryData.statusHistory || commentHistoryData.statusHistory.length === 0) && 
              (!commentHistoryData.commentsHistory || commentHistoryData.commentsHistory.length === 0) && (
                <div className="text-center py-12">
                  <div className="w-16 h-16 mx-auto mb-4 bg-gray-100 rounded-full flex items-center justify-center">
                    <svg className="w-8 h-8 text-gray-400" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z" />
                    </svg>
                  </div>
                  <h3 className="text-lg font-medium text-gray-900 mb-2">No History</h3>
                  <p className="text-gray-500">No status changes or comments have been recorded for this candidate yet.</p>
                </div>
              )}
            </div>

            <div className="px-6 py-4 border-t bg-gray-50 rounded-b-lg">
              <button
                onClick={closeCommentHistoryModal}
                aria-label="Close comment history modal"
                className="bg-gray-600 hover:bg-gray-700 text-white px-6 py-2 rounded-lg text-sm transition-colors duration-200"
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}

      {showCommentModal && candidateDetails && !commentModalMinimized && (() => {
        const currentStatusMeta = UPDATE_STATUS_MODAL_META[candidateDetails.status] || UPDATE_STATUS_MODAL_META.general_list;
        return (
        <div key={candidateDetails._id} className="fixed inset-0 bg-gray-600 bg-opacity-50 flex items-center justify-center z-50 p-4" role="dialog" aria-modal="true" aria-labelledby="update-status-title">
          <div className={`bg-white rounded-xl shadow-2xl w-full max-w-5xl flex flex-col max-h-[92vh] ring-2 ${currentStatusMeta.ring}`}>
            {/* ── Header ── */}
            <div className={`px-6 py-4 border-b shrink-0 flex items-center justify-between gap-4 ${currentStatusMeta.headerBg} ${currentStatusMeta.headerBorder}`}>
              <div className="min-w-0">
                <p className="text-xs font-semibold text-indigo-500 uppercase tracking-wide mb-0.5">Update Status</p>
                <h2 id="update-status-title" className="text-lg font-bold text-gray-900 leading-tight truncate">
                  {candidateDetails.fullName}
                </h2>
                <div className="mt-1.5 flex items-center gap-1.5 flex-wrap">
                  <span
                    className={`inline-flex items-center gap-1.5 text-xs font-bold px-2.5 py-0.5 rounded-full border ${currentStatusMeta.badge}`}
                    aria-label={`Current status: ${currentStatusMeta.label}`}
                  >
                    <span className={`w-1.5 h-1.5 rounded-full ${currentStatusMeta.dot}`} />
                    Current: {currentStatusMeta.label}
                  </span>
                  {candidateDetails.isArchived && (
                    <span className="inline-block text-xs font-semibold px-2.5 py-0.5 rounded-full bg-orange-100 text-orange-700">Archived</span>
                  )}
                </div>
              </div>
              <div className="flex items-center gap-1 shrink-0">
                {aiLoading && (
                  <button
                    onClick={minimizeCommentModal}
                    aria-label="Minimize — the AI evaluation keeps running in the background"
                    title="Minimize — the AI evaluation keeps running in the background"
                    className="w-8 h-8 flex items-center justify-center rounded-lg text-gray-400 hover:text-gray-600 hover:bg-gray-100 transition-colors"
                  >
                    <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M20 12H4" />
                    </svg>
                  </button>
                )}
                <button
                  onClick={closeCommentModal}
                  disabled={aiLoading}
                  aria-label={aiLoading ? 'Closing is disabled while AI evaluation is running — minimize instead' : 'Close update status modal'}
                  title={aiLoading ? 'Closing is disabled while AI evaluation is running — use minimize instead so it can finish.' : undefined}
                  className="w-8 h-8 flex items-center justify-center rounded-lg text-gray-400 hover:text-gray-600 hover:bg-gray-100 transition-colors disabled:opacity-30 disabled:cursor-not-allowed disabled:hover:bg-transparent"
                >
                  <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
                  </svg>
                </button>
              </div>
            </div>
            
            {candidateDetails.isArchived && (
              <div className="mx-6 mt-4 flex items-start gap-2 bg-orange-50 border border-orange-200 p-3 rounded-lg shrink-0">
                <svg className="w-4 h-4 text-orange-500 shrink-0 mt-0.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-1.963-1.333-2.732 0L3.732 16c-.77 1.333.192 3 1.732 3z" />
                </svg>
                <p className="text-xs text-orange-700"><strong>Archived record.</strong> Updates can still be made for historical purposes.</p>
              </div>
            )}

            <div className="flex-1 overflow-y-auto px-6 py-4 space-y-4">

            {/* Meta strip */}
            <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
              {[
                { label: 'Gender',      value: candidateDetails.gender },
                { label: 'Age',         value: candidateDetails.age || '—' },
                { label: 'Eligibility', value: candidateDetails.eligibility || '—' },
                { label: 'Item No.',    value: vacancyDetails?.itemNumber || '—' },
              ].map(item => (
                <div key={item.label} className="bg-gray-50 rounded-lg px-3 py-2.5">
                  <p className="text-[10px] font-semibold text-gray-400 uppercase tracking-wide mb-0.5">{item.label}</p>
                  <p className="text-sm font-semibold text-gray-800 truncate">{item.value}</p>
                </div>
              ))}
            </div>

            {/* Position + Documents row */}
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              {vacancyDetails && (
                <button
                  type="button"
                  onClick={() => setShowVacancyModal(true)}
                  aria-label={`View vacancy details and competencies for ${vacancyDetails.position}`}
                  title="View vacancy details and competencies"
                  className="text-left bg-indigo-50 hover:bg-indigo-100 rounded-lg px-4 py-3 border border-indigo-100 transition-colors group"
                >
                  <div className="flex items-center justify-between gap-2">
                    <p className="text-[10px] font-semibold text-indigo-400 uppercase tracking-wide mb-1.5">Position</p>
                    <svg className="w-3.5 h-3.5 text-indigo-400 group-hover:translate-x-0.5 transition-transform shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5l7 7-7 7" />
                    </svg>
                  </div>
                  <p className="text-sm font-bold text-indigo-900">{vacancyDetails.position}</p>
                  <p className="text-xs text-indigo-600 mt-0.5">{vacancyDetails.assignment} · SG {vacancyDetails.salaryGrade}</p>
                  <p className="text-[10px] text-indigo-400 mt-1 font-semibold">View details &amp; competencies →</p>
                </button>
              )}
              <div className="bg-gray-50 rounded-lg px-4 py-3 border border-gray-100">
                <p className="text-[10px] font-semibold text-gray-400 uppercase tracking-wide mb-1.5">Documents</p>
                <div className="flex flex-wrap gap-1.5">
                  {[
                    { key: 'letterOfIntent',         label: 'Letter of Intent',        abbr: 'LOI',  color: 'bg-blue-50 text-blue-700 border-blue-200'         },
                    { key: 'personalDataSheet',       label: 'Personal Data Sheet',     abbr: 'PDS',  color: 'bg-emerald-50 text-emerald-700 border-emerald-200' },
                    { key: 'workExperienceSheet',     label: 'Work Experience Sheet',   abbr: 'WES',  color: 'bg-violet-50 text-violet-700 border-violet-200'    },
                    { key: 'proofOfEligibility',      label: 'Proof of Eligibility',    abbr: 'POE',  color: 'bg-yellow-50 text-yellow-700 border-yellow-200'    },
                    { key: 'professionalLicense',     label: 'Professional License',    abbr: 'LIC',  color: 'bg-teal-50 text-teal-700 border-teal-200'          },
                    { key: 'certificates',            label: 'Certificates',            abbr: 'CERT', color: 'bg-indigo-50 text-indigo-700 border-indigo-200'    },
                    { key: 'certificateOfEmployment', label: 'Certificate of Employment', abbr: 'COE', color: 'bg-cyan-50 text-cyan-700 border-cyan-200'         },
                    { key: 'diploma',                 label: 'Diploma',                 abbr: 'DIP',  color: 'bg-pink-50 text-pink-700 border-pink-200'          },
                    { key: 'transcriptOfRecords',     label: 'Transcript of Records',   abbr: 'TOR',  color: 'bg-rose-50 text-rose-700 border-rose-200'          },
                    { key: 'ipcr',                    label: 'IPCR',                    abbr: 'IPCR', color: 'bg-orange-50 text-orange-700 border-orange-200'   },
                  ].map(doc => (
                    <button
                      key={doc.key}
                      onClick={() => candidateDetails[doc.key] && openDocumentLink(candidateDetails[doc.key])}
                      aria-label={`Open ${doc.label}`}
                      disabled={!candidateDetails[doc.key]}
                      title={doc.label}
                      className={`inline-flex items-center gap-1 px-2 py-0.5 rounded border text-[10px] font-bold transition-all
                        ${candidateDetails[doc.key]
                          ? `${doc.color} hover:shadow-sm hover:scale-105 cursor-pointer`
                          : 'bg-gray-50 text-gray-300 border-gray-100 cursor-not-allowed'
                        }`}
                    >
                      {candidateDetails[doc.key] && (
                        <svg className="w-2.5 h-2.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M10 6H6a2 2 0 00-2 2v10a2 2 0 002 2h10a2 2 0 002-2v-4M14 4h6m0 0v6m0-6L10 14" />
                        </svg>
                      )}
                      {doc.abbr}
                    </button>
                  ))}
                </div>
              </div>
            </div>

            <div className="space-y-4">
              {/* AI-assisted evaluation draft */}
              <div className="rounded-xl border border-purple-200 bg-purple-50 px-4 py-3 space-y-3">
                <div className="flex items-center justify-between gap-3 flex-wrap">
                  <div className="flex items-center gap-2">
                    <svg className="w-4 h-4 text-purple-500 shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M13 10V3L4 14h7v7l9-11h-7z" />
                    </svg>
                    <p className="text-xs font-bold text-purple-800 uppercase tracking-wide">AI-Assisted Evaluation</p>
                    {aiDraftEvaluatedAt && !aiLoading && (
                      <span className="text-[10px] text-purple-500 font-normal normal-case">
                        · Last evaluated {new Date(aiDraftEvaluatedAt).toLocaleString()}
                      </span>
                    )}
                  </div>
                  <div className="flex items-center gap-2">
                    {aiDraft && !aiLoading && (
                      <button
                        type="button"
                        onClick={() => handleGenerateAiDraft(true)}
                        aria-label="Re-extract documents and regenerate AI evaluation draft"
                        title="Re-download and re-read every document from scratch instead of reusing last time's extracted text"
                        className="inline-flex items-center gap-1.5 text-xs font-medium px-3 py-1.5 rounded-lg border border-purple-300 text-purple-700 hover:bg-purple-100 transition-colors"
                      >
                        <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" />
                        </svg>
                        Re-extract Documents
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => handleGenerateAiDraft(false)}
                      disabled={aiLoading}
                      aria-label="Generate AI evaluation draft"
                      className="inline-flex items-center gap-1.5 text-xs font-semibold px-3 py-1.5 rounded-lg bg-purple-600 hover:bg-purple-700 disabled:opacity-60 disabled:cursor-not-allowed text-white transition-colors"
                    >
                      {aiLoading && (
                        <svg className="w-3.5 h-3.5 animate-spin" fill="none" viewBox="0 0 24 24">
                          <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                          <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8v8z" />
                        </svg>
                      )}
                      {aiLoading
                        ? (aiProgress?.stage === 'evaluating' ? 'Analyzing with AI…' : 'Reading documents…')
                        : (aiDraft ? 'Regenerate Draft' : 'Generate AI Draft')}
                    </button>
                  </div>
                </div>

                {aiLoading && aiProgress && (() => {
                  // Real, checkpoint-based progress — not a fake/indefinite
                  // bar. Steps = one per document (fetch+extract) plus one
                  // for the final AI call; percent only advances when the
                  // backend actually reports a completed step.
                  const totalSteps = Math.max(aiProgress.docsTotal, 1) + 1;
                  const completedSteps = aiProgress.docsCompleted + (aiProgress.stage === 'evaluating' ? aiProgress.docsTotal : 0);
                  // Cap below 100 until the job truly reports 'done' so the
                  // bar never claims completion while still waiting on Gemini.
                  const percent = Math.min(97, Math.round((completedSteps / totalSteps) * 100));
                  const label = aiProgress.stage === 'evaluating'
                    ? 'Comparing documents against Qualification Standards with AI…'
                    : aiProgress.docsTotal > 0
                    ? `Reading document ${Math.min(aiProgress.docsCompleted + 1, aiProgress.docsTotal)} of ${aiProgress.docsTotal}${aiProgress.currentDocLabel ? ` — ${aiProgress.currentDocLabel}` : ''}`
                    : 'Starting…';
                  return (
                    <div className="space-y-1.5">
                      <div className="w-full h-2 rounded-full bg-purple-100 overflow-hidden">
                        <div
                          className="h-full bg-purple-600 rounded-full transition-all duration-500 ease-out"
                          style={{ width: `${percent}%` }}
                        />
                      </div>
                      <p className="text-[11px] text-purple-700">{label}</p>
                    </div>
                  );
                })()}

                {!aiDraft && !aiLoading && !aiError && (
                  <p className="text-xs text-purple-700">
                    Compares this candidate's uploaded documents against the item's Qualification Standards and required competencies, then drafts the four comments below plus a suggested status. Nothing is saved automatically — review everything before saving.
                  </p>
                )}

                {aiError && (
                  <p className="text-xs text-red-600 bg-red-50 border border-red-200 rounded-lg px-3 py-2">{aiError}</p>
                )}

                {aiDraft && (
                  <div className="space-y-3">
                    {/* Suggested status — display only, does not change status */}
                    <div className="flex items-start gap-2 bg-white rounded-lg border border-purple-100 px-3 py-2.5">
                      <div className="flex-1 min-w-0">
                        <p className="text-[10px] font-bold text-gray-400 uppercase tracking-wide mb-1">Suggested Status (not applied — for your reference only)</p>
                        <span className={`inline-block text-xs font-bold px-2.5 py-0.5 rounded-full
                          ${aiDraft.suggestedStatus === CANDIDATE_STATUS.LONG_LIST ? 'bg-green-100 text-green-800' :
                            aiDraft.suggestedStatus === CANDIDATE_STATUS.DISQUALIFIED ? 'bg-red-100 text-red-800' :
                            'bg-amber-100 text-amber-800'}`}>
                          {getStatusLabel(aiDraft.suggestedStatus)}
                        </span>
                        {aiDraft.suggestedStatusRationale && (
                          <p className="text-xs text-gray-700 mt-1.5 leading-relaxed">{aiDraft.suggestedStatusRationale}</p>
                        )}
                      </div>
                    </div>

                    {/* Flags for manual double-check */}
                    {aiDraft.flags?.length > 0 && (
                      <div className="bg-amber-50 border border-amber-200 rounded-lg px-3 py-2.5">
                        <p className="text-[10px] font-bold text-amber-700 uppercase tracking-wide mb-1">Please double-check</p>
                        <ul className="text-xs text-amber-800 list-disc list-inside space-y-0.5">
                          {aiDraft.flags.map((flag, i) => <li key={i}>{flag}</li>)}
                        </ul>
                      </div>
                    )}

                    {aiDraft.unavailableDocuments?.length > 0 && (
                      <div className="bg-gray-50 border border-gray-200 rounded-lg px-3 py-2.5">
                        <p className="text-[10px] font-bold text-gray-500 uppercase tracking-wide mb-1">
                          Could not read ({aiDraft.unavailableDocuments.length})
                        </p>
                        <ul className="text-xs text-gray-600 space-y-1">
                          {aiDraft.unavailableDocuments.map((d, i) => (
                            <li key={i}>
                              <span className="font-semibold">{d.label}:</span>{' '}
                              <span className="italic">{d.message || 'Reason not reported.'}</span>
                            </li>
                          ))}
                        </ul>
                      </div>
                    )}

                    {aiDraft.neverLinkedDocuments?.length > 0 && (
                      <div className="bg-gray-50 border border-gray-200 rounded-lg px-3 py-2.5">
                        <p className="text-[10px] font-bold text-gray-500 uppercase tracking-wide mb-1">
                          Not on file ({aiDraft.neverLinkedDocuments.length})
                        </p>
                        <ul className="text-xs text-gray-600 space-y-1">
                          {aiDraft.neverLinkedDocuments.map((d, i) => (
                            <li key={i}>{d.label} — never submitted by this candidate.</li>
                          ))}
                        </ul>
                      </div>
                    )}

                    {aiDraft.governmentEmployment?.detected && (
                      <div className="bg-indigo-50 border border-indigo-200 rounded-lg px-3 py-2.5">
                        <p className="text-[10px] font-bold text-indigo-700 uppercase tracking-wide mb-1">
                          Possible government employment detected
                        </p>
                        <p className="text-xs text-indigo-900 mb-1">
                          {[aiDraft.governmentEmployment.position, aiDraft.governmentEmployment.agency]
                            .filter(Boolean).join(', ') || 'Details found in documents'}
                          {aiDraft.governmentEmployment.status && aiDraft.governmentEmployment.status !== 'Not Stated'
                            ? ` (${aiDraft.governmentEmployment.status})` : ''}
                        </p>
                        {aiDraft.governmentEmployment.evidence && (
                          <p className="text-[11px] text-indigo-700 italic mb-2">{aiDraft.governmentEmployment.evidence}</p>
                        )}
                        <button
                          type="button"
                          onClick={applyAiGovtEmployment}
                          className="text-xs font-bold text-indigo-700 hover:text-indigo-900 hover:bg-indigo-100 px-2.5 py-1 rounded-lg border border-indigo-300 transition-colors"
                        >
                          Fill Government Employment form
                        </button>
                        <p className="text-[10px] text-indigo-600 mt-1">Opens the form pre-filled for your review — nothing is saved until you confirm.</p>
                      </div>
                    )}

                    {aiDraft.promptSent && (
                      <details className="bg-white border border-gray-200 rounded-lg px-3 py-2 group">
                        <summary className="text-[10px] font-bold text-gray-500 uppercase tracking-wide cursor-pointer select-none flex items-center gap-1">
                          <svg className="w-3 h-3 transition-transform group-open:rotate-90" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5l7 7-7 7" />
                          </svg>
                          View exact data sent to Gemini (privacy check)
                        </summary>
                        <p className="text-[10px] text-gray-400 mt-1.5 mb-1">
                          This is the literal request text sent to Google's Gemini API for this draft — names, DOB, IDs, emails, phone numbers, and address lines are redacted before they reach this point. Nothing else about this candidate was sent.
                        </p>
                        <pre className="text-[10px] text-gray-700 bg-gray-50 border border-gray-100 rounded-md p-2 max-h-72 overflow-auto whitespace-pre-wrap font-mono">{aiDraft.promptSent}</pre>
                      </details>
                    )}

                    <div className="flex justify-end">
                      <button
                        type="button"
                        onClick={applyAllAiComments}
                        className="text-xs font-bold text-purple-700 hover:text-purple-900 hover:bg-purple-100 px-2.5 py-1 rounded-lg border border-purple-200 transition-colors"
                      >
                        Use all AI comments below
                      </button>
                    </div>
                  </div>
                )}
              </div>

              {/* Sibling propagation panel */}
              {(commentSiblingsLoading || commentSiblings.length > 0) && (() => {
                if (commentSiblingsLoading) {
                  return (
                    <div className="rounded-xl border border-blue-200 bg-blue-50 px-4 py-3 flex items-center gap-2">
                      <svg className="w-4 h-4 text-blue-400 animate-spin shrink-0" fill="none" viewBox="0 0 24 24">
                        <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                        <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8v8z" />
                      </svg>
                      <p className="text-xs text-blue-600">Checking for related applications…</p>
                    </div>
                  );
                }
                const FIELDS = ['education', 'training', 'experience', 'eligibility'];
                const sibsWithData = commentSiblings.filter(s =>
                  s.comments && FIELDS.some(f => s.comments[f]?.trim())
                );
                const sibsWithout = commentSiblings.filter(s =>
                  !s.comments || FIELDS.every(f => !s.comments[f]?.trim())
                );
                return (
                  <div className="rounded-xl border border-blue-200 bg-blue-50 px-4 py-3 space-y-3">
                    {/* Header */}
                    <div className="flex items-start gap-2">
                      <svg className="w-4 h-4 shrink-0 mt-0.5 text-blue-500" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M13 16h-1v-4h-1m1-4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
                      </svg>
                      <div>
                        <p className="text-xs font-bold text-blue-900">
                          {candidateDetails?.fullName} applied to {commentSiblings.length} other item{commentSiblings.length > 1 ? 's' : ''}.
                        </p>
                        <p className="text-[10px] text-blue-600 mt-0.5">
                          Each field can be copied individually. This save applies ONLY to this record.
                        </p>
                      </div>
                    </div>

                    {/* Siblings WITH comment data */}
                    {sibsWithData.length > 0 && (() => {
                      // Action badge shown on each sibling's collapsed header — mirrors
                      // the same status values/colors used in the Status History modal.
                      const STATUS_META = {
                        for_review:   { label: 'For Review',   badge: 'bg-yellow-100 text-yellow-800 border-yellow-200' },
                        long_list:    { label: 'Long List',    badge: 'bg-green-100 text-green-800 border-green-200' },
                        disqualified: { label: 'Disqualify',   badge: 'bg-red-100 text-red-800 border-red-200' },
                        general_list: { label: 'General List', badge: 'bg-gray-100 text-gray-700 border-gray-200' }
                      };
                      // Who to credit for the sibling's current action: prefer the
                      // statusHistory entry that produced the CURRENT status, fall back
                      // to the most recent status change, then to whoever last left a
                      // comment (covers records saved before statusHistory existed).
                      const getStatusActor = (sib) => {
                        const history = (sib.statusHistory || []).slice()
                          .sort((a, b) => new Date(b.changedAt) - new Date(a.changedAt));
                        const matching = history.find(h => h.newStatus === sib.status);
                        if (matching) return matching.changedBy;
                        if (history.length) return history[0].changedBy;
                        const comments_ = (sib.commentsHistory || []).slice()
                          .sort((a, b) => new Date(b.commentedAt) - new Date(a.commentedAt));
                        return comments_.length ? comments_[0].commentedBy : null;
                      };
                      return (
                        <div className="space-y-2">
                          <p className="text-[10px] font-bold text-blue-700 uppercase tracking-wide">Comments saved on other applications:</p>
                          {sibsWithData.map(sib => {
                            const sibVacancy = vacancies.find(v => v.itemNumber === sib.itemNumber);
                            // For each field, find the last commentsHistory entry for that field
                            // to show exactly who entered that specific comment.
                            const getFieldAuthor = (field) => {
                              if (!sib.commentsHistory?.length) return null;
                              const entries = sib.commentsHistory.filter(e => e.field === field);
                              return entries.length ? entries[entries.length - 1].commentedBy : null;
                            };
                            const meta = STATUS_META[sib.status] || STATUS_META.general_list;
                            const actor = getStatusActor(sib);
                            const isExpanded = expandedCommentSiblingIds.has(sib._id);
                            return (
                              <div key={sib._id} className="bg-white rounded-lg border border-blue-200 overflow-hidden">
                                {/* Collapsed header: item + position + action dropdown trigger */}
                                <button
                                  type="button"
                                  onClick={() => toggleCommentSiblingExpanded(sib._id)}
                                  aria-expanded={isExpanded}
                                  aria-label={`${meta.label} on ${sib.itemNumber}${actor?.name ? ` by ${actor.name}` : ''} — toggle to view comments`}
                                  className="w-full flex items-center justify-between gap-2 px-3 py-2.5 text-left hover:bg-blue-50/60 transition-colors"
                                >
                                  <div className="flex items-center gap-1.5 min-w-0">
                                    <svg className="w-3 h-3 shrink-0 text-blue-400" fill="currentColor" viewBox="0 0 24 24">
                                      <path d="M12 3L2 9h2v10h3v-6h3v6h4v-6h3v6h3V9h2L12 3z" />
                                    </svg>
                                    <span className="text-xs font-bold text-blue-800 shrink-0">{sib.itemNumber}</span>
                                    {sibVacancy?.position && (
                                      <span className="text-[10px] text-blue-500 truncate">{sibVacancy.position}</span>
                                    )}
                                  </div>
                                  <div className="flex items-center gap-1.5 shrink-0">
                                    <span className={`text-[10px] font-bold px-2 py-0.5 rounded-full border whitespace-nowrap ${meta.badge}`}>
                                      {meta.label}{actor?.name ? ` by ${actor.name}` : ''}
                                    </span>
                                    <svg
                                      className={`w-3.5 h-3.5 text-blue-400 transition-transform ${isExpanded ? 'rotate-180' : ''}`}
                                      fill="none" stroke="currentColor" viewBox="0 0 24 24"
                                    >
                                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
                                    </svg>
                                  </div>
                                </button>
                                {/* Expanded body: per-field comments, for reference or reuse */}
                                {isExpanded && (
                                  <div className="px-3 pb-2.5 pt-2 border-t border-blue-100 space-y-1.5">
                                    {FIELDS.map(field => {
                                      const val = sib.comments?.[field]?.trim();
                                      if (!val) return null;
                                      const author = getFieldAuthor(field);
                                      const isCurrentUser = author?._id === user._id || author === user._id;
                                      return (
                                        <div key={field} className="flex items-start justify-between gap-2 pl-1 border-l-2 border-blue-100">
                                          <div className="min-w-0 flex-1 space-y-0.5">
                                            <div className="flex items-center gap-1.5">
                                              <span className="text-[10px] font-bold text-gray-500 uppercase">{field}</span>
                                              {author?.name && (
                                                <span className={`text-[10px] font-semibold px-1.5 py-0.5 rounded-full ${
                                                  isCurrentUser ? 'bg-green-100 text-green-700' : 'bg-orange-100 text-orange-700'
                                                }`}>
                                                  {isCurrentUser ? 'You' : author.name}
                                                </span>
                                              )}
                                            </div>
                                            <p className="text-[10px] text-gray-700 break-words line-clamp-2">{val}</p>
                                          </div>
                                          <button
                                            type="button"
                                            onClick={() => setComments(prev => ({ ...prev, [field]: val }))}
                                            className="text-[10px] font-bold text-indigo-600 hover:text-indigo-800 hover:bg-indigo-50 px-2 py-1 rounded-lg border border-indigo-200 transition-colors shrink-0"
                                          >
                                            Use
                                          </button>
                                        </div>
                                      );
                                    })}
                                  </div>
                                )}
                              </div>
                            );
                          })}
                        </div>
                      );
                    })()}

                    {/* Siblings WITHOUT comment data */}
                    {sibsWithout.length > 0 && (
                      <div>
                        <p className="text-[10px] font-bold text-blue-700 uppercase tracking-wide mb-1">Other items with no comments yet:</p>
                        <div className="flex flex-wrap gap-1.5">
                          {sibsWithout.map(sib => {
                            const sibVacancy = vacancies.find(v => v.itemNumber === sib.itemNumber);
                            return (
                              <span key={sib._id} className="text-[10px] bg-white border border-blue-100 text-blue-600 px-2 py-1 rounded-lg font-semibold">
                                {sib.itemNumber}{sibVacancy?.position ? ` – ${sibVacancy.position}` : ''}
                              </span>
                            );
                          })}
                        </div>
                      </div>
                    )}
                  </div>
                );
              })()}

              <CommentInput
                label="Education Comments"
                value={comments.education}
                onChange={(value) => handleCommentChange('education', value)}
                suggestions={commentSuggestions.education}
                placeholder="Add comments about education qualifications..."
                aiSuggestion={aiDraft?.comments?.education}
                onUseAiSuggestion={() => applyAiCommentField('education')}
                disableSuggestions={!!aiDraft}
              />
              
              <CommentInput
                label="Training Comments"
                value={comments.training}
                onChange={(value) => handleCommentChange('training', value)}
                suggestions={commentSuggestions.training}
                placeholder="Add comments about training requirements..."
                aiSuggestion={aiDraft?.comments?.training}
                onUseAiSuggestion={() => applyAiCommentField('training')}
                disableSuggestions={!!aiDraft}
              />
              
              <CommentInput
                label="Experience Comments"
                value={comments.experience}
                onChange={(value) => handleCommentChange('experience', value)}
                suggestions={commentSuggestions.experience}
                placeholder="Add comments about work experience..."
                aiSuggestion={aiDraft?.comments?.experience}
                onUseAiSuggestion={() => applyAiCommentField('experience')}
                disableSuggestions={!!aiDraft}
              />
              
              <CommentInput
                label="Eligibility Comments"
                value={comments.eligibility}
                onChange={(value) => handleCommentChange('eligibility', value)}
                suggestions={commentSuggestions.eligibility}
                placeholder="Add comments about eligibility requirements..."
                aiSuggestion={aiDraft?.comments?.eligibility}
                onUseAiSuggestion={() => applyAiCommentField('eligibility')}
                disableSuggestions={!!aiDraft}
              />
            </div>

            </div>{/* end scrollable body */}

            <div className="flex justify-end gap-2 px-6 py-4 border-t border-gray-100 shrink-0">
              <button
                onClick={() => handleStatusUpdate(CANDIDATE_STATUS.LONG_LIST)}
                disabled={statusSaving}
                aria-label={candidateDetails.status === CANDIDATE_STATUS.LONG_LIST ? 'Candidate is currently long listed' : 'Mark candidate as long listed'}
                aria-pressed={candidateDetails.status === CANDIDATE_STATUS.LONG_LIST}
                className={`px-4 py-2 rounded-lg text-white text-sm font-semibold transition-colors flex items-center gap-1.5 disabled:opacity-60 disabled:cursor-not-allowed
                  ${candidateDetails.status === CANDIDATE_STATUS.LONG_LIST
                    ? 'bg-green-700 ring-2 ring-offset-1 ring-green-400'
                    : 'bg-blue-600 hover:bg-blue-700'}`}
              >
                {candidateDetails.status === CANDIDATE_STATUS.LONG_LIST && (
                  <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 13l4 4L19 7" />
                  </svg>
                )}
                Long List
              </button>
              <button
                onClick={() => handleStatusUpdate(CANDIDATE_STATUS.FOR_REVIEW)}
                disabled={statusSaving}
                aria-label={candidateDetails.status === CANDIDATE_STATUS.FOR_REVIEW ? 'Candidate is currently marked for review' : 'Mark candidate for review'}
                aria-pressed={candidateDetails.status === CANDIDATE_STATUS.FOR_REVIEW}
                className={`px-4 py-2 rounded-lg text-white text-sm font-semibold transition-colors flex items-center gap-1.5 disabled:opacity-60 disabled:cursor-not-allowed
                  ${candidateDetails.status === CANDIDATE_STATUS.FOR_REVIEW
                    ? 'bg-amber-700 ring-2 ring-offset-1 ring-amber-400'
                    : 'bg-amber-500 hover:bg-amber-600'}`}
              >
                {candidateDetails.status === CANDIDATE_STATUS.FOR_REVIEW && (
                  <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 13l4 4L19 7" />
                  </svg>
                )}
                For Review
              </button>
              <button
                onClick={() => handleStatusUpdate(CANDIDATE_STATUS.DISQUALIFIED)}
                disabled={statusSaving}
                aria-label={candidateDetails.status === CANDIDATE_STATUS.DISQUALIFIED ? 'Candidate is currently disqualified' : 'Disqualify candidate'}
                aria-pressed={candidateDetails.status === CANDIDATE_STATUS.DISQUALIFIED}
                className={`px-4 py-2 rounded-lg text-white text-sm font-semibold transition-colors flex items-center gap-1.5 disabled:opacity-60 disabled:cursor-not-allowed
                  ${candidateDetails.status === CANDIDATE_STATUS.DISQUALIFIED
                    ? 'bg-red-800 ring-2 ring-offset-1 ring-red-400'
                    : 'bg-red-600 hover:bg-red-700'}`}
              >
                {candidateDetails.status === CANDIDATE_STATUS.DISQUALIFIED && (
                  <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 13l4 4L19 7" />
                  </svg>
                )}
                Disqualify
              </button>
            </div>
          </div>
        </div>
        );
      })()}

      {showVacancyModal && vacancyDetails && (
        <div className="fixed inset-0 bg-gray-600 bg-opacity-50 overflow-y-auto h-full w-full z-50" role="dialog" aria-modal="true" aria-labelledby="vacancy-details-title">
          <div className="relative top-20 mx-auto p-5 border w-11/12 max-w-3xl shadow-lg rounded-md bg-white">
            <div className="flex justify-between items-center mb-4">
              <div>
                <h2 id="vacancy-details-title" className="text-xl font-bold text-gray-900">Vacancy Details</h2>
                <p className="text-sm text-gray-600">{vacancyDetails.itemNumber}</p>
                {vacancyDetails.isArchived && (
                  <span className="inline-block mt-1 px-3 py-1 bg-orange-100 text-orange-800 text-xs font-bold rounded">ARCHIVED</span>
                )}
              </div>
              <button
                onClick={closeVacancyModal}
                aria-label="Close vacancy details modal"
                className="text-gray-500 hover:text-gray-700 text-xl font-bold"
              >
                ×
              </button>
            </div>
            <div className="space-y-6">
              <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
                <div className="space-y-4">
                  <div>
                    <label className="block text-sm font-medium text-gray-700">Position</label>
                    <p className="mt-1 text-lg font-semibold text-gray-900">{vacancyDetails.position}</p>
                  </div>
                  <div>
                    <label className="block text-sm font-medium text-gray-700">Assignment</label>
                    <p className="mt-1 text-gray-900">{vacancyDetails.assignment}</p>
                  </div>
                </div>
                <div className="space-y-4">
                  <div>
                    <label className="block text-sm font-medium text-gray-700">Item Number</label>
                    <p className="mt-1 text-gray-900">{vacancyDetails.itemNumber}</p>
                  </div>
                  <div>
                    <label className="block text-sm font-medium text-gray-700">Salary Grade</label>
                    <p className="mt-1 text-gray-900">SG {vacancyDetails.salaryGrade}</p>
                  </div>
                </div>
              </div>

              {vacancyDetails.qualifications && (
                <div>
                  <h3 className="text-lg font-semibold text-gray-900 mb-4">Qualifications</h3>
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                    {vacancyDetails.qualifications.education && (
                      <div className="bg-blue-50 p-4 rounded-lg">
                        <label className="block text-sm font-medium text-blue-700 mb-2">Education</label>
                        <p className="text-gray-900">{vacancyDetails.qualifications.education}</p>
                      </div>
                    )}
                    {vacancyDetails.qualifications.training && (
                      <div className="bg-blue-50 p-4 rounded-lg">
                        <label className="block text-sm font-medium text-blue-700 mb-2">Training</label>
                        <p className="text-gray-900">{vacancyDetails.qualifications.training}</p>
                      </div>
                    )}
                    {vacancyDetails.qualifications.experience && (
                      <div className="bg-blue-50 p-4 rounded-lg">
                        <label className="block text-sm font-medium text-blue-700 mb-2">Experience</label>
                        <p className="text-gray-900">{vacancyDetails.qualifications.experience}</p>
                      </div>
                    )}
                    {vacancyDetails.qualifications.eligibility && (
                      <div className="bg-blue-50 p-4 rounded-lg">
                        <label className="block text-sm font-medium text-blue-700 mb-2">Eligibility</label>
                        <p className="text-gray-900">{vacancyDetails.qualifications.eligibility}</p>
                      </div>
                    )}
                  </div>
                </div>
              )}

              <div className="pt-4 border-t">
                <button
                  onClick={() => loadCompetenciesByItemNumber(vacancyDetails.itemNumber)}
                  aria-label="View competencies for this position"
                  className="w-full bg-gradient-to-r from-purple-600 to-indigo-600 hover:from-purple-700 hover:to-indigo-700 text-white font-semibold py-3 px-6 rounded-lg transition-all duration-200 shadow-lg hover:shadow-xl flex items-center justify-center space-x-2"
                >
                  <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2m-6 9l2 2 4-4" />
                  </svg>
                  <span>View Competencies for this Position</span>
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {showCompetenciesModal && (() => {
        const totalCount = competencies.length;
        const groups = [
          {
            key: 'basic',
            label: 'Core Competencies',
            sub: 'Psycho-Social',
            items: groupedCompetencies.basic,
            type: COMPETENCY_TYPES.BASIC,
            accent: '#2563eb',
            light: '#eff6ff',
            badge: '#dbeafe',
            badgeText: '#1d4ed8',
            dot: 'bg-blue-500',
            tag: 'CORE',
            tagBg: '#dbeafe',
            tagColor: '#1e40af',
          },
          {
            key: 'organizational',
            label: 'Organizational Competencies',
            sub: 'Potential',
            items: groupedCompetencies.organizational,
            type: COMPETENCY_TYPES.ORGANIZATIONAL,
            accent: '#7c3aed',
            light: '#f5f3ff',
            badge: '#ede9fe',
            badgeText: '#5b21b6',
            dot: 'bg-violet-500',
            tag: 'ORG',
            tagBg: '#ede9fe',
            tagColor: '#5b21b6',
          },
          {
            key: 'leadership',
            label: 'Leadership Competencies',
            sub: vacancyDetails?.salaryGrade >= 18 ? `Required · SG ${vacancyDetails?.salaryGrade}` : `Optional · SG ${vacancyDetails?.salaryGrade}`,
            items: groupedCompetencies.leadership,
            type: COMPETENCY_TYPES.LEADERSHIP,
            accent: '#0891b2',
            light: '#ecfeff',
            badge: '#cffafe',
            badgeText: '#0e7490',
            dot: 'bg-cyan-500',
            tag: 'LEAD',
            tagBg: '#cffafe',
            tagColor: '#0e7490',
          },
          {
            key: 'minimum',
            label: 'Minimum Competencies',
            sub: 'Potential',
            items: groupedCompetencies.minimum,
            type: COMPETENCY_TYPES.MINIMUM,
            accent: '#d97706',
            light: '#fffbeb',
            badge: '#fef3c7',
            badgeText: '#92400e',
            dot: 'bg-amber-500',
            tag: 'MIN',
            tagBg: '#fef3c7',
            tagColor: '#92400e',
          },
        ].filter(g => g.items.length > 0);

        return (
          <div className="fixed inset-0 z-50 flex items-start justify-center" style={{ backgroundColor: 'rgba(15,23,42,0.7)', backdropFilter: 'blur(4px)' }} role="dialog" aria-modal="true" aria-labelledby="competencies-title">
            <div className="relative w-full max-w-5xl mx-4 mt-8 mb-8 bg-white rounded-2xl shadow-2xl flex flex-col" style={{ maxHeight: 'calc(100vh - 4rem)' }}>

              {/* ── Header ── */}
              <div className="flex-shrink-0 px-8 pt-7 pb-5 border-b border-gray-100">
                <div className="flex items-start justify-between gap-4">
                  <div className="flex items-start gap-4">
                    <div className="flex-shrink-0 w-12 h-12 rounded-xl flex items-center justify-center" style={{ background: 'linear-gradient(135deg,#4f46e5,#7c3aed)' }}>
                      <svg className="w-6 h-6 text-white" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2m-6 9l2 2 4-4" />
                      </svg>
                    </div>
                    <div>
                      <h2 id="competencies-title" className="text-xl font-bold text-gray-900 leading-tight">{vacancyDetails?.position}</h2>
                      <div className="flex items-center gap-2 mt-1.5 flex-wrap">
                        <span className="inline-flex items-center gap-1 text-xs font-semibold px-2.5 py-1 rounded-full" style={{ background: '#f1f5f9', color: '#475569' }}>
                          <svg className="w-3 h-3" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M7 7h.01M7 3h5c.512 0 1.024.195 1.414.586l7 7a2 2 0 010 2.828l-7 7a2 2 0 01-2.828 0l-7-7A1.994 1.994 0 013 12V7a4 4 0 014-4z" /></svg>
                          Item # {vacancyDetails?.itemNumber}
                        </span>
                        <span className="inline-flex items-center gap-1 text-xs font-semibold px-2.5 py-1 rounded-full" style={{ background: '#f1f5f9', color: '#475569' }}>
                          <svg className="w-3 h-3" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 19v-6a2 2 0 00-2-2H5a2 2 0 00-2 2v6a2 2 0 002 2h2a2 2 0 002-2zm0 0V9a2 2 0 012-2h2a2 2 0 012 2v10m-6 0a2 2 0 002 2h2a2 2 0 002-2m0 0V5a2 2 0 012-2h2a2 2 0 012 2v14a2 2 0 01-2 2h-2a2 2 0 01-2-2z" /></svg>
                          SG {vacancyDetails?.salaryGrade}
                        </span>
                        <span className="inline-flex items-center gap-1 text-xs font-semibold px-2.5 py-1 rounded-full" style={{ background: '#e0e7ff', color: '#3730a3' }}>
                          <svg className="w-3 h-3" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 6h16M4 10h16M4 14h16M4 18h16" /></svg>
                          {totalCount} {totalCount === 1 ? 'Competency' : 'Competencies'}
                        </span>
                      </div>
                    </div>
                  </div>
                  <button onClick={closeCompetenciesModal} aria-label="Close" className="flex-shrink-0 w-9 h-9 rounded-xl flex items-center justify-center text-gray-400 hover:text-gray-700 hover:bg-gray-100 transition-all">
                    <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" /></svg>
                  </button>
                </div>
              </div>

              {/* ── Body ── */}
              <div className="flex-1 overflow-y-auto px-8 py-6">
                {competencies.length === 0 ? (
                  <div className="flex flex-col items-center justify-center py-20 text-center">
                    <div className="w-16 h-16 rounded-2xl bg-gray-100 flex items-center justify-center mb-4">
                      <svg className="w-8 h-8 text-gray-300" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2" /></svg>
                    </div>
                    <p className="text-base font-semibold text-gray-500">No competencies assigned yet</p>
                    <p className="text-sm text-gray-400 mt-1">This position has no competencies configured.</p>
                  </div>
                ) : (
                  <div className="space-y-8">
                    {groups.map((group) => (
                      <div key={group.key}>
                        {/* Group header */}
                        <div className="flex items-center gap-3 mb-4">
                          <div className="flex-shrink-0 w-1 h-10 rounded-full" style={{ background: group.accent }} />
                          <div className="flex-1">
                            <div className="flex items-center gap-2">
                              <h3 className="text-sm font-bold text-gray-900 uppercase tracking-wider">{group.label}</h3>
                              <span className="text-xs font-bold px-2 py-0.5 rounded-full" style={{ background: group.tagBg, color: group.tagColor }}>{group.tag}</span>
                            </div>
                            <p className="text-xs text-gray-400 mt-0.5">{group.sub} · {group.items.length} {group.items.length === 1 ? 'item' : 'items'}</p>
                          </div>
                        </div>

                        {/* Competency rows — clean horizontal list */}
                        <div className="rounded-xl border border-gray-100 overflow-hidden divide-y divide-gray-50" style={{ boxShadow: '0 1px 4px rgba(0,0,0,0.06)' }}>
                          {group.items.map((comp, index) => (
                            <div key={comp._id} className="flex items-center gap-4 px-5 py-3.5 bg-white hover:bg-gray-50 transition-colors group">
                              {/* Index pill */}
                              <span className="flex-shrink-0 w-7 h-7 rounded-lg flex items-center justify-center text-xs font-bold text-white" style={{ background: group.accent }}>
                                {index + 1}
                              </span>
                              {/* Name + description */}
                              <div className="flex-1 min-w-0">
                                <p className="text-sm font-semibold text-gray-900 truncate">{comp.name}</p>
                                {comp.description && (
                                  <p className="text-xs text-gray-400 mt-0.5 truncate">{comp.description}</p>
                                )}
                              </div>
                              {/* CBS button — appears on hover */}
                              <button
                                onClick={() => setCbsCompetency({ name: comp.name, competencyType: group.type })}
                                title="View CBS proficiency levels"
                                className="flex-shrink-0 flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold opacity-0 group-hover:opacity-100 transition-all"
                                style={{ background: group.badge, color: group.badgeText }}
                              >
                                <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M13 16h-1v-4h-1m1-4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z" /></svg>
                                CBS
                              </button>
                            </div>
                          ))}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* ── Footer ── */}
              <div className="flex-shrink-0 px-8 py-4 border-t border-gray-100 flex items-center justify-between">
                <p className="text-xs text-gray-400">Click <strong className="text-gray-600">CBS</strong> on any row to view proficiency levels</p>
                <button
                  onClick={closeCompetenciesModal}
                  aria-label="Close competencies modal"
                  className="px-5 py-2 rounded-xl text-sm font-semibold text-gray-600 hover:text-gray-900 bg-gray-100 hover:bg-gray-200 transition-all"
                >
                  Close
                </button>
              </div>
            </div>
          </div>
        );
      })()}

      {/* Assignment Summary Modal */}
      {showAssignmentSummary && (() => {
        const grandTotal = summaryData.reduce((acc, g) => ({
          vacancies: acc.vacancies + g.totalVacancies,
          candidates: acc.candidates + g.totalCandidates,
          generalList: acc.generalList + g.generalList,
          longListed: acc.longListed + g.longListed,
          forReview: acc.forReview + g.forReview,
          disqualified: acc.disqualified + g.disqualified,
          lateApplicant: acc.lateApplicant + g.lateApplicant,
        }), { vacancies: 0, candidates: 0, generalList: 0, longListed: 0, forReview: 0, disqualified: 0, lateApplicant: 0 });

        return (
          <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50 p-4">
            <div className="bg-white rounded-2xl shadow-2xl w-full max-w-5xl max-h-[90vh] flex flex-col">
              {/* Header */}
              <div className="bg-gradient-to-r from-teal-600 to-cyan-600 px-6 py-4 rounded-t-2xl flex items-center justify-between">
                <div className="flex items-center space-x-3">
                  <div className="w-9 h-9 bg-white bg-opacity-20 rounded-lg flex items-center justify-center">
                    <svg className="w-5 h-5 text-white" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 19v-6a2 2 0 00-2-2H5a2 2 0 00-2 2v6a2 2 0 002 2h2a2 2 0 002-2zm0 0V9a2 2 0 012-2h2a2 2 0 012 2v10m-6 0a2 2 0 002 2h2a2 2 0 002-2m0 0V5a2 2 0 012-2h2a2 2 0 012 2v14a2 2 0 01-2 2h-2a2 2 0 01-2-2z" />
                    </svg>
                  </div>
                  <div>
                    <h2 className="text-lg font-bold text-white">Assignment Summary</h2>
                    <p className="text-xs text-teal-100">
                      {user.assignedVacancies === 'assignment'
                        ? `Assigned to: ${user.assignedAssignment}`
                        : user.assignedVacancies === 'specific'
                        ? 'Specific item numbers assigned'
                        : 'All active publication ranges'}
                    </p>
                  </div>
                </div>
                <button
                  onClick={() => setShowAssignmentSummary(false)}
                  aria-label="Close assignment summary"
                  className="text-white hover:bg-white hover:bg-opacity-20 rounded-lg p-1.5 transition-colors"
                >
                  <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
                  </svg>
                </button>
              </div>

              {/* Grand Total Banner */}
              {!summaryLoading && (
                <div className="bg-gray-50 border-b border-gray-200 px-6 py-3 grid grid-cols-7 gap-3">
                  {[
                    { label: 'Total Vacancies',  value: grandTotal.vacancies,     color: 'text-gray-800' },
                    { label: 'Total Applicants', value: grandTotal.candidates,    color: 'text-blue-700' },
                    { label: 'General List',     value: grandTotal.generalList,   color: 'text-gray-600' },
                    { label: 'Long Listed',      value: grandTotal.longListed,    color: 'text-green-700' },
                    { label: 'For Review',       value: grandTotal.forReview,     color: 'text-yellow-700' },
                    { label: 'Disqualified',     value: grandTotal.disqualified,  color: 'text-red-700' },
                    { label: 'Late Applicants',  value: grandTotal.lateApplicant, color: 'text-red-900' },
                  ].map(stat => (
                    <div key={stat.label} className="text-center">
                      <div className={`text-2xl font-extrabold ${stat.color}`}>{stat.value}</div>
                      <div className="text-xs text-gray-500 font-medium">{stat.label}</div>
                    </div>
                  ))}
                </div>
              )}

              {/* Scrollable Body */}
              <div className="overflow-y-auto flex-1 px-6 py-4 space-y-4">
                {summaryLoading ? (
                  <div className="flex flex-col items-center justify-center py-16 gap-4">
                    <div className="animate-spin rounded-full h-12 w-12 border-b-2 border-teal-600"></div>
                    <p className="text-sm text-gray-500 font-medium">Loading all assignments across active publications...</p>
                  </div>
                ) : summaryData.length === 0 ? (
                  <div className="text-center text-gray-500 py-12">No assignment data available.</div>
                ) : (
                  summaryData.map(group => (
                    <div key={group.assignment} className="border border-gray-200 rounded-xl overflow-hidden">
                      {/* Assignment header row */}
                      <div className="bg-gradient-to-r from-teal-50 to-cyan-50 px-4 py-3 flex flex-wrap items-center justify-between gap-2 border-b border-gray-200">
                        <h3 className="font-bold text-teal-800 text-sm uppercase tracking-wide">
                          {group.assignment}
                        </h3>
                        <div className="flex items-center gap-3 flex-wrap text-xs font-semibold">
                          <span className="bg-gray-100 text-gray-700 px-2 py-1 rounded-md">
                            {group.totalVacancies} {group.totalVacancies === 1 ? 'Vacancy' : 'Vacancies'}
                          </span>
                          <span className="bg-blue-100 text-blue-700 px-2 py-1 rounded-md">
                            {group.totalCandidates} Applicants
                          </span>
                          {group.longListed > 0 && (
                            <span className="bg-green-100 text-green-700 px-2 py-1 rounded-md">
                              {group.longListed} Long Listed
                            </span>
                          )}
                          {group.forReview > 0 && (
                            <span className="bg-yellow-100 text-yellow-700 px-2 py-1 rounded-md">
                              {group.forReview} For Review
                            </span>
                          )}
                          {group.disqualified > 0 && (
                            <span className="bg-red-100 text-red-700 px-2 py-1 rounded-md">
                              {group.disqualified} Disqualified
                            </span>
                          )}
                          {group.lateApplicant > 0 && (
                            <span className="bg-red-200 text-red-900 font-bold px-2 py-1 rounded-md">
                              {group.lateApplicant} Late
                            </span>
                          )}
                        </div>
                      </div>

                      {/* Positions breakdown table */}
                      <table className="w-full text-sm">
                        <thead>
                          <tr className="bg-gray-50 text-gray-500 text-xs uppercase">
                            <th className="text-left px-4 py-2 font-semibold">Position</th>
                            <th className="text-center px-3 py-2 font-semibold">Item No(s)</th>
                            <th className="text-center px-3 py-2 font-semibold">Applicants</th>
                            <th className="text-center px-3 py-2 font-semibold">General</th>
                            <th className="text-center px-3 py-2 font-semibold">Long Listed</th>
                            <th className="text-center px-3 py-2 font-semibold">For Review</th>
                            <th className="text-center px-3 py-2 font-semibold">Disqualified</th>
                            <th className="text-center px-3 py-2 font-semibold text-red-700">Late</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-gray-100">
                          {group.positions.map(pos => (
                            <tr key={pos.position} className="hover:bg-gray-50 transition-colors">
                              <td className="px-4 py-2.5 font-medium text-gray-800">{pos.position}</td>
                              <td className="px-3 py-2.5 text-center text-gray-500 text-xs">
                                {pos.itemNumbers.join(', ')}
                              </td>
                              <td className="px-3 py-2.5 text-center font-bold text-blue-700">{pos.totalCandidates}</td>
                              <td className="px-3 py-2.5 text-center text-gray-600">{pos.generalList}</td>
                              <td className="px-3 py-2.5 text-center text-green-700 font-semibold">{pos.longListed}</td>
                              <td className="px-3 py-2.5 text-center text-yellow-700 font-semibold">{pos.forReview}</td>
                              <td className="px-3 py-2.5 text-center text-red-700 font-semibold">{pos.disqualified}</td>
                              <td className="px-3 py-2.5 text-center text-red-900 font-bold">{pos.lateApplicant || '—'}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  ))
                )}
              </div>

              {/* Footer */}
              <div className="px-6 py-3 border-t border-gray-200 flex justify-end">
                <button
                  onClick={() => setShowAssignmentSummary(false)}
                  className="bg-gray-100 hover:bg-gray-200 text-gray-700 font-semibold px-5 py-2 rounded-lg text-sm transition-colors"
                >
                  Close
                </button>
              </div>
            </div>
          </div>
        );
      })()}

      {/* Change Password Modal */}
      {showChangePassword && (
        <div className="fixed inset-0 z-50 flex items-center justify-center" style={{ backgroundColor: 'rgba(15,23,42,0.7)', backdropFilter: 'blur(4px)' }}>
          <div className="bg-white rounded-2xl shadow-2xl w-full max-w-md mx-4 overflow-hidden">
            {/* Header */}
            <div className="px-6 py-5 border-b border-gray-100 flex items-center justify-between">
              <div className="flex items-center gap-3">
                <div className="w-9 h-9 rounded-xl flex items-center justify-center" style={{ background: 'linear-gradient(135deg,#475569,#64748b)' }}>
                  <svg className="w-4.5 h-4.5 text-white w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 7a2 2 0 012 2m4 0a6 6 0 01-7.743 5.743L11 17H9v2H7v2H4a1 1 0 01-1-1v-2.586a1 1 0 01.293-.707l5.964-5.964A6 6 0 1121 9z" /></svg>
                </div>
                <div>
                  <h2 className="text-base font-bold text-gray-900">Change Password</h2>
                  <p className="text-xs text-gray-400">{user.name}</p>
                </div>
              </div>
              <button onClick={() => setShowChangePassword(false)} className="w-8 h-8 rounded-lg flex items-center justify-center text-gray-400 hover:text-gray-700 hover:bg-gray-100 transition-all">
                <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" /></svg>
              </button>
            </div>

            {/* Body */}
            <div className="px-6 py-5 space-y-4">
              {cpSuccess ? (
                <div className="flex flex-col items-center py-6 text-center gap-3">
                  <div className="w-14 h-14 rounded-full bg-green-100 flex items-center justify-center">
                    <svg className="w-7 h-7 text-green-600" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 13l4 4L19 7" /></svg>
                  </div>
                  <p className="text-sm font-semibold text-gray-800">Password changed successfully!</p>
                  <p className="text-xs text-gray-400">Use your new password next time you log in.</p>
                  <button onClick={() => setShowChangePassword(false)} className="mt-2 px-5 py-2 rounded-xl text-sm font-semibold text-white transition-all hover:opacity-90" style={{ background: 'linear-gradient(135deg,#475569,#64748b)' }}>Done</button>
                </div>
              ) : (
                <>
                  {cpError && (
                    <div className="flex items-center gap-2 px-3 py-2.5 rounded-lg bg-red-50 border border-red-200">
                      <svg className="w-4 h-4 text-red-500 flex-shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 8v4m0 4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z" /></svg>
                      <p className="text-xs font-medium text-red-700">{cpError}</p>
                    </div>
                  )}

                  {[
                    { label: 'Current Password', value: cpCurrentPwd, setter: setCpCurrentPwd, placeholder: 'Enter your current password' },
                    { label: 'New Password', value: cpNewPwd, setter: setCpNewPwd, placeholder: 'At least 8 characters' },
                    { label: 'Confirm New Password', value: cpConfirmPwd, setter: setCpConfirmPwd, placeholder: 'Repeat new password' },
                  ].map(({ label, value, setter, placeholder }) => (
                    <div key={label}>
                      <label className="block text-xs font-semibold text-gray-600 mb-1.5">{label}</label>
                      <input
                        type={cpShow ? 'text' : 'password'}
                        value={value}
                        onChange={e => setter(e.target.value)}
                        placeholder={placeholder}
                        disabled={cpLoading}
                        className="w-full px-3 py-2 text-sm border border-gray-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-slate-400 focus:border-slate-400 transition-all disabled:bg-gray-50"
                      />
                    </div>
                  ))}

                  <label className="flex items-center gap-2 cursor-pointer select-none">
                    <input type="checkbox" checked={cpShow} onChange={e => setCpShow(e.target.checked)} className="w-3.5 h-3.5 rounded border-gray-300 text-slate-600" />
                    <span className="text-xs text-gray-500">Show passwords</span>
                  </label>

                  <p className="text-xs text-gray-400">Minimum 8 characters. You will need to log in again after changing.</p>
                </>
              )}
            </div>

            {/* Footer */}
            {!cpSuccess && (
              <div className="px-6 py-4 border-t border-gray-100 flex justify-end gap-2">
                <button onClick={() => setShowChangePassword(false)} className="px-4 py-2 rounded-xl text-xs font-semibold text-gray-600 hover:bg-gray-100 transition-all" disabled={cpLoading}>
                  Cancel
                </button>
                <button
                  disabled={cpLoading}
                  onClick={async () => {
                    setCpError('');
                    if (!cpCurrentPwd) { setCpError('Current password is required'); return; }
                    if (!cpNewPwd || cpNewPwd.length < 8) { setCpError('New password must be at least 8 characters'); return; }
                    if (cpNewPwd !== cpConfirmPwd) { setCpError('New passwords do not match'); return; }
                    if (cpCurrentPwd === cpNewPwd) { setCpError('New password must differ from current password'); return; }
                    setCpLoading(true);
                    try {
                      await usersAPI.changeSelfPassword(cpCurrentPwd, cpNewPwd);
                      // Server invalidates all trusted devices on password
                      // change; drop the stale local one too so this browser
                      // doesn't keep presenting a token that's now rejected.
                      localStorage.removeItem('deviceToken');
                      setCpSuccess(true);
                    } catch (err) {
                      setCpError(err.response?.data?.message || 'Failed to change password');
                    } finally {
                      setCpLoading(false);
                    }
                  }}
                  className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl text-xs font-semibold text-white transition-all hover:opacity-90 disabled:opacity-50"
                  style={{ background: 'linear-gradient(135deg,#475569,#64748b)' }}
                >
                  {cpLoading ? (
                    <><div className="w-3.5 h-3.5 border-2 border-white border-t-transparent rounded-full animate-spin" />Saving…</>
                  ) : (
                    <><svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 13l4 4L19 7" /></svg>Change Password</>
                  )}
                </button>
              </div>
            )}
          </div>
        </div>
      )}


      {showCesTool && <CesToolPanel onClose={() => setShowCesTool(false)} />}
      {showAdvanceList && <AdvanceListPanel onClose={() => setShowAdvanceList(false)} />}

      {/* Position Statistics Modal — system-wide, fully independent of main table filters */}
      {showPositionStats && (() => {

        // ── Helper: resolve which secretariat(s) are responsible for an item number ──
        const getSecretariatsForItem = (itemNumber, vacancyAssignment) => {
          return posStatsSecretariats.filter(s => {
            if (s.assignedVacancies === 'all') return true;
            if (s.assignedVacancies === 'assignment') return s.assignedAssignment === vacancyAssignment;
            if (s.assignedVacancies === 'specific') return (s.assignedItemNumbers || []).includes(itemNumber);
            return false;
          });
        };

        // ── Filter vacancies by modal filters ──────────────────────────────────────
        const filteredVacancies = posStatsAllVacancies.filter(v => {
          if (posStatsFilterPubRange && v.publicationRangeId !== posStatsFilterPubRange &&
              String(v.publicationRangeId) !== posStatsFilterPubRange) return false;
          if (posStatsFilterAssignment && v.assignment !== posStatsFilterAssignment) return false;
          if (posStatsFilterSalaryGrade && String(v.salaryGrade) !== posStatsFilterSalaryGrade) return false;
          if (posStatsFilterSecretariat) {
            const s = posStatsSecretariats.find(sec => sec._id === posStatsFilterSecretariat || String(sec._id) === posStatsFilterSecretariat);
            if (!s) return false;
            if (s.assignedVacancies === 'all') { /* include */ }
            else if (s.assignedVacancies === 'assignment') { if (v.assignment !== s.assignedAssignment) return false; }
            else if (s.assignedVacancies === 'specific') { if (!(s.assignedItemNumbers || []).includes(v.itemNumber)) return false; }
            else return false;
          }
          return true;
        });

        const filteredItemNumbers = new Set(filteredVacancies.map(v => v.itemNumber));

        // ── Build per-item stats ───────────────────────────────────────────────────
        const itemStatsMap = {};
        filteredVacancies.forEach(v => {
          const responsible = getSecretariatsForItem(v.itemNumber, v.assignment);
          itemStatsMap[v.itemNumber] = {
            itemNumber: v.itemNumber,
            position: v.position,
            assignment: v.assignment,
            salaryGrade: v.salaryGrade,
            pubRangeId: String(v.publicationRangeId),
            secretariats: responsible.map(s => s.name),
            totalCandidates: 0, generalList: 0, longListed: 0,
            forReview: 0, disqualified: 0, lateApplicant: 0,
            govtPresent: 0, govtWithin2Yrs: 0, govtMoreThan6Mo: 0, govtLessThan6Mo: 0,
          };
        });

        posStatsAllCandidates.forEach(c => {
          if (!filteredItemNumbers.has(c.itemNumber)) return;
          const row = itemStatsMap[c.itemNumber];
          if (!row) return;
          row.totalCandidates++;
          if (c.status === 'general_list')  row.generalList++;
          if (c.status === 'long_list')     row.longListed++;
          if (c.status === 'for_review')    row.forReview++;
          if (c.status === 'disqualified')  row.disqualified++;
          if (c.isLateApplicant)            row.lateApplicant++;
          const ge = c.governmentEmployment;
          if (ge) {
            if (ge.employmentPeriod === 'present')             row.govtPresent++;
            if (ge.employmentPeriod === 'within_2_years')      row.govtWithin2Yrs++;
            if (ge.preAssessmentExam === 'more_than_6_months') row.govtMoreThan6Mo++;
            if (ge.preAssessmentExam === 'less_than_6_months') row.govtLessThan6Mo++;
          }
        });

        // ── Group items by position ────────────────────────────────────────────────
        const positionMap = {};
        Object.values(itemStatsMap).forEach(item => {
          const key = `${item.position}||${item.assignment}`;
          if (!positionMap[key]) {
            positionMap[key] = {
              position: item.position,
              assignment: item.assignment,
              salaryGrade: item.salaryGrade,
              itemCount: 0,
              items: [],
              totalCandidates: 0, generalList: 0, longListed: 0,
              forReview: 0, disqualified: 0, lateApplicant: 0,
              govtPresent: 0, govtWithin2Yrs: 0, govtMoreThan6Mo: 0, govtLessThan6Mo: 0,
              secretariats: new Set(),
            };
          }
          const p = positionMap[key];
          p.itemCount++;
          p.items.push(item);
          p.totalCandidates += item.totalCandidates;
          p.generalList     += item.generalList;
          p.longListed      += item.longListed;
          p.forReview       += item.forReview;
          p.disqualified    += item.disqualified;
          p.lateApplicant   += item.lateApplicant;
          p.govtPresent     += item.govtPresent;
          p.govtWithin2Yrs  += item.govtWithin2Yrs;
          p.govtMoreThan6Mo += item.govtMoreThan6Mo;
          p.govtLessThan6Mo += item.govtLessThan6Mo;
          item.secretariats.forEach(s => p.secretariats.add(s));
        });

        // Convert secretariat sets to arrays
        Object.values(positionMap).forEach(p => { p.secretariats = Array.from(p.secretariats).sort(); });

        // ── Sort ──────────────────────────────────────────────────────────────────
        const sortMultiplier = posStatsSortDir === 'asc' ? 1 : -1;
        const sortedRows = Object.values(positionMap).sort((a, b) => {
          let aVal = a[posStatsSortKey];
          let bVal = b[posStatsSortKey];
          if (posStatsSortKey === 'salaryGrade') return (aVal - bVal) * sortMultiplier;
          if (posStatsSortKey === 'itemCount') return (aVal - bVal) * sortMultiplier;
          if (typeof aVal === 'number') return (aVal - bVal) * sortMultiplier;
          return String(aVal || '').localeCompare(String(bVal || '')) * sortMultiplier;
        });

        // ── Totals ────────────────────────────────────────────────────────────────
        const totals = sortedRows.reduce((acc, r) => ({
          itemCount:       acc.itemCount       + r.itemCount,
          totalCandidates: acc.totalCandidates + r.totalCandidates,
          generalList:     acc.generalList     + r.generalList,
          longListed:      acc.longListed      + r.longListed,
          forReview:       acc.forReview       + r.forReview,
          disqualified:    acc.disqualified    + r.disqualified,
          lateApplicant:   acc.lateApplicant   + r.lateApplicant,
          govtPresent:     acc.govtPresent     + r.govtPresent,
          govtWithin2Yrs:  acc.govtWithin2Yrs  + r.govtWithin2Yrs,
          govtMoreThan6Mo: acc.govtMoreThan6Mo + r.govtMoreThan6Mo,
          govtLessThan6Mo: acc.govtLessThan6Mo + r.govtLessThan6Mo,
        }), { itemCount: 0, totalCandidates: 0, generalList: 0, longListed: 0, forReview: 0, disqualified: 0, lateApplicant: 0, govtPresent: 0, govtWithin2Yrs: 0, govtMoreThan6Mo: 0, govtLessThan6Mo: 0 });

        // ── Sort helper for column headers ────────────────────────────────────────
        const SortTh = ({ label, sortKey, className = '' }) => {
          const active = posStatsSortKey === sortKey;
          return (
            <th
              onClick={() => {
                if (active) setPosStatsSortDir(d => d === 'asc' ? 'desc' : 'asc');
                else { setPosStatsSortKey(sortKey); setPosStatsSortDir('asc'); }
              }}
              className={`px-3 py-3 text-xs font-bold uppercase tracking-wider cursor-pointer select-none whitespace-nowrap border-b border-gray-200 transition-colors hover:bg-teal-100 ${active ? 'bg-teal-100 text-teal-800' : 'bg-gray-50 text-gray-500'} ${className}`}
            >
              <span className="flex items-center gap-1">
                {label}
                <span className="text-[10px] opacity-60">
                  {active ? (posStatsSortDir === 'asc' ? '▲' : '▼') : '⇅'}
                </span>
              </span>
            </th>
          );
        };

        // ── Badge helper ──────────────────────────────────────────────────────────
        const StatBadge = ({ val, cls }) =>
          val > 0
            ? <span className={`inline-flex items-center justify-center min-w-[1.5rem] px-1.5 py-0.5 rounded-full text-xs font-bold ${cls}`}>{val}</span>
            : <span className="text-gray-300 text-xs">—</span>;

        // ── Dropdown options ──────────────────────────────────────────────────────
        const allSalaryGrades = [...new Set(posStatsAllVacancies.map(v => v.salaryGrade))].filter(Boolean).sort((a, b) => a - b);
        const allAssignments  = [...new Set(posStatsAllVacancies.map(v => v.assignment))].filter(Boolean).sort();

        return (
          <div
            className="fixed inset-0 z-50 flex items-start justify-center p-2 pt-4 sm:p-4 sm:pt-8"
            style={{ backgroundColor: 'rgba(15,23,42,0.70)', backdropFilter: 'blur(4px)' }}
            role="dialog" aria-modal="true" aria-labelledby="pos-stats-title"
          >
            <div className="bg-white rounded-2xl shadow-2xl flex flex-col w-full" style={{ maxWidth: '98vw', maxHeight: '94vh', height: '94vh' }}>

              {/* ── Header ─────────────────────────────────────────────────────── */}
              <div className="px-4 py-3 border-b border-gray-100 flex items-center justify-between shrink-0">
                <div className="flex items-center gap-3">
                  <div className="w-10 h-10 rounded-xl flex items-center justify-center" style={{ background: 'linear-gradient(135deg,#0f766e,#14b8a6)' }}>
                    <svg className="w-5 h-5 text-white" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M16 8v8m-4-5v5m-4-2v2m-2 4h12a2 2 0 002-2V6a2 2 0 00-2-2H6a2 2 0 00-2 2v12a2 2 0 002 2z" />
                    </svg>
                  </div>
                  <div>
                    <h2 id="pos-stats-title" className="text-base font-bold text-gray-900">Position Statistics</h2>
                    <p className="text-xs text-gray-400">
                      System-wide · all active items · {posStatsAllVacancies.length} vacancies · {posStatsAllCandidates.length} candidates
                    </p>
                  </div>
                </div>
                <div className="flex items-center gap-2">
                  <button
                    onClick={loadPositionStats}
                    disabled={posStatsLoading}
                    title="Refresh stats"
                    className="w-8 h-8 rounded-lg flex items-center justify-center text-teal-600 hover:bg-teal-50 transition-all disabled:opacity-40"
                  >
                    <svg className={`w-4 h-4 ${posStatsLoading ? 'animate-spin' : ''}`} fill="none" stroke="currentColor" viewBox="0 0 24 24">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" />
                    </svg>
                  </button>
                  <button
                    onClick={() => setShowPositionStats(false)}
                    className="w-8 h-8 rounded-lg flex items-center justify-center text-gray-400 hover:text-gray-700 hover:bg-gray-100 transition-all"
                    aria-label="Close position statistics"
                  >
                    <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
                    </svg>
                  </button>
                </div>
              </div>

              {/* ── Filter bar ─────────────────────────────────────────────────── */}
              <div className="px-4 py-2 bg-teal-50 border-b border-teal-100 flex items-center gap-3 shrink-0 overflow-x-auto">
                <span className="text-xs font-bold text-teal-700 uppercase tracking-wide shrink-0">Filters:</span>

                {/* Publication Range */}
                <div className="flex items-center gap-1.5">
                  <span className="text-xs text-teal-600 font-semibold shrink-0">Range:</span>
                  <select
                    value={posStatsFilterPubRange}
                    onChange={e => setPosStatsFilterPubRange(e.target.value)}
                    className="px-2.5 py-1 bg-white border border-teal-200 rounded-lg text-xs font-semibold text-gray-700 focus:outline-none focus:ring-2 focus:ring-teal-400 transition-all"
                  >
                    <option value="">All Active Ranges</option>
                    {posStatsPubRanges.map(r => <option key={r._id} value={String(r._id)}>{r.name}</option>)}
                  </select>
                </div>

                {/* Assignment */}
                <div className="flex items-center gap-1.5">
                  <span className="text-xs text-teal-600 font-semibold shrink-0">Assignment:</span>
                  <select
                    value={posStatsFilterAssignment}
                    onChange={e => setPosStatsFilterAssignment(e.target.value)}
                    className="px-2.5 py-1 bg-white border border-teal-200 rounded-lg text-xs font-semibold text-gray-700 focus:outline-none focus:ring-2 focus:ring-teal-400 transition-all"
                  >
                    <option value="">All Assignments</option>
                    {allAssignments.map(a => <option key={a} value={a}>{a}</option>)}
                  </select>
                </div>

                {/* Salary Grade */}
                <div className="flex items-center gap-1.5">
                  <span className="text-xs text-teal-600 font-semibold shrink-0">Salary Grade:</span>
                  <select
                    value={posStatsFilterSalaryGrade}
                    onChange={e => setPosStatsFilterSalaryGrade(e.target.value)}
                    className="px-2.5 py-1 bg-white border border-teal-200 rounded-lg text-xs font-semibold text-gray-700 focus:outline-none focus:ring-2 focus:ring-teal-400 transition-all"
                  >
                    <option value="">All Grades</option>
                    {allSalaryGrades.map(sg => <option key={sg} value={sg}>SG {sg}</option>)}
                  </select>
                </div>

                {/* Secretariat */}
                <div className="flex items-center gap-1.5">
                  <span className="text-xs text-teal-600 font-semibold shrink-0">Secretariat:</span>
                  <select
                    value={posStatsFilterSecretariat}
                    onChange={e => setPosStatsFilterSecretariat(e.target.value)}
                    className="px-2.5 py-1 bg-white border border-teal-200 rounded-lg text-xs font-semibold text-gray-700 focus:outline-none focus:ring-2 focus:ring-teal-400 transition-all"
                  >
                    <option value="">All Secretariats</option>
                    {posStatsSecretariats.map(s => <option key={String(s._id)} value={String(s._id)}>{s.name}</option>)}
                  </select>
                </div>

                {/* Clear */}
                {(posStatsFilterPubRange || posStatsFilterAssignment || posStatsFilterSalaryGrade || posStatsFilterSecretariat) && (
                  <button
                    onClick={() => { setPosStatsFilterPubRange(''); setPosStatsFilterAssignment(''); setPosStatsFilterSalaryGrade(''); setPosStatsFilterSecretariat(''); }}
                    className="px-2.5 py-1 rounded-lg text-xs font-semibold text-red-500 border border-red-200 bg-white hover:bg-red-50 transition-all"
                  >
                    Clear All
                  </button>
                )}

                {/* Live summary chips */}
                <div className="ml-auto flex items-center gap-1.5 shrink-0">
                  {[
                    { label: `${sortedRows.length} Positions`,        cls: 'bg-teal-100 text-teal-800' },
                    { label: `${totals.itemCount} Items`,             cls: 'bg-slate-100 text-slate-700' },
                    { label: `${totals.totalCandidates} Applicants`,  cls: 'bg-blue-100 text-blue-800' },
                    { label: `${totals.longListed} Long Listed`,      cls: 'bg-green-100 text-green-800' },
                    { label: `${totals.forReview} For Review`,        cls: 'bg-yellow-100 text-yellow-800' },
                    { label: `${totals.disqualified} Disqualified`,   cls: 'bg-red-100 text-red-800' },
                    { label: `${totals.lateApplicant} Late`,          cls: 'bg-red-200 text-red-900 font-extrabold' },
                  ].map(({ label, cls }) => (
                    <span key={label} className={`px-2.5 py-1 rounded-full text-xs font-bold ${cls}`}>{label}</span>
                  ))}
                </div>
              </div>

              {/* ── Body ───────────────────────────────────────────────────────── */}
              <div className="flex-1 min-h-0 overflow-auto" style={{ overscrollBehavior: 'contain' }}>
                {posStatsLoading ? (
                  <div className="flex flex-col items-center justify-center py-24 gap-3 text-gray-400">
                    <div className="w-10 h-10 border-4 border-teal-200 border-t-teal-500 rounded-full animate-spin" />
                    <p className="text-sm font-medium">Loading system-wide statistics…</p>
                  </div>
                ) : posStatsError ? (
                  <div className="flex flex-col items-center justify-center py-16 gap-3">
                    <svg className="w-10 h-10 text-red-400" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M12 9v2m0 4h.01M10.29 3.86L1.82 18a2 2 0 001.71 3h16.94a2 2 0 001.71-3L13.71 3.86a2 2 0 00-3.42 0z" />
                    </svg>
                    <p className="text-sm text-red-600 font-medium">{posStatsError}</p>
                    <button onClick={loadPositionStats} className="px-4 py-2 rounded-lg bg-teal-600 text-white text-xs font-bold hover:bg-teal-700 transition-colors">
                      Retry
                    </button>
                  </div>
                ) : sortedRows.length === 0 ? (
                  <div className="flex flex-col items-center justify-center py-20 text-gray-400">
                    <svg className="w-12 h-12 mb-3 opacity-30" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M9 19v-6a2 2 0 00-2-2H5a2 2 0 00-2 2v6a2 2 0 002 2h2a2 2 0 002-2zm0 0V9a2 2 0 012-2h2a2 2 0 012 2v10m-6 0a2 2 0 002 2h2a2 2 0 002-2m0 0V5a2 2 0 012-2h2a2 2 0 012 2v14a2 2 0 01-2 2h-2a2 2 0 01-2-2z" />
                    </svg>
                    <p className="text-sm font-medium">No positions match the selected filters.</p>
                  </div>
                ) : (
                  <table className="w-full text-sm border-collapse" style={{ minWidth: '1100px' }}>
                    <thead className="sticky top-0 z-10">
                      <tr>
                        <th className="w-8 bg-gray-50 border-b-2 border-gray-200" />
                        <SortTh label="Position"      sortKey="position"        className="text-left bg-gray-50 min-w-[180px]" />
                        <SortTh label="SG"            sortKey="salaryGrade"     className="text-center bg-gray-50 w-14" />
                        <SortTh label="Assignment"    sortKey="assignment"      className="text-left bg-gray-50 min-w-[160px]" />
                        <th className="px-3 py-3 text-xs font-bold text-gray-500 uppercase tracking-wider bg-gray-50 border-b-2 border-gray-200 text-left whitespace-nowrap min-w-[140px]">Secretariats</th>
                        <SortTh label="Items"         sortKey="itemCount"       className="text-center bg-gray-50 w-16" />
                        <SortTh label="Total"         sortKey="totalCandidates" className="text-center bg-gray-50 w-16 text-blue-600" />
                        <SortTh label="General"       sortKey="generalList"     className="text-center bg-gray-50 w-16 text-gray-500" />
                        <SortTh label="Long List"     sortKey="longListed"      className="text-center bg-gray-50 w-20 text-green-600" />
                        <SortTh label="Review"        sortKey="forReview"       className="text-center bg-gray-50 w-16 text-yellow-600" />
                        <SortTh label="DQ"            sortKey="disqualified"    className="text-center bg-gray-50 w-14 text-red-500" />
                        <SortTh label="Late"          sortKey="lateApplicant"   className="text-center bg-gray-50 w-14 text-red-700" />
                        <SortTh label="Govt Present"  sortKey="govtPresent"     className="text-center bg-gray-50 w-24 text-emerald-600" />
                        <SortTh label="Within 2 Yrs"  sortKey="govtWithin2Yrs"  className="text-center bg-gray-50 w-24 text-amber-600" />
                        <SortTh label=">6 Mos"        sortKey="govtMoreThan6Mo" className="text-center bg-gray-50 w-16 text-indigo-600" />
                        <SortTh label="<6 Mos"        sortKey="govtLessThan6Mo" className="text-center bg-gray-50 w-16 text-violet-600" />
                      </tr>
                    </thead>
                    <tbody>
                      {sortedRows.map((row, idx) => {
                        const key = `${row.position}||${row.assignment}`;
                        const expanded = posStatsExpanded.has(key);
                        const sortedItems = [...row.items].sort((a, b) => a.itemNumber.localeCompare(b.itemNumber));
                        return (
                          <React.Fragment key={key}>
                            {/* ── Position row ── */}
                            <tr
                              className={`transition-colors border-b border-gray-100 ${expanded ? 'bg-teal-50' : idx % 2 === 0 ? 'bg-white' : 'bg-gray-50/50'} hover:bg-teal-50 cursor-pointer`}
                              onClick={() => setPosStatsExpanded(prev => {
                                const next = new Set(prev);
                                next.has(key) ? next.delete(key) : next.add(key);
                                return next;
                              })}
                            >
                              <td className="pl-3 py-3 text-gray-400">
                                <svg className={`w-3.5 h-3.5 transition-transform ${expanded ? 'rotate-90' : ''}`} fill="none" stroke="currentColor" viewBox="0 0 24 24">
                                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2.5} d="M9 5l7 7-7 7" />
                                </svg>
                              </td>
                              <td className="px-3 py-3 font-semibold text-gray-800">
                                <div className="whitespace-normal break-words">{row.position}</div>
                              </td>
                              <td className="px-3 py-3 text-center">
                                <span className="inline-flex items-center justify-center w-8 h-6 rounded bg-teal-100 text-teal-800 text-xs font-bold">{row.salaryGrade}</span>
                              </td>
                              <td className="px-3 py-3 text-xs text-gray-600">
                                <div className="whitespace-normal break-words">{row.assignment}</div>
                              </td>
                              <td className="px-3 py-3">
                                {row.secretariats.length > 0 ? (
                                  <div className="flex flex-wrap gap-1">
                                    {row.secretariats.map(s => (
                                      <span key={s} className="inline-flex px-1.5 py-0.5 rounded-full bg-sky-100 text-sky-700 text-[10px] font-semibold whitespace-nowrap">{s}</span>
                                    ))}
                                  </div>
                                ) : <span className="text-gray-300 text-xs">—</span>}
                              </td>
                              <td className="px-3 py-3 text-center">
                                <span className="inline-flex items-center justify-center w-7 h-6 rounded bg-slate-100 text-slate-700 text-xs font-bold">{row.itemCount}</span>
                              </td>
                              <td className="px-3 py-3 text-center"><span className="font-bold text-blue-700">{row.totalCandidates}</span></td>
                              <td className="px-3 py-3 text-center text-gray-500 text-xs font-semibold">{row.generalList || <span className="text-gray-300">—</span>}</td>
                              <td className="px-3 py-3 text-center"><StatBadge val={row.longListed}      cls="bg-green-100 text-green-700" /></td>
                              <td className="px-3 py-3 text-center"><StatBadge val={row.forReview}       cls="bg-yellow-100 text-yellow-700" /></td>
                              <td className="px-3 py-3 text-center"><StatBadge val={row.disqualified}    cls="bg-red-100 text-red-700" /></td>
                              <td className="px-3 py-3 text-center"><StatBadge val={row.lateApplicant}   cls="bg-red-200 text-red-900" /></td>
                              <td className="px-3 py-3 text-center"><StatBadge val={row.govtPresent}     cls="bg-emerald-100 text-emerald-700" /></td>
                              <td className="px-3 py-3 text-center"><StatBadge val={row.govtWithin2Yrs}  cls="bg-amber-100 text-amber-700" /></td>
                              <td className="px-3 py-3 text-center"><StatBadge val={row.govtMoreThan6Mo} cls="bg-indigo-100 text-indigo-700" /></td>
                              <td className="px-3 py-3 text-center"><StatBadge val={row.govtLessThan6Mo} cls="bg-violet-100 text-violet-700" /></td>
                            </tr>

                            {/* ── Per-item breakdown rows (expanded) ── */}
                            {expanded && sortedItems.map(item => (
                              <tr key={item.itemNumber} className="bg-teal-50/60 border-b border-teal-100 border-l-4 border-l-teal-400">
                                <td className="pl-6 pr-2 py-2" />
                                <td className="px-3 py-2">
                                  <div className="flex items-center gap-2">
                                    <svg className="w-3 h-3 text-teal-400 shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2" />
                                    </svg>
                                    <span className="text-xs font-bold text-teal-800">{item.itemNumber}</span>
                                  </div>
                                </td>
                                <td className="px-3 py-2 text-center">
                                  <span className="text-[10px] text-gray-400 font-semibold">SG {item.salaryGrade}</span>
                                </td>
                                <td className="px-3 py-2 text-xs text-gray-400" />
                                <td className="px-3 py-2">
                                  {item.secretariats.length > 0 ? (
                                    <div className="flex flex-wrap gap-1">
                                      {item.secretariats.map(s => (
                                        <span key={s} className="inline-flex px-1.5 py-0.5 rounded-full bg-sky-50 text-sky-600 text-[10px] font-semibold border border-sky-100 whitespace-nowrap">{s}</span>
                                      ))}
                                    </div>
                                  ) : <span className="text-gray-300 text-[10px]">unassigned</span>}
                                </td>
                                <td className="px-3 py-2 text-center text-[10px] text-gray-400">1</td>
                                <td className="px-3 py-2 text-center"><span className="font-bold text-blue-600 text-xs">{item.totalCandidates}</span></td>
                                <td className="px-3 py-2 text-center text-[10px] text-gray-400 font-semibold">{item.generalList || '—'}</td>
                                <td className="px-3 py-2 text-center"><StatBadge val={item.longListed}      cls="bg-green-100 text-green-700" /></td>
                                <td className="px-3 py-2 text-center"><StatBadge val={item.forReview}       cls="bg-yellow-100 text-yellow-700" /></td>
                                <td className="px-3 py-2 text-center"><StatBadge val={item.disqualified}    cls="bg-red-100 text-red-700" /></td>
                                <td className="px-3 py-2 text-center"><StatBadge val={item.lateApplicant}   cls="bg-red-200 text-red-900" /></td>
                                <td className="px-3 py-2 text-center"><StatBadge val={item.govtPresent}     cls="bg-emerald-100 text-emerald-700" /></td>
                                <td className="px-3 py-2 text-center"><StatBadge val={item.govtWithin2Yrs}  cls="bg-amber-100 text-amber-700" /></td>
                                <td className="px-3 py-2 text-center"><StatBadge val={item.govtMoreThan6Mo} cls="bg-indigo-100 text-indigo-700" /></td>
                                <td className="px-3 py-2 text-center"><StatBadge val={item.govtLessThan6Mo} cls="bg-violet-100 text-violet-700" /></td>
                              </tr>
                            ))}
                          </React.Fragment>
                        );
                      })}
                    </tbody>

                    {/* ── Totals footer ── */}
                    <tfoot className="bg-teal-50 border-t-2 border-teal-300">
                      <tr>
                        <td />
                        <td className="px-3 py-3 font-bold text-teal-800 text-xs uppercase tracking-wide" colSpan={4}>
                          Totals — {sortedRows.length} position{sortedRows.length !== 1 ? 's' : ''}
                        </td>
                        <td className="px-3 py-3 text-center font-bold text-slate-700">{totals.itemCount}</td>
                        <td className="px-3 py-3 text-center font-bold text-blue-700">{totals.totalCandidates}</td>
                        <td className="px-3 py-3 text-center font-bold text-gray-600">{totals.generalList}</td>
                        <td className="px-3 py-3 text-center font-bold text-green-700">{totals.longListed}</td>
                        <td className="px-3 py-3 text-center font-bold text-yellow-700">{totals.forReview}</td>
                        <td className="px-3 py-3 text-center font-bold text-red-700">{totals.disqualified}</td>
                        <td className="px-3 py-3 text-center font-bold text-red-900">{totals.lateApplicant}</td>
                        <td className="px-3 py-3 text-center font-bold text-emerald-700">{totals.govtPresent}</td>
                        <td className="px-3 py-3 text-center font-bold text-amber-700">{totals.govtWithin2Yrs}</td>
                        <td className="px-3 py-3 text-center font-bold text-indigo-700">{totals.govtMoreThan6Mo}</td>
                        <td className="px-3 py-3 text-center font-bold text-violet-700">{totals.govtLessThan6Mo}</td>
                      </tr>
                    </tfoot>
                  </table>
                )}
              </div>

              {/* ── Footer ─────────────────────────────────────────────────────── */}
              <div className="px-6 py-3 border-t border-gray-100 flex justify-between items-center shrink-0">
                <p className="text-xs text-gray-400">
                  Data fetched system-wide — independent of main table filters. Click a row to expand per-item breakdown.
                  {posStatsLoading && <span className="ml-2 text-teal-500 font-semibold animate-pulse">Refreshing…</span>}
                </p>
                <button
                  onClick={() => setShowPositionStats(false)}
                  className="px-5 py-2 rounded-xl bg-gray-100 hover:bg-gray-200 text-gray-700 text-sm font-semibold transition-colors"
                >
                  Close
                </button>
              </div>

            </div>
          </div>
        );
      })()}

      {/* CBS Manual Modal — browse mode */}
      {showCBSManual && (
        <CompetencyDetailModal
          browseMode={true}
          onClose={() => setShowCBSManual(false)}
        />
      )}

      {/* CBS Manual Modal — specific competency from competencies list */}
      {cbsCompetency && (
        <CompetencyDetailModal
          competencyName={cbsCompetency.name}
          competencyType={cbsCompetency.competencyType}
          suggestedLevel="BASIC"
          onClose={() => setCbsCompetency(null)}
        />
      )}

      {/* Government Employment Modal */}
      {showGovtEmpModal && govtEmpCandidate && (() => {
        const ge = govtEmpCandidate.governmentEmployment;
        const isGovtEmp = ge && (ge.agency || ge.position || ge.status);
        const hasInput = govtEmpForm.agency || govtEmpForm.position || govtEmpForm.status;
        const formIsEmpty = !govtEmpForm.agency && !govtEmpForm.position && !govtEmpForm.status &&
                            !govtEmpForm.employmentPeriod && !govtEmpForm.employmentEndDate &&
                            !govtEmpForm.preAssessmentExam && !govtEmpForm.remarks;
        const isWithin2Years = govtEmpForm.employmentPeriod === 'within_2_years';

        // ── Pre-employment exam requirement ─────────────────────────────
        // A candidate is EXEMPT from the pre-employment exam only if they
        // are a government employee (present, or within the last 2 years)
        // with 6+ months of cumulative service, regardless of appointment
        // status (permanent/casual/contractual/etc.) — that's exactly what
        // employmentPeriod + preAssessmentExam together already capture.
        // Whether the exam applies AT ALL is a property of the item itself
        // (see the "Requires pre-employment examination" checkbox on the
        // vacancy), not of the candidate — so this only ever flags true
        // when both conditions line up.
        const itemVacancy = vacancies.find(v => v.itemNumber === govtEmpCandidate.itemNumber);
        const itemRequiresExam = !!itemVacancy?.requiresPreEmploymentExam;
        const isExemptFromExam = !!govtEmpForm.employmentPeriod && govtEmpForm.preAssessmentExam === 'more_than_6_months';
        const needsPreEmploymentExam = itemRequiresExam && !isExemptFromExam;

        // ── Audit: check employmentEndDate against the publication range's endDate ──
        // The end date must fall within [pubEndDate − 2 years, pubEndDate] to be valid.
        // Uses THIS candidate's own publication range specifically — not
        // whatever the page-level filter currently happens to be set to,
        // which could be a different range entirely (e.g. this modal was
        // reached via the siblings cross-reference panel further below).
        const pubRangeIdForAudit = govtEmpCandidate.publicationRangeId || selectedPublicationRangeRef.current;
        const pubRange = publicationRanges.find(r => r._id === pubRangeIdForAudit);
        const pubEndDate = pubRange?.endDate ? new Date(pubRange.endDate) : null;

        let endDateAudit = null; // null = no issue; object = warning info
        if (isWithin2Years && govtEmpForm.employmentEndDate && pubEndDate) {
          const empEnd = new Date(govtEmpForm.employmentEndDate);
          const twoYearsBefore = new Date(pubEndDate);
          twoYearsBefore.setFullYear(twoYearsBefore.getFullYear() - 2);

          const afterPubEnd   = empEnd > pubEndDate;
          const beforeCutoff  = empEnd < twoYearsBefore;

          if (afterPubEnd) {
            endDateAudit = {
              type: 'error',
              message: `Employment end date is after the publication end date (${pubEndDate.toLocaleDateString('en-PH', { year:'numeric', month:'short', day:'numeric' })}). This cannot be "within last 2 years" of the vacancy.`,
            };
          } else if (beforeCutoff) {
            endDateAudit = {
              type: 'warn',
              message: `Employment ended more than 2 years before the publication end date (${pubEndDate.toLocaleDateString('en-PH', { year:'numeric', month:'short', day:'numeric' })}). This does NOT qualify as "within last 2 years."`,
            };
          }
        } else if (isWithin2Years && govtEmpForm.employmentEndDate && !pubEndDate) {
          // No publication range selected — cannot validate, soft notice
          endDateAudit = {
            type: 'info',
            message: 'No publication range is selected, so the 2-year window cannot be verified automatically.',
          };
        }

        return (
          <div className="fixed inset-0 bg-gray-600 bg-opacity-50 flex items-center justify-center z-50 p-4" role="dialog" aria-modal="true" aria-labelledby="govt-emp-modal-title">
            <div className="bg-white rounded-2xl shadow-2xl w-full max-w-2xl flex flex-col max-h-[92vh]">
              {/* Header */}
              <div className="px-6 pt-5 pb-4 border-b border-gray-100 flex items-center justify-between">
                <div className="flex items-center gap-3">
                  <div className={`w-9 h-9 rounded-xl flex items-center justify-center ${
                    hasInput && govtEmpForm.employmentPeriod === 'present'        ? 'bg-emerald-100' :
                    hasInput && govtEmpForm.employmentPeriod === 'within_2_years' ? 'bg-amber-100'   :
                    hasInput ? 'bg-indigo-100' : 'bg-gray-100'
                  }`}>
                    <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" className={`w-5 h-5 ${
                      hasInput && govtEmpForm.employmentPeriod === 'present'        ? 'text-emerald-600' :
                      hasInput && govtEmpForm.employmentPeriod === 'within_2_years' ? 'text-amber-500'   :
                      hasInput ? 'text-indigo-600' : 'text-gray-400'
                    }`} fill="currentColor">
                      <path d="M12 3L2 9h2v10h3v-6h3v6h4v-6h3v6h3V9h2L12 3z" />
                    </svg>
                  </div>
                  <div>
                    <h2 id="govt-emp-modal-title" className="text-sm font-bold text-gray-900">Government Employment</h2>
                    <p className="text-xs text-gray-500">{govtEmpCandidate.fullName}</p>
                  </div>
                </div>
                <button onClick={closeGovtEmpModal} className="text-gray-400 hover:text-gray-600 transition-colors" aria-label="Close">
                  <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" /></svg>
                </button>
              </div>

              {/* Body */}
              <div className="px-6 py-5 space-y-4 flex-1 overflow-y-auto">
                {/* Status pill */}
                <div className={`flex items-center gap-2 px-3 py-2 rounded-lg text-xs font-semibold ${
                  hasInput && govtEmpForm.employmentPeriod === 'present'        ? 'bg-emerald-50 text-emerald-700' :
                  hasInput && govtEmpForm.employmentPeriod === 'within_2_years' ? 'bg-amber-50 text-amber-700'     :
                  hasInput ? 'bg-indigo-50 text-indigo-700' : 'bg-gray-50 text-gray-500'
                }`}>
                  <span className={`w-2 h-2 rounded-full shrink-0 ${
                    hasInput && govtEmpForm.employmentPeriod === 'present'        ? 'bg-emerald-500' :
                    hasInput && govtEmpForm.employmentPeriod === 'within_2_years' ? 'bg-amber-500'   :
                    hasInput ? 'bg-indigo-500' : 'bg-gray-300'
                  }`} />
                  {hasInput && govtEmpForm.employmentPeriod === 'present'        ? 'Present government employee' :
                   hasInput && govtEmpForm.employmentPeriod === 'within_2_years' ? 'Government employee within last 2 years' :
                   hasInput ? 'Government employee (period not set)' : 'No government employment details set'}
                </div>

                {itemRequiresExam && (
                  <div className={`flex items-center gap-2 px-3 py-2 rounded-lg text-xs font-semibold ${
                    needsPreEmploymentExam ? 'bg-red-50 text-red-700' : 'bg-emerald-50 text-emerald-700'
                  }`}>
                    <span className={`w-2 h-2 rounded-full shrink-0 ${needsPreEmploymentExam ? 'bg-red-500' : 'bg-emerald-500'}`} />
                    {needsPreEmploymentExam
                      ? 'Requires pre-employment examination — not exempt (this item requires it)'
                      : 'Exempt from pre-employment examination — 6+ months of recent government service'}
                  </div>
                )}

                {govtEmpAiFilled && (
                  <div className="flex items-start gap-2 rounded-xl border border-purple-200 bg-purple-50 px-4 py-3">
                    <svg className="w-4 h-4 shrink-0 mt-0.5 text-purple-500" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9.663 17h4.673M12 3v1m6.364 1.636l-.707.707M21 12h-1M4 12H3m3.343-5.657l-.707-.707m2.828 9.9a5 5 0 117.072 0l-.548.547A3.374 3.374 0 0014 18.469V19a2 2 0 11-4 0v-.531c0-.895-.356-1.754-.988-2.386l-.548-.547z" />
                    </svg>
                    <p className="text-xs text-purple-800">
                      Some fields below were pre-filled from the AI evaluation draft. Please verify them against the candidate's actual documents before saving.
                    </p>
                  </div>
                )}

                {/* Sibling panel: same applicant under other item numbers */}
                {(govtEmpSiblingsLoading || govtEmpSiblings.length > 0) && (() => {
                  if (govtEmpSiblingsLoading) {
                    return (
                      <div className="rounded-xl border border-blue-200 bg-blue-50 px-4 py-3 flex items-center gap-2">
                        <svg className="w-4 h-4 text-blue-400 animate-spin shrink-0" fill="none" viewBox="0 0 24 24">
                          <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                          <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8v8z" />
                        </svg>
                        <p className="text-xs text-blue-600">Checking for related applications…</p>
                      </div>
                    );
                  }
                  const sibsWithData = govtEmpSiblings.filter(s =>
                    s.governmentEmployment &&
                    (s.governmentEmployment.agency || s.governmentEmployment.position ||
                     s.governmentEmployment.status || s.governmentEmployment.preAssessmentExam)
                  );
                  const sibsWithout = govtEmpSiblings.filter(s =>
                    !s.governmentEmployment ||
                    (!s.governmentEmployment.agency && !s.governmentEmployment.position &&
                     !s.governmentEmployment.status && !s.governmentEmployment.preAssessmentExam)
                  );
                  return (
                    <div className="rounded-xl border border-blue-200 bg-blue-50 px-4 py-3 space-y-3">
                      {/* Header */}
                      <div className="flex items-start gap-2">
                        <svg className="w-4 h-4 shrink-0 mt-0.5 text-blue-500" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M13 16h-1v-4h-1m1-4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
                        </svg>
                        <div>
                          <p className="text-xs font-bold text-blue-900">
                            {govtEmpCandidate.fullName} applied to {govtEmpSiblings.length} other item{govtEmpSiblings.length > 1 ? 's' : ''}.
                          </p>
                          <label className="flex items-start gap-1.5 mt-1.5 cursor-pointer">
                            <input
                              type="checkbox"
                              checked={propagateToSiblings}
                              onChange={(e) => setPropagateToSiblings(e.target.checked)}
                              className="mt-0.5 h-3.5 w-3.5 rounded border-blue-300 text-blue-600 focus:ring-blue-500"
                            />
                            <span className="text-[10px] text-blue-700">
                              Also apply this save to {govtEmpCandidate.fullName}'s other application{govtEmpSiblings.length > 1 ? 's' : ''} above — it's the same person, so their government employment status shouldn't differ by item. Uncheck to update only this record.
                            </span>
                          </label>
                        </div>
                      </div>

                      {/* Siblings WITH existing data - show suggestion cards */}
                      {sibsWithData.length > 0 && (
                        <div className="space-y-2">
                          <p className="text-[10px] font-bold text-blue-700 uppercase tracking-wide">Data already saved on other applications:</p>
                          {sibsWithData.map(sib => {
                            const sibVacancy = vacancies.find(v => v.itemNumber === sib.itemNumber);
                            const ge = sib.governmentEmployment;
                            const enteredBy = ge?.lastUpdatedBy?.name;
                            const isCurrentUser = ge?.lastUpdatedBy?._id === user._id ||
                                                  ge?.lastUpdatedBy === user._id;
                            return (
                              <div key={sib._id} className="bg-white rounded-lg border border-blue-200 px-3 py-2.5 space-y-1.5">
                                {/* Item + position row */}
                                <div className="flex items-center justify-between gap-2">
                                  <div className="flex items-center gap-1.5 min-w-0">
                                    <svg className="w-3 h-3 shrink-0 text-blue-400" fill="currentColor" viewBox="0 0 24 24">
                                      <path d="M12 3L2 9h2v10h3v-6h3v6h4v-6h3v6h3V9h2L12 3z" />
                                    </svg>
                                    <span className="text-xs font-bold text-blue-800">{sib.itemNumber}</span>
                                    {sibVacancy?.position && (
                                      <span className="text-[10px] text-blue-500 truncate">{sibVacancy.position}</span>
                                    )}
                                  </div>
                                  {/* Who entered the data */}
                                  {enteredBy ? (
                                    <span className={`text-[10px] font-semibold px-1.5 py-0.5 rounded-full shrink-0 ${
                                      isCurrentUser ? 'bg-green-100 text-green-700' : 'bg-orange-100 text-orange-700'
                                    }`}>
                                      {isCurrentUser ? 'You' : enteredBy}
                                    </span>
                                  ) : null}
                                </div>
                                {/* Data preview */}
                                <div className="flex flex-wrap gap-x-3 gap-y-0.5 text-[10px] text-gray-600">
                                  {ge.agency    && <span><span className="font-semibold text-gray-700">Agency:</span> {ge.agency}</span>}
                                  {ge.position  && <span><span className="font-semibold text-gray-700">Position:</span> {ge.position}</span>}
                                  {ge.status    && <span><span className="font-semibold text-gray-700">Status:</span> {ge.status}</span>}
                                  {ge.employmentPeriod && (
                                    <span><span className="font-semibold text-gray-700">Period:</span> {
                                      ge.employmentPeriod === 'present' ? 'Present' : 'Within Last 2 Yrs'
                                    }</span>
                                  )}
                                  {ge.preAssessmentExam && (
                                    <span><span className="font-semibold text-gray-700">Pre-Exam:</span> {
                                      ge.preAssessmentExam === 'more_than_6_months' ? '>6 months' : '<6 months'
                                    }</span>
                                  )}
                                </div>
                                {/* Use this data button */}
                                <button
                                  type="button"
                                  onClick={() => setGovtEmpForm({
                                    agency:            ge.agency            || '',
                                    position:          ge.position          || '',
                                    status:            ge.status            || '',
                                    employmentPeriod:  ge.employmentPeriod  || '',
                                    employmentEndDate: ge.employmentEndDate
                                      ? ge.employmentEndDate.toString().slice(0, 10)
                                      : '',
                                    preAssessmentExam: ge.preAssessmentExam || '',
                                    remarks:           ge.remarks           || ''
                                  })}
                                  className="text-[10px] font-bold text-indigo-600 hover:text-indigo-800 hover:bg-indigo-50 px-2 py-1 rounded-lg border border-indigo-200 transition-colors"
                                >
                                  Use this data
                                </button>
                              </div>
                            );
                          })}
                        </div>
                      )}

                      {/* Siblings WITHOUT data - info only */}
                      {sibsWithout.length > 0 && (
                        <div>
                          <p className="text-[10px] font-bold text-blue-700 uppercase tracking-wide mb-1">Other items with no data yet:</p>
                          <div className="flex flex-wrap gap-1.5">
                            {sibsWithout.map(sib => {
                              const sibVacancy = vacancies.find(v => v.itemNumber === sib.itemNumber);
                              return (
                                <span key={sib._id} className="text-[10px] bg-white border border-blue-100 text-blue-600 px-2 py-1 rounded-lg font-semibold">
                                  {sib.itemNumber}{sibVacancy?.position ? ` – ${sibVacancy.position}` : ''}
                                </span>
                              );
                            })}
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })()}

                {/* Row 1: Agency + Position */}
                <div className="grid grid-cols-2 gap-4">
                  <AutocompleteInput
                    label="Government Agency"
                    value={govtEmpForm.agency}
                    onChange={v => setGovtEmpForm(f => ({ ...f, agency: v }))}
                    options={PH_GOVERNMENT_AGENCIES}
                    placeholder="Type to search agencies…"
                  />
                  <AutocompleteInput
                    label="Position"
                    value={govtEmpForm.position}
                    onChange={v => setGovtEmpForm(f => ({ ...f, position: v }))}
                    options={govtEmpPositions}
                    onAddCustom={newVal => setGovtEmpCustomPositions(prev =>
                      prev.includes(newVal) ? prev : [...prev, newVal]
                    )}
                    placeholder="Type to search positions…"
                  />
                </div>

                {/* Row 2: Employment Status (full width) */}
                <div>
                  <label className="block text-xs font-semibold text-gray-700 mb-1">Employment Status</label>
                  <select
                    value={govtEmpForm.status}
                    onChange={e => setGovtEmpForm(f => ({ ...f, status: e.target.value }))}
                    className="w-full px-3 py-2 text-sm border border-gray-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-indigo-400 focus:border-transparent transition-all bg-white"
                  >
                    <option value="">— Select status —</option>
                    <option value="Permanent">Permanent</option>
                    <option value="Casual">Casual</option>
                    <option value="Temporary">Temporary</option>
                    <option value="Co-terminus with the incumbent">Co-terminus with the incumbent</option>
                    <option value="Contractual-PS">Contractual-PS</option>
                    <option value="Contractual">Contractual</option>
                  </select>
                </div>

                {/* Employment End Date — only shown when Within Last 2 Years is selected */}
                {isWithin2Years && (
                  <div>
                    <label className="block text-xs font-semibold text-gray-700 mb-1">
                      Employment End Date
                      <span className="ml-1 font-semibold text-red-500">*</span>
                      <span className="ml-1 font-normal text-gray-400">(required)</span>
                    </label>
                    <input
                      type="date"
                      value={govtEmpForm.employmentEndDate}
                      max={pubEndDate ? pubEndDate.toISOString().slice(0, 10) : undefined}
                      onChange={e => setGovtEmpForm(f => ({ ...f, employmentEndDate: e.target.value }))}
                      className={`w-full px-3 py-2 text-sm border rounded-lg focus:outline-none focus:ring-2 focus:border-transparent transition-all ${
                        endDateAudit?.type === 'error' ? 'border-red-400 focus:ring-red-400 bg-red-50'       :
                        endDateAudit?.type === 'warn'  ? 'border-amber-400 focus:ring-amber-400 bg-amber-50' :
                        !govtEmpForm.employmentEndDate  ? 'border-amber-300 focus:ring-amber-400 bg-amber-50' :
                        'border-gray-200 focus:ring-indigo-400'
                      }`}
                    />
                  </div>
                )}

                {/* Audit feedback banner for end date */}
                {isWithin2Years && endDateAudit && (
                  <div className={`flex items-start gap-2 px-3 py-2.5 rounded-lg text-xs font-medium ${
                    endDateAudit.type === 'error' ? 'bg-red-50 text-red-700 border border-red-200'       :
                    endDateAudit.type === 'warn'  ? 'bg-amber-50 text-amber-800 border border-amber-200' :
                    'bg-blue-50 text-blue-700 border border-blue-200'
                  }`}>
                    {endDateAudit.type === 'error' && <svg className="w-4 h-4 shrink-0 mt-px text-red-500" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M10 14l2-2m0 0l2-2m-2 2l-2-2m2 2l2 2m7-2a9 9 0 11-18 0 9 9 0 0118 0z" /></svg>}
                    {endDateAudit.type === 'warn'  && <svg className="w-4 h-4 shrink-0 mt-px text-amber-500" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 9v2m0 4h.01M10.29 3.86L1.82 18a2 2 0 001.71 3h16.94a2 2 0 001.71-3L13.71 3.86a2 2 0 00-3.42 0z" /></svg>}
                    {endDateAudit.type === 'info'  && <svg className="w-4 h-4 shrink-0 mt-px text-blue-500" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M13 16h-1v-4h-1m1-4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z" /></svg>}
                    <span>{endDateAudit.message}</span>
                  </div>
                )}
                {isWithin2Years && !endDateAudit && govtEmpForm.employmentEndDate && pubEndDate && (
                  <div className="flex items-center gap-2 px-3 py-2 rounded-lg text-xs font-medium bg-green-50 text-green-700 border border-green-200">
                    <svg className="w-4 h-4 shrink-0 text-green-500" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 12l2 2 4-4m6 2a9 9 0 11-18 0 9 9 0 0118 0z" /></svg>
                    <span>End date is within 2 years of the publication end date ({pubEndDate.toLocaleDateString('en-PH', { year: 'numeric', month: 'short', day: 'numeric' })}).</span>
                  </div>
                )}
                {isWithin2Years && !govtEmpForm.employmentEndDate && (
                  <p className="text-xs text-red-600 flex items-center gap-1 font-semibold">
                    <svg className="w-3.5 h-3.5 shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 9v2m0 4h.01M10.29 3.86L1.82 18a2 2 0 001.71 3h16.94a2 2 0 001.71-3L13.71 3.86a2 2 0 00-3.42 0z" /></svg>
                    Employment End Date is required for "Within Last 2 Years".
                  </p>
                )}

                {/* Row 3: Employment Period + Pre-Assessment Exam side by side */}
                <div className="grid grid-cols-2 gap-4">
                  {/* Employment Period */}
                  <div>
                    <label className="block text-xs font-semibold text-gray-700 mb-2">Employment Period</label>
                    <div className="flex flex-col gap-2">
                      {[
                        { value: 'present',        label: 'Present Employment',  color: 'peer-checked:border-emerald-500 peer-checked:bg-emerald-50', dot: 'bg-emerald-500', text: 'peer-checked:text-emerald-700' },
                        { value: 'within_2_years', label: 'Within Last 2 Years', color: 'peer-checked:border-amber-500 peer-checked:bg-amber-50',     dot: 'bg-amber-500',   text: 'peer-checked:text-amber-700'  },
                      ].map(({ value, label, color, dot, text }) => (
                        <label key={value} className="cursor-pointer">
                          <input
                            type="radio"
                            name="employmentPeriod"
                            value={value}
                            checked={govtEmpForm.employmentPeriod === value}
                            onChange={() => setGovtEmpForm(f => ({
                              ...f,
                              employmentPeriod: value,
                              ...(value !== 'within_2_years' ? { employmentEndDate: '' } : {})
                            }))}
                            className="peer sr-only"
                          />
                          <div className={`flex items-center gap-2 px-3 py-2.5 rounded-lg border-2 border-gray-200 transition-all ${color}`}>
                            <span className={`w-2.5 h-2.5 rounded-full shrink-0 ${govtEmpForm.employmentPeriod === value ? dot : 'bg-gray-300'}`} />
                            <span className={`text-xs font-semibold ${govtEmpForm.employmentPeriod === value ? text.replace('peer-checked:', '') : 'text-gray-500'}`}>{label}</span>
                          </div>
                        </label>
                      ))}
                    </div>
                    {govtEmpForm.employmentPeriod && (
                      <button type="button" onClick={() => setGovtEmpForm(f => ({ ...f, employmentPeriod: '', employmentEndDate: '' }))} className="mt-1.5 text-xs text-gray-400 hover:text-gray-600 transition-colors">Clear selection</button>
                    )}
                  </div>

                  {/* Pre-Assessment Examination */}
                  <div>
                    <label className="block text-xs font-semibold text-gray-700 mb-2">
                      In Consideration of Pre-Assessment Examination
                      <span className="ml-1 font-semibold text-red-500">*</span>
                    </label>
                    <div className="flex flex-col gap-2">
                      {[
                        { value: 'more_than_6_months', label: 'More than 6 Months', color: 'peer-checked:border-indigo-500 peer-checked:bg-indigo-50', dot: 'bg-indigo-500', text: 'peer-checked:text-indigo-700' },
                        { value: 'less_than_6_months', label: 'Less than 6 Months', color: 'peer-checked:border-violet-500 peer-checked:bg-violet-50', dot: 'bg-violet-500', text: 'peer-checked:text-violet-700' },
                      ].map(({ value, label, color, dot, text }) => (
                        <label key={value} className="cursor-pointer">
                          <input
                            type="radio"
                            name="preAssessmentExam"
                            value={value}
                            checked={govtEmpForm.preAssessmentExam === value}
                            onChange={() => setGovtEmpForm(f => ({ ...f, preAssessmentExam: value }))}
                            className="peer sr-only"
                          />
                          <div className={`flex items-center gap-2 px-3 py-2.5 rounded-lg border-2 border-gray-200 transition-all ${color}`}>
                            <span className={`w-2.5 h-2.5 rounded-full shrink-0 ${govtEmpForm.preAssessmentExam === value ? dot : 'bg-gray-300'}`} />
                            <span className={`text-xs font-semibold ${govtEmpForm.preAssessmentExam === value ? text.replace('peer-checked:', '') : 'text-gray-500'}`}>{label}</span>
                          </div>
                        </label>
                      ))}
                    </div>
                    {govtEmpForm.preAssessmentExam && (
                      <button type="button" onClick={() => setGovtEmpForm(f => ({ ...f, preAssessmentExam: '' }))} className="mt-1.5 text-xs text-gray-400 hover:text-gray-600 transition-colors">Clear selection</button>
                    )}
                  </div>
                </div>

                {/* Remarks */}
                <div>
                  <label className="block text-xs font-semibold text-gray-700 mb-1">Remarks</label>
                  <textarea
                    value={govtEmpForm.remarks}
                    onChange={e => setGovtEmpForm(f => ({ ...f, remarks: e.target.value }))}
                    placeholder="Optional notes about this employment…"
                    rows={2}
                    className="w-full px-3 py-2 text-sm border border-gray-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-indigo-400 focus:border-transparent transition-all resize-none"
                  />
                </div>

                {/* Clear hint */}
                {hasInput ? (
                  <p className="text-xs text-gray-400">
                    Clear all fields and save to remove this applicant's government employment record entirely.
                  </p>
                ) : (
                  <p className="text-xs text-amber-600 font-medium flex items-center gap-1">
                    <svg className="w-3.5 h-3.5 shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M13 16h-1v-4h-1m1-4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z" /></svg>
                    All fields are empty — saving now will clear any existing government employment record for this applicant.
                  </p>
                )}
              </div>

              {/* Footer */}
              <div className="px-6 py-4 border-t border-gray-100 flex justify-between items-center gap-2 shrink-0">
                {/* Clear All button on the left */}
                <button
                  type="button"
                  onClick={() => setGovtEmpForm({ agency: '', position: '', status: '', employmentPeriod: '', employmentEndDate: '', preAssessmentExam: '', remarks: '' })}
                  disabled={govtEmpLoading}
                  className="px-4 py-2 text-xs font-semibold text-red-500 hover:bg-red-50 border border-red-200 rounded-xl transition-all disabled:opacity-50 disabled:cursor-not-allowed flex items-center gap-1.5"
                  title="Clear all form fields (does not affect saved data until you Save)"
                >
                  <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" /></svg>
                  Clear All
                </button>
                {/* Cancel + Save on the right */}
                <div className="flex gap-2">
                  <button
                    onClick={closeGovtEmpModal}
                    disabled={govtEmpLoading}
                    className="px-4 py-2 text-xs font-semibold text-gray-600 hover:bg-gray-100 rounded-xl transition-all"
                  >
                    Cancel
                  </button>
                  <button
                    onClick={handleSaveGovtEmp}
                    disabled={
                      govtEmpLoading ||
                      endDateAudit?.type === 'error' ||
                      (!formIsEmpty && !govtEmpForm.preAssessmentExam) ||
                      (govtEmpForm.employmentPeriod === 'within_2_years' && !govtEmpForm.employmentEndDate)
                    }
                    title={
                      endDateAudit?.type === 'error'
                        ? 'Fix the employment end date error before saving.'
                        : (!formIsEmpty && !govtEmpForm.preAssessmentExam)
                        ? 'Select an option for "In Consideration of Pre-Assessment Examination" before saving.'
                        : (govtEmpForm.employmentPeriod === 'within_2_years' && !govtEmpForm.employmentEndDate)
                        ? 'Employment End Date is required when "Within Last 2 Years" is selected.'
                        : formIsEmpty
                        ? 'Save empty form to remove government employment record for this applicant.'
                        : undefined
                    }
                    className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl text-xs font-semibold text-white transition-all hover:opacity-90 disabled:opacity-50 disabled:cursor-not-allowed"
                    style={{ background: 'linear-gradient(135deg,#4f46e5,#6366f1)' }}
                  >
                    {govtEmpLoading ? (
                      <><div className="w-3.5 h-3.5 border-2 border-white border-t-transparent rounded-full animate-spin" />Saving…</>
                    ) : (
                      <>
                        <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 13l4 4L19 7" /></svg>
                        {propagateToSiblings && govtEmpSiblings.length > 0
                          ? `Save & Apply to ${govtEmpSiblings.length} Other${govtEmpSiblings.length > 1 ? 's' : ''}`
                          : 'Save'}
                      </>
                    )}
                  </button>
                </div>
              </div>
            </div>
          </div>
        );
      })()}

      {govtEmpOverwriteConfirm && govtEmpCandidate && (
        <div className="fixed inset-0 bg-black bg-opacity-60 flex items-center justify-center z-[60] p-4" role="alertdialog" aria-modal="true" aria-labelledby="govtemp-overwrite-title">
          <div className="bg-white rounded-2xl shadow-2xl w-full max-w-lg flex flex-col max-h-[85vh]">
            <div className="px-6 pt-5 pb-4 border-b border-gray-100 flex items-start gap-3">
              <div className="w-10 h-10 rounded-full bg-amber-100 flex items-center justify-center shrink-0">
                <svg className="w-5 h-5 text-amber-600" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 9v3.75m9-.75a9 9 0 11-18 0 9 9 0 0118 0zm-9 3.75h.008v.008H12v-.008z" />
                </svg>
              </div>
              <div>
                <h2 id="govtemp-overwrite-title" className="text-base font-bold text-gray-900">This will overwrite existing data</h2>
                <p className="text-xs text-gray-500 mt-1">
                  Government employment details were already set, and this save would change them. Review what's being replaced before continuing.
                </p>
              </div>
            </div>

            <div className="flex-1 overflow-y-auto px-6 py-4 space-y-4">
              {govtEmpOverwriteConfirm.primaryHasConflict && (
                <div>
                  <p className="text-xs font-bold text-gray-700 mb-1.5">{govtEmpCandidate.fullName} — {govtEmpCandidate.itemNumber}</p>
                  <div className="rounded-lg border border-gray-200 divide-y divide-gray-100 overflow-hidden">
                    <div className="px-3 py-2 bg-red-50">
                      <p className="text-[10px] font-bold text-red-500 uppercase tracking-wide">Current (will be replaced)</p>
                      <p className="text-xs text-gray-700 mt-0.5">{summarizeGovtEmp(govtEmpCandidate.governmentEmployment)}</p>
                    </div>
                    <div className="px-3 py-2 bg-emerald-50">
                      <p className="text-[10px] font-bold text-emerald-600 uppercase tracking-wide">New</p>
                      <p className="text-xs text-gray-700 mt-0.5">{summarizeGovtEmp(govtEmpForm)}</p>
                    </div>
                  </div>
                </div>
              )}

              {govtEmpOverwriteConfirm.conflictingSiblings.length > 0 && (
                <div>
                  <p className="text-xs font-bold text-gray-700 mb-1.5">
                    {govtEmpOverwriteConfirm.conflictingSiblings.length} other application{govtEmpOverwriteConfirm.conflictingSiblings.length > 1 ? 's' : ''} with different existing data
                  </p>
                  <div className="space-y-2">
                    {govtEmpOverwriteConfirm.conflictingSiblings.map(sib => (
                      <div key={sib._id} className="rounded-lg border border-gray-200 overflow-hidden">
                        <p className="px-3 pt-2 text-xs font-semibold text-gray-800">{sib.itemNumber}</p>
                        <div className="px-3 pb-2">
                          <p className="text-[10px] font-bold text-red-500 uppercase tracking-wide mt-1">Current</p>
                          <p className="text-xs text-gray-600">{summarizeGovtEmp(sib.governmentEmployment)}</p>
                          {sib.governmentEmployment?.lastUpdatedBy?.name && (
                            <p className="text-[10px] text-gray-400 mt-0.5">Last set by {sib.governmentEmployment.lastUpdatedBy.name}</p>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                  <p className="text-[10px] text-gray-400 mt-1.5">All of these will be replaced with: {summarizeGovtEmp(govtEmpForm)}</p>
                </div>
              )}
            </div>

            <div className="px-6 py-4 border-t border-gray-100 flex justify-end gap-2">
              <button
                onClick={() => setGovtEmpOverwriteConfirm(null)}
                className="px-4 py-2 text-sm font-medium text-gray-600 hover:text-gray-800"
              >
                Cancel
              </button>
              <button
                onClick={performGovtEmpSave}
                className="px-4 py-2 text-sm font-semibold text-white bg-red-600 hover:bg-red-700 rounded-lg transition-colors"
              >
                Overwrite & Save
              </button>
            </div>
          </div>
        </div>
      )}

      {showCommentModal && commentModalMinimized && candidateDetails && (
        <div className="fixed bottom-5 right-5 z-50">
          <button
            onClick={restoreCommentModal}
            className="flex items-center gap-3 bg-white border border-gray-200 shadow-xl rounded-2xl pl-4 pr-5 py-3 hover:shadow-2xl transition-shadow"
            aria-label={`Restore Update Status for ${candidateDetails.fullName}`}
          >
            {aiLoading ? (
              <div className="w-5 h-5 border-2 border-indigo-200 border-t-indigo-600 rounded-full animate-spin shrink-0" />
            ) : aiDraft ? (
              <div className="w-5 h-5 rounded-full bg-emerald-100 flex items-center justify-center shrink-0">
                <svg className="w-3 h-3 text-emerald-600" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={3} d="M5 13l4 4L19 7" /></svg>
              </div>
            ) : (
              <div className="w-5 h-5 rounded-full bg-gray-100 shrink-0" />
            )}
            <div className="text-left min-w-0">
              <p className="text-xs font-semibold text-gray-900 truncate max-w-[180px]">{candidateDetails.fullName}</p>
              <p className="text-[11px] text-gray-500">
                {aiLoading
                  ? (aiProgress?.stage === 'evaluating' ? 'AI analyzing…' : `Reading documents… ${aiProgress?.docsCompleted ?? 0}/${aiProgress?.docsTotal ?? 0}`)
                  : aiDraft ? 'AI draft ready — click to view' : 'Update Status minimized'}
              </p>
            </div>
          </button>
        </div>
      )}

      {showAttendanceModal && (() => {
        const raters = attendancePool.filter(u => u.roleGroup === 'Rater');
        const secretariat = attendancePool.filter(u => u.roleGroup === 'Secretariat');
        const selectedCount = selectedAttendeeIds.size;

        const renderRow = (u) => (
          <label
            key={u._attendeeKey}
            className="flex items-start gap-3 px-3 py-2 rounded-lg hover:bg-gray-50 cursor-pointer"
          >
            <input
              type="checkbox"
              checked={selectedAttendeeIds.has(u._attendeeKey)}
              onChange={() => toggleAttendee(u._attendeeKey)}
              className="mt-0.5 h-4 w-4 rounded border-gray-300 text-emerald-600 focus:ring-emerald-500"
            />
            <span className="flex-1 min-w-0">
              <span className="block text-sm font-medium text-gray-900">{u.name}</span>
              <span className="block text-xs text-gray-500">
                {[u.raterType, u.position].filter(Boolean).join(' · ') || (u.roleGroup === 'Secretariat' ? 'Secretariat' : '')}
              </span>
            </span>
          </label>
        );

        return (
          <div className="fixed inset-0 bg-gray-600 bg-opacity-50 flex items-center justify-center z-50 p-4" role="dialog" aria-modal="true" aria-labelledby="attendance-modal-title">
            <div className="bg-white rounded-2xl shadow-2xl w-full max-w-lg flex flex-col max-h-[85vh]">
              <div className="px-6 pt-5 pb-4 border-b border-gray-100">
                <h2 id="attendance-modal-title" className="text-base font-bold text-gray-900">Who is present at this deliberation?</h2>
                <p className="text-xs text-gray-500 mt-1">
                  Only the people you check here will appear as signatories on the report. This has to be confirmed each time — assignment to the item doesn't mean attendance at this particular deliberation.
                </p>
              </div>

              <div className="px-3 py-3 flex-1 overflow-y-auto">
                {attendancePool.length === 0 ? (
                  <p className="text-sm text-gray-500 px-3 py-6 text-center">No raters or secretariat staff are assigned to this item.</p>
                ) : (
                  <>
                    {raters.length > 0 && (
                      <div className="mb-2">
                        <p className="px-3 text-[10px] font-bold text-gray-400 uppercase tracking-wide mb-1">Raters</p>
                        {raters.map(renderRow)}
                      </div>
                    )}
                    {secretariat.length > 0 && (
                      <div>
                        <p className="px-3 text-[10px] font-bold text-gray-400 uppercase tracking-wide mb-1">Secretariat</p>
                        {secretariat.map(renderRow)}
                      </div>
                    )}
                  </>
                )}
              </div>

              <div className="px-6 py-4 border-t border-gray-100 flex items-center justify-between gap-3">
                <p className="text-xs text-gray-500">
                  {selectedCount === 0 ? 'No one selected yet — report will have no signature blocks.' : `${selectedCount} selected`}
                </p>
                <div className="flex gap-2">
                  <button
                    onClick={closeAttendanceModal}
                    className="px-4 py-2 text-sm font-medium text-gray-600 hover:text-gray-800"
                  >
                    Cancel
                  </button>
                  <button
                    onClick={handleConfirmAttendance}
                    className="px-4 py-2 text-sm font-semibold text-white bg-emerald-700 hover:bg-emerald-800 rounded-lg transition-colors"
                  >
                    Continue to Report
                  </button>
                </div>
              </div>
            </div>
          </div>
        );
      })()}

      {showReportModal && (
        <div className="fixed inset-0 bg-gray-600 bg-opacity-50 overflow-y-auto h-full w-full z-50" role="dialog" aria-modal="true" aria-labelledby="report-modal-title">
          <div className="relative top-10 mx-auto p-5 border w-11/12 max-w-4xl shadow-lg rounded-md bg-white">
            <div className="flex justify-between items-center mb-4">
              <h2 id="report-modal-title" className="text-xl font-bold text-gray-900">Candidate Report</h2>
              <button
                onClick={closeReportModal}
                aria-label="Close report modal"
                className="text-gray-500 hover:text-gray-700 text-xl font-bold"
              >
                ×
              </button>
            </div>
            <PDFReport 
              candidateId={reportCandidateId} 
              itemNumber={reportItemNumber} 
              publicationRangeId={selectedPublicationRange || null}
              user={user} 
              raters={reportRaters}
            />
          </div>
        </div>
      )}

      <ChatPanel currentUserId={user._id} currentUserName={user.name} />
    </div>
  );
};

// ── Government Employment Data ────────────────────────────────────────────────

const GOVT_EMP_POSITIONS = [
  'ACCOUNTANT I','ACCOUNTANT II','ACCOUNTANT III','ACCOUNTING ANALYST',
  'ADMINISTRATIVE AIDE IV','ADMINISTRATIVE AIDE VI',
  'ADMINISTRATIVE ASSISTANT I','ADMINISTRATIVE ASSISTANT II','ADMINISTRATIVE ASSISTANT III',
  'ADMINISTRATIVE OFFICER I','ADMINISTRATIVE OFFICER II','ADMINISTRATIVE OFFICER III',
  'ADMINISTRATIVE OFFICER IV','ADMINISTRATIVE OFFICER V',
  'ADMINISTRATIVE STAFF','ADMINISTRATIVE SUPPORT STAFF',
  'APPLICATION DEVELOPER II','ATTORNEY II','ATTORNEY III','ATTORNEY IV','ATTORNEY V',
  'AUDIT ASSISTANT','AUDIT ASSOCIATE',
  'BIOLOGIST I','BIOLOGIST II','BOOKKEEPING ASSISTANT',
  'CARTOGRAPHER I','CARTOGRAPHER II','CARTOGRAPHER III','CARTOGRAPHER IV',
  'CBFM MONITORING AND EVALUATION OFFICER',
  'CHIEF ADMINISTRATIVE OFFICER','CLERK II',
  'COMMUNICATIONS DEVELOPMENT OFFICER I','COMMUNICATIONS DEVELOPMENT OFFICER II',
  'COMMUNITY AFFAIRS OFFICER I',
  'COMPUTER PROGRAMMER I','COMPUTER PROGRAMMER II','COMPUTER TECHNICIAN',
  'CREDIT OFFICER I',
  'DATA MANAGEMENT OFFICER','DATA MANAGEMENT STAFF',
  'DATABASE MANAGEMENT OFFICER','DATABASE MANAGEMENT STAFF',
  'DATABASE MANAGER FOR INSTRUMENTATION',
  'DEVELOPMENT COMMUNICATIONS SPECIALIST',
  'DEVELOPMENT MANAGEMENT OFFICER II','DEVELOPMENT MANAGEMENT OFFICER III',
  'DEVELOPMENT MANAGEMENT OFFICER IV','DEVELOPMENT MANAGEMENT OFFICER V',
  'DIPLOMA','DRAFTSMAN II','DRIVER','DRIVER/MECHANIC/PC TECHNICIAN',
  'ECONOMIST I','ECOSYSTEMS MANAGEMENT SPECIALIST I','ECOSYSTEMS MANAGEMENT SPECIALIST II',
  'ELECTRICAL ENGINEER','ENCODER','ENGINEER I','ENGINEER II','ENGINEER III',
  'ENGINEER IV','ENGINEER V','ENGINEERING AIDE',
  'FINANCIAL ANALYST','FOREST EXTENSION OFFICER','FORESTER I','FORESTER II','FORESTER III',
  'GEOGRAPHIC INFORMATION SYSTEMS SPECIALIST I',
  'GIS OPERATOR I','GIS SPECIALIST',
  'HEALTH & WELLNESS SPECIALIST II (NURSE)',
  'ICT INFRASTRUCTURE AND OPERATIONS OFFICER','ICT TECHNICAL SUPPORT II',
  'INFORMATION ASSISTANT I','INFORMATION OFFICER I','INFORMATION OFFICER II',
  'INFORMATION SYSTEMS ANALYST II','INFORMATION SYSTEMS ANALYST III',
  'INFORMATION TECHNOLOGIST',
  'LAND MANAGEMENT EXAMINER',
  'LAND MANAGEMENT OFFICER I','LAND MANAGEMENT OFFICER II',
  'LAND MANAGEMENT OFFICER III','LAND MANAGEMENT OFFICER IV',
  'LEGAL ASSISTANT II','LEGAL RESEARCHER',
  'MATHEMATICIAN AIDE I','MATHEMATICIAN AIDE II',
  'MONITORING AND EVALUATION OFFICER II',
  'NURSERY AIDE',
  'OFFICE SUPPORT ASSISTANT','OFFICE SUPPORT OFFICER',
  'PARKS OPERATIONS SUPERINTENDENT IV',
  'PLANNING AND PROGRAMMING OFFICER II',
  'PLANNING CONTROL OFFICER',
  'PLANNING OFFICER I','PLANNING OFFICER II','PLANNING OFFICER III',
  'PLANNING OFFICER IV','PLANNING OFFICER V',
  'PRECISION INSTRUMENT TECH. II',
  'PROJECT ADMINISTRATIVE OFFICER I',
  'PROJECT COORDINATOR',
  'PROJECT DEVELOPMENT OFFICER',
  'PROJECT DOCUMENTATION ASSISTANT','PROJECT DOCUMENTATION SPECIALIST',
  'PROJECT EVALUATION OFFICER I','PROJECT EVALUATION OFFICER II','PROJECT EVALUATION OFFICER III',
  'PROJECT MONITORING ASSISTANT',
  'PROJECT OPERATIONS MANAGER',
  'PROJECT PLANNING AND DEVELOPMENT OFFICER I','PROJECT PLANNING AND DEVELOPMENT OFFICER II',
  'PROJECT TECHNICAL OFFICER I','PROJECT TECHNICAL OFFICER II',
  'PROPERTY OFFICER I',
  'SCIENCE RESEARCH ASSISTANT',
  'SENIOR COMMUNICATIONS DEVELOPMENT OFFICER',
  'SENIOR ECOSYSTEMS MANAGEMENT SPECIALIST',
  'SENIOR FOREST MANAGEMENT SPECIALIST',
  'SPECIAL INVESTIGATOR I',
  'STATISTICIAN I','STATISTICIAN II',
  'SUPERVISING ADMINISTRATIVE OFFICER',
  'TECHNICAL SUPPORT STAFF','TRACER',
  'TRAINING PROGRAM OFFICER',
  'WEMIS DATABASE ENCODER',
  'ZOOLOGY TECHNICIAN',
];

const PH_GOVERNMENT_AGENCIES = [
  // ── Constitutional Bodies ──────────────────────────────────────────────────
  'Civil Service Commission (CSC)',
  'Commission on Audit (COA)',
  'Commission on Elections (COMELEC)',
  'Office of the Ombudsman',
  'Commission on Human Rights (CHR)',
  // ── Office of the President ────────────────────────────────────────────────
  'Office of the President (OP)',
  'Office of the Executive Secretary',
  'Presidential Communications Office (PCO)',
  'Presidential Management Staff (PMS)',
  'National Security Council (NSC)',
  'Presidential Adviser on Peace, Reconciliation and Unity (PAPRU)',
  // ── Executive Departments ──────────────────────────────────────────────────
  'Department of Agrarian Reform (DAR)',
  'Department of Agriculture (DA)',
  'Department of Budget and Management (DBM)',
  'Department of Education (DepEd)',
  'Department of Energy (DOE)',
  'Department of Environment and Natural Resources (DENR)',
  'Department of Finance (DOF)',
  'Department of Foreign Affairs (DFA)',
  'Department of Health (DOH)',
  'Department of Human Settlements and Urban Development (DHSUD)',
  'Department of Information and Communications Technology (DICT)',
  'Department of the Interior and Local Government (DILG)',
  'Department of Justice (DOJ)',
  'Department of Labor and Employment (DOLE)',
  'Department of Migrant Workers (DMW)',
  'Department of National Defense (DND)',
  'Department of Public Works and Highways (DPWH)',
  'Department of Science and Technology (DOST)',
  'Department of Social Welfare and Development (DSWD)',
  'Department of Tourism (DOT)',
  'Department of Trade and Industry (DTI)',
  'Department of Transportation (DOTr)',
  // ── Other Executive Offices / Authorities / Commissions ───────────────────
  'Bangko Sentral ng Pilipinas (BSP)',
  'Board of Investments (BOI)',
  'Bureau of Customs (BOC)',
  'Bureau of Internal Revenue (BIR)',
  'Bureau of Immigration (BI)',
  'Bureau of Fisheries and Aquatic Resources (BFAR)',
  'Bureau of Local Government Finance (BLGF)',
  'Bureau of the Treasury (BTr)',
  'Civil Aeronautics Board (CAB)',
  'Climate Change Commission (CCC)',
  'Cooperative Development Authority (CDA)',
  'Film Development Council of the Philippines (FDCP)',
  'Games and Amusements Board (GAB)',
  'Governance Commission for GOCCs (GCG)',
  'Government Service Insurance System (GSIS)',
  'Housing and Urban Development Coordinating Council (HUDCC)',
  'Insurance Commission (IC)',
  'Intellectual Property Office of the Philippines (IPOPHL)',
  'Land Authority',
  'Land Bank of the Philippines (LBP)',
  'Land Registration Authority (LRA)',
  'Local Water Utilities Administration (LWUA)',
  'Metropolitan Waterworks and Sewerage System (MWSS)',
  'Mindanao Development Authority (MinDA)',
  'National Agri-Business Corporation (NABCOR)',
  'National Amnesty Commission (NAC)',
  'National Anti-Poverty Commission (NAPC)',
  'National Commission for Culture and the Arts (NCCA)',
  'National Commission on Indigenous Peoples (NCIP)',
  'National Commission on Muslim Filipinos (NCMF)',
  'National Council on Disability Affairs (NCDA)',
  'National Economic and Development Authority (NEDA)',
  'National Food Authority (NFA)',
  'National Housing Authority (NHA)',
  'National Irrigation Administration (NIA)',
  'National Labor Relations Commission (NLRC)',
  'National Power Corporation (NPC)',
  'National Privacy Commission (NPC)',
  'National Telecommunications Commission (NTC)',
  'National Youth Commission (NYC)',
  'Overseas Workers Welfare Administration (OWWA)',
  'Philippine Charity Sweepstakes Office (PCSO)',
  'Philippine Coconut Authority (PCA)',
  'Philippine Competition Commission (PCC)',
  'Philippine Crop Insurance Corporation (PCIC)',
  'Philippine Drug Enforcement Agency (PDEA)',
  'Philippine Economic Zone Authority (PEZA)',
  'Philippine Fisheries Development Authority (PFDA)',
  'Philippine Forest Corporation (PFC)',
  'Philippine Health Insurance Corporation (PhilHealth)',
  'Philippine Institute of Volcanology and Seismology (PHIVOLCS)',
  'Philippine National Oil Company (PNOC)',
  'Philippine National Police (PNP)',
  'Philippine National Railways (PNR)',
  'Philippine Ports Authority (PPA)',
  'Philippine Reclamation Authority (PRA)',
  'Philippine Rice Research Institute (PhilRice)',
  'Philippine Statistics Authority (PSA)',
  'Philippine Tourism Authority (PTA)',
  'Privatization and Management Office (PMO)',
  'Professional Regulation Commission (PRC)',
  'Securities and Exchange Commission (SEC)',
  'Social Security System (SSS)',
  'Sugar Regulatory Administration (SRA)',
  'Technical Education and Skills Development Authority (TESDA)',
  'Toll Regulatory Board (TRB)',
  'Tourism Infrastructure and Enterprise Zone Authority (TIEZA)',
  'University of the Philippines (UP)',
  'Veterans Affairs Office',
  // ── Legislative ───────────────────────────────────────────────────────────
  'Senate of the Philippines',
  'House of Representatives',
  'Congressional Planning and Budget Department (CPBD)',
  // ── Judiciary ─────────────────────────────────────────────────────────────
  'Supreme Court of the Philippines',
  'Court of Appeals (CA)',
  'Sandiganbayan',
  'Court of Tax Appeals (CTA)',
  'Regional Trial Court (RTC)',
  'Metropolitan Trial Court (MeTC)',
  'Municipal Trial Court (MTC)',
  // ── Local Government ──────────────────────────────────────────────────────
  'City Government of Manila',
  'City Government of Quezon City',
  'City Government of Makati',
  'City Government of Pasig',
  'City Government of Taguig',
  'City Government of Mandaluyong',
  'City Government of Marikina',
  'City Government of Parañaque',
  'City Government of Las Piñas',
  'City Government of Muntinlupa',
  'City Government of Caloocan',
  'City Government of Malabon',
  'City Government of Navotas',
  'City Government of Valenzuela',
  'City Government of Pasay',
  'City Government of San Juan',
  'Metro Manila Development Authority (MMDA)',
  'City Government of Antipolo',
  'City Government of Batangas',
  'City Government of Lipa',
  'City Government of Calamba',
  'City Government of San Pablo',
  'City Government of Lucena',
  'Province of Batangas',
  'Province of Cavite',
  'Province of Laguna',
  'Province of Quezon',
  'Province of Rizal',
  'Province of Aurora',
  'Province of Bataan',
  'Province of Bulacan',
  'Province of Nueva Ecija',
  'Province of Pampanga',
  'Province of Tarlac',
  'Province of Zambales',
  'Province of Abra',
  'Province of Apayao',
  'Province of Benguet',
  'Province of Ifugao',
  'Province of Kalinga',
  'Province of Mountain Province',
  'Province of Ilocos Norte',
  'Province of Ilocos Sur',
  'Province of La Union',
  'Province of Pangasinan',
  'Province of Cagayan',
  'Province of Isabela',
  'Province of Nueva Vizcaya',
  'Province of Quirino',
  'Province of Batanes',
  'Province of Albay',
  'Province of Camarines Norte',
  'Province of Camarines Sur',
  'Province of Catanduanes',
  'Province of Masbate',
  'Province of Sorsogon',
  'Province of Aklan',
  'Province of Antique',
  'Province of Capiz',
  'Province of Guimaras',
  'Province of Iloilo',
  'Province of Negros Occidental',
  'Province of Bohol',
  'Province of Cebu',
  'Province of Negros Oriental',
  'Province of Siquijor',
  'Province of Biliran',
  'Province of Eastern Samar',
  'Province of Leyte',
  'Province of Northern Samar',
  'Province of Samar',
  'Province of Southern Leyte',
  'Province of Zamboanga del Norte',
  'Province of Zamboanga del Sur',
  'Province of Zamboanga Sibugay',
  'Province of Bukidnon',
  'Province of Camiguin',
  'Province of Lanao del Norte',
  'Province of Misamis Occidental',
  'Province of Misamis Oriental',
  'Province of Compostela Valley (Davao de Oro)',
  'Province of Davao del Norte',
  'Province of Davao del Sur',
  'Province of Davao Occidental',
  'Province of Davao Oriental',
  'Province of Cotabato',
  'Province of Sarangani',
  'Province of South Cotabato',
  'Province of Sultan Kudarat',
  'Province of Agusan del Norte',
  'Province of Agusan del Sur',
  'Province of Dinagat Islands',
  'Province of Surigao del Norte',
  'Province of Surigao del Sur',
  'Province of Basilan',
  'Province of Lanao del Sur',
  'Province of Maguindanao',
  'Province of Sulu',
  'Province of Tawi-Tawi',
  // ── DENR — Central Office ─────────────────────────────────────────────────
  'DENR Central Office',
  'DENR Biodiversity Management Bureau (BMB)',
  'DENR Environmental Management Bureau (EMB)',
  'DENR Forest Management Bureau (FMB)',
  'DENR Land Management Bureau (LMB)',
  'DENR Mines and Geosciences Bureau (MGB)',
  'DENR National Mapping and Resource Information Authority (NAMRIA)',
  'DENR Palawan Council for Sustainable Development (PCSD)',
  // ── DENR Regional Offices ─────────────────────────────────────────────────
  'DENR Regional Office I — Ilocos Region',
  'DENR Regional Office II — Cagayan Valley',
  'DENR Regional Office III — Central Luzon',
  'DENR Regional Office IV-A — CALABARZON',
  'DENR Regional Office IV-B — MIMAROPA',
  'DENR Regional Office V — Bicol Region',
  'DENR Regional Office VI — Western Visayas',
  'DENR Regional Office VII — Central Visayas',
  'DENR Regional Office VIII — Eastern Visayas',
  'DENR Regional Office IX — Zamboanga Peninsula',
  'DENR Regional Office X — Northern Mindanao',
  'DENR Regional Office XI — Davao Region',
  'DENR Regional Office XII — SOCCSKSARGEN',
  'DENR Regional Office XIII — CARAGA',
  'DENR Regional Office CAR — Cordillera Administrative Region',
  'DENR Regional Office NCR — National Capital Region',
  'DENR Regional Office BARMM — Bangsamoro',
  // ── DENR PENROs ───────────────────────────────────────────────────────────
  // NCR
  'DENR PENRO Metro Manila',
  // CAR
  'DENR PENRO Abra','DENR PENRO Apayao','DENR PENRO Benguet',
  'DENR PENRO Ifugao','DENR PENRO Kalinga','DENR PENRO Mountain Province',
  // Region I
  'DENR PENRO Ilocos Norte','DENR PENRO Ilocos Sur',
  'DENR PENRO La Union','DENR PENRO Pangasinan',
  // Region II
  'DENR PENRO Batanes','DENR PENRO Cagayan','DENR PENRO Isabela',
  'DENR PENRO Nueva Vizcaya','DENR PENRO Quirino',
  // Region III
  'DENR PENRO Aurora','DENR PENRO Bataan','DENR PENRO Bulacan',
  'DENR PENRO Nueva Ecija','DENR PENRO Pampanga',
  'DENR PENRO Tarlac','DENR PENRO Zambales',
  // Region IV-A
  'DENR PENRO Batangas','DENR PENRO Cavite','DENR PENRO Laguna',
  'DENR PENRO Quezon','DENR PENRO Rizal',
  // Region IV-B
  'DENR PENRO Marinduque','DENR PENRO Occidental Mindoro',
  'DENR PENRO Oriental Mindoro','DENR PENRO Palawan','DENR PENRO Romblon',
  // Region V
  'DENR PENRO Albay','DENR PENRO Camarines Norte','DENR PENRO Camarines Sur',
  'DENR PENRO Catanduanes','DENR PENRO Masbate','DENR PENRO Sorsogon',
  // Region VI
  'DENR PENRO Aklan','DENR PENRO Antique','DENR PENRO Capiz',
  'DENR PENRO Guimaras','DENR PENRO Iloilo','DENR PENRO Negros Occidental',
  // Region VII
  'DENR PENRO Bohol','DENR PENRO Cebu',
  'DENR PENRO Negros Oriental','DENR PENRO Siquijor',
  // Region VIII
  'DENR PENRO Biliran','DENR PENRO Eastern Samar','DENR PENRO Leyte',
  'DENR PENRO Northern Samar','DENR PENRO Samar','DENR PENRO Southern Leyte',
  // Region IX
  'DENR PENRO Zamboanga del Norte','DENR PENRO Zamboanga del Sur',
  'DENR PENRO Zamboanga Sibugay',
  // Region X
  'DENR PENRO Bukidnon','DENR PENRO Camiguin',
  'DENR PENRO Lanao del Norte','DENR PENRO Misamis Occidental',
  'DENR PENRO Misamis Oriental',
  // Region XI
  'DENR PENRO Compostela Valley (Davao de Oro)','DENR PENRO Davao del Norte',
  'DENR PENRO Davao del Sur','DENR PENRO Davao Occidental',
  'DENR PENRO Davao Oriental',
  // Region XII
  'DENR PENRO Cotabato','DENR PENRO Sarangani',
  'DENR PENRO South Cotabato','DENR PENRO Sultan Kudarat',
  // Region XIII
  'DENR PENRO Agusan del Norte','DENR PENRO Agusan del Sur',
  'DENR PENRO Dinagat Islands','DENR PENRO Surigao del Norte',
  'DENR PENRO Surigao del Sur',
  // ── DENR CENROs — Region IV-A (CALABARZON) ────────────────────────────────
  // Batangas
  'DENR CENRO Batangas City','DENR CENRO Bauan','DENR CENRO Balayan',
  'DENR CENRO Lipa City','DENR CENRO Nasugbu','DENR CENRO San Jose',
  // Cavite
  'DENR CENRO Bacoor','DENR CENRO Dasmariñas','DENR CENRO Naic',
  'DENR CENRO Tagaytay City','DENR CENRO Trece Martires',
  // Laguna
  'DENR CENRO Biñan','DENR CENRO Calamba','DENR CENRO Los Baños',
  'DENR CENRO Pagsanjan','DENR CENRO Santa Cruz',
  // Quezon
  'DENR CENRO Atimonan','DENR CENRO Gumaca','DENR CENRO Infanta',
  'DENR CENRO Lopez','DENR CENRO Lucena City','DENR CENRO Mauban',
  'DENR CENRO Quezon (Catanauan)','DENR CENRO Real','DENR CENRO Tayabas',
  // Rizal
  'DENR CENRO Antipolo','DENR CENRO Binangonan',
  'DENR CENRO Morong','DENR CENRO Tanay',
  // ── DENR CENROs — Region III (Central Luzon) ──────────────────────────────
  'DENR CENRO Balanga (Bataan)','DENR CENRO Dinalupihan (Bataan)',
  'DENR CENRO Bulacan (Malolos)','DENR CENRO San Jose del Monte (Bulacan)',
  'DENR CENRO Cabanatuan (Nueva Ecija)','DENR CENRO Palayan (Nueva Ecija)',
  'DENR CENRO San Jose (Nueva Ecija)',
  'DENR CENRO Angeles (Pampanga)','DENR CENRO San Fernando (Pampanga)',
  'DENR CENRO Tarlac City (Tarlac)',
  'DENR CENRO Olongapo (Zambales)','DENR CENRO San Antonio (Zambales)',
  'DENR CENRO Palauig (Zambales)',
  'DENR CENRO Baler (Aurora)',
  // ── DENR CENROs — Region I (Ilocos) ──────────────────────────────────────
  'DENR CENRO Laoag (Ilocos Norte)','DENR CENRO Pagudpud (Ilocos Norte)',
  'DENR CENRO Bangued (Abra)','DENR CENRO Vigan (Ilocos Sur)',
  'DENR CENRO Candon (Ilocos Sur)',
  'DENR CENRO San Fernando (La Union)','DENR CENRO Bauang (La Union)',
  'DENR CENRO Alaminos (Pangasinan)','DENR CENRO Lingayen (Pangasinan)',
  'DENR CENRO Urdaneta (Pangasinan)',
  // ── DENR CENROs — Region II (Cagayan Valley) ─────────────────────────────
  'DENR CENRO Aparri (Cagayan)','DENR CENRO Tuguegarao (Cagayan)',
  'DENR CENRO Ilagan (Isabela)','DENR CENRO Cauayan (Isabela)',
  'DENR CENRO Solano (Nueva Vizcaya)','DENR CENRO Bayombong (Nueva Vizcaya)',
  'DENR CENRO Cabarroguis (Quirino)',
  // ── DENR CENROs — CAR ────────────────────────────────────────────────────
  'DENR CENRO Baguio City (Benguet)','DENR CENRO La Trinidad (Benguet)',
  'DENR CENRO Bontoc (Mountain Province)',
  'DENR CENRO Lagawe (Ifugao)','DENR CENRO Tabuk (Kalinga)',
  'DENR CENRO Bangued (CAR/Abra)','DENR CENRO Luna (Apayao)',
  // ── DENR CENROs — Region V (Bicol) ───────────────────────────────────────
  'DENR CENRO Legazpi (Albay)','DENR CENRO Ligao (Albay)',
  'DENR CENRO Tabaco (Albay)',
  'DENR CENRO Daet (Camarines Norte)',
  'DENR CENRO Naga (Camarines Sur)','DENR CENRO Iriga (Camarines Sur)',
  'DENR CENRO Pili (Camarines Sur)',
  'DENR CENRO Virac (Catanduanes)',
  'DENR CENRO Masbate City','DENR CENRO Sorsogon City',
  // ── DENR CENROs — Region VI (Western Visayas) ────────────────────────────
  'DENR CENRO Kalibo (Aklan)','DENR CENRO San Jose (Antique)',
  'DENR CENRO Roxas (Capiz)','DENR CENRO Jordan (Guimaras)',
  'DENR CENRO Iloilo City','DENR CENRO Pototan (Iloilo)',
  'DENR CENRO Bacolod (Negros Occidental)','DENR CENRO Kabankalan (Negros Occidental)',
  'DENR CENRO San Carlos (Negros Occidental)',
  // ── DENR CENROs — Region VII (Central Visayas) ───────────────────────────
  'DENR CENRO Tagbilaran (Bohol)','DENR CENRO Talibon (Bohol)',
  'DENR CENRO Carmen (Bohol)',
  'DENR CENRO Cebu City','DENR CENRO Carcar (Cebu)','DENR CENRO Bogo (Cebu)',
  'DENR CENRO Dumaguete (Negros Oriental)','DENR CENRO Bais (Negros Oriental)',
  'DENR CENRO Siquijor',
  // ── DENR CENROs — Region VIII (Eastern Visayas) ──────────────────────────
  'DENR CENRO Naval (Biliran)',
  'DENR CENRO Borongan (Eastern Samar)',
  'DENR CENRO Tacloban (Leyte)','DENR CENRO Carigara (Leyte)',
  'DENR CENRO Ormoc (Leyte)',
  'DENR CENRO Catarman (Northern Samar)',
  'DENR CENRO Calbayog (Samar)','DENR CENRO Catbalogan (Samar)',
  'DENR CENRO Maasin (Southern Leyte)',
  // ── DENR CENROs — Region IX (Zamboanga Peninsula) ────────────────────────
  'DENR CENRO Dipolog (Zamboanga del Norte)',
  'DENR CENRO Pagadian (Zamboanga del Sur)',
  'DENR CENRO Zamboanga City',
  'DENR CENRO Ipil (Zamboanga Sibugay)',
  // ── DENR CENROs — Region X (Northern Mindanao) ───────────────────────────
  'DENR CENRO Malaybalay (Bukidnon)','DENR CENRO Valencia (Bukidnon)',
  'DENR CENRO Mambajao (Camiguin)',
  'DENR CENRO Iligan (Lanao del Norte)',
  'DENR CENRO Oroquieta (Misamis Occidental)',
  'DENR CENRO Cagayan de Oro (Misamis Oriental)',
  'DENR CENRO Gingoog (Misamis Oriental)',
  // ── DENR CENROs — Region XI (Davao) ──────────────────────────────────────
  'DENR CENRO Nabunturan (Davao de Oro)',
  'DENR CENRO Tagum (Davao del Norte)','DENR CENRO Island Garden City of Samal',
  'DENR CENRO Davao City','DENR CENRO Digos (Davao del Sur)',
  'DENR CENRO Malita (Davao Occidental)',
  'DENR CENRO Mati (Davao Oriental)',
  // ── DENR CENROs — Region XII (SOCCSKSARGEN) ──────────────────────────────
  'DENR CENRO Kidapawan (Cotabato)','DENR CENRO Kabacan (Cotabato)',
  'DENR CENRO General Santos (Sarangani / South Cotabato)',
  'DENR CENRO Koronadal (South Cotabato)',
  'DENR CENRO Isulan (Sultan Kudarat)',
  // ── DENR CENROs — Region XIII (CARAGA) ───────────────────────────────────
  'DENR CENRO Butuan (Agusan del Norte)',
  'DENR CENRO Prosperidad (Agusan del Sur)',
  'DENR CENRO Dinagat (Dinagat Islands)',
  'DENR CENRO Surigao City (Surigao del Norte)',
  'DENR CENRO Tandag (Surigao del Sur)','DENR CENRO Bislig (Surigao del Sur)',
  // ── EMB Regional Offices ──────────────────────────────────────────────────
  'EMB Regional Office I','EMB Regional Office II','EMB Regional Office III',
  'EMB Regional Office IV-A','EMB Regional Office IV-B','EMB Regional Office V',
  'EMB Regional Office VI','EMB Regional Office VII','EMB Regional Office VIII',
  'EMB Regional Office IX','EMB Regional Office X','EMB Regional Office XI',
  'EMB Regional Office XII','EMB Regional Office XIII',
  'EMB Regional Office CAR','EMB Regional Office NCR',
  // ── MGB Regional Offices ──────────────────────────────────────────────────
  'MGB Regional Office I','MGB Regional Office II','MGB Regional Office III',
  'MGB Regional Office IV-A','MGB Regional Office IV-B','MGB Regional Office V',
  'MGB Regional Office VI','MGB Regional Office VII','MGB Regional Office VIII',
  'MGB Regional Office IX','MGB Regional Office X','MGB Regional Office XI',
  'MGB Regional Office XII','MGB Regional Office XIII',
  'MGB Regional Office CAR','MGB Regional Office NCR',
];

// ── AutocompleteInput Component ───────────────────────────────────────────────
// Reusable combo-box: shows filtered suggestions as the user types,
// accepts free-text, and optionally fires onAddCustom for new entries.
const AutocompleteInput = ({ label, value, onChange, options, placeholder, onAddCustom }) => {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState(value || '');
  const wrapRef = useRef(null);

  // Keep local query in sync when parent resets the value (e.g. modal re-open)
  useEffect(() => { setQuery(value || ''); }, [value]);

  const filtered = React.useMemo(() => {
    if (!query.trim()) return options.slice(0, 12);
    const q = query.toLowerCase();
    return options.filter(o => o.toLowerCase().includes(q)).slice(0, 12);
  }, [query, options]);

  // Is the typed value new (not already in list)?
  const isNew = query.trim() !== '' && !options.some(
    o => o.toLowerCase() === query.trim().toLowerCase()
  );

  useEffect(() => {
    if (!open) return;
    const handler = (e) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target)) setOpen(false);
    };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, [open]);

  const commit = (val) => {
    onChange(val);
    setQuery(val);
    if (onAddCustom && !options.some(o => o.toLowerCase() === val.toLowerCase())) {
      onAddCustom(val);
    }
    setOpen(false);
  };

  return (
    <div ref={wrapRef} className="relative">
      <label className="block text-xs font-semibold text-gray-700 mb-1">{label}</label>
      <input
        type="text"
        value={query}
        placeholder={placeholder}
        onFocus={() => setOpen(true)}
        onChange={e => { setQuery(e.target.value); onChange(e.target.value); setOpen(true); }}
        onBlur={() => setTimeout(() => setOpen(false), 150)}
        className="w-full px-3 py-2 text-sm border border-gray-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-indigo-400 focus:border-transparent transition-all"
      />
      {open && (filtered.length > 0 || isNew) && (
        <ul className="absolute z-[60] mt-1 w-full bg-white border border-gray-200 rounded-lg shadow-lg max-h-52 overflow-y-auto">
          {filtered.map((opt, i) => (
            <li key={i}>
              <button
                type="button"
                onMouseDown={() => commit(opt)}
                className={`w-full text-left px-3 py-2 text-sm hover:bg-indigo-50 hover:text-indigo-800 transition-colors ${
                  opt.toLowerCase() === query.trim().toLowerCase() ? 'bg-indigo-50 font-semibold text-indigo-700' : 'text-gray-700'
                }`}
              >
                {opt}
              </button>
            </li>
          ))}
          {isNew && (
            <li>
              <button
                type="button"
                onMouseDown={() => commit(query.trim())}
                className="w-full text-left px-3 py-2 text-sm text-indigo-600 font-semibold hover:bg-indigo-50 border-t border-gray-100 transition-colors flex items-center gap-1.5"
              >
                <svg className="w-3.5 h-3.5 shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 4v16m8-8H4" />
                </svg>
                Add &ldquo;{query.trim()}&rdquo;
              </button>
            </li>
          )}
        </ul>
      )}
    </div>
  );
};

// STEP 3: Fix CommentInput Component
const CommentInput = ({ label, value, onChange, suggestions, placeholder, aiSuggestion, onUseAiSuggestion, disableSuggestions }) => {
  const [showSuggestions, setShowSuggestions] = useState(false);
  const [filteredSuggestions, setFilteredSuggestions] = useState([]);
  const inputRef = useRef(null);
  const suggestionsRef = useRef(null);

  useEffect(() => {
    if (value && suggestions.length > 0) {
      const filtered = suggestions.filter(s =>
        s.toLowerCase().includes(value.toLowerCase())
      ).slice(0, 10);
      setFilteredSuggestions(filtered);
    } else {
      setFilteredSuggestions(suggestions.slice(0, 10));
    }
  }, [value, suggestions]);

  // FIXED: Proper dependency management
  useEffect(() => {
    if (!showSuggestions) return; // Only add listener when needed

    const handleClickOutside = (event) => {
      if (
        inputRef.current && 
        !inputRef.current.contains(event.target) &&
        suggestionsRef.current &&
        !suggestionsRef.current.contains(event.target)
      ) {
        setShowSuggestions(false);
      }
    };

    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, [showSuggestions]);

  const handleSelectSuggestion = (suggestion) => {
    onChange(suggestion);
    setShowSuggestions(false);
    inputRef.current?.focus();
  };

  return (
    <div className="relative">
      <div className="flex items-center justify-between gap-2 mb-1">
        <label className="block text-sm font-medium text-gray-700">
          {label}
        </label>
        {aiSuggestion && (
          <button
            type="button"
            onClick={onUseAiSuggestion}
            className="text-[10px] font-bold text-purple-600 hover:text-purple-800 hover:bg-purple-50 px-2 py-0.5 rounded-full border border-purple-200 transition-colors shrink-0"
          >
            Use AI draft
          </button>
        )}
      </div>
      {aiSuggestion && (
        <p className="text-xs text-purple-700 bg-purple-50 border border-purple-100 rounded-md px-2.5 py-1.5 mb-1.5 leading-relaxed whitespace-pre-line">
          <span className="font-bold uppercase tracking-wide text-[10px] mr-1 block">AI draft:</span>{aiSuggestion}
        </p>
      )}
      <div className="relative">
        <textarea
          ref={inputRef}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          onFocus={() => !disableSuggestions && setShowSuggestions(true)}
          rows={3}
          className="w-full p-2 border border-gray-300 rounded-md focus:ring-2 focus:ring-blue-500 focus:border-blue-500"
          placeholder={placeholder}
        />
        
        {!disableSuggestions && showSuggestions && filteredSuggestions.length > 0 && (
          <div 
            ref={suggestionsRef}
            className="absolute z-10 w-full bottom-full mb-1 bg-white border border-gray-300 rounded-md shadow-lg max-h-60 overflow-y-auto"
          >
            <div className="py-1">
              <div className="px-3 py-2 text-xs font-semibold text-gray-500 bg-gray-50 sticky top-0">
                Suggestions (click to use)
              </div>
              {filteredSuggestions.map((suggestion, index) => (
                <button
                  key={index}
                  type="button"
                  onClick={() => handleSelectSuggestion(suggestion)}
                  className="w-full text-left px-3 py-2 text-sm text-gray-700 hover:bg-blue-50 hover:text-blue-900 focus:bg-blue-50 focus:outline-none transition-colors"
                >
                  <div className="truncate">{suggestion}</div>
                </button>
              ))}
            </div>
          </div>
        )}
      </div>
      {!disableSuggestions && suggestions.length > 0 && (
        <p className="mt-1 text-xs text-gray-500">
          💡 Start typing to see suggestions from previous entries
        </p>
      )}
      {disableSuggestions && (
        <p className="mt-1 text-xs text-gray-400 italic">
          Suggestions from previous entries are turned off while an AI draft is active, so they don't get mixed up with it.
        </p>
      )}
    </div>
  );
};

// STEP 13: Update Export with Error Boundary
export default function SecretariatViewWithErrorBoundary(props) {
  return (
    <SecretariatErrorBoundary>
      <SecretariatView {...props} />
    </SecretariatErrorBoundary>
  );
}