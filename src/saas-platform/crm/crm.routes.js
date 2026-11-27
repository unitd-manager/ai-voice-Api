import { Router } from 'express';
import { z } from 'zod';
import { asyncHandler as h } from '../../core/middleware/async-handler.js';
import { validate } from '../../core/middleware/validate.js';
import { guard } from '../../core/middleware/auth.js';
import { ok, created } from '../../core/response/respond.js';
import { pageQuery, paginate } from '../../core/utils/pagination.js';
import { crmService as svc, STAGES, normalizePhone } from './crm.service.js';

const orgP = z.object({ orgId: z.string().max(40) });
const idP = orgP.extend({ id: z.string().max(40) });
const phone = z.string().refine((v) => normalizePhone(v), 'E.164 format required (e.g. +14155550100)').transform(normalizePhone);
const stage = z.enum(STAGES);
const temperature = z.enum(['HOT', 'WARM', 'COLD', 'UNKNOWN']);

export const crmRouter = Router({ mergeParams: true });

crmRouter.get('/pipeline', validate({ params: orgP }), guard('crm:read'), h(async (req, res) => ok(res, await svc.pipeline(req.org.id))));

crmRouter.get('/contacts', validate({ params: orgP, query: pageQuery.extend({ q: z.string().max(100).optional() }) }), guard('crm:read'), h(async (req, res) => {
  const { items, meta } = paginate(await svc.listContacts(req.org.id, { take: req.query.limit, cursor: req.query.cursor, q: req.query.q }), req.query.limit); ok(res, items, meta);
}));
crmRouter.get('/contacts/:id', validate({ params: idP }), guard('crm:read'), h(async (req, res) => ok(res, await svc.getContact(req.org.id, req.params.id))));
crmRouter.patch('/contacts/:id', validate({ params: idP, body: z.object({ name: z.string().min(1).max(120).optional(), email: z.string().email().max(254).optional(), notes: z.string().max(5000).optional() }).strict() }), guard('crm:write'), h(async (req, res) => ok(res, await svc.updateContact(req.org.id, req.params.id, req.body))));

crmRouter.get('/leads', validate({ params: orgP, query: pageQuery.extend({ stage: stage.optional(), temperature: temperature.optional(), q: z.string().max(100).optional() }) }), guard('crm:read'), h(async (req, res) => {
  const { items, meta } = paginate(await svc.listLeads(req.org.id, { take: req.query.limit, cursor: req.query.cursor, stage: req.query.stage, temperature: req.query.temperature, q: req.query.q }), req.query.limit); ok(res, items, meta);
}));
crmRouter.post('/leads', validate({ params: orgP, body: z.object({ name: z.string().max(120).optional(), phone: phone.optional(), email: z.string().email().max(254).optional(), notes: z.string().max(1000).optional(), source: z.string().max(40).optional() }).strict() }), guard('crm:write'), h(async (req, res) => created(res, await svc.createLead(req.org.id, req.auth.userId ?? null, req.body))));
crmRouter.get('/leads/:id', validate({ params: idP }), guard('crm:read'), h(async (req, res) => ok(res, await svc.getLead(req.org.id, req.params.id))));
crmRouter.patch('/leads/:id', validate({ params: idP, body: z.object({ stage: stage.optional(), temperature: temperature.optional(), assignedToId: z.string().max(40).nullable().optional(), closedReason: z.string().max(300).nullable().optional() }).strict() }), guard('crm:write'), h(async (req, res) => ok(res, await svc.updateLead(req.org.id, req.params.id, req.auth.userId ?? null, req.body))));
crmRouter.post('/leads/:id/notes', validate({ params: idP, body: z.object({ text: z.string().min(1).max(2000) }).strict() }), guard('crm:write'), h(async (req, res) => created(res, await svc.addNote(req.org.id, req.params.id, req.auth.userId ?? null, req.body.text))));
