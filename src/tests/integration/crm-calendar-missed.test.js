import { describe, it, expect, beforeEach, vi } from 'vitest';
import request from 'supertest';
import { prismaMock, resetPrismaMock } from '../fixtures/prisma-mock.js';
import { fakeRedis } from '../fixtures/fake-redis.js';

vi.mock('../../saas-platform/usage-metering/usage.service.js', async (o) => ({ ...(await o()), recordUsage: vi.fn().mockResolvedValue({}), recordGauge: vi.fn().mockResolvedValue({}) }));
vi.mock('../../saas-platform/usage-metering/reservations.service.js', async (o) => ({ ...(await o()), settleReservation: vi.fn().mockResolvedValue({}) }));
vi.mock('../../saas-platform/usage-metering/alerts.service.js', async (o) => ({ ...(await o()), checkUsageAlerts: vi.fn().mockResolvedValue({}) }));
const LLM_ANALYSIS = { summary: 'Wants an SEO audit', outcome: 'follow_up_needed', customerIntent: 'SEO audit', actionItems: ['Send quote'], leadQualification: 'hot', qualityScore: 8, contactName: 'Asha', contactEmail: 'asha@example.com', extracted: {} };
vi.mock('../../ai-platform/llm-orchestration/llm.client.js', async (o) => ({ ...(await o()), chatJson: vi.fn(async () => ({ content: JSON.stringify(LLM_ANALYSIS), tokens: 10 })) }));

process.env.GOOGLE_CLIENT_ID = 'cid'; process.env.GOOGLE_CLIENT_SECRET = 'csecret'; process.env.FRONTEND_URL = 'https://app.example.com';
const { createApp } = await import('../../app.js');
const { signAccessToken } = await import('../../core/security/tokens.js');
const { clearMeterCache } = await import('../../saas-platform/usage-metering/api-meter.js');
const google = await import('../../saas-platform/calendar/google.client.js');
const { calendarService } = await import('../../saas-platform/calendar/calendar.service.js');
const { processMissedCall } = await import('../../saas-platform/missed-call/missed-call.service.js');
const { setTransportForTests } = await import('../../platform-services/email/email.service.js');
const { executeTool } = await import('../../ai-platform/tool-calling/tool-executor.js');
const { encryptJson } = await import('../../core/security/encryption.js');
const { analyzeCall } = await import('../../ai-platform/post-call-intelligence/analysis.service.js');
const { callsService } = await import('../../ai-platform/calls/calls.service.js');
const { enqueue } = await import('../../platform-services/background-jobs/queues.js');

const app = createApp();
const bearer = (uid = 'u1') => ({ Authorization: `Bearer ${signAccessToken(uid)}` });
const asRole = (role) => prismaMock.membership.findUnique.mockResolvedValue({ role, org: { deletedAt: null, suspendedAt: null } });
const sub = () => prismaMock.subscription.findFirst.mockResolvedValue({ status: 'ACTIVE', plan: { code: 'p', entitlements: { apiRequestsPerMonth: -1, callMinutes: -1 } } });
const P2002 = Object.assign(new Error('dup'), { code: 'P2002' });
beforeEach(() => { resetPrismaMock(); fakeRedis._reset(); clearMeterCache(); vi.clearAllMocks(); google.clearTokenCache(); });

// ---- Google fetch fake: records calls, serves token / freeBusy / insert ----
function fakeGoogle({ busy = [], insertStatus = 200 } = {}) {
  const calls = [];
  google.setFetchForTests(async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method, body: init.body });
    const u = String(url); const res = (status, body) => ({ ok: status < 300, status, text: async () => (body ? JSON.stringify(body) : '') });
    if (u.includes('oauth2.googleapis.com/token')) return res(200, { access_token: 'AT', expires_in: 3600, refresh_token: 'RT' });
    if (u.endsWith('/freeBusy')) return res(200, { calendars: { primary: { busy } } });
    if (u.includes('/events') && init.method === 'POST') return insertStatus === 200 ? res(200, { id: JSON.parse(init.body).id }) : res(insertStatus, { error: { errors: [{ reason: 'duplicate' }] } });
    if (init.method === 'DELETE') return res(204);
    return res(404, {});
  });
  return calls;
}
const connectedRow = (settings = {}) => ({ credentialsEnc: encryptJson({ refreshToken: 'RT' }), enabled: true, config: { settings: { timezone: 'Asia/Kolkata', minNoticeMinutes: 0, ...settings } } });
const nextMonday10 = () => { // a guaranteed-future weekday slot at 10:00 IST
  const d = new Date(Date.now() + 3 * 86400000); while ([0, 6].includes(new Date(d.getTime() + 19800000).getUTCDay())) d.setUTCDate(d.getUTCDate() + 1);
  const ds = new Date(d.getTime() + 19800000).toISOString().slice(0, 10); return { date: ds, iso: new Date(`${ds}T10:00:00+05:30`).toISOString() };
};

