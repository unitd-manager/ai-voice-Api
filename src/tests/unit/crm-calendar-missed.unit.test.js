import { describe, it, expect } from 'vitest';
import { zonedToUtc, tzOffsetMs, computeSlots, parseDate, addDays, dayBoundsUtc, settingsSchema, DEFAULT_SETTINGS, localDateOf } from '../../saas-platform/calendar/slots.js';
import { deriveStage, nextAutoStage, contactFieldsFromAnalysis, normalizePhone } from '../../saas-platform/crm/crm.service.js';
import { classifyMissed } from '../../saas-platform/missed-call/classify.js';
import { renderMessage, parseSettings } from '../../saas-platform/missed-call/missed-call.service.js';
import { eventIdFor } from '../../saas-platform/calendar/google.client.js';

describe('timezone + slot maths', () => {
  it('converts wall-clock time in a zone to UTC, including DST', () => {
    expect(new Date(zonedToUtc(2026, 1, 15, 9, 0, 'America/New_York')).toISOString()).toBe('2026-01-15T14:00:00.000Z'); // EST
    expect(new Date(zonedToUtc(2026, 7, 15, 9, 0, 'America/New_York')).toISOString()).toBe('2026-07-15T13:00:00.000Z'); // EDT
    expect(new Date(zonedToUtc(2026, 11, 16, 9, 0, 'Asia/Kolkata')).toISOString()).toBe('2026-11-16T03:30:00.000Z');
    expect(tzOffsetMs(Date.UTC(2026, 0, 1), 'Asia/Kolkata')).toBe(19800000);
  });
  it('validates dates strictly', () => { expect(parseDate('2026-02-30')).toBeNull(); expect(parseDate('2026-02-28')).toEqual({ y: 2026, m: 2, d: 28 }); expect(addDays('2026-12-31', 1)).toBe('2027-01-01'); });
  it('day bounds are 23h/25h on DST days', () => { const [a, b] = dayBoundsUtc('2026-03-08', 'America/New_York'); expect((b - a) / 3600000).toBe(23); });

  const settings = { ...DEFAULT_SETTINGS, timezone: 'Asia/Kolkata', slotMinutes: 30, minNoticeMinutes: 60 };
  const now = Date.parse('2026-11-16T03:30:00Z'); // Mon 09:00 IST
  it('lists working-hour slots, honours minimum notice and weekends', () => {
    const slots = computeSlots({ date: '2026-11-16', settings, nowMs: now });
    expect(slots[0].startMs).toBe(Date.parse('2026-11-16T04:30:00Z')); // 10:00 IST: 09:00 now + 60 min notice
    expect(slots.at(-1).endMs).toBe(Date.parse('2026-11-16T11:30:00Z')); // 17:00 IST
    expect(computeSlots({ date: '2026-11-15', settings, nowMs: now })).toEqual([]); // past
    expect(computeSlots({ date: '2026-11-21', settings, nowMs: now })).toEqual([]); // Saturday
  });
  it('removes slots overlapping busy periods and applies the buffer', () => {
    const busy = [{ startMs: Date.parse('2026-11-16T05:00:00Z'), endMs: Date.parse('2026-11-16T06:00:00Z') }]; // 10:30-11:30 IST
    const starts = (s) => computeSlots({ date: '2026-11-16', settings: s, busy, nowMs: now }).map((x) => new Date(x.startMs).toISOString().slice(11, 16));
    expect(starts(settings)).not.toContain('05:00'); expect(starts(settings)).not.toContain('05:30'); expect(starts(settings)).toContain('04:30'); expect(starts(settings)).toContain('06:00');
    const withBuffer = starts({ ...settings, bufferMinutes: 30 });
    expect(withBuffer).not.toContain('04:30'); expect(withBuffer).not.toContain('06:00'); expect(withBuffer).toContain('06:30');
  });
  it('respects maxDaysAhead and custom duration', () => {
    expect(computeSlots({ date: '2027-03-01', settings: { ...settings, maxDaysAhead: 30 }, nowMs: now })).toEqual([]);
    const s60 = computeSlots({ date: '2026-11-17', settings, nowMs: now, durationMinutes: 60 });
    expect(s60[0].endMs - s60[0].startMs).toBe(3600000);
  });
  it('local date follows the org timezone, not UTC', () => { expect(localDateOf(Date.parse('2026-11-16T20:00:00Z'), 'Asia/Kolkata')).toBe('2026-11-17'); });
  it('settings schema rejects bad timezones/hours', () => {
    expect(settingsSchema.safeParse({ ...DEFAULT_SETTINGS, timezone: 'Mars/Base' }).success).toBe(false);
    expect(settingsSchema.safeParse({ ...DEFAULT_SETTINGS, workingHours: { ...DEFAULT_SETTINGS.workingHours, mon: [['17:00', '09:00']] } }).success).toBe(false);
    expect(settingsSchema.safeParse(DEFAULT_SETTINGS).success).toBe(true);
  });
  it('event ids are deterministic and valid for Google (0-9a-v)', () => { const id = eventIdFor('o', 'primary', 1); expect(id).toBe(eventIdFor('o', 'primary', 1)); expect(id).not.toBe(eventIdFor('o', 'primary', 2)); expect(id).toMatch(/^[0-9a-v]{5,1024}$/); });
});

