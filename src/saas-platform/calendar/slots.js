import { z } from 'zod';

// Pure scheduling maths (no I/O): timezone conversion and free-slot computation.
export const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
export const DEFAULT_SETTINGS = {
  calendarId: 'primary', timezone: 'UTC', slotMinutes: 30, bufferMinutes: 0, minNoticeMinutes: 60, maxDaysAhead: 60,
  workingHours: { mon: [['09:00', '17:00']], tue: [['09:00', '17:00']], wed: [['09:00', '17:00']], thu: [['09:00', '17:00']], fri: [['09:00', '17:00']], sat: [], sun: [] },
};

const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
const toMin = (t) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3));
export const validTimezone = (tz) => { try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return true; } catch { return false; } };
const window_ = z.tuple([hhmm, hhmm]).refine(([a, b]) => toMin(b) > toMin(a), 'end must be after start');
export const settingsSchema = z.object({
  calendarId: z.string().min(1).max(200),
  timezone: z.string().max(64).refine(validTimezone, 'Unknown IANA timezone'),
  slotMinutes: z.number().int().min(10).max(240),
  bufferMinutes: z.number().int().min(0).max(120),
  minNoticeMinutes: z.number().int().min(0).max(10080),
  maxDaysAhead: z.number().int().min(1).max(365),
  workingHours: z.object(Object.fromEntries(DAYS.map((d) => [d, z.array(window_).max(4).default([])]))).strict(),
}).strict();
export const settingsPatchSchema = settingsSchema.partial();

// Offset (ms) of `tz` from UTC at instant `ts`.
export function tzOffsetMs(ts, tz) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(new Date(ts)).map((x) => [x.type, x.value]));
  return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - Math.floor(ts / 1000) * 1000;
}
// Wall-clock time in `tz` → UTC ms (second pass handles DST transitions).
export function zonedToUtc(y, m, d, hh, mm, tz) {
  const guess = Date.UTC(y, m - 1, d, hh, mm);
  const first = guess - tzOffsetMs(guess, tz);
  return guess - tzOffsetMs(first, tz);
}
export function parseDate(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s ?? ''); if (!m) return null;
  const [y, mo, d] = [+m[1], +m[2], +m[3]];
  const t = new Date(Date.UTC(y, mo - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === mo - 1 && t.getUTCDate() === d ? { y, m: mo, d } : null;
}
export const localDateOf = (ts, tz) => { const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date(ts)).map((x) => [x.type, x.value])); return `${p.year}-${p.month}-${p.day}`; };
export const addDays = (dateStr, n) => { const { y, m, d } = parseDate(dateStr); const t = new Date(Date.UTC(y, m - 1, d + n)); return t.toISOString().slice(0, 10); };

// Local day → [startMs, endMs) in UTC (24h long except across DST changes).
export function dayBoundsUtc(dateStr, tz) {
  const { y, m, d } = parseDate(dateStr); const n = parseDate(addDays(dateStr, 1));
  return [zonedToUtc(y, m, d, 0, 0, tz), zonedToUtc(n.y, n.m, n.d, 0, 0, tz)];
}

/**
 * Free slots on one local calendar day.
 * busy: [{startMs,endMs}] from Google FreeBusy and our own appointments. Slots that touch a busy period
 * (widened by the buffer), start before now+minNotice, or fall outside working hours are dropped.
 */
export function computeSlots({ date, settings, busy = [], nowMs = Date.now(), durationMinutes }) {
  const s = { ...DEFAULT_SETTINGS, ...settings };
  const pd = parseDate(date); if (!pd) return [];
  const dur = (durationMinutes ?? s.slotMinutes) * 60000; const buf = s.bufferMinutes * 60000;
  const dow = DAYS[new Date(Date.UTC(pd.y, pd.m - 1, pd.d)).getUTCDay()];
  const today = localDateOf(nowMs, s.timezone);
  if (date < today || date > addDays(today, s.maxDaysAhead)) return [];
  const out = [];
  for (const [a, b] of s.workingHours?.[dow] ?? []) {
    const start = zonedToUtc(pd.y, pd.m, pd.d, +a.slice(0, 2), +a.slice(3), s.timezone);
    const end = zonedToUtc(pd.y, pd.m, pd.d, +b.slice(0, 2), +b.slice(3), s.timezone);
    for (let t = start; t + dur <= end; t += s.slotMinutes * 60000) {
      if (t < nowMs + s.minNoticeMinutes * 60000) continue;
      if (busy.some((x) => t < x.endMs + buf && t + dur > x.startMs - buf)) continue;
      out.push({ startMs: t, endMs: t + dur });
    }
  }
  return out;
}
export const slotToJson = (sl, tz) => ({ start: new Date(sl.startMs).toISOString(), end: new Date(sl.endMs).toISOString(), local: new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }).format(new Date(sl.startMs)) });