describe('Google Calendar booking (double-booking safe)', () => {
  it('books a free slot: creates DB row + Google event, moves the lead to APPOINTMENT_BOOKED', async () => {
    const calls = fakeGoogle(); const { iso } = nextMonday10();
    prismaMock.integration.findUnique.mockResolvedValue(connectedRow());
    prismaMock.appointment.findMany.mockResolvedValue([]);
    prismaMock.contact.findUnique.mockResolvedValue(null); prismaMock.contact.create.mockResolvedValue({ id: 'c1', phone: '+14155550100' });
    prismaMock.appointment.create.mockResolvedValue({ id: 'a1', callId: 'call1', startAt: new Date(iso) }); prismaMock.appointment.update.mockResolvedValue({ id: 'a1', callId: 'call1', startAt: new Date(iso) });
    prismaMock.lead.findFirst.mockResolvedValue(null); prismaMock.lead.create.mockResolvedValue({ id: 'l1' }); prismaMock.leadActivity.create.mockResolvedValue({});
    const r = await calendarService.book('O', { start: iso, name: 'Asha', phone: '+14155550100', callId: 'call1' });
    expect(r).toMatchObject({ booked: true, appointmentId: 'a1' });
    const insert = calls.find((c) => c.url.includes('/events') && c.method === 'POST');
    expect(JSON.parse(insert.body).id).toMatch(/^[0-9a-v]+$/);
    expect(prismaMock.appointment.create.mock.calls[0][0].data.slotKey).toMatch(/:\d+$/);
    expect(prismaMock.lead.create.mock.calls[0][0].data.stage).toBe('APPOINTMENT_BOOKED');
  });
  it('refuses a slot Google reports busy and offers alternatives', async () => {
    const { date, iso } = nextMonday10();
    fakeGoogle({ busy: [{ start: `${date}T04:30:00Z`, end: `${date}T05:30:00Z` }] }); // 10:00-11:00 IST
    prismaMock.integration.findUnique.mockResolvedValue(connectedRow()); prismaMock.appointment.findMany.mockResolvedValue([]);
    const r = await calendarService.book('O', { start: iso, name: 'Asha', phone: '+14155550100' });
    expect(r.booked).toBe(false); expect(r.reason).toBe('slot_unavailable'); expect(r.alternatives.length).toBeGreaterThan(0);
    expect(prismaMock.appointment.create).not.toHaveBeenCalled();
  });
  it('refuses a start time that is not on the slot grid / outside working hours', async () => {
    fakeGoogle(); const { date } = nextMonday10();
    prismaMock.integration.findUnique.mockResolvedValue(connectedRow()); prismaMock.appointment.findMany.mockResolvedValue([]);
    expect((await calendarService.book('O', { start: new Date(`${date}T10:07:00+05:30`).toISOString(), name: 'A', phone: '+14155550100' })).booked).toBe(false);
    expect((await calendarService.book('O', { start: new Date(`${date}T22:00:00+05:30`).toISOString(), name: 'A', phone: '+14155550100' })).booked).toBe(false);
  });
  it('a concurrent booking that loses the unique-slot race gets slot_unavailable (no Google event created)', async () => {
    const calls = fakeGoogle(); const { iso } = nextMonday10();
    prismaMock.integration.findUnique.mockResolvedValue(connectedRow()); prismaMock.appointment.findMany.mockResolvedValue([]);
    prismaMock.contact.findUnique.mockResolvedValue({ id: 'c1' }); prismaMock.appointment.create.mockRejectedValue(P2002);
    const r = await calendarService.book('O', { start: iso, name: 'Asha', phone: '+14155550100' });
    expect(r.booked).toBe(false); expect(calls.some((c) => c.url.includes('/events'))).toBe(false);
  });
  it('Google 409 (duplicate event id) releases our DB row and reports the slot as taken', async () => {
    fakeGoogle({ insertStatus: 409 }); const { iso } = nextMonday10();
    prismaMock.integration.findUnique.mockResolvedValue(connectedRow()); prismaMock.appointment.findMany.mockResolvedValue([]);
    prismaMock.contact.findUnique.mockResolvedValue({ id: 'c1' }); prismaMock.appointment.create.mockResolvedValue({ id: 'a9' }); prismaMock.appointment.delete.mockResolvedValue({});
    const r = await calendarService.book('O', { start: iso, name: 'Asha', phone: '+14155550100' });
    expect(r.booked).toBe(false); expect(prismaMock.appointment.delete).toHaveBeenCalledWith({ where: { id: 'a9' } });
  });
  it('a Google outage releases the slot and surfaces an error', async () => {
    fakeGoogle({ insertStatus: 500 }); const { iso } = nextMonday10();
    prismaMock.integration.findUnique.mockResolvedValue(connectedRow()); prismaMock.appointment.findMany.mockResolvedValue([]);
    prismaMock.contact.findUnique.mockResolvedValue({ id: 'c1' }); prismaMock.appointment.create.mockResolvedValue({ id: 'a9' }); prismaMock.appointment.delete.mockResolvedValue({});
    await expect(calendarService.book('O', { start: iso, name: 'Asha', phone: '+14155550100' })).rejects.toMatchObject({ code: 'GOOGLE_ERROR' });
    expect(prismaMock.appointment.delete).toHaveBeenCalled();
  });
  it('cancel deletes the Google event and frees the slot key', async () => {
    const calls = fakeGoogle(); prismaMock.integration.findUnique.mockResolvedValue(connectedRow());
    prismaMock.appointment.findFirst.mockResolvedValue({ id: 'a1', status: 'CONFIRMED', calendarId: 'primary', externalEventId: 'ev1' }); prismaMock.appointment.update.mockResolvedValue({});
    await calendarService.cancel('O', 'a1');
    expect(calls.some((c) => c.method === 'DELETE' && c.url.includes('/events/ev1'))).toBe(true);
    expect(prismaMock.appointment.update.mock.calls[0][0].data).toEqual({ status: 'CANCELED', slotKey: null });
  });
  it('availability: not connected → 409 CALENDAR_NOT_CONNECTED', async () => {
    prismaMock.integration.findUnique.mockResolvedValue(null);
    await expect(calendarService.availability('O', { date: '2030-01-01' })).rejects.toMatchObject({ code: 'CALENDAR_NOT_CONNECTED' });
  });
});

