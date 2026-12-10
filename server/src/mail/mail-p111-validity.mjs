import { createHash } from 'node:crypto';
export const rentalSnapshot = row => createHash('sha256').update(JSON.stringify([
  String(row.request_id),String(row.requester_email).toLowerCase(),String(row.requester_name),
  String(row.requester_team),String(row.firebase_uid),String(row.laptop_id),String(row.asset_category),String(row.asset_no),String(row.start_date),String(row.due_date),String(row.purpose),String(row.status)
])).digest('hex');
export async function getRentalSnapshot(client, requestId) {
  const {rows}=await client.query(`SELECT r.request_id,r.requester_email,r.requester_name,r.requester_team,r.firebase_uid,r.start_date::text,r.due_date::text,r.purpose,r.status,i.laptop_id,i.asset_category,i.asset_no
    FROM app_rental_requests r JOIN app_rental_request_items i ON i.rental_request_id=r.id WHERE r.request_id=$1 FOR SHARE OF r,i`,[requestId]);
  return rows[0]||null;
}
const hash=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
export async function findBusinessSnapshot(client,eventKey,eventId,values){
 if(values?.requestNumber && /^(rental_|admin_rental_|extension_)/.test(eventKey)){
   const row=await getRentalSnapshot(client,String(values.requestNumber));
   return row?{ref:row.request_id,snapshot:rentalSnapshot(row)}:null;
 }
 const memberId=values?._memberId||((/^(signup:|signup-auto-approved:|withdrawal:)/.test(eventId))?eventId.slice(eventId.indexOf(':')+1):null);
 if(memberId&&/^(signup_|admin_signup_|account_|membership_)/.test(eventKey)){
   const row=(await client.query('SELECT firebase_uid,email,name,team,status FROM app_member_accounts WHERE firebase_uid=$1 FOR SHARE',[memberId])).rows[0];
   if(row)return {ref:'member:'+row.firebase_uid,snapshot:hash(row)};
 }
 if(eventKey.startsWith('inquiry_')&&eventId.startsWith('answer:')){
   const row=(await client.query(`SELECT i.inquiry_id,i.author_email,i.title,i.member_uid,a.answer_id,a.updated_at::text AS answer_changed
      FROM app_inquiries i JOIN app_inquiry_answers a ON a.inquiry_id=i.inquiry_id
      WHERE a.answer_id=$1 AND i.deleted_at IS NULL AND a.deleted_at IS NULL FOR SHARE OF i,a`,[eventId.slice(7)])).rows[0];
   if(row)return {ref:'answer:'+row.answer_id,snapshot:hash(row)};
 }
 return null;
}
export async function currentMailValidity(client,mail,{manual=false,resend=false}={}) {
  if (mail.event_key==='rental_due_reminder'||mail.event_key==='rental_overdue') {
    if(resend||mail.event_key==='rental_due_reminder'&&manual)return false;
    const result=await client.query(`SELECT 1 FROM app_rental_requests r
      WHERE r.request_id=$1 AND r.due_date=$2::date AND r.status='대여중'
        AND lower(r.requester_email)=lower($3)
        AND ($4='rental_overdue' AND r.due_date<(NOW() AT TIME ZONE 'Asia/Seoul')::date
          OR $4='rental_due_reminder' AND r.due_date=(NOW() AT TIME ZONE 'Asia/Seoul')::date+1)
      FOR SHARE`,[mail.source_request_id,mail.source_due_date,mail.recipient_email,mail.event_key]);
    return result.rows.length===1;
  }
  if(mail.business_ref&&mail.business_snapshot) {
    if(mail.business_ref.startsWith('member:')){
      const row=(await client.query('SELECT firebase_uid,email,name,team,status FROM app_member_accounts WHERE firebase_uid=$1 FOR SHARE',[mail.business_ref.slice(7)])).rows[0];
      return Boolean(row&&hash(row)===mail.business_snapshot&&(mail.event_key==='admin_signup_pending'?row.status==='pending':row.email.toLowerCase()===mail.recipient_email.toLowerCase()));
    }
    if(mail.business_ref.startsWith('answer:')){
      const row=(await client.query(`SELECT i.inquiry_id,i.author_email,i.title,i.member_uid,a.answer_id,a.updated_at::text AS answer_changed
      FROM app_inquiries i JOIN app_inquiry_answers a ON a.inquiry_id=i.inquiry_id
      WHERE a.answer_id=$1 AND i.deleted_at IS NULL AND a.deleted_at IS NULL FOR SHARE OF i,a`,[mail.business_ref.slice(7)])).rows[0];
      return Boolean(row&&hash(row)===mail.business_snapshot&&row.author_email.toLowerCase()===mail.recipient_email.toLowerCase());
    }
    const row=await getRentalSnapshot(client,mail.business_ref);
    if(!row||rentalSnapshot(row)!==mail.business_snapshot)return false;
    if(['admin_rental_pending','rental_submitted'].includes(mail.event_key)&&row.status!=='신청중')return false;
    if(mail.event_key!=='admin_rental_pending'&&row.requester_email.toLowerCase()!==mail.recipient_email.toLowerCase())return false;
    if(manual){const member=(await client.query('SELECT email,status FROM app_member_accounts WHERE firebase_uid=$1 FOR SHARE',[row.firebase_uid])).rows[0];
      if(!member||member.status!=='active'||String(member.email).toLowerCase()!==String(row.requester_email).toLowerCase())return false;}
    return true;
  }
  // A legacy row without verifiable linkage cannot be manually retried or resent.
  return !manual;
}
