import { Router } from 'express';
import { z } from 'zod';
import { asyncHandler as h } from '../../core/middleware/async-handler.js';
import { validate } from '../../core/middleware/validate.js';
import { guard } from '../../core/middleware/auth.js';
import { ok, created } from '../../core/response/respond.js';
import { pageQuery, paginate } from '../../core/utils/pagination.js';
import { env } from '../../core/config/env.js';
import { AppError } from '../../core/errors/app-error.js';
import { audit } from '../audit-logs/audit.service.js';
import { calendarService as svc } from './calendar.service.js';
import { settingsPatchSchema } from './slots.js';
import { normalizePhone } from '../crm/crm.service.js';

const orgP = z.object({ orgId: z.string().max(40) });
const idP = orgP.extend({ id: z.string().max(40) });
const phone = z.string().refine((v) => normalizePhone(v), 'E.164 format required').transform(normalizePhone);

export const calendarRouter = Router({ mergeParams: true });
calendarRouter.get('/status', validate({ params: orgP }), guard('integrations:manage'), h(async (req, res) => ok(res, await svc.status(req.org.id))));
calendarRouter.post('/connect', validate({ params: orgP }), guard('integrations:manage'), h(async (req, res) => ok(res, svc.connectUrl(req.org.id, req.auth.userId))));
calendarRouter.put('/settings', validate({ params: orgP, body: settingsPatchSchema }), guard('integrations:manage'), h(async (req, res) => { const s = await svc.updateSettings(req.org.id, req.body); await audit(req, 'calendar.settings', { targetType: 'integration', targetId: 'google_calendar' }); ok(res, s); }));
calendarRouter.delete('/connection', validate({ params: orgP }), guard('integrations:manage'), h(async (req, res) => { await svc.disconnect(req.org.id); await audit(req, 'calendar.disconnect', { targetType: 'integration', targetId: 'google_calendar' }); ok(res, {}); }));
calendarRouter.get('/availability', validate({ params: orgP, query: z.object({ date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), durationMinutes: z.coerce.number().int().min(10).max(480).optional() }) }), guard('crm:read'), h(async (req, res) => ok(res, await svc.availability(req.org.id, req.query))));
calendarRouter.get('/appointments', validate({ params: orgP, query: pageQuery.extend({ status: z.enum(['CONFIRMED', 'CANCELED']).optional(), from: z.string().datetime().optional(), to: z.string().datetime().optional() }) }), guard('crm:read'), h(async (req, res) => {
  const { items, meta } = paginate(await svc.list(req.org.id, { take: req.query.limit, cursor: req.query.cursor, status: req.query.status, from: req.query.from, to: req.query.to }), req.query.limit); ok(res, items, meta);
}));
calendarRouter.post('/appointments', validate({ params: orgP, body: z.object({ start: z.string().datetime(), name: z.string().min(1).max(100), phone: phone.optional(), email: z.string().email().max(254).optional(), notes: z.string().max(1000).optional(), durationMinutes: z.number().int().min(10).max(480).optional() }).strict() }), guard('crm:write'), h(async (req, res) => {
  const r = await svc.book(req.org.id, req.body);
  if (!r.booked) throw new AppError(409, 'SLOT_UNAVAILABLE', 'That time is no longer available', { alternatives: r.alternatives });
  await audit(req, 'appointment.create', { targetType: 'appointment', targetId: r.appointmentId }); created(res, r);
}));
calendarRouter.delete('/appointments/:id', validate({ params: idP }), guard('crm:write'), h(async (req, res) => { const a = await svc.cancel(req.org.id, req.params.id); await audit(req, 'appointment.cancel', { targetType: 'appointment', targetId: req.params.id }); ok(res, a); }));

// Public: Google redirects the browser here after consent. Authorization comes from the signed `state`, not a session.
export const googleOAuthRouter = Router();
googleOAuthRouter.get('/callback', validate({ query: z.object({ code: z.string().max(2048).optional(), state: z.string().max(4096), error: z.string().max(200).optional() }) }), h(async (req, res) => {
  const base = (env.FRONTEND_URL ?? env.CORS_ORIGINS.split(',')[0]?.trim() ?? env.APP_URL).replace(/\/$/, '');
  if (req.query.error || !req.query.code) return res.redirect(`${base}/settings?calendar=denied`);
  await svc.completeOAuth(req.query.code, req.query.state);
  res.redirect(`${base}/settings?calendar=connected`);
}));
