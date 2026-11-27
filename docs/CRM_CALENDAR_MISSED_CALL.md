# CRM, Google Calendar and Missed-Call Text-Back

Apply: `npx prisma migrate deploy` (migration `20261116000000_crm_calendar_missed_call`), then `npx prisma generate`.
Run the worker as before (`npm run worker`): it now also processes the `missed-call` queue.

## 1. Built-in CRM / lead pipeline  (`/api/v1/orgs/:orgId/crm`)
- Every call is linked to a **Contact** (caller for inbound, callee for outbound), keyed by E.164 phone per org.
- After post-call analysis, the **Lead** is created/updated: summary, `customerIntent`, temperature (hot/warm/cold), stage, and a timeline entry per call.
- Stages: `NEW → CONTACTED → QUALIFIED → APPOINTMENT_BOOKED → WON / LOST`. Automation only moves a lead forward and never touches WON/LOST; people can set any stage.
- Name/email stated on the call are captured (`contactName` / `contactEmail` in the analysis, or agent extraction keys such as `email`).
- Endpoints: `GET /pipeline`, `GET|PATCH /contacts[/:id]`, `GET|POST /leads`, `GET|PATCH /leads/:id`, `POST /leads/:id/notes`.
- Permissions: `crm:read` (all roles), `crm:write` (OWNER/ADMIN/DEVELOPER).
- Agent tool: create a tool with `{"kind":"lead_create","config":{"builtin":true}}` and the agent writes straight into the CRM (no external URL).

## 2. Google Calendar  (`/api/v1/orgs/:orgId/calendar`)
Env: `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, optionally `GOOGLE_REDIRECT_URI`
(default `$APP_URL/api/v1/integrations/google/callback`, add it in Google Cloud Console), `FRONTEND_URL`.
Enable the Google Calendar API; OAuth scopes used: `calendar.events`, `calendar.freebusy`.
- `POST /connect` → `{url}` (open it; Google redirects back to the callback, then to `FRONTEND_URL/settings?calendar=connected`).
- `PUT /settings`: `calendarId`, `timezone`, `slotMinutes`, `bufferMinutes`, `minNoticeMinutes`, `maxDaysAhead`, `workingHours`.
- `GET /availability?date=YYYY-MM-DD`, `GET|POST /appointments`, `DELETE /appointments/:id`, `DELETE /connection`.
- Agent tools (all `config: {"builtin": true}`): `appointment_availability` (arg `date`) and `appointment_book` (args `start`, `name`, `phone`, optional `email`, `notes`).
- Double-booking protection: (1) the slot is re-checked against live Google free/busy at booking time; (2) a unique DB key per org+calendar+start; (3) a deterministic Google event id (Google answers 409 on a duplicate). A taken slot returns `booked:false` plus alternatives so the agent can offer other times.
- Booking moves the lead to `APPOINTMENT_BOOKED`.

## 3. Missed-call text-back by email  (`/api/v1/orgs/:orgId/missed-call`)
- A call counts as missed when it is unanswered, busy, failed, or dropped before the caller said anything (inbound), or unanswered/voicemail (outbound, optional).
- 30 s after the call a job emails the caller the booking link. Skipped if the caller rang back and was answered, or was already emailed within `cooldownMinutes`. Retries never double-send.
- The recipient is the Contact's email (captured by the agent during the call). If none is known, the owners/admins get an alert email with the suggested message.
- Every miss also creates/updates a `NEW` lead in the CRM.
- `PUT /settings`: `enabled`, `bookingUrl` (https, required to enable), `subject`, `message` (`{{name}} {{business}} {{bookingUrl}}`), `includeOutbound`, `cooldownMinutes`, `minDropSeconds`, `teamAlert`. `POST /test {to}` sends a sample. `GET /follow-ups` is the delivery log.
- **WhatsApp later:** channels live in `src/saas-platform/missed-call/channels.js`. Add one object `{id, recipient(contact), send({to, subject, text, html})}` to `CHANNELS` and `whatsapp` becomes a valid value of `channels` automatically.

## Frontend screens (in the Lovable/TanStack app)
- **Leads** (`/leads`): pipeline board by stage with search, quick stage change, manual "New lead". **Lead detail** (`/leads/:id`): call summary, intent, timeline with notes, contact, appointments, link to the call transcript.
- **Appointments** (`/appointments`): upcoming/past list, cancel, and a book form driven by live availability.
- **Settings**: Google Calendar card (connect, timezone, hours, slot length, buffer) and Missed-call text-back card (toggle, booking link, message, cooldown, test email, delivery log).
- **Tools**: add the built-in tools (Save lead, Check availability, Book appointment) and attach them to agents. Re-publish the agent afterwards so the voice provider picks up the new tool.
