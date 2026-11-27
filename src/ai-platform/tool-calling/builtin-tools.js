import { createLeadFromTool } from '../../saas-platform/crm/crm.service.js';
import { calendarService } from '../../saas-platform/calendar/calendar.service.js';
import { AppError } from '../../core/errors/app-error.js';

// Tools served by THIS platform instead of a customer-hosted HTTPS endpoint (config.builtin = true).
//   lead_create               → built-in CRM
//   appointment_availability  → Google Calendar free/busy
//   appointment_book          → Google Calendar event (double-booking safe)
export const BUILTIN_KINDS = ['lead_create', 'appointment_availability', 'appointment_book'];

export async function runBuiltin(kind, { orgId, callId, args }) {
  switch (kind) {
    case 'lead_create': return createLeadFromTool(orgId, { callId, ...args });
    case 'appointment_availability': {
      try { const r = await calendarService.availability(orgId, { date: args.date }); return { date: r.date, timezone: r.timezone, slots: r.slots.slice(0, 12).map((s) => ({ start: s.start, spoken: s.local })) }; }
      catch (e) { if (e.code === 'CALENDAR_NOT_CONNECTED') return { slots: [], error: 'calendar_not_connected' }; throw e; }
    }
    case 'appointment_book': {
      try { return await calendarService.book(orgId, { start: args.start, name: args.name, phone: args.phone, email: args.email, notes: args.notes, serviceId: args.serviceId, callId }); }
      catch (e) { if (e.code === 'CALENDAR_NOT_CONNECTED') return { booked: false, reason: 'calendar_not_connected' }; throw e; }
    }
    default: throw new AppError(500, 'TOOL_MISCONFIGURED', 'No built-in implementation for this tool kind');
  }
}
