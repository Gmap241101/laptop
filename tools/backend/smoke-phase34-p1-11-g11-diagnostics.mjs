import assert from 'node:assert/strict';
import { createP111Operations } from '../../server/src/mail/mail-p111-operations.mjs';
import { createMailOutboxRepository } from '../../server/src/mail/mail-outbox-repository.mjs';
import { startP109WebDyno } from '../../server/src/mail/mail-p109-dispatcher.mjs';
const env={APP_ENV:'production',P109_OPERATOR_CONTROL_ENABLED:'true',MAIL_ENABLED:'true',MAIL_PROVIDER:'brevo',MAIL_DOMAIN_VERIFIED:'true',MAIL_FROM_ADDRESS:'noreply@mail.notebook.recruit.kro.kr',BREVO_API_KEY:'synthetic-only'};
let writes=[],network=0;
const row={id:'1',state:'failed',event_key:'admin_rental_pending',recipient_email:'private@example.invalid',last_error_code:'provider_rejected',manual_cycles:0};
const client={async query(sql,args=[]){
 if(sql.startsWith('SELECT * FROM app_mail_outbox'))return {rows:[row]};
 if(sql.startsWith('SELECT * FROM app_mail_p111_policy'))return {rows:[{resend_limit:1,hold:false}]};
 if(sql.includes('AS pending'))return {rows:[{used:1,pending:0,uncertain:0}]};
 if(sql.startsWith('SELECT payload'))return {rows:[{payload:{delivery:{enabled:false}}}]};
 if(sql.includes('FROM app_mail_delivery_attempts'))return {rows:[]};
 if(sql.includes('FROM app_mail_p111_actions')){assert.match(sql,/evidence_recorded/);return {rows:[{action:'delivery_delivered',evidence_recorded:true,created_at:'2026-12-09T00:00:00Z'}]};}
 if(sql.includes('parent_outbox_id=$1'))return {rows:[{id:'2',state:'sent'}]};
 if(['BEGIN','COMMIT','ROLLBACK'].includes(sql))return {rows:[]};
 throw Error('unexpected SQL');
},release(){}};
const pool={connect:async()=>client,async query(sql,args=[]){
 if(sql.includes('SELECT resend_limit'))return {rows:[{resend_limit:1}]};
 if(sql.includes('AS day_count'))return {rows:[{day_count:0,month_count:0}]};
 if(sql.includes('app_mail_p111_enqueue_errors')){assert.doesNotMatch(sql,/business_ref/);return {rows:[{id:'3',event_key:'rental_submitted',safe_code:'mail_enqueue_failed'}]};}
 throw Error('unexpected SQL');
}};
const ops=createP111Operations(pool,{env});
const detail=await ops.detail({id:'1'});
assert.equal(detail.lastErrorCode,'provider_rejected');
assert.equal(detail.recipientMasked,'p***@example.invalid');
assert.deepEqual(detail.children,[{id:'2',state:'sent'}]);
assert.equal(detail.confirmations[0].evidence_recorded,true);
assert.equal(detail.code,'mail_gate_closed');
assert.equal(JSON.stringify(detail).includes('private@example.invalid'),false);
assert.equal((await ops.policy()).enqueueErrors[0].id,'3');
console.log('DETAIL_LINEAGE_CONFIRMATION_MASKING_AND_ENQUEUE_READ_PASS');
const repo=createMailOutboxRepository();
const trace={async query(sql,args=[]){writes.push([sql,args]);return {rows:[]};}};
const result=await repo.enqueueInTransaction({client:trace,eventKey:'rental_submitted',recipientEmail:'invalid',eventId:'test-valid-id',values:{}});
assert.equal(result.reason,'mail_recipient_invalid');
assert.match(writes[0][0],/^SAVEPOINT/);
assert.match(writes[1][0],/^ROLLBACK TO SAVEPOINT/);
assert.match(writes[3][0],/^INSERT INTO app_mail_p111_enqueue_errors/);
assert.equal(writes[3][1][2],'mail_recipient_invalid');
console.log('ENQUEUE_VALIDATION_FAILURE_SAFE_TRACE_PASS');
const tickWrites=[],logs=[];
const oldWarn=console.warn;console.warn=(...args)=>logs.push(args.join(' '));
try{
 const runtime=startP109WebDyno({env,pool:{connect:async()=>{throw new Error('sensitive synthetic DB failure');},query:async(sql,args)=>{if(sql.startsWith('UPDATE app_mail_p111_policy')){tickWrites.push(args);return {rows:[]};}throw new Error('sensitive synthetic query failure');}},fetchImpl:async()=>{network++;throw Error('network forbidden');}});
 assert.equal((await runtime.tick()).code,'mail_tick_failed');
 assert.deepEqual(tickWrites,[['mail_tick_failed']]);
 assert.match(logs[0],/"event":"tick_failed"/);
 assert.equal(logs.join('').includes('sensitive'),false);
 assert.equal(network,0);
}finally{console.warn=oldWarn;}
console.log('TICK_EXCEPTION_PERSISTED_SAFE_LOG_PASS');
console.log('P111_G11_DIAGNOSTICS_MOCK_PASS; EXTERNAL_PROVIDER_REQUESTS: '+network);