describe('Google OAuth + calendar routes', () => {
  it('connect returns a Google consent URL carrying a signed state', async () => {
    asRole('ADMIN'); sub();
    const r = await request(app).post('/api/v1/orgs/O/calendar/connect').set(bearer());
    expect(r.status).toBe(200); const u = new URL(r.body.data.url);
    expect(u.hostname).toBe('accounts.google.com'); expect(u.searchParams.get('access_type')).toBe('offline'); expect(google.verifyState(u.searchParams.get('state')).orgId).toBe('O');
  });
  it('only admins/owners can connect or change settings', async () => {
    asRole('DEVELOPER'); sub();
    expect((await request(app).post('/api/v1/orgs/O/calendar/connect').set(bearer())).status).toBe(403);
    expect((await request(app).put('/api/v1/orgs/O/calendar/settings').set(bearer()).send({ slotMinutes: 20 })).status).toBe(403);
  });
  it('callback stores the encrypted refresh token and redirects to the frontend', async () => {
    fakeGoogle(); prismaMock.organization.findFirst.mockResolvedValue({ id: 'O' }); prismaMock.integration.findUnique.mockResolvedValue(null); prismaMock.integration.upsert.mockResolvedValue({});
    const state = google.signState('O', 'u1');
    const r = await request(app).get('/api/v1/integrations/google/callback').query({ code: 'abc', state });
    expect(r.status).toBe(302); expect(r.headers.location).toBe('https://app.example.com/settings?calendar=connected');
    const saved = prismaMock.integration.upsert.mock.calls[0][0].create; expect(saved.credentialsEnc).toBeTruthy(); expect(saved.credentialsEnc).not.toContain('RT');
  });
  it('callback rejects a forged/expired state and never exchanges the code', async () => {
    const calls = fakeGoogle();
    const r = await request(app).get('/api/v1/integrations/google/callback').query({ code: 'abc', state: 'forged' });
    expect(r.status).toBe(400); expect(calls.length).toBe(0);
  });
  it('callback with ?error=access_denied redirects without touching anything', async () => {
    const r = await request(app).get('/api/v1/integrations/google/callback').query({ error: 'access_denied', state: google.signState('O', 'u1') });
    expect(r.headers.location).toMatch(/calendar=denied/);
  });
  it('manual booking returns 409 SLOT_UNAVAILABLE with alternatives', async () => {
    asRole('ADMIN'); sub(); fakeGoogle(); const { date } = nextMonday10();
    prismaMock.integration.findUnique.mockResolvedValue(connectedRow()); prismaMock.appointment.findMany.mockResolvedValue([]);
    const r = await request(app).post('/api/v1/orgs/O/calendar/appointments').set(bearer()).send({ start: new Date(`${date}T03:00:00+05:30`).toISOString(), name: 'X' });
    expect(r.status).toBe(409); expect(r.body.error.code).toBe('SLOT_UNAVAILABLE');
  });
});