describe('CRM pipeline rules', () => {
  it('derives a stage from the analysis', () => {
    expect(deriveStage({ extracted: { meeting_booked: true } })).toBe('APPOINTMENT_BOOKED');
    expect(deriveStage({ leadQualification: 'hot' })).toBe('QUALIFIED');
    expect(deriveStage({ outcome: 'resolved', leadQualification: 'not_applicable' })).toBe('CONTACTED');
    expect(deriveStage({ outcome: 'voicemail' })).toBe('NEW');
  });
  it('only moves forward and never touches WON/LOST', () => {
    expect(nextAutoStage('NEW', 'QUALIFIED')).toBe('QUALIFIED');
    expect(nextAutoStage('QUALIFIED', 'CONTACTED')).toBe('QUALIFIED');
    expect(nextAutoStage('WON', 'QUALIFIED')).toBe('WON'); expect(nextAutoStage('LOST', 'APPOINTMENT_BOOKED')).toBe('LOST');
  });
  it('extracts and validates contact fields', () => {
    expect(contactFieldsFromAnalysis({ extracted: { prospect_name: ' John ', email: 'J@Example.com' } })).toEqual({ name: 'John', email: 'j@example.com' });
    expect(contactFieldsFromAnalysis({ contactEmail: 'not-an-email', contactName: 'A\nB' })).toEqual({ name: 'A B', email: null });
  });
  it('normalizes E.164 only', () => { expect(normalizePhone('+1 (415) 555-0100')).toBe('+14155550100'); expect(normalizePhone('4155550100')).toBeNull(); });
});

describe('missed-call classification + message', () => {
  const c = (o) => ({ direction: 'INBOUND', status: 'COMPLETED', durationSeconds: 0, ...o });
  it('flags unanswered / busy / failed / dropped calls', () => {
    expect(classifyMissed(c({ endReason: 'customer-did-not-answer', direction: 'OUTBOUND' }))).toBe('unanswered');
    expect(classifyMissed(c({ status: 'NO_ANSWER' }))).toBe('unanswered');
    expect(classifyMissed(c({ endReason: 'customer-busy' }))).toBe('busy');
    expect(classifyMissed(c({ endReason: 'twilio-failed-to-connect-call' }))).toBe('failed');
    expect(classifyMissed(c({ endReason: 'customer-ended-call', durationSeconds: 4 }), { customerSpoke: false })).toBe('dropped');
    expect(classifyMissed(c({ endReason: 'voicemail', direction: 'OUTBOUND' }))).toBe('unanswered');
  });
  it('does not flag real conversations or our own failed outbound attempts', () => {
    expect(classifyMissed(c({ endReason: 'customer-ended-call', durationSeconds: 90 }), { customerSpoke: true })).toBeNull();
    expect(classifyMissed(c({ endReason: 'customer-ended-call', durationSeconds: 5 }), { customerSpoke: true })).toBeNull();
    expect(classifyMissed(c({ endReason: 'pipeline-error-openai', direction: 'OUTBOUND' }))).toBeNull();
    expect(classifyMissed(c({ endReason: 'assistant-ended-call', durationSeconds: 120 }), { customerSpoke: true })).toBeNull();
  });
  it('renders the template safely (no header/HTML injection from caller-supplied names)', () => {
    const { text, html } = renderMessage('Hi {{name}}, {{business}}: {{bookingUrl}}', { name: 'Eve\r\nBcc: x@y.z <b>', business: 'Acme', bookingUrl: 'https://cal.example.com/acme' });
    expect(text).not.toMatch(/[\r\n]/); expect(text).not.toContain('<'); expect(html).toContain('<a href="https://cal.example.com/acme">');
    expect(renderMessage('Hi {{name}}', { name: null, business: 'A', bookingUrl: 'https://x.y' }).text).toBe('Hi there');
  });
  it('settings default to disabled + email channel and ignore invalid stored values', () => {
    expect(parseSettings(undefined)).toMatchObject({ enabled: false, channels: ['email'], includeOutbound: true });
    expect(parseSettings({ channels: ['whatsapp'] }).channels).toEqual(['email']); // not registered yet
  });
});
