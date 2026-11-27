import { z } from 'zod';
import { prisma } from '../../core/database/prisma.js';
import { logger } from '../../core/logging/logger.js';
import { AppError } from '../../core/errors/app-error.js';
import { enqueue, QUEUES } from '../../platform-services/background-jobs/queues.js';
import { sendEmail } from '../../platform-services/email/email.service.js';
import { classifyMissed, DEFAULT_MIN_DROP_SECONDS } from './classify.js';
import { CHANNELS, CHANNEL_IDS } from './channels.js';
import { recordMissedCall, safeCrm } from '../crm/crm.service.js';

// Wait before sending so a caller who rings straight back (and reaches us) is not also emailed.
export const SEND_DELAY_MS = 30_000;
export const DEFAULT_SUBJECT = 'Sorry we missed your call – book a time here';
export const DEFAULT_TEMPLATE = 'Hi {{name}}, sorry we missed your call to {{business}}. You can pick a time that suits you here: {{bookingUrl}}';

export const SETTINGS_DEFAULTS = Object.freeze({ enabled: false, channels: ['email'], subject: DEFAULT_SUBJECT, message: DEFAULT_TEMPLATE, includeOutbound: true, cooldownMinutes: 60, minDropSeconds: DEFAULT_MIN_DROP_SECONDS, teamAlert: true });
// No `.default()`s here on purpose: this schema validates PATCH bodies, so omitted keys must stay omitted.
export const settingsPatchSchema = z.object({
  enabled: z.boolean(),
  channels: z.array(z.enum(CHANNEL_IDS)).min(1),
  bookingUrl: z.string().url().max(500).refine((u) => u.startsWith('https://'), 'Booking link must be https'),
  subject: z.string().min(1).max(200),
  message: z.string().min(1).max(1000),
  includeOutbound: z.boolean(), // also follow up when WE called and nobody picked up
  cooldownMinutes: z.number().int().min(0).max(10080), // at most one text-back per contact per window
  minDropSeconds: z.number().int().min(1).max(120),
  teamAlert: z.boolean(), // email owners/admins when a missed caller has no reachable address
}).strict().partial();

export const parseSettings = (raw) => { const r = settingsPatchSchema.safeParse(raw ?? {}); return { ...SETTINGS_DEFAULTS, ...(r.success ? r.data : {}) }; };

const safeName = (n) => (n ? String(n).replace(/[\r\n\t]+/g, ' ').replace(/[<>]/g, '').trim().slice(0, 60) : '') || 'there';
const esc = (t) => t.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
export function renderMessage(template, { name, business, bookingUrl }) {
  const text = template.replace(/\{\{\s*name\s*\}\}/g, safeName(name)).replace(/\{\{\s*business\s*\}\}/g, String(business ?? '').replace(/[\r\n]+/g, ' ')).replace(/\{\{\s*bookingUrl\s*\}\}/g, bookingUrl);
  const html = `<p>${esc(text).replace(/https:\/\/[^\s<]+/g, (u) => `<a href="${u}">${u}</a>`).replace(/\n/g, '<br>')}</p>`;
  return { text, html };
}

// Cheap pre-filter used on the live webhook path: only enqueue when the call looks missed.
export async function maybeEnqueueMissedCall(call, facts) {
  if (!classifyMissed({ direction: call.direction, ...facts }, { customerSpoke: facts.customerSpoke })) return false;
  await enqueue(QUEUES.missedCall, { callId: call.id }, { jobId: `missed-${call.id}`, delay: SEND_DELAY_MS });
  return true;
}

async function teamEmails(orgId) {
  const rows = await prisma.membership.findMany({ where: { orgId, role: { in: ['OWNER', 'ADMIN'] } }, include: { user: { select: { email: true } } } });
  return [...new Set((rows ?? []).map((r) => r.user?.email).filter(Boolean))];
}
const upsertRow = async (orgId, callId, contactId, channel, data) => {
  const key = { callId_channel: { callId, channel } };
  const cur = await prisma.missedCallFollowUp.findUnique({ where: key });
  if (cur) return cur.status === 'SENT' ? cur : prisma.missedCallFollowUp.update({ where: key, data });
  try { return await prisma.missedCallFollowUp.create({ data: { orgId, callId, contactId, channel, ...data } }); }
  catch (e) { if (e?.code === 'P2002') return prisma.missedCallFollowUp.findUnique({ where: key }); throw e; }
};

/**
 * Worker entry point. Idempotent per (call, channel): retries never send twice; a failed send throws so BullMQ retries it.
 * Returns a short status string (used in tests/logs).
 */