describe('CRM API + analysis sync', () => {
  it('RBAC: viewers read, only developers+ write', async () => {
    sub(); prismaMock.lead.findMany.mockResolvedValue([]); prismaMock.lead.findFirst.mockResolvedValue({ id: 'l1', stage: 'NEW' });
    asRole('VIEWER');
    expect((await request(app).get('/api/v1/orgs/O/crm/leads').set(bearer())).status).toBe(200);
    expect((await request(app).patch('/api/v1/orgs/O/crm/leads/l1').set(bearer()).send({ stage: 'WON' })).status).toBe(403);
    asRole('DEVELOPER'); prismaMock.lead.update.mockResolvedValue({ id: 'l1', stage: 'WON' }); prismaMock.leadActivity.create.mockResolvedValue({});
    const r = await request(app).patch('/api/v1/orgs/O/crm/leads/l1').set(bearer()).send({ stage: 'WON' });
    expect(r.status).toBe(200); expect(prismaMock.leadActivity.create.mock.calls[0][0].data).toMatchObject({ type: 'stage_changed', data: { from: 'NEW', to: 'WON' } });
  });
  it('queries are always scoped to the caller org (tenant isolation)', async () => {
    asRole('ANALYST'); sub(); prismaMock.lead.findFirst.mockResolvedValue(null);
    expect((await request(app).get('/api/v1/orgs/O/crm/leads/other-orgs-lead').set(bearer())).status).toBe(404);
    expect(prismaMock.lead.findFirst.mock.calls[0][0].where).toMatchObject({ id: 'other-orgs-lead', orgId: 'O' });
  });
  it('pipeline counts every stage', async () => {
    asRole('VIEWER'); sub(); prismaMock.lead.groupBy.mockResolvedValue([{ stage: 'NEW', _count: { _all: 3 } }, { stage: 'WON', _count: { _all: 1 } }, { stage: 'LOST', _count: { _all: 1 } }]);
    const r = await request(app).get('/api/v1/orgs/O/crm/pipeline').set(bearer());
    expect(r.body.data.total).toBe(5); expect(r.body.data.conversionRate).toBe(0.5); expect(r.body.data.stages.find((s) => s.stage === 'QUALIFIED').count).toBe(0);
  });
  it('post-call analysis creates the contact + lead with transcript summary and intent', async () => {
    const call = { id: 'call1', orgId: 'O', agentId: 'ag', direction: 'INBOUND', fromNumber: '+14155550100', toNumber: '+14155550999', agentVersionId: null, contactId: null, transcript: [{ speaker: 'customer', text: 'hi', seq: 0 }] };
    prismaMock.call.findUnique.mockResolvedValue(call); prismaMock.call.update.mockResolvedValue({});
    prismaMock.contact.findUnique.mockResolvedValueOnce(null).mockResolvedValue({ id: 'c1', phone: '+14155550100', name: null, email: null }); prismaMock.contact.create.mockResolvedValue({ id: 'c1', phone: '+14155550100', name: null, email: null }); prismaMock.contact.update.mockResolvedValue({});
    prismaMock.lead.findFirst.mockResolvedValue(null); prismaMock.lead.create.mockResolvedValue({ id: 'l1' }); prismaMock.leadActivity.findFirst.mockResolvedValue(null); prismaMock.leadActivity.create.mockResolvedValue({});
    prismaMock.agentVersion.findUnique.mockResolvedValue(null); prismaMock.conversationMemory.findUnique.mockResolvedValue(null); prismaMock.conversationMemory.upsert.mockResolvedValue({});
    await analyzeCall('call1');
    expect(prismaMock.lead.create.mock.calls[0][0].data).toMatchObject({ orgId: 'O', contactId: 'c1', stage: 'QUALIFIED', temperature: 'HOT', intent: 'SEO audit', summary: 'Wants an SEO audit' });
    expect(prismaMock.leadActivity.create.mock.calls[0][0].data).toMatchObject({ type: 'call', callId: 'call1' });
    expect(prismaMock.contact.update.mock.calls.some((c) => c[0].data.name === 'Asha' || c[0].data.email === 'asha@example.com')).toBe(true); // name/email captured from the call
  });
});

