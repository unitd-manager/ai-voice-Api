import { z } from 'zod';
import { prisma } from '../../core/database/prisma.js';
import { AppError } from '../../core/errors/app-error.js';
import { logger } from '../../core/logging/logger.js';

// Built-in CRM: every caller becomes a Contact; every enquiry becomes a Lead moving through a pipeline.
export const STAGES = ['NEW', 'CONTACTED', 'QUALIFIED', 'APPOINTMENT_BOOKED', 'WON', 'LOST'];
const AUTO_RANK = { NEW: 0, CONTACTED: 1, QUALIFIED: 2, APPOINTMENT_BOOKED: 3 };
const CLOSED = ['WON', 'LOST'];
const TEMP = { hot: 'HOT', warm: 'WARM', cold: 'COLD' };
const E164 = /^\+[1-9]\d{6,14}$/;
const emailOk = (v) => (typeof v === 'string' && z.string().email().max(254).safeParse(v.trim()).success ? v.trim().toLowerCase() : null);
const clean = (v, max) => (typeof v === 'string' && v.trim() ? v.replace(/[\r\n\t]+/g, ' ').trim().slice(0, max) : null);

export const normalizePhone = (p) => { const s = typeof p === 'string' ? p.replace(/[\s()-]/g, '') : ''; return E164.test(s) ? s : null; };

// Pulls name/email out of the model's analysis, including agent-specific extraction keys (prospect_name, email, ...).
export function contactFieldsFromAnalysis(a = {}) {
  const x = a.extracted ?? {};
  const pick = (keys) => keys.map((k) => x[k]).find((v) => typeof v === 'string' && v.trim());
  return {
    name: clean(a.contactName ?? pick(['name', 'prospect_name', 'customer_name', 'caller_name', 'full_name']), 120),
    email: emailOk(a.contactEmail ?? pick(['email', 'email_address', 'prospect_email', 'customer_email'])),
  };
}

// Pure: which stage does this analysis suggest? Only ever used to move a lead FORWARD.
export function deriveStage(a = {}) {
  const x = a.extracted ?? {};
  if (x.meeting_booked === true || x.appointment_booked === true) return 'APPOINTMENT_BOOKED';
  if (a.leadQualification === 'hot' || a.leadQualification === 'warm') return 'QUALIFIED';
  if (['resolved', 'unresolved', 'follow_up_needed', 'transferred'].includes(a.outcome)) return 'CONTACTED';
  return 'NEW';
}
export const nextAutoStage = (current, suggested) => (CLOSED.includes(current) ? current : (AUTO_RANK[suggested] ?? 0) > (AUTO_RANK[current] ?? 0) ? suggested : current);

export async function upsertContact(orgId, { phone, email, name } = {}) {
  const p = normalizePhone(phone); const e = emailOk(email); const n = clean(name, 120);
  if (!p && !e) return null;
  let c = p ? await prisma.contact.findUnique({ where: { orgId_phone: { orgId, phone: p } } }) : await prisma.contact.findFirst({ where: { orgId, email: e } });
  if (!c) {
    try { return await prisma.contact.create({ data: { orgId, phone: p, email: e, name: n } }); }
    catch (err) { if (err?.code !== 'P2002') throw err; c = await prisma.contact.findUnique({ where: { orgId_phone: { orgId, phone: p } } }); }
  }
  const patch = {}; // fill gaps only: never overwrite what a human (or an earlier call) already recorded
  if (!c.name && n) patch.name = n;
  if (!c.email && e) patch.email = e;
  return Object.keys(patch).length ? prisma.contact.update({ where: { id: c.id }, data: patch }) : c;
}

// Links a call to its contact (the caller for inbound calls, the callee for outbound). Idempotent.
export async function attachCall(call) {
  const number = call.direction === 'INBOUND' ? call.fromNumber : call.toNumber;
  const contact = await upsertContact(call.orgId, { phone: number });
  if (!contact) return null;
  if (call.contactId !== contact.id) await prisma.call.update({ where: { id: call.id }, data: { contactId: contact.id } });
  await prisma.contact.update({ where: { id: contact.id }, data: { lastCallAt: new Date() } });
  return contact;
}

export const logActivity = (orgId, leadId, type, { callId = null, actorId = null, data = null } = {}) =>
  prisma.leadActivity.create({ data: { orgId, leadId, type, callId, actorId, ...(data ? { data } : {}) } });

export async function findOpenLead(orgId, contactId) {
  return prisma.lead.findFirst({ where: { orgId, contactId, stage: { notIn: CLOSED } }, orderBy: { createdAt: 'desc' } });
}

