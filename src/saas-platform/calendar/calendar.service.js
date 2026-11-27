import { createHash } from 'node:crypto';
import { prisma } from '../../core/database/prisma.js';
import { AppError } from '../../core/errors/app-error.js';
import { logger } from '../../core/logging/logger.js';
import { encryptJson, decryptJson } from '../../core/security/encryption.js';
import * as google from './google.client.js';
import { DEFAULT_SETTINGS, computeSlots, slotToJson, dayBoundsUtc, parseDate, addDays, localDateOf } from './slots.js';
import { upsertContact, markAppointmentBooked, safeCrm } from '../crm/crm.service.js';

export const PROVIDER = 'google_calendar';
const slotKeyOf = (calendarId, startMs) => `${createHash('sha1').update(calendarId).digest('hex').slice(0, 16)}:${startMs}`;

async function connection(orgId) {
  const row = await prisma.integration.findUnique({ where: { orgId_provider: { orgId, provider: PROVIDER } } });
  if (!row?.credentialsEnc || !row.enabled) throw new AppError(409, 'CALENDAR_NOT_CONNECTED', 'Google Calendar is not connected');
  return { settings: { ...DEFAULT_SETTINGS, ...(row.config?.settings ?? {}) }, refreshToken: decryptJson(row.credentialsEnc).refreshToken };
}

// Busy = Google's view of the calendar ∪ our own confirmed appointments (covers Google's propagation delay).
async function busyFor(orgId, token, settings, fromMs, toMs) {
  const [g, mine] = await Promise.all([
    google.freeBusy(token, { calendarId: settings.calendarId, timeMinIso: new Date(fromMs).toISOString(), timeMaxIso: new Date(toMs).toISOString() }),
    prisma.appointment.findMany({ where: { orgId, calendarId: settings.calendarId, status: 'CONFIRMED', startAt: { lt: new Date(toMs) }, endAt: { gt: new Date(fromMs) } }, select: { startAt: true, endAt: true } }),
  ]);
  return [...g, ...(mine ?? []).map((a) => ({ startMs: a.startAt.getTime(), endMs: a.endAt.getTime() }))];
}
async function slotsForDate(orgId, { settings, refreshToken }, date, durationMinutes, nowMs = Date.now()) {
  const [from, to] = dayBoundsUtc(date, settings.timezone);
  const token = await google.accessToken(orgId, refreshToken);
  const busy = await busyFor(orgId, token, settings, from, to);
  return { token, slots: computeSlots({ date, settings, busy, nowMs, durationMinutes }) };
}
async function nextSlots(orgId, conn, fromDate, durationMinutes, want = 3) {
  const out = [];
  for (let i = 0; i < 7 && out.length < want; i++) {
    const { slots } = await slotsForDate(orgId, conn, addDays(fromDate, i), durationMinutes);
    out.push(...slots.map((s) => slotToJson(s, conn.settings.timezone)));
  }
  return out.slice(0, want);
}