describe('built-in agent tools', () => {
  it('lead_create (builtin) writes to the CRM with no outbound HTTP', async () => {
    prismaMock.toolDefinition.findFirst.mockResolvedValue({ id: 't1', kind: 'lead_create', config: { builtin: true } }); prismaMock.toolExecution.create.mockResolvedValue({ id: 'x' });
    prismaMock.call.findFirst.mockResolvedValue({ id: 'call1', direction: 'INBOUND', fromNumber: '+14155550100', contactId: null }); prismaMock.call.update.mockResolvedValue({});
    prismaMock.contact.findUnique.mockResolvedValue(null); prismaMock.contact.create.mockResolvedValue({ id: 'c1' });
    prismaMock.lead.findFirst.mockResolvedValue(null); prismaMock.lead.create.mockResolvedValue({ id: 'l1' }); prismaMock.leadActivity.create.mockResolvedValue({});
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const r = await executeTool({ orgId: 'O', agentId: 'ag', toolName: 'create_lead', rawArgs: { name: 'Asha', notes: 'wants pricing' }, callId: 'call1' });
    expect(r).toMatchObject({ created: true, leadId: 'l1' }); expect(fetchSpy).not.toHaveBeenCalled(); fetchSpy.mockRestore();
    expect(prismaMock.contact.create.mock.calls[0][0].data.phone).toBe('+14155550100'); // caller id used when the model gives no phone
  });
  it('appointment tools degrade gracefully when no calendar is connected', async () => {
    prismaMock.toolDefinition.findFirst.mockResolvedValue({ id: 't2', kind: 'appointment_availability', config: { builtin: true } }); prismaMock.toolExecution.create.mockResolvedValue({ id: 'x' }); prismaMock.integration.findUnique.mockResolvedValue(null);
    expect(await executeTool({ orgId: 'O', agentId: 'ag', toolName: 'check_slots', rawArgs: { date: '2030-01-01' } })).toMatchObject({ slots: [], error: 'calendar_not_connected' });
  });
  it('tool creation API accepts builtin config only for built-in kinds', async () => {
    asRole('DEVELOPER'); sub(); prismaMock.toolDefinition.create.mockResolvedValue({ id: 't', name: 'book', kind: 'appointment_book' });
    expect((await request(app).post('/api/v1/orgs/O/tools').set(bearer()).send({ name: 'book', kind: 'appointment_book', description: 'Book', config: { builtin: true } })).status).toBe(201);
    expect((await request(app).post('/api/v1/orgs/O/tools').set(bearer()).send({ name: 'orders', kind: 'order_lookup', description: 'x', config: { builtin: true } })).status).toBe(400);
  });
});