// Called by post-call intelligence: transcript summary + intent + qualification flow into the lead.
export async function applyAnalysis(call, analysis) {
  const contact = await attachCall(call);
  if (!contact) return null;
  const f = contactFieldsFromAnalysis(analysis);
  if (f.name || f.email) await upsertContact(call.orgId, { phone: contact.phone, ...f });
  if (analysis.outcome === 'no_conversation') return { contact, lead: null };
  const already = await prisma.leadActivity.findFirst({ where: { orgId: call.orgId, callId: call.id, type: 'call' } });
  let lead = await findOpenLead(call.orgId, contact.id);
  const temperature = TEMP[analysis.leadQualification] ?? undefined;
  const fields = { intent: clean(analysis.customerIntent, 300) ?? undefined, summary: analysis.summary ?? undefined, lastCallId: call.id, lastActivityAt: new Date(), ...(temperature ? { temperature } : {}) };
  if (!lead) lead = await prisma.lead.create({ data: { orgId: call.orgId, contactId: contact.id, stage: deriveStage(analysis), ...fields } });
  else lead = await prisma.lead.update({ where: { id: lead.id }, data: { ...fields, stage: nextAutoStage(lead.stage, deriveStage(analysis)) } });
  if (!already) await logActivity(call.orgId, lead.id, 'call', { callId: call.id, data: { outcome: analysis.outcome, intent: analysis.customerIntent, summary: analysis.summary, actionItems: analysis.actionItems ?? [], sentiment: analysis.sentiment ?? null } });
  return { contact, lead };
}

// A missed/dropped call is still an enquiry: make sure the caller is in the pipeline as NEW.
export async function recordMissedCall(call, { kind }) {
  const contact = await attachCall(call);
  if (!contact) return null;
  let lead = await findOpenLead(call.orgId, contact.id);
  if (!lead) lead = await prisma.lead.create({ data: { orgId: call.orgId, contactId: contact.id, stage: 'NEW', source: 'missed_call', intent: 'Missed call', lastCallId: call.id } });
  else await prisma.lead.update({ where: { id: lead.id }, data: { lastActivityAt: new Date() } });
  const dup = await prisma.leadActivity.findFirst({ where: { orgId: call.orgId, callId: call.id, type: 'missed_call' } });
  if (!dup) await logActivity(call.orgId, lead.id, 'missed_call', { callId: call.id, data: { kind } });
  return { contact, lead };
}

// Built-in `lead_create` tool: the voice agent adds an enquiry mid-call.
export async function createLeadFromTool(orgId, { callId, name, phone, email, notes }) {
  const call = callId ? await prisma.call.findFirst({ where: { id: callId, orgId } }) : null;
  const callerNumber = call ? (call.direction === 'INBOUND' ? call.fromNumber : call.toNumber) : null;
  const contact = await upsertContact(orgId, { phone: phone ?? callerNumber, email, name });
  if (!contact) return { created: false, reason: 'phone_or_email_required' };
  if (call && call.contactId !== contact.id) await prisma.call.update({ where: { id: call.id }, data: { contactId: contact.id } });
  let lead = await findOpenLead(orgId, contact.id);
  const note = clean(notes, 1000);
  if (!lead) lead = await prisma.lead.create({ data: { orgId, contactId: contact.id, stage: 'NEW', intent: note ? note.slice(0, 300) : null, lastCallId: callId ?? null } });
  await logActivity(orgId, lead.id, 'lead_created_by_agent', { callId, data: { notes: note } });
  return { created: true, leadId: lead.id, contactId: contact.id };
}

export async function markAppointmentBooked({ orgId, contactId, appointment }) {
  if (!contactId) return null;
  let lead = await findOpenLead(orgId, contactId);
  if (!lead) lead = await prisma.lead.create({ data: { orgId, contactId, stage: 'APPOINTMENT_BOOKED', lastCallId: appointment.callId ?? null } });
  else await prisma.lead.update({ where: { id: lead.id }, data: { stage: nextAutoStage(lead.stage, 'APPOINTMENT_BOOKED'), lastActivityAt: new Date() } });
  await logActivity(orgId, lead.id, 'appointment_booked', { callId: appointment.callId, data: { appointmentId: appointment.id, startAt: appointment.startAt } });
  return lead;
}