export const calendarService = {
  async status(orgId) {
    const row = await prisma.integration.findUnique({ where: { orgId_provider: { orgId, provider: PROVIDER } } });
    return { configuredOnServer: google.isConfigured(), connected: Boolean(row?.credentialsEnc && row.enabled), settings: { ...DEFAULT_SETTINGS, ...(row?.config?.settings ?? {}) }, connectedAt: row?.config?.connectedAt ?? null };
  },
  connectUrl: (orgId, userId) => ({ url: google.authUrl(google.signState(orgId, userId)) }),
  // OAuth callback: stores the refresh token encrypted; settings survive reconnects.
  async completeOAuth(code, state) {
    const { orgId } = google.verifyState(state);
    const org = await prisma.organization.findFirst({ where: { id: orgId, deletedAt: null }, select: { id: true } });
    if (!org) throw AppError.notFound('Organization not found');
    const t = await exchangeSafe(code);
    const prev = await prisma.integration.findUnique({ where: { orgId_provider: { orgId, provider: PROVIDER } } });
    const config = { settings: prev?.config?.settings ?? { ...DEFAULT_SETTINGS }, connectedAt: new Date().toISOString() };
    await prisma.integration.upsert({ where: { orgId_provider: { orgId, provider: PROVIDER } }, create: { orgId, provider: PROVIDER, enabled: true, config, credentialsEnc: encryptJson({ refreshToken: t.refreshToken }) }, update: { enabled: true, config, credentialsEnc: encryptJson({ refreshToken: t.refreshToken }) } });
    google.clearTokenCache(orgId);
    return { orgId };
  },
  async updateSettings(orgId, patch) {
    const row = await prisma.integration.findUnique({ where: { orgId_provider: { orgId, provider: PROVIDER } } });
    if (!row) throw new AppError(409, 'CALENDAR_NOT_CONNECTED', 'Google Calendar is not connected');
    const settings = { ...DEFAULT_SETTINGS, ...(row.config?.settings ?? {}), ...patch };
    await prisma.integration.update({ where: { orgId_provider: { orgId, provider: PROVIDER } }, data: { config: { ...(row.config ?? {}), settings } } });
    return settings;
  },
  async disconnect(orgId) { await prisma.integration.deleteMany({ where: { orgId, provider: PROVIDER } }); google.clearTokenCache(orgId); },

  async availability(orgId, { date, durationMinutes }) {
    if (!parseDate(date)) throw AppError.badRequest('date must be YYYY-MM-DD');
    const conn = await connection(orgId);
    const { slots } = await slotsForDate(orgId, conn, date, durationMinutes);
    return { date, timezone: conn.settings.timezone, slotMinutes: durationMinutes ?? conn.settings.slotMinutes, slots: slots.map((s) => slotToJson(s, conn.settings.timezone)) };
  },

  /**
   * Books a slot without double-booking, in three layers:
   *  1. the requested start must be one of the freshly computed free slots (re-checked against Google right now);
   *  2. a unique DB key (org + calendar + start) rejects a concurrent booking of the same slot;
   *  3. the Google event id is deterministic, so Google itself answers 409 for a duplicate.
   * A taken slot is a normal result ({booked:false, alternatives}), not an error, so the voice agent can offer other times.
   */
  async book(orgId, { start, durationMinutes, name, phone, email, notes, serviceId, callId }) {
    const conn = await connection(orgId); const { settings } = conn;
    const startMs = Date.parse(start);
    if (Number.isNaN(startMs)) throw AppError.badRequest('Invalid start time');
    const date = localDateOf(startMs, settings.timezone);
    const { token, slots } = await slotsForDate(orgId, conn, date, durationMinutes);
    const slot = slots.find((s) => s.startMs === startMs);
    const taken = async () => ({ booked: false, reason: 'slot_unavailable', timezone: settings.timezone, alternatives: await nextSlots(orgId, conn, date, durationMinutes) });
    if (!slot) return taken();

    const contact = await upsertContact(orgId, { phone, email, name });
    let appt;
    try {
      appt = await prisma.appointment.create({ data: { orgId, contactId: contact?.id ?? null, callId: callId ?? null, calendarId: settings.calendarId, slotKey: slotKeyOf(settings.calendarId, startMs), startAt: new Date(slot.startMs), endAt: new Date(slot.endMs), name: name.slice(0, 120), phone: phone ?? null, email: email ?? null, notes: [serviceId ? `Service: ${serviceId}` : null, notes].filter(Boolean).join('\n') || null } });
    } catch (e) { if (e?.code === 'P2002') return taken(); throw e; }

    try {
      const ev = await google.insertEvent(token, settings.calendarId, {
        id: google.eventIdFor(orgId, settings.calendarId, startMs), summary: `Appointment: ${name}`.slice(0, 200), timezone: settings.timezone, attendeeEmail: email,
        description: [`Booked by the AI voice agent.`, phone ? `Phone: ${phone}` : null, email ? `Email: ${email}` : null, serviceId ? `Service: ${serviceId}` : null, notes ?? null].filter(Boolean).join('\n'),
        startIso: new Date(slot.startMs).toISOString(), endIso: new Date(slot.endMs).toISOString(),
      });
      appt = await prisma.appointment.update({ where: { id: appt.id }, data: { externalEventId: ev?.id ?? google.eventIdFor(orgId, settings.calendarId, startMs) } });
    } catch (e) {
      await prisma.appointment.delete({ where: { id: appt.id } }).catch(() => {}); // release the slot
      if (e.googleStatus === 409) return taken();
      throw e;
    }
    await safeCrm('appointment', () => markAppointmentBooked({ orgId, contactId: contact?.id, appointment: appt }));
    const j = slotToJson(slot, settings.timezone);
    return { booked: true, appointmentId: appt.id, start: j.start, end: j.end, local: j.local, timezone: settings.timezone };
  },

  async cancel(orgId, id) {
    const a = await prisma.appointment.findFirst({ where: { id, orgId } });
    if (!a) throw AppError.notFound('Appointment not found');
    if (a.status === 'CANCELED') return a;
    if (a.externalEventId) { const conn = await connection(orgId); await google.deleteEvent(await google.accessToken(orgId, conn.refreshToken), a.calendarId, a.externalEventId); }
    return prisma.appointment.update({ where: { id }, data: { status: 'CANCELED', slotKey: null } }); // frees the slot for rebooking
  },
  list: (orgId, { take, cursor, status, from, to }) => prisma.appointment.findMany({
    where: { orgId, ...(status ? { status } : {}), ...(from || to ? { startAt: { ...(from ? { gte: new Date(from) } : {}), ...(to ? { lte: new Date(to) } : {}) } } : {}) },
    orderBy: [{ startAt: 'asc' }, { id: 'asc' }], take: take + 1, ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}) }),
};
async function exchangeSafe(code) { try { return await google.exchangeCode(code); } catch (e) { logger.warn({ err: e.message }, 'google oauth exchange failed'); throw e; } }
