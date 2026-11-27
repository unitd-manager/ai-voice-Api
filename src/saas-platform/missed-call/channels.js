import { sendEmail } from '../../platform-services/email/email.service.js';

// Delivery channels for the missed-call text-back. Adding WhatsApp later = implement one object with this
// shape and register it below; settings validation, the worker and the audit trail pick it up automatically.
//   id          stable key stored in MissedCallFollowUp.channel and in org settings
//   recipient   (contact) => address/number to use, or null when this contact cannot be reached on the channel
//   send        ({ to, subject, text, html }) => { delivered: boolean }
export const CHANNELS = {
  email: {
    id: 'email',
    recipient: (contact) => contact?.email ?? null,
    send: ({ to, subject, text, html }) => sendEmail({ to, subject, text, html }),
  },
  // whatsapp: { id: 'whatsapp', recipient: (c) => c?.phone ?? null, send: async ({ to, text }) => { /* WhatsApp Business Cloud API */ } },
};
export const CHANNEL_IDS = Object.keys(CHANNELS);