export async function processMissedCall(callId, { now = new Date() } = {}) {
  const call = await prisma.call.findUnique({ where: { id: callId }, include: { org: { select: { id: true, name: true, settings: true, deletedAt: true, suspendedAt: true } } } });
  if (!call || call.org.deletedAt || call.org.suspendedAt) return 'no_call';
  const cfg = parseSettings(call.org.settings?.missedCall);
  if (!cfg.enabled) return 'disabled';
  const spoke = (await prisma.transcriptSegment.count({ where: { callId, speaker: 'customer' } })) > 0;
  const kind = classifyMissed(call, { customerSpoke: spoke, minDropSeconds: cfg.minDropSeconds });
  if (!kind) return 'not_missed';
  if (call.direction === 'OUTBOUND' && !cfg.includeOutbound) return 'outbound_excluded';

  const crm = await safeCrm('missed-call', () => recordMissedCall(call, { kind })); // the enquiry lands in the pipeline either way
  const contact = crm?.contact ?? null;
  const fresh = contact ? await prisma.contact.findUnique({ where: { id: contact.id } }) : null;
  const base = { orgId: call.orgId, contactId: contact?.id ?? null };

  if (contact) {
    const answered = await prisma.call.findFirst({ where: { orgId: call.orgId, contactId: contact.id, status: 'COMPLETED', createdAt: { gt: call.createdAt }, durationSeconds: { gte: cfg.minDropSeconds } } });
    if (answered) { await upsertRow(call.orgId, callId, contact.id, 'email', { status: 'SKIPPED', reason: 'caller_reached_us' }); return 'caller_reached_us'; }
    const since = new Date(now.getTime() - cfg.cooldownMinutes * 60000);
    const recent = cfg.cooldownMinutes ? await prisma.missedCallFollowUp.findFirst({ where: { contactId: contact.id, status: 'SENT', sentAt: { gte: since }, NOT: { callId } } }) : null;
    if (recent) { await upsertRow(call.orgId, callId, contact.id, 'email', { status: 'SKIPPED', reason: 'cooldown' }); return 'cooldown'; }
  }

  const { text, html } = renderMessage(cfg.message, { name: fresh?.name, business: call.org.name, bookingUrl: cfg.bookingUrl });
  let sent = 0, unreachable = 0, failed = 0;
  for (const id of cfg.channels) {
    const ch = CHANNELS[id]; if (!ch) continue;
    const to = ch.recipient(fresh);
    if (!to) { unreachable++; await upsertRow(call.orgId, callId, base.contactId, id, { status: 'SKIPPED', reason: contact ? `no_${id}_address` : 'no_caller_id', subject: cfg.subject, body: text, bookingUrl: cfg.bookingUrl }); continue; }
    const row = await prisma.missedCallFollowUp.findUnique({ where: { callId_channel: { callId, channel: id } } });
    if (row?.status === 'SENT') { sent++; continue; }
    const r = await ch.send({ to, subject: cfg.subject, text, html });
    await upsertRow(call.orgId, callId, base.contactId, id, r.delivered
      ? { status: 'SENT', recipient: to, subject: cfg.subject, body: text, bookingUrl: cfg.bookingUrl, sentAt: new Date(), reason: null, attempts: (row?.attempts ?? 0) + 1 }
      : { status: 'FAILED', recipient: to, subject: cfg.subject, body: text, bookingUrl: cfg.bookingUrl, reason: 'delivery_failed', attempts: (row?.attempts ?? 0) + 1 });
    if (r.delivered) sent++; else failed++;
  }

  if (!sent && unreachable && !failed) await alertTeam(call, cfg, fresh, kind, text);
  await prisma.notification.create({ data: { orgId: call.orgId, type: 'missed_call', title: `Missed call${fresh?.phone ? ` from ${fresh.phone}` : ''}`, body: sent ? 'A booking link was emailed to the caller.' : 'No booking link could be sent (no reachable address).', dedupeKey: `missed:${callId}` } }).catch(() => {});
  if (failed) throw new Error('missed_call_delivery_failed'); // → BullMQ retry with backoff
  return sent ? 'sent' : 'unreachable';
}

async function alertTeam(call, cfg, contact, kind, text) {
  if (!cfg.teamAlert) return;
  const existing = await prisma.missedCallFollowUp.findUnique({ where: { callId_channel: { callId: call.id, channel: 'team_email' } } });
  if (existing?.status === 'SENT') return;
  const to = await teamEmails(call.orgId);
  if (!to.length) return;
  const who = contact?.phone ?? 'an unknown number';
  const r = await sendEmail({ to: to.join(','), subject: `Missed call from ${who}`, text: `A call (${kind}) was missed${contact?.phone ? ` from ${contact.phone}` : ''}. We have no email address for this caller, so no booking link was sent.\n\nSuggested message:\n${text}` });
  await upsertRow(call.orgId, call.id, contact?.id ?? null, 'team_email', r.delivered ? { status: 'SENT', recipient: to.join(',').slice(0, 254), sentAt: new Date(), reason: 'team_alert' } : { status: 'FAILED', reason: 'delivery_failed' });
  if (!r.delivered) logger.warn({ callId: call.id }, 'team missed-call alert not delivered');
}

// ---- REST helpers ----
export const missedCallService = {
  async getSettings(orgId) { const o = await prisma.organization.findFirst({ where: { id: orgId }, select: { settings: true } }); return { ...parseSettings(o?.settings?.missedCall), channelsAvailable: CHANNEL_IDS }; },
  async saveSettings(orgId, input) {
    const o = await prisma.organization.findFirst({ where: { id: orgId }, select: { settings: true } });
    if (!o) throw AppError.notFound('Organization not found');
    const merged = parseSettings({ ...(o.settings?.missedCall ?? {}), ...input });
    if (merged.enabled && !merged.bookingUrl) throw AppError.badRequest('bookingUrl is required to enable missed-call text-back');
    await prisma.organization.update({ where: { id: orgId }, data: { settings: { ...(o.settings ?? {}), missedCall: merged } } });
    return { ...merged, channelsAvailable: CHANNEL_IDS };
  },
  list: (orgId, { take, cursor, status }) => prisma.missedCallFollowUp.findMany({ where: { orgId, ...(status ? { status } : {}) }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: take + 1, ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}) }),
  // Sends the configured message to an address you control, to verify SMTP + wording before going live.
  async sendTest(orgId, to) {
    const o = await prisma.organization.findFirst({ where: { id: orgId }, select: { name: true, settings: true } });
    const cfg = parseSettings(o?.settings?.missedCall);
    if (!cfg.bookingUrl) throw AppError.badRequest('Set a bookingUrl first');
    const { text, html } = renderMessage(cfg.message, { name: 'Test', business: o.name, bookingUrl: cfg.bookingUrl });
    const r = await sendEmail({ to, subject: `[Test] ${cfg.subject}`, text, html });
    return { delivered: r.delivered };
  },
};