describe('missed-call text-back (email)', () => {
  const sent = []; const transport = { sendMail: vi.fn(async (m) => { sent.push(m); return {}; }) };
  const baseCall = (o = {}) => ({ id: 'call1', orgId: 'O', direction: 'INBOUND', status: 'COMPLETED', endReason: 'customer-ended-call', durationSeconds: 3, fromNumber: '+14155550100', toNumber: '+1', createdAt: new Date('2026-11-16T10:00:00Z'), contactId: null,
    org: { id: 'O', name: 'Acme Dental', deletedAt: null, suspendedAt: null, settings: { missedCall: { enabled: true, bookingUrl: 'https://cal.example.com/acme' } } }, ...o });
  const contact = (o = {}) => ({ id: 'c1', phone: '+14155550100', name: 'Asha', email: 'asha@example.com', ...o });
  const setup = ({ call = baseCall(), c = contact(), spoke = 0 } = {}) => {
    sent.length = 0; setTransportForTests(transport); transport.sendMail.mockClear();
    prismaMock.call.findUnique.mockResolvedValue(call); prismaMock.transcriptSegment.count.mockResolvedValue(spoke);
    prismaMock.contact.findUnique.mockResolvedValue(c); prismaMock.contact.update.mockResolvedValue(c); prismaMock.call.update.mockResolvedValue({});
    prismaMock.lead.findFirst.mockResolvedValue({ id: 'l1' }); prismaMock.lead.update.mockResolvedValue({}); prismaMock.leadActivity.findFirst.mockResolvedValue(null); prismaMock.leadActivity.create.mockResolvedValue({});
    prismaMock.call.findFirst.mockResolvedValue(null); prismaMock.missedCallFollowUp.findFirst.mockResolvedValue(null); prismaMock.missedCallFollowUp.findUnique.mockResolvedValue(null);
    prismaMock.missedCallFollowUp.create.mockResolvedValue({}); prismaMock.missedCallFollowUp.update.mockResolvedValue({}); prismaMock.notification.create.mockResolvedValue({});
  };
  it('emails the booking link to a caller whose call dropped, and records it', async () => {
    setup();
    expect(await processMissedCall('call1')).toBe('sent');
    expect(sent).toHaveLength(1); expect(sent[0].to).toBe('asha@example.com'); expect(sent[0].text).toContain('https://cal.example.com/acme'); expect(sent[0].text).toContain('Asha'); expect(sent[0].text).toContain('Acme Dental');
    expect(prismaMock.missedCallFollowUp.create.mock.calls[0][0].data).toMatchObject({ channel: 'email', status: 'SENT', recipient: 'asha@example.com' });
    expect(prismaMock.leadActivity.create.mock.calls[0][0].data.type).toBe('missed_call'); // lands in the pipeline
  });
  it('is idempotent: a retried job never sends twice', async () => {
    setup(); prismaMock.missedCallFollowUp.findUnique.mockResolvedValue({ status: 'SENT', attempts: 1 });
    expect(await processMissedCall('call1')).toBe('sent'); expect(sent).toHaveLength(0);
  });
  it('does nothing when the feature is off or the call was a real conversation', async () => {
    setup({ call: baseCall({ org: { ...baseCall().org, settings: {} } }) }); expect(await processMissedCall('call1')).toBe('disabled');
    setup({ call: baseCall({ durationSeconds: 120 }), spoke: 4 }); expect(await processMissedCall('call1')).toBe('not_missed'); expect(sent).toHaveLength(0);
  });
  it('skips when the caller already rang back and was answered, or inside the cooldown window', async () => {
    setup(); prismaMock.call.findFirst.mockResolvedValue({ id: 'later' }); expect(await processMissedCall('call1')).toBe('caller_reached_us');
    setup(); prismaMock.missedCallFollowUp.findFirst.mockResolvedValue({ id: 'prev' }); expect(await processMissedCall('call1')).toBe('cooldown'); expect(sent).toHaveLength(0);
  });
  it('no email on file → no customer email; owners/admins are alerted instead', async () => {
    setup({ c: contact({ email: null }) }); prismaMock.membership.findMany.mockResolvedValue([{ user: { email: 'owner@acme.com' } }, { user: { email: 'admin@acme.com' } }]);
    expect(await processMissedCall('call1')).toBe('unreachable');
    expect(sent).toHaveLength(1); expect(sent[0].to).toBe('owner@acme.com,admin@acme.com'); expect(sent[0].subject).toMatch(/Missed call from \+14155550100/);
    const rows = prismaMock.missedCallFollowUp.create.mock.calls.map((c) => c[0].data); expect(rows.map((r) => r.channel).sort()).toEqual(['email', 'team_email']); expect(rows.find((r) => r.channel === 'email').reason).toBe('no_email_address');
  });
  it('SMTP failure marks FAILED and throws so the queue retries', async () => {
    setup(); transport.sendMail.mockRejectedValueOnce(new Error('smtp down'));
    await expect(processMissedCall('call1')).rejects.toThrow('missed_call_delivery_failed');
    expect(prismaMock.missedCallFollowUp.create.mock.calls[0][0].data).toMatchObject({ status: 'FAILED', reason: 'delivery_failed' });
  });
  it('outbound unanswered calls follow up unless excluded', async () => {
    const out = baseCall({ direction: 'OUTBOUND', endReason: 'customer-did-not-answer', durationSeconds: 0, fromNumber: '+1', toNumber: '+14155550100' });
    setup({ call: out }); expect(await processMissedCall('call1')).toBe('sent');
    setup({ call: { ...out, org: { ...out.org, settings: { missedCall: { enabled: true, bookingUrl: 'https://cal.example.com/acme', includeOutbound: false } } } } }); expect(await processMissedCall('call1')).toBe('outbound_excluded');
  });
  it('live webhook path enqueues a delayed job only for missed calls', async () => {
    const mk = (d) => ({ id: 'call1', orgId: 'O', direction: 'INBOUND', status: 'IN_PROGRESS', ...d });
    prismaMock.call.update.mockResolvedValue({}); prismaMock.transcriptSegment.deleteMany.mockResolvedValue({}); prismaMock.transcriptSegment.createMany.mockResolvedValue({}); 
    await callsService.finalize(mk(), { durationSeconds: 3, endedReason: 'customer-ended-call', transcript: [] });
    expect(enqueue.mock.calls.some((c) => c[0] === 'missed-call' && c[2].delay > 0 && c[2].jobId === 'missed-call1')).toBe(true);
    enqueue.mockClear();
    await callsService.finalize(mk(), { durationSeconds: 120, endedReason: 'customer-ended-call', transcript: [{ role: 'user', message: 'hello' }] });
    expect(enqueue.mock.calls.some((c) => c[0] === 'missed-call')).toBe(false);
  });
  it('settings API: enabling needs a booking link; WhatsApp is not selectable yet', async () => {
    asRole('ADMIN'); sub(); prismaMock.organization.findFirst.mockResolvedValue({ settings: {} }); prismaMock.organization.update.mockResolvedValue({});
    expect((await request(app).put('/api/v1/orgs/O/missed-call/settings').set(bearer()).send({ enabled: true })).status).toBe(400);
    expect((await request(app).put('/api/v1/orgs/O/missed-call/settings').set(bearer()).send({ channels: ['whatsapp'] })).status).toBe(400);
    const ok = await request(app).put('/api/v1/orgs/O/missed-call/settings').set(bearer()).send({ enabled: true, bookingUrl: 'https://cal.example.com/acme' });
    expect(ok.status).toBe(200); expect(ok.body.data).toMatchObject({ enabled: true, channels: ['email'], channelsAvailable: ['email'] });
    expect((await request(app).put('/api/v1/orgs/O/missed-call/settings').set(bearer()).send({ bookingUrl: 'http://insecure.example.com' })).status).toBe(400);
  });
});

