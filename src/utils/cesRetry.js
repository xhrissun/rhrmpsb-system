// src/utils/cesRetry.js — automatic retry with backoff for temporary failures.

// Drive problems that will not fix themselves by trying again.
const PERMANENT_RE = /not found|permission denied|not a recognizable|authentication failed|not configured|unsupported google-native|turned off by an administrator/i;

export const errorMessage = (e) => e?.response?.data?.message || e?.message || 'Failed.';

export function isTransient(e) {
  if (e?.transient != null) return e.transient;
  if (PERMANENT_RE.test(errorMessage(e))) return false;
  const status = e?.response?.status;
  if (status) return [408, 425, 429, 500, 502, 503, 504].includes(status);
  // No HTTP response at all: network drop, timeout, server restarting.
  return !!e?.isAxiosError || /network|timeout|failed to fetch|load failed/i.test(e?.message || '');
}

const DELAYS = [3000, 8000, 20000];
const RATE_LIMIT_DELAYS = [30000, 90000, 180000]; // server window is 15 min

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// onWait(attempt, seconds) is shown to the user; shouldStop() aborts waiting.
export async function withRetry(fn, { onWait, shouldStop = () => false, delays = DELAYS, rateLimitDelays = RATE_LIMIT_DELAYS } = {}) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (e) {
      const list = e?.response?.status === 429 ? rateLimitDelays : delays;
      if (shouldStop() || !isTransient(e) || attempt >= list.length) throw e;
      onWait?.(attempt + 1, Math.round(list[attempt] / 1000));
      const until = Date.now() + list[attempt];
      // While offline, keep waiting rather than burning through the attempts.
      while ((Date.now() < until || (typeof navigator !== 'undefined' && navigator.onLine === false)) && !shouldStop()) {
        await sleep(Math.min(500, Math.max(50, until - Date.now())));
      }
      if (shouldStop()) throw e;
    }
  }
}