// P1-04: transactional user-only notification bridge. No API calls, timer or external sends.
// Every call is performed BEFORE the business COMMIT on its existing pg client.
import { MAIL_EVENT_BY_KEY } from './mail-event-catalog.mjs';
import { parseMailAddress } from './mail-provider-config.mjs';
import { createMailOutboxRepository } from './mail-outbox-repository.mjs';
import { getMailPublicSiteUrl } from './mail-public-site-url.mjs';

const outbox = createMailOutboxRepository();
const trim = (value) => String(value ?? '').trim();
const asDate = (value) => value instanceof Date ? value.toISOString().slice(0, 10) : trim(value).slice(0,10);
const asTimestamp = (value) => value instanceof Date ? value.toISOString() : trim(value);
export { getMailPublicSiteUrl } from './mail-public-site-url.mjs';

const emptyValuesFor = (key) => Object.fromEntries(MAIL_EVENT_BY_KEY[key].variables.map((name)=>[name,'']));
export const rentalMailValues = (eventKey, rental, overrides={}) => ({
  ...emptyValuesFor(eventKey), name:trim(rental.requesterName), teamName:trim(rental.requesterTeam),
  siteUrl:getMailPublicSiteUrl(), requestNumber:trim(rental.id), assetName:trim(rental.assetCategory),
  assetCode:trim(rental.assetNo), rentalRequestedAt:trim(rental.requestedAt),
  rentalStartAt:asDate(rental.startDate), rentalDueAt:asDate(rental.dueDate),
  ...(MAIL_EVENT_BY_KEY[eventKey].variables.includes('rentalPurpose') ? {rentalPurpose: Array.from(trim(rental.purpose)).slice(0,2000).join('')||'미입력'} : {}),
  ...overrides,
});
export const memberMailValues = (eventKey, member, overrides={}) => ({
  ...emptyValuesFor(eventKey), _memberId:trim(member.firebase_uid||member.firebaseUid||member.uid), name:trim(member.name || member.memberName),
  teamName:trim(member.team || member.memberTeam), siteUrl:getMailPublicSiteUrl(), ...overrides,
});
export const inquiryMailValues = (eventKey, inquiry, overrides={}) => ({
  ...emptyValuesFor(eventKey), name:trim(inquiry.author_name),
  teamName:trim(inquiry.author_team), siteUrl:getMailPublicSiteUrl(),
  inquirySubmittedAt:asTimestamp(inquiry.created_at),
  inquiryTitle:trim(inquiry.title), inquiryNumber:trim(inquiry.public_id), ...overrides,
});

export async function enqueueUserMail({client,eventKey,eventId,recipientEmail,values}) {
  if (!client || typeof client.query !== 'function') throw new TypeError('mail_client_required');
  if (MAIL_EVENT_BY_KEY[eventKey]?.recipient !== 'user') throw new TypeError('user_mail_event_required');
  // A missing/invalid historical email must never corrupt an otherwise valid business mutation.
  if (!parseMailAddress(recipientEmail)) return Object.freeze({queued:false,reason:'recipient_unavailable'});
  if (typeof eventId !== 'string' || eventId.length < 8) throw new TypeError('mail_event_id_invalid');
  return outbox.enqueueInTransaction({ client,eventKey,recipientEmail,eventId,values });
}

// P1-04 time-based candidate query. Deliberately NOT called by web startup or API.
// P1-05/06 operational policy must approve scheduler, daily cadence and reminder offsets.
export async function listScheduledUserMailCandidates({client, eventKey, referenceDate, limit=50, afterId=0}) {
  if (!['rental_due_reminder','rental_overdue'].includes(eventKey)) throw new TypeError('scheduled_user_event_required');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(referenceDate)) throw new TypeError('reference_date_invalid');
  if (!Number.isInteger(limit) || limit<1 || limit>100 || !Number.isSafeInteger(afterId) || afterId<0) throw new TypeError('mail_batch_limit_invalid');
  const condition = eventKey==='rental_due_reminder'
    ? "r.due_date = ($1::date + INTERVAL '1 day')::date"
    : `r.due_date < $1::date AND NOT EXISTS (
         SELECT 1 FROM app_mail_outbox prior
         WHERE prior.event_key='rental_overdue'
           AND prior.source_request_id=r.request_id
           AND prior.source_due_date=r.due_date
       )`;
  // Overdue: one notice per rental+due-date, even across daily scans/restarts.
  // The legacy daily event IDs are also covered by the prior Outbox lookup.
  const rows=await client.query(`SELECT r.id AS rental_row_id,r.request_id,r.requester_email,r.requester_name,r.requester_team,
       r.requested_at_text,r.start_date::text,r.due_date::text,i.asset_category,i.asset_no
     FROM app_rental_requests r LEFT JOIN app_rental_request_items i ON i.rental_request_id=r.id
     WHERE r.status='대여중' AND ${condition} AND r.id > $3::bigint
     ORDER BY r.id LIMIT $2 FOR SHARE OF r`,[referenceDate,limit,afterId]);
  return rows.rows.map((r)=>Object.freeze({rentalRowId:Number(r.rental_row_id||0),eventKey,eventId:`${r.request_id}:${asDate(r.due_date)}:${eventKey==='rental_overdue'?'overdue':'pre'}`,
    recipientEmail:r.requester_email,sourceRequestId:r.request_id,sourceDueDate:asDate(r.due_date),values:rentalMailValues(eventKey,{
      id:r.request_id,requesterName:r.requester_name,requesterTeam:r.requester_team,
      requestedAt:r.requested_at_text,startDate:r.start_date,dueDate:r.due_date,
      assetCategory:r.asset_category,assetNo:r.asset_no,
    })}));
}
