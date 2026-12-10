import assert from 'node:assert/strict';
import {createP109Dispatcher} from '../../server/src/mail/mail-p109-dispatcher.mjs';
import {createP109BrevoSender} from '../../server/src/mail/mail-p109-brevo-sender.mjs';
const config={environment:'production',provider:'brevo',enabled:true,configured:true,domainVerified:true,sender:'noreply@mail.notebook.recruit.kro.kr',apiKey:'synthetic-not-a-real-key'};
const mail={id:'1',token:'12345678-1234-1234-1234-123456789012',attempt:1,maxAttempts:5,to:'test@example.invalid',subject:'Subject',text:'Test',senderName:'Test'};
async function tick({patch={},response,throwNetwork=false,persist=false}={}){
 let requests=0;const writes=[];
 const sender=createP109BrevoSender({config,fetchImpl:async()=>{requests++;if(throwNetwork)throw Error('synthetic network loss');return response;}});
 const worker=createP109Dispatcher({repository:{claim:async()=>({state:'claimed',token:mail.token,mail:{...mail,...patch}}),quarantineExpired:async()=>{},conclude:async x=>{writes.push(x);if(persist&&x.outcome==='accepted')throw Error('synthetic persistence failure');}},sender,gateRead:async()=>true});
 const result=await worker.tick();return {result,requests,writes};
}
for(const [patch,code] of [[{subject:'Bad\r\nSubject'},'message_subject_invalid'],[{to:'invalid'},'recipient_invalid'],[{text:''},'message_body_invalid'],[{senderName:'<bad>'},'sender_name_invalid']]){
 const t=await tick({patch});assert.equal(t.requests,0);assert.equal(t.result.state,'rejected');assert.equal(t.writes[0].stage,'preflight');assert.equal(t.writes[0].errorCode,'mail_preflight_'+code);
}
console.log('PREFLIGHT_REJECTION_ZERO_TRANSPORT_PASS');
for(const status of [400,401,403,404,422,429,408,409,500,201]){
 const t=await tick({response:{status,json:async()=>({code:'unknown-sensitive-value',message:'synthetic-private-response'}),headers:{get:()=>status===429?'23':null}}});
 assert.equal(t.requests,1);
 assert.equal(t.writes[0].httpStatus,status);
 assert.equal(t.result.state,[400,401,403,404,422].includes(status)?'rejected':status===429?'retry':'uncertain');
 assert.ok(!JSON.stringify(t.writes).includes('synthetic-private-response'));
 assert.ok(!JSON.stringify(t.writes).includes('unknown-sensitive-value'));
 if(status===429)assert.equal(t.writes[0].retryAfterSeconds,23);
}
console.log('HTTP_STATUS_ALLOWLIST_AND_UNCERTAINTY_PASS');
const network=await tick({throwNetwork:true});assert.equal(network.result.state,'uncertain');assert.equal(network.requests,1);
const accepted=await tick({response:{status:201,json:async()=>({messageId:'synthetic-id'})}});assert.equal(accepted.result.state,'sent');assert.equal(accepted.writes[0].providerMessageId,'synthetic-id');
const persisted=await tick({response:{status:201,json:async()=>({messageId:'synthetic-id'})},persist:true});assert.equal(persisted.requests,1);assert.equal(persisted.result.state,'uncertain');assert.equal(persisted.writes[1].stage,'persist');assert.equal(persisted.writes[1].errorCode,'mail_acceptance_persist_failed');
console.log('NETWORK_AND_ACCEPTANCE_PERSIST_FAILURE_PASS');
console.log('P111_G14_PREFLIGHT_MOCK_PASS; EXTERNAL_PROVIDER_REQUESTS: 0');
