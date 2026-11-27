import jwt from 'jsonwebtoken';
import { createHash } from 'node:crypto';
import { env } from '../../core/config/env.js';
import { AppError } from '../../core/errors/app-error.js';

// Thin Google Calendar REST client (OAuth 2.0 web-server flow). Hosts are fixed constants, so no SSRF surface.
const AUTH = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN = 'https://oauth2.googleapis.com/token';
const API = 'https://www.googleapis.com/calendar/v3';
export const SCOPES = ['https://www.googleapis.com/auth/calendar.events', 'https://www.googleapis.com/auth/calendar.freebusy'];

let fetchImpl = (...a) => fetch(...a);
export const setFetchForTests = (f) => { fetchImpl = f; };
export const isConfigured = () => Boolean(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET);
const redirectUri = () => env.GOOGLE_REDIRECT_URI ?? `${env.APP_URL}/api/v1/integrations/google/callback`;
const need = () => { if (!isConfigured()) throw new AppError(503, 'GOOGLE_NOT_CONFIGURED', 'Google Calendar is not configured on this server'); };

// OAuth `state` is a short-lived signed token binding the callback to one org + user (CSRF protection).
const stateSecret = () => `${env.JWT_ACCESS_SECRET}:gcal-oauth-state`;
export const signState = (orgId, userId) => jwt.sign({ orgId, userId: userId ?? null }, stateSecret(), { expiresIn: '10m', algorithm: 'HS256', audience: 'gcal-oauth' });
export function verifyState(token) {
  try { return jwt.verify(token, stateSecret(), { algorithms: ['HS256'], audience: 'gcal-oauth' }); } catch { throw AppError.badRequest('Invalid or expired OAuth state'); }
}
export function authUrl(state) {
  need();
  const q = new URLSearchParams({ client_id: env.GOOGLE_CLIENT_ID, redirect_uri: redirectUri(), response_type: 'code', scope: SCOPES.join(' '), access_type: 'offline', prompt: 'consent', include_granted_scopes: 'true', state });
  return `${AUTH}?${q}`;
}

async function json(res, what) {
  const text = await res.text(); let body = null; try { body = text ? JSON.parse(text) : null; } catch { /* non-JSON error page */ }
  if (!res.ok) { const e = new AppError(res.status === 401 || res.status === 403 ? 424 : res.status >= 500 ? 502 : 400, 'GOOGLE_ERROR', `Google Calendar ${what} failed (${res.status})`); e.googleStatus = res.status; e.googleReason = body?.error?.errors?.[0]?.reason ?? body?.error; throw e; }
  return body;
}
const form = (o) => ({ method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(o), signal: AbortSignal.timeout(10000) });

export async function exchangeCode(code) {
  need();
  const r = await json(await fetchImpl(TOKEN, form({ code, client_id: env.GOOGLE_CLIENT_ID, client_secret: env.GOOGLE_CLIENT_SECRET, redirect_uri: redirectUri(), grant_type: 'authorization_code' })), 'token exchange');
  if (!r.refresh_token) throw AppError.badRequest('Google did not return a refresh token; remove the app from your Google account and reconnect');
  return { refreshToken: r.refresh_token, accessToken: r.access_token, expiresIn: r.expires_in };
}
const cache = new Map(); // orgId → { token, exp }
export const clearTokenCache = (orgId) => (orgId ? cache.delete(orgId) : cache.clear());
export async function accessToken(orgId, refreshToken) {
  need();
  const hit = cache.get(orgId); if (hit && hit.exp > Date.now() + 60000) return hit.token;
  let r;
  try { r = await json(await fetchImpl(TOKEN, form({ refresh_token: refreshToken, client_id: env.GOOGLE_CLIENT_ID, client_secret: env.GOOGLE_CLIENT_SECRET, grant_type: 'refresh_token' })), 'token refresh'); }
  catch (e) { if (e.googleReason === 'invalid_grant') throw new AppError(409, 'CALENDAR_RECONNECT_REQUIRED', 'Google access was revoked; reconnect the calendar'); throw e; }
  cache.set(orgId, { token: r.access_token, exp: Date.now() + r.expires_in * 1000 });
  return r.access_token;
}
const api = async (token, method, path, body, what) => json(await fetchImpl(`${API}${path}`, { method, headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(10000) }), what);

export async function freeBusy(token, { calendarId, timeMinIso, timeMaxIso }) {
  const r = await api(token, 'POST', '/freeBusy', { timeMin: timeMinIso, timeMax: timeMaxIso, items: [{ id: calendarId }] }, 'free/busy lookup');
  const cal = r?.calendars?.[calendarId];
  if (cal?.errors?.length) throw new AppError(424, 'GOOGLE_ERROR', 'Google Calendar free/busy lookup failed for this calendar');
  return (cal?.busy ?? []).map((b) => ({ startMs: Date.parse(b.start), endMs: Date.parse(b.end) }));
}
// Deterministic event id (base32hex alphabet: 0-9a-v) → Google answers 409 if the same slot was already booked.
export const eventIdFor = (orgId, calendarId, startMs) => createHash('sha1').update(`${orgId}|${calendarId}|${startMs}`).digest('hex');
export async function insertEvent(token, calendarId, { id, summary, description, startIso, endIso, timezone, attendeeEmail }) {
  return api(token, 'POST', `/calendars/${encodeURIComponent(calendarId)}/events?sendUpdates=${attendeeEmail ? 'all' : 'none'}`, {
    id, summary, description, start: { dateTime: startIso, timeZone: timezone }, end: { dateTime: endIso, timeZone: timezone },
    ...(attendeeEmail ? { attendees: [{ email: attendeeEmail }] } : {}), extendedProperties: { private: { source: 'voice-agent' } },
  }, 'event creation');
}
export async function deleteEvent(token, calendarId, eventId) {
  try { await api(token, 'DELETE', `/calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(eventId)}?sendUpdates=none`, null, 'event deletion'); }
  catch (e) { if (e.googleStatus === 404 || e.googleStatus === 410) return; throw e; } // already gone
}