// ---- Read/write API used by the REST routes ----
const leadInclude = { contact: { select: { id: true, name: true, phone: true, email: true } } };
export const crmService = {
  listContacts: (orgId, { take, cursor, q }) => prisma.contact.findMany({
    where: { orgId, ...(q ? { OR: [{ name: { contains: q } }, { phone: { contains: q } }, { email: { contains: q } }] } : {}) },
    orderBy: [{ lastCallAt: 'desc' }, { id: 'desc' }], take: take + 1, ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}) }),
  async getContact(orgId, id) {
    const c = await prisma.contact.findFirst({ where: { id, orgId }, include: { leads: { orderBy: { createdAt: 'desc' }, take: 20 }, appointments: { orderBy: { startAt: 'desc' }, take: 20 } } });
    if (!c) throw AppError.notFound('Contact not found');
    const calls = await prisma.call.findMany({ where: { orgId, contactId: id }, orderBy: { createdAt: 'desc' }, take: 20, select: { id: true, direction: true, status: true, createdAt: true, durationSeconds: true, summary: true } });
    return { ...c, calls };
  },
  async updateContact(orgId, id, patch) {
    const r = await prisma.contact.updateMany({ where: { id, orgId }, data: patch });
    if (!r.count) throw AppError.notFound('Contact not found');
    return prisma.contact.findFirst({ where: { id, orgId } });
  },
  listLeads: (orgId, { take, cursor, stage, temperature, q }) => prisma.lead.findMany({
    where: { orgId, ...(stage ? { stage } : {}), ...(temperature ? { temperature } : {}), ...(q ? { OR: [{ intent: { contains: q } }, { contact: { is: { OR: [{ name: { contains: q } }, { phone: { contains: q } }, { email: { contains: q } }] } } }] } : {}) },
    include: leadInclude, orderBy: [{ lastActivityAt: 'desc' }, { id: 'desc' }], take: take + 1, ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}) }),
  async getLead(orgId, id) {
    const l = await prisma.lead.findFirst({ where: { id, orgId }, include: { ...leadInclude, activities: { orderBy: { createdAt: 'desc' }, take: 100 }, appointments: { orderBy: { startAt: 'desc' }, take: 20 } } });
    if (!l) throw AppError.notFound('Lead not found');
    return l;
  },
  async createLead(orgId, actorId, { name, phone, email, notes, source }) {
    const contact = await upsertContact(orgId, { phone, email, name });
    if (!contact) throw AppError.badRequest('A valid phone (E.164) or email is required');
    const lead = await prisma.lead.create({ data: { orgId, contactId: contact.id, source: source ?? 'manual', intent: notes ? notes.slice(0, 300) : null } });
    await logActivity(orgId, lead.id, 'lead_created', { actorId, data: { source: source ?? 'manual' } });
    return prisma.lead.findFirst({ where: { id: lead.id }, include: leadInclude });
  },
  async updateLead(orgId, id, actorId, { stage, temperature, assignedToId, closedReason }) {
    const cur = await prisma.lead.findFirst({ where: { id, orgId } });
    if (!cur) throw AppError.notFound('Lead not found');
    if (assignedToId) { const m = await prisma.membership.findFirst({ where: { orgId, userId: assignedToId } }); if (!m) throw AppError.badRequest('Assignee is not a member of this organization'); }
    const data = { lastActivityAt: new Date(), ...(stage ? { stage } : {}), ...(temperature ? { temperature } : {}), ...(assignedToId !== undefined ? { assignedToId } : {}), ...(closedReason !== undefined ? { closedReason } : {}) };
    const lead = await prisma.lead.update({ where: { id }, data });
    if (stage && stage !== cur.stage) await logActivity(orgId, id, 'stage_changed', { actorId, data: { from: cur.stage, to: stage } });
    return lead;
  },
  async addNote(orgId, id, actorId, text) {
    const lead = await prisma.lead.findFirst({ where: { id, orgId } });
    if (!lead) throw AppError.notFound('Lead not found');
    await prisma.lead.update({ where: { id }, data: { lastActivityAt: new Date() } });
    return logActivity(orgId, id, 'note', { actorId, data: { text } });
  },
  async pipeline(orgId) {
    const rows = await prisma.lead.groupBy({ by: ['stage'], where: { orgId }, _count: { _all: true } });
    const counts = Object.fromEntries(STAGES.map((s) => [s, 0]));
    for (const r of rows ?? []) counts[r.stage] = r._count?._all ?? 0;
    const total = Object.values(counts).reduce((a, b) => a + b, 0);
    const won = counts.WON, lost = counts.LOST;
    return { stages: STAGES.map((s) => ({ stage: s, count: counts[s] })), total, conversionRate: won + lost ? Number((won / (won + lost)).toFixed(3)) : null };
  },
};
export const safeCrm = (label, fn) => fn().catch((err) => { logger.warn({ err: err.message, label }, 'crm sync failed'); return null; });
