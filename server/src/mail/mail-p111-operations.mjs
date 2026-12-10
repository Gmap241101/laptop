import { createHash } from 'node:crypto';
import { currentMailValidity } from './mail-p111-validity.mjs';
import { eligibleP109Environment } from './mail-p109-runtime-control.mjs';
import { loadP101MailConfig } from './mail-provider-config.mjs';
import { requireMailPreflightReverification } from './mail-p108-preflight-control.mjs';
const bad=(code,status=409)=>Object.assign(new Error(code),{code,status});
const validId=id=>/^[1-9]\d{0,18}$/.test(String(id||''));
export const validResendLimit=value=>Number.isSafeInteger(value)&&value>=0&&value<=2147483647;
const mask=email=>{const [local,domain]=String(email||'').split('@');return local&&domain?local[0]+'***@'+domain:'***';};
async function transaction(pool,fn) {
 const c=await pool.connect();
 try{await c.query('BEGIN');const out=await fn(c);await c.query('COMMIT');return out;}
 catch(e){await c.query('ROLLBACK').catch(()=>{});throw e;}finally{c.release();}
}
const lock=c=>c.query("SELECT pg_advisory_xact_lock(hashtext('phase34-mail-quota-global-v1'))");
const settings=async c=>(await c.query("SELECT payload FROM app_system_configuration WHERE config_key='mail-notification-settings' FOR SHARE")).rows[0]?.payload;
async function actorCheck(c,actor){
 if(!/^user_[a-zA-Z0-9]{8,}$/.test(actor||''))throw bad('mail_actor_invalid',403);
 const result=await c.query(`SELECT 1 FROM app_admin_identity_registry WHERE clerk_user_id=$1
 AND status='active' AND admin_role='owner' AND clerk_link_state='linked' AND (lock_until IS NULL OR lock_until<=NOW()) FOR SHARE`,[actor]);
 if(!result.rows.length)throw bad('admin_owner_required',403);
}
async function recipientOk(c,o){
 if(!['admin_rental_pending','admin_signup_pending'].includes(o.event_key))return true;
 return (await c.query(`SELECT 1 FROM app_admin_identity_registry WHERE lower(auth_email)=lower($1)
 AND status='active' AND admin_role IN ('owner','admin') AND mail_notifications_enabled=true
 AND clerk_link_state='linked' AND NULLIF(clerk_user_id,'') IS NOT NULL AND (lock_until IS NULL OR lock_until<=NOW()) FOR SHARE`,[o.recipient_email])).rows.length>0;
}
async function eligibility(c,o,policy,config){
 const root=o.root_outbox_id||o.id;
 const {rows:[count]}=await c.query(`SELECT count(*)::integer AS used,
 count(*) FILTER (WHERE state IN ('queued','retry','processing','uncertain'))::integer AS pending, count(*) FILTER (WHERE state='uncertain')::integer AS uncertain
 FROM app_mail_outbox WHERE root_outbox_id=$1`,[root]);
 const remaining=Math.max(0,policy.resend_limit-count.used);
 let code=null;
 if(!config?.delivery?.enabled||config?.events?.[o.event_key]?.enabled!==true||policy.hold)code='mail_gate_closed';
 else if(!['sent','failed'].includes(o.state))code='mail_state_ineligible';
 else if(!await currentMailValidity(c,o,{manual:true,resend:o.state==='sent'}))code='mail_business_unverified';
 else if(!await recipientOk(c,o))code='mail_recipient_ineligible';
 else if(o.state==='sent'&&(!o.provider_message_id||remaining===0||count.pending>0))code='mail_resend_limit_or_pending';
 else if(o.state==='failed'){
   if(count.uncertain>0)return {eligible:false,code:'mail_lineage_uncertain',remaining,used:count.used};
   const {rows:[a]}=await c.query(`SELECT count(*)::integer AS total,count(*) FILTER (WHERE outcome NOT IN ('retry','rejected') OR outcome='rejected' AND (http_status IS NULL OR http_status NOT IN (400,401,403,404,422)) OR outcome='retry' AND safe_error_code IS DISTINCT FROM 'provider_rate_limited')::integer AS unsafe FROM app_mail_delivery_attempts WHERE mail_outbox_id=$1`,[o.id]);
   if(o.provider_message_id||o.manual_cycles>=2||!a.total||a.unsafe)code='mail_retry_not_proven';
 }
 return {eligible:!code,code,remaining,used:count.used};
}
export function createP111Operations(pool,{env=process.env}={}){
 return Object.freeze({
 async policy(){const {rows:[p]}=await pool.query('SELECT resend_limit,hold,hold_code,last_tick_at,last_tick_code FROM app_mail_p111_policy WHERE singleton');
 const {rows:[q]}=await pool.query(`SELECT count(*) FILTER(WHERE reserved_at>NOW()-INTERVAL '24 hours')::integer AS day_count,count(*) FILTER(WHERE reserved_at>NOW()-INTERVAL '30 days')::integer AS month_count FROM app_mail_delivery_attempts`);
 let cfg=null;try{cfg=loadP101MailConfig(env);}catch{}
 const {rows:enqueueErrors}=await pool.query("SELECT id::text,event_key,safe_code,created_at FROM app_mail_p111_enqueue_errors ORDER BY id DESC LIMIT 20");
 return {...p,...q,enqueueErrors,dailyLimit:cfg?.dailyLimit??null,monthlyLimit:cfg?.monthlyLimit??null,dailyRemaining:cfg?Math.max(0,cfg.dailyLimit-Number(q.day_count)):null,monthlyRemaining:cfg?Math.max(0,cfg.monthlyLimit-Number(q.month_count)):null};},
 async setPolicy({actor,limit}){if(!validResendLimit(limit))throw bad('mail_resend_limit_invalid',400);
 return transaction(pool,async c=>{await lock(c);await actorCheck(c,actor);const {rows:[p]}=await c.query('SELECT resend_limit FROM app_mail_p111_policy WHERE singleton FOR UPDATE');
 await c.query('UPDATE app_mail_p111_policy SET resend_limit=$1 WHERE singleton',[limit]);
 await c.query("INSERT INTO app_mail_p111_actions(operator_id,action,before_value,after_value) VALUES($1,'limit',$2,$3)",[actor,p.resend_limit,limit]);return {resend_limit:limit};});},
 async release({actor}){return transaction(pool,async c=>{await lock(c);await actorCheck(c,actor);await c.query('UPDATE app_mail_p111_policy SET hold=false,hold_code=NULL WHERE singleton');
 await c.query("INSERT INTO app_mail_p111_actions(operator_id,action) VALUES($1,'release_hold')",[actor]);return {released:true};});},
 async detail({id}){if(!validId(id))throw bad('mail_id_invalid',400);
 return transaction(pool,async c=>{const {rows:[o]}=await c.query('SELECT * FROM app_mail_outbox WHERE id=$1',[id]);if(!o)throw bad('mail_not_found',404);
 const {rows:[p]}=await c.query('SELECT * FROM app_mail_p111_policy WHERE singleton');
 const e=await eligibility(c,o,p,await settings(c));
 const {rows:attempts}=await c.query('SELECT reserved_at,completed_at,outcome,safe_error_code,http_status,diagnostic_stage,provider_code,retry_after_seconds FROM app_mail_delivery_attempts WHERE mail_outbox_id=$1 ORDER BY id',[id]);
 const {rows:confirmations}=await c.query("SELECT action,created_at,(NULLIF(reason,'') IS NOT NULL) AS evidence_recorded FROM app_mail_p111_actions WHERE original_id=$1 AND action LIKE 'delivery_%' ORDER BY id DESC LIMIT 20",[id]);
 const {rows:children}=await c.query('SELECT id::text,state FROM app_mail_outbox WHERE parent_outbox_id=$1 ORDER BY id DESC',[id]);
 return {id:String(o.id),lastErrorCode:o.last_error_code,children,state:o.state,eventKey:o.event_key,recipientMasked:mask(o.recipient_email),attemptCount:o.attempt_count,manualCycles:o.manual_cycles,createdAt:o.created_at,updatedAt:o.updated_at,sentAt:o.sent_at,availableAt:o.available_at,deliveryConfirmation:o.delivery_confirmation,parentId:o.parent_outbox_id,rootId:o.root_outbox_id,attempts,confirmations,...e,code:!eligibleP109Environment(env)?'mail_environment_disabled':e.code,eligible:e.eligible&&eligibleP109Environment(env)};});},
 async confirmDelivery({id,actor,status,reason}){
 if(!validId(id)||!['delivered','bounced','blocked','unconfirmed'].includes(status)||typeof reason!=='string'||!reason.trim()||reason.length>500||/[\u0000-\u001f]/.test(reason)||/api[-_ ]?key|password|bearer|https?:\/\//i.test(reason))throw bad('mail_confirmation_invalid',400);
 return transaction(pool,async c=>{await actorCheck(c,actor);
 const {rows:[o]}=await c.query("SELECT id,state FROM app_mail_outbox WHERE id=$1 FOR UPDATE",[id]);
 if(!o||!['sent','uncertain'].includes(o.state))throw bad('mail_confirmation_state_invalid');
 // A confirmation never promotes uncertain to sent or makes it retryable.
 await c.query('UPDATE app_mail_outbox SET delivery_confirmation=$2 WHERE id=$1',[id,status]);
 await c.query("INSERT INTO app_mail_p111_actions(operator_id,action,original_id,reason) VALUES($1,$2,$3,$4)",[actor,'delivery_'+status,id,reason.trim()]);return {confirmed:true,status};});
 },
 async body({id,authority}){const proof=requireMailPreflightReverification(authority);if(!validId(id))throw bad('mail_id_invalid',400);
 try{return await transaction(pool,async c=>{await actorCheck(c,proof.actorId);const {rows:[o]}=await c.query('SELECT subject,body_text,body_html FROM app_mail_outbox WHERE id=$1',[id]);if(!o)throw bad('mail_not_found',404);
 await c.query("INSERT INTO app_mail_p111_actions(operator_id,action,original_id,verification_digest) VALUES($1,'body_view',$2,$3)",[proof.actorId,id,proof.verificationDigest]);return o;});}
 catch(e){if(e.code==='23505')throw bad('mail_body_reverification_already_used');throw e;} },
 async act({id,actor,requestKey,reason=null,expectedState}) {
 if(!validId(id)||!/^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.test(requestKey||'')||!['sent','failed'].includes(expectedState))throw bad('mail_action_invalid',400);
 if(reason!==null&&(typeof reason!=='string'||reason.length>500||/[\u0000-\u001f]/.test(reason)||/api[-_ ]?key|password|bearer|https?:\/\//i.test(reason)))throw bad('mail_reason_invalid',400);
 return transaction(pool,async c=>{await lock(c);await actorCheck(c,actor);
 const {rows:[prior]}=await c.query('SELECT * FROM app_mail_p111_actions WHERE request_key=$1',[requestKey]);if(prior){if(String(prior.original_id)!==String(id)||prior.operator_id!==actor)throw bad('mail_request_conflict');return {id:String(prior.result_id),action:prior.action};}
 if(!eligibleP109Environment(env))throw bad('mail_environment_disabled');
 const {rows:[o]}=await c.query('SELECT * FROM app_mail_outbox WHERE id=$1 FOR UPDATE',[id]);if(!o||o.state!==expectedState)throw bad('mail_state_changed');
 const {rows:[p]}=await c.query('SELECT * FROM app_mail_p111_policy WHERE singleton FOR UPDATE');const e=await eligibility(c,o,p,await settings(c));if(!e.eligible)throw bad(e.code);
 let result=id,action=o.state==='sent'?'resend':'retry';
 if(action==='retry')await c.query(`UPDATE app_mail_outbox SET state='queued',cycle_attempt_count=0,manual_cycles=manual_cycles+1,available_at=NOW(),last_error_code='mail_owner_requeued',claim_token=NULL,lease_owner=NULL,lease_expires_at=NULL,updated_at=NOW() WHERE id=$1`,[id]);
 else {
 const key=createHash('sha256').update('p111-resend:'+requestKey).digest('hex');
 const {rows:[r]}=await c.query(`INSERT INTO app_mail_outbox(dedupe_key,event_key,recipient_email,subject,body_text,body_html,sender_name,parent_outbox_id,root_outbox_id,business_ref,business_snapshot,template_revision,design_revision,max_attempts)
 SELECT $2,event_key,recipient_email,subject,body_text,body_html,sender_name,id,COALESCE(root_outbox_id,id),business_ref,business_snapshot,template_revision,design_revision,max_attempts FROM app_mail_outbox WHERE id=$1 RETURNING id`,[id,key]);result=r.id;
 }
 await c.query('INSERT INTO app_mail_p111_actions(operator_id,action,original_id,result_id,request_key,reason) VALUES($1,$2,$3,$4,$5,$6)',[actor,action,id,result,requestKey,reason?.trim()||null]);return {id:String(result),action};
 });}
 });
}
