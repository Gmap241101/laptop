import assert from 'node:assert/strict';
import { MAIL_EVENTS, MAIL_EVENT_BY_KEY, renderMailTemplate, validateMailEventUpdate } from '../../server/src/mail/mail-event-catalog.mjs';
import { rentalMailValues } from '../../server/src/mail/mail-user-event-bridge.mjs';
import { createP111Operations,validResendLimit } from '../../server/src/mail/mail-p111-operations.mjs';
import { rentalSnapshot } from '../../server/src/mail/mail-p111-validity.mjs';
import { createMailQueueOperations } from '../../server/src/mail/mail-queue-operations.mjs';
import { classifyP109Failure } from '../../server/src/mail/mail-p109-dispatcher.mjs';
let n=0;const eq=(a,b)=>{assert.deepEqual(a,b);n++};
eq(MAIL_EVENTS.length,19);
eq(MAIL_EVENTS.filter(x=>x.variables.includes('rentalPurpose')).map(x=>x.key),['rental_submitted','admin_rental_pending']);
for(const key of ['rental_submitted','admin_rental_pending']){
 const vars=MAIL_EVENT_BY_KEY[key].variables;
 eq(vars.length,10);
 const values=rentalMailValues(key,{purpose:'<script>\n목적 {{name}}'});
 eq(values.rentalPurpose,'<script>\n목적 {{name}}');
 const result=renderMailTemplate({subject:'신청',body:'{{rentalPurpose}}'},values,vars);
 eq(result.text,values.rentalPurpose);eq(result.html.includes('<script>'),false);
 eq(rentalMailValues(key,{purpose:''}).rentalPurpose,'미입력');
 eq(rentalMailValues(key,{purpose:'가'.repeat(2001)}).rentalPurpose.length,2000);
 assert.throws(()=>validateMailEventUpdate(key,{enabled:true,subject:'{{rentalPurpose}}',body:'본문',expectedRevision:0}));n++;
}
for(const x of [0,1,2,2147483647])eq(validResendLimit(x),true);
for(const x of [-1,1.1,NaN,Infinity,'1',2147483648])eq(validResendLimit(x),false);
for(const x of [400,401,403,404,422]){eq(classifyP109Failure({status:x}).httpStatus,x);eq(classifyP109Failure({status:x}).outcome,'rejected');}
for(const x of [408,409,500,undefined])eq(classifyP109Failure({status:x}).outcome,'uncertain');
eq(classifyP109Failure({status:429,retryAfterSeconds:23}).retryAfterSeconds,23);
const rental={request_id:'rental-1',firebase_uid:'member-1',requester_email:'a@example.com',requester_name:'A',requester_team:'team',start_date:'2026-12-09',due_date:'2026-12-10',purpose:'work',status:'신청중'};
let mail={id:'1',state:'sent',event_key:'rental_submitted',recipient_email:'a@example.com',provider_message_id:'id-1',business_ref:rental.request_id,business_snapshot:rentalSnapshot(rental),manual_cycles:0};
let limit=1,used=0,pending=0,owner=true,hold=false,settings=true,attempts={total:1,unsafe:0},writes=[],prior=null;
const client={async query(sql,args=[]){
 if(sql.includes('FROM app_admin_identity_registry'))return {rows:owner?[{}]:[]};
 if(sql.includes('FROM app_mail_p111_actions WHERE request_key'))return {rows:prior?[prior]:[]};
 if(sql.includes('FROM app_mail_p111_policy'))return {rows:[{resend_limit:limit,hold}]};
 if(sql.startsWith('SELECT * FROM app_mail_outbox WHERE id='))return {rows:[mail]};
 if(sql.includes('FROM app_system_configuration'))return {rows:[{payload:{delivery:{enabled:settings},events:{rental_submitted:{enabled:true}}}}]};
 if(sql.includes('AS pending'))return {rows:[{used,pending}]};
 if(sql.includes('FROM app_rental_requests'))return {rows:[rental]};
 if(sql.includes('FROM app_member_accounts'))return {rows:[{email:'a@example.com',status:'active'}]};
 if(sql.includes('AS unsafe'))return {rows:[attempts]};
 if(sql.startsWith('INSERT INTO app_mail_outbox')){writes.push(sql);return {rows:[{id:'2'}]};}
 if(sql.startsWith('UPDATE app_mail_outbox'))writes.push(sql);
 if(sql.startsWith('UPDATE app_mail_p111_policy SET resend_limit'))limit=args[0];
 if(sql.startsWith('INSERT INTO app_mail_p111_actions'))writes.push(sql);
 return {rows:[]};
},release(){}};
const env={APP_ENV:'production',MAIL_ENABLED:'true',P109_OPERATOR_CONTROL_ENABLED:'true'};
const ops=createP111Operations({connect:async()=>client},{env});
const req={id:'1',actor:'user_abcdefgh',requestKey:'00000000-0000-4000-8000-000000000001',expectedState:'sent'};
eq(await ops.act(req),{id:'2',action:'resend'});eq(writes.filter(s=>s.startsWith('INSERT INTO app_mail_outbox')).length,1);
eq(mail.state,'sent');
for(const block of ['limit','pending','owner','hold','settings','uncertain','stale']){
 limit=block==='limit'?0:1;pending=block==='pending'?1:0;owner=block!=='owner';hold=block==='hold';settings=block!=='settings';
 mail.state=block==='uncertain'?'uncertain':'sent';rental.status=block==='stale'?'대여중':'신청중';
 const before=writes.length;await assert.rejects(()=>ops.act(req));n++;eq(writes.length,before);
}
rental.status='신청중';mail.state='failed';mail.provider_message_id=null;limit=0;pending=0;owner=true;hold=false;settings=true;
eq(await ops.act({...req,expectedState:'failed'}),{id:'1',action:'retry'});
eq(writes.some(s=>s.includes('manual_cycles=manual_cycles+1')),true);
mail.manual_cycles=2;await assert.rejects(()=>ops.act({...req,expectedState:'failed'}));n++;
eq(await ops.setPolicy({actor:req.actor,limit:4}),{resend_limit:4});
eq(limit,4);
await assert.rejects(()=>ops.setPolicy({actor:req.actor,limit:-1}));n++;
let calls=0;
const history=createMailQueueOperations({connect:async()=>client,query:async(sql,params)=>{calls++;assert.match(sql,/WITH filtered AS/);assert.match(sql,/Asia\/Seoul/);eq(params,['신청',MAIL_EVENTS.filter(e=>e.title.includes('신청')).map(e=>e.key),'rental_submitted','provider_rejected','2026-12-01','2026-12-09','failed',10,9]);return {rows:[{page:1,total:1,pages:1,observed_at:'2026-12-09T00:00:00Z',counts:{failed:1},records:[{id:'1',event_key:'rental_submitted',recipient_email:'a@example.com',state:'failed'}]}]};}});
await assert.rejects(()=>history.listPagedV2({from:'2026-02-30'}));n++;eq(calls,0);
await assert.rejects(()=>history.listPagedV2({event:'bogus'}));n++;eq(calls,0);
const h=await history.listPagedV2({page:9,status:'failed',search:'신청',event:'rental_submitted',error:'provider_rejected',from:'2026-12-01',to:'2026-12-09'});
eq(h.page,1);eq(h.rows[0].recipientMasked,'a***@example.com');eq(calls,1);
let proofUsed=false;
const protectedBody={subject:'제목',body_text:'본문',body_html:'<p>본문</p>'};
const bodyOps=createP111Operations({connect:async()=>({
 async query(sql,args=[]){if(sql.includes('FROM app_admin_identity_registry'))return {rows:[{}]};
 if(sql.startsWith('SELECT subject,body_text,body_html'))return {rows:[protectedBody]};
 if(sql.includes("'body_view'")){if(proofUsed)throw Object.assign(new Error('duplicate'),{code:'23505'});proofUsed=true;eq(args[0],req.actor);eq(args[2].length,64);}
 return {rows:[]};},release(){}})},{env});
const authority={adminAuth:{admin:{adminRole:'owner'}},auth:{userId:req.actor,sessionId:'session_123',reverificationId:'reverify_12345',factorVerificationAge:[0],issuedAt:1,expiresAt:2}};
await assert.rejects(()=>bodyOps.body({id:'1',authority:{...authority,auth:{...authority.auth,factorVerificationAge:[6]}}}));n++;
eq(proofUsed,false);eq(await bodyOps.body({id:'1',authority}),protectedBody);
await assert.rejects(()=>bodyOps.body({id:'1',authority}),e=>e.code==='mail_body_reverification_already_used');n++;
console.log('[P1-11] PASS '+n+' assertions; pure functions and SQL mocks only; 0 provider requests');
