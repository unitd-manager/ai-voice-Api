// Pure: decides whether a finished/ended call counts as "missed" (unanswered, busy, failed, or dropped before any conversation).
const FAILED = /(twilio-failed|failed-to-connect|pipeline-error|assistant-(not-found|error|request-failed)|provider-closed|sip-gateway-failed|worker-shutdown|call-start-error|vapifault)/i;
export const DEFAULT_MIN_DROP_SECONDS = 15;

/**
 * @param call { direction, status, endReason, durationSeconds }
 * @param opts { customerSpoke: boolean, minDropSeconds }
 * @returns null (not missed) | 'unanswered' | 'busy' | 'failed' | 'dropped'
 */
export function classifyMissed(call, { customerSpoke = false, minDropSeconds = DEFAULT_MIN_DROP_SECONDS } = {}) {
  const r = String(call.endReason ?? '').toLowerCase();
  if (call.status === 'NO_ANSWER' || /no-?answer|did-not-answer/.test(r)) return 'unanswered';
  if (call.status === 'BUSY' || /busy/.test(r)) return 'busy';
  if (call.direction === 'OUTBOUND' && /voicemail/.test(r)) return 'unanswered'; // we reached a mailbox, not the person
  if (call.status === 'FAILED' || FAILED.test(r)) return call.direction === 'INBOUND' ? 'failed' : null; // our own failed outbound attempt is not a customer-facing miss
  if (call.status === 'CANCELED') return call.direction === 'INBOUND' ? 'dropped' : null;
  const secs = Number(call.durationSeconds ?? 0);
  if (call.direction === 'INBOUND' && !customerSpoke && (secs < minDropSeconds || /silence-timed-out/.test(r))) return 'dropped';
  return null;
}