describe('tool ↔ agent linking (used by the Tools page)', () => {
  it('attach is tenant-scoped and idempotent; list returns linked agent ids', async () => {
    asRole('DEVELOPER'); sub();
    prismaMock.toolDefinition.findFirst.mockResolvedValue({ id: 't1' }); prismaMock.agent.findFirst.mockResolvedValue({ id: 'ag1' }); prismaMock.agentTool.createMany.mockResolvedValue({ count: 1 });
    expect((await request(app).post('/api/v1/orgs/O/tools/t1/agents/ag1').set(bearer())).status).toBe(200);
    expect(prismaMock.agentTool.createMany.mock.calls[0][0].skipDuplicates).toBe(true);
    expect(prismaMock.toolDefinition.findFirst.mock.calls[0][0].where).toMatchObject({ orgId: 'O' }); expect(prismaMock.agent.findFirst.mock.calls[0][0].where).toMatchObject({ orgId: 'O' });
    prismaMock.agent.findFirst.mockResolvedValue(null);
    expect((await request(app).post('/api/v1/orgs/O/tools/t1/agents/other-org-agent').set(bearer())).status).toBe(404);
    prismaMock.toolDefinition.findMany.mockResolvedValue([{ id: 't1', name: 'x', kind: 'lead_create', config: { builtin: true }, agents: [{ agentId: 'ag1' }] }]);
    const r = await request(app).get('/api/v1/orgs/O/tools').set(bearer()); expect(r.body.data[0]).toMatchObject({ agentIds: ['ag1'], config: { builtin: true } });
  });
});
