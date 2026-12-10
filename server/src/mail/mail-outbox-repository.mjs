// P1-02: ONLY called inside the same caller-owned business PostgreSQL transaction.
// Intentionally no dispatcher, POST to providers, worker, periodic timer, or public API.
import { findBusinessSnapshot } from './mail-p111-validity.mjs';
import { createHash } from 'node:crypto';
import { MAIL_EVENT_BY_KEY } from './mail-event-catalog.mjs';
import { renderDesignedMail } from './mail-template-design.mjs';
import { parseMailAddress } from './mail-provider-config.mjs';
const failure = (code) => Object.assign(new Error(code), { code });
const validKey = (value) => typeof value === 'string' && value.length >= 8 && value.length <= 256 && !/[\u0000-\u001f]/.test(value);
const sha = (value) => createHash('sha256').update(value, 'utf8').digest('hex');
export const createMailOutboxRepository = () => Object.freeze({
  async enqueueInTransaction({ client, eventKey, recipientEmail, eventId, values }) {
    if (typeof client?.query !== 'function') throw failure('mail_transaction_client_required');
    let source=null;
    await client.query('SAVEPOINT p111_mail_enqueue');
    try {
    const definition = MAIL_EVENT_BY_KEY[eventKey];
    if (!Object.hasOwn(MAIL_EVENT_BY_KEY,eventKey)) throw failure('mail_event_unknown');
    const recipient = parseMailAddress(recipientEmail);
    if (!recipient) throw failure('mail_recipient_invalid');
    if (!validKey(eventId)) throw failure('mail_event_id_invalid');
    // Read policy with the same client, so the row is consistent with business mutation.
    const settings = await client.query("SELECT payload FROM app_system_configuration WHERE config_key='mail-notification-settings'");
    const chosen = settings.rows[0]?.payload?.events?.[eventKey];
    if (!chosen?.enabled) {await client.query('RELEASE SAVEPOINT p111_mail_enqueue');return Object.freeze({ queued:false, reason:'disabled' });}
    const template = {
      subject: typeof chosen.subject === 'string' ? chosen.subject : definition.defaultSubject,
      body: typeof chosen.body === 'string' ? chosen.body : definition.defaultBody,
      bodyFormat: chosen.bodyFormat === 'html' ? 'html' : 'text',
    };
    source=await findBusinessSnapshot(client,eventKey,eventId,values);
    const rendered = renderDesignedMail({template, values, variables:definition.variables, design:settings.rows[0]?.payload?.design});
    if(rendered.subject.length>200||rendered.text.length>20000||rendered.html.length>32000)throw failure('mail_render_length_invalid');
    const dedupeKey = sha(`${eventKey}\0${eventId}\0${recipient}`);
    const result = await client.query(`INSERT INTO app_mail_outbox
      (dedupe_key,event_key,recipient_email,subject,body_text,body_html,sender_name,business_ref,business_snapshot,template_revision,design_revision)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
      ON CONFLICT(dedupe_key) DO NOTHING RETURNING id`,
      [dedupeKey,eventKey,recipient,rendered.subject,rendered.text,rendered.html,rendered.senderName,source?.ref||null,source?.snapshot||null,Number(settings.rows[0]?.payload?.revision||0),Number(settings.rows[0]?.payload?.designPublishedRevision||0)]);
    await client.query('RELEASE SAVEPOINT p111_mail_enqueue');
    return Object.freeze({ queued:result.rows.length > 0, duplicate:result.rows.length === 0,
      id:result.rows[0]?.id || null });
    } catch(error) {
      await client.query('ROLLBACK TO SAVEPOINT p111_mail_enqueue');
      await client.query('RELEASE SAVEPOINT p111_mail_enqueue');
      const code=/^mail_[a-z0-9_]{1,70}$/.test(error?.code||'')?error.code:'mail_enqueue_failed';
      await client.query('INSERT INTO app_mail_p111_enqueue_errors(event_key,business_ref,safe_code) VALUES($1,$2,$3)',[Object.hasOwn(MAIL_EVENT_BY_KEY,eventKey)?eventKey:'unknown',source?.ref||null,code]);
      return Object.freeze({queued:false,duplicate:false,reason:code});
    }
  },
});
