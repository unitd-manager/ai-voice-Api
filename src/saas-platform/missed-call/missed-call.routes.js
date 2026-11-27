import { Router } from 'express';
import { z } from 'zod';
import { asyncHandler as h } from '../../core/middleware/async-handler.js';
import { validate } from '../../core/middleware/validate.js';
import { guard } from '../../core/middleware/auth.js';
import { ok } from '../../core/response/respond.js';
import { pageQuery, paginate } from '../../core/utils/pagination.js';
import { audit } from '../audit-logs/audit.service.js';
import { missedCallService as svc, settingsPatchSchema } from './missed-call.service.js';

const orgP = z.object({ orgId: z.string().max(40) });
export const missedCallRouter = Router({ mergeParams: true });
missedCallRouter.get('/settings', validate({ params: orgP }), guard('integrations:manage'), h(async (req, res) => ok(res, await svc.getSettings(req.org.id))));
missedCallRouter.put('/settings', validate({ params: orgP, body: settingsPatchSchema }), guard('integrations:manage'), h(async (req, res) => { const s = await svc.saveSettings(req.org.id, req.body); await audit(req, 'missed_call.settings', { targetType: 'organization', targetId: req.org.id }); ok(res, s); }));
missedCallRouter.post('/test', validate({ params: orgP, body: z.object({ to: z.string().email().max(254) }).strict() }), guard('integrations:manage'), h(async (req, res) => ok(res, await svc.sendTest(req.org.id, req.body.to))));
missedCallRouter.get('/follow-ups', validate({ params: orgP, query: pageQuery.extend({ status: z.enum(['PENDING', 'SENT', 'FAILED', 'SKIPPED']).optional() }) }), guard('crm:read'), h(async (req, res) => {
  const { items, meta } = paginate(await svc.list(req.org.id, { take: req.query.limit, cursor: req.query.cursor, status: req.query.status }), req.query.limit); ok(res, items, meta);
}));
