import { createMailDeliveryRepository } from './mail-delivery-repository.mjs';
import { createP109BrevoSender } from './mail-p109-brevo-sender.mjs';
import { loadP101MailConfig } from './mail-provider-config.mjs';
import { eligibleP109Environment } from './mail-p109-runtime-control.mjs';

const preflightCodes=new Set(['mail_not_configured','sender_invalid','recipient_invalid','recipient_not_allowlisted','mail_claim_invalid','message_subject_invalid','sender_name_invalid','message_body_invalid']);
export const classifyP109Failure=(error)=>{
  if(error?.stage==='preflight'&&preflightCodes.has(error.code))return {outcome:'rejected',errorCode:'mail_preflight_'+error.code,stage:'preflight'};
  if(error?.status===429)return {outcome:'retry',errorCode:'provider_rate_limited',httpStatus:429,stage:'response',providerCode:error.providerCode??null,retryAfterSeconds:error.retryAfterSeconds??null};
  if([400,401,403,404,422].includes(error?.status))return {outcome:'rejected',errorCode:({400:'provider_invalid_request',401:'provider_authentication',403:'provider_permission',404:'provider_resource_missing',422:'provider_invalid_content'})[error.status],httpStatus:error.status,stage:'response',providerCode:error.providerCode??null};
  return {outcome:'uncertain',errorCode:'provider_outcome_uncertain',httpStatus:Number.isInteger(error?.status)&&error.status>=100&&error.status<=599?error.status:null,stage:error?.status?'response':'request'};
};
export function createP109Dispatcher({repository,sender,gateRead,provider='brevo',dailyLimit=300,monthlyLimit=9300}={}){
  if(!repository?.claim||!repository?.conclude||!repository?.quarantineExpired||!sender?.send||typeof gateRead!=='function')
    throw new TypeError('p109_dispatcher_incomplete');
  let busy=false;
  return Object.freeze({async tick(){
    if(busy)return {state:'busy'};busy=true;
    try{
      // Never enter claim if the control plane cannot be read.
      await repository.quarantineExpired({limit:100});
      if(await gateRead()!==true)return {state:'master_disabled'};
      const claim=await repository.claim({provider,dailyLimit,monthlyLimit,owner:'web-dyno',leaseSeconds:120});
      if(claim.state!=='claimed')return claim;
      // A second check immediately before network send narrows the OFF race.
      // Once a request has started, emergency OFF cannot retract it.
      let accepted=false;
      try{
        if(await gateRead()!==true){
          await repository.conclude({claim,outcome:'uncertain',errorCode:'mail_disabled_after_claim'});
          return {state:'uncertain',code:'mail_disabled_after_claim'};
        }
        const receipt=await sender.send(claim.mail);accepted=true;
        await repository.conclude({claim,outcome:'accepted',providerMessageId:receipt.messageId});
        return {state:'sent'};
      }catch(e){
        const classified=accepted?{outcome:'uncertain',errorCode:'mail_acceptance_persist_failed',stage:'persist'}:classifyP109Failure(e);
        await repository.conclude({claim,...classified,backoffSeconds:Math.max(classified.retryAfterSeconds||0,Math.min(3600,60*2**Math.min(6,claim.mail.attempt-1)))});
        return {state:classified.outcome,code:classified.errorCode};
      }
    }finally{busy=false;}
  }});
}
export function startP109WebDyno({pool,env=process.env,schedule=setInterval,cancel=clearInterval,fetchImpl=fetch}={}){
  if(!eligibleP109Environment(env))return Object.freeze({enabled:false,start:()=>false,stop:()=>false});
  const cfg=loadP101MailConfig(env);
  if(!cfg.configured||cfg.provider!=='brevo'||cfg.environment!=='production'||!cfg.sender.endsWith('@mail.notebook.recruit.kro.kr'))
    throw new Error('p109_runtime_provider_not_ready');
  const repo=createMailDeliveryRepository(pool,{requireRuntimeGate:true});
  const sender=createP109BrevoSender({config:cfg,fetchImpl});
  const gateRead=async()=>{
    const result=await pool.query("SELECT payload FROM app_system_configuration WHERE config_key='mail-notification-settings'");
    const hold=await pool.query("SELECT hold FROM app_mail_p111_policy WHERE singleton");
    return result.rows[0]?.payload?.delivery?.enabled===true&&hold.rows[0]?.hold===false;
  };
  const dispatcher=createP109Dispatcher({repository:repo,sender,gateRead,dailyLimit:cfg.dailyLimit,monthlyLimit:cfg.monthlyLimit});
  const recordTick=async()=>{
    let result;
    try{result=await dispatcher.tick();}
    catch{
      result={state:'tick_failed',code:'mail_tick_failed'};
      console.warn('[mail-dispatcher]',JSON.stringify({event:'tick_failed',code:'mail_tick_failed'}));
    }
    if(result.state==='busy')return result;
    try{await pool.query('UPDATE app_mail_p111_policy SET last_tick_at=NOW(),last_tick_code=$1 WHERE singleton',[result.code||result.state]);}
    catch{console.warn('[mail-dispatcher]',JSON.stringify({event:'tick_record_failed',code:'mail_tick_record_failed'}));}
    return result;
  };
  let handle=null;
  return Object.freeze({enabled:true,start(){if(handle!==null)return false;
    handle=schedule(()=>{void recordTick();},60000);return true;},
    stop(){if(handle===null)return false;cancel(handle);handle=null;return true;},tick:recordTick});
}
