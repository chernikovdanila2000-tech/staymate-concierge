const test = require('node:test');
const assert = require('node:assert/strict');
const {encryptCredentialsPartial, decryptCredentialsPartial} = require('../channel-crypto');
const {maintainTenantToken,diagnoseWhatsAppCredentials,createChannelTokenStore,createTokenMaintenanceCycle}=require('../whatsapp-token-maintenance');
process.env.CHANNEL_CREDENTIALS_ENCRYPTION_KEY='a'.repeat(64);
const NOW=Date.parse('2026-12-28T12:00:00Z'), SEC=Math.floor(NOW/1000), DAY=86400;
const APP='1482593830361119', WABA='1234567890', PHONE='2345678901', USER='3456789012';
const old='fake-tenant-A-token', next='fake-rotated-A-token', secret='fake-app-secret';
const DEFAULT_SCOPES=['whatsapp_business_management','whatsapp_business_messaging','business_management'];
function debug({expires=SEC+10*DAY,valid=true,app=APP,user=USER,type='SYSTEM_USER',scopes=DEFAULT_SCOPES,granularScopes}={}){
  return {data:{is_valid:valid,app_id:app,user_id:user,type,expires_at:expires,data_access_expires_at:0,scopes,
    granular_scopes:granularScopes||[{scope:'whatsapp_business_management',target_ids:[WABA]},{scope:'whatsapp_business_messaging',target_ids:[WABA]}]}};
}
function row(extra={},token=old,property='tenant-A') {
  return {property_id:property,connected:true,credentials:encryptCredentialsPartial({
    phone_number_id:PHONE,waba_id:WABA,onboarding_mode:'coexistence',other:'preserved',access_token:token,...extra
  })};
}
function harness(responses, persist=true) {
  const calls=[],writes=[];
  const cfg={appId:APP,appSecret:secret,graphVersion:'v24.0',async fetchImpl(url,options){
    calls.push({url:new URL(url),options});
    const r=responses.shift();
    if(r instanceof Error) throw r;
    assert.ok(r,'unexpected request '+calls.length);
    return {ok:r.ok!==false,json:async()=>r.body||r};
  }};
  const cas=async(property,expected,updated)=>{writes.push({property,expected,updated});return persist};
  return {calls,writes,cfg,cas};
}
const hasPhone={data:[{id:PHONE}]};
const rotated={access_token:next,token_type:'bearer',expires_in:60*DAY};
function successResponses(){return [debug(),hasPhone,rotated,debug({expires:SEC+60*DAY}),hasPhone]}

test('refreshes exactly one tenant and stores encrypted candidate only after same app, identity, scope, asset and expiry verification',async()=>{
  const r=row(),h=harness(successResponses());
  assert.deepEqual(await maintainTenantToken(r,h.cfg,h.cas,NOW),{status:'refreshed'});
  assert.equal(h.calls.length,5);assert.equal(h.writes.length,1);
  const [oldDebug,oldPhone,refresh,newDebug,newPhone]=h.calls;
  assert.equal(oldDebug.url.pathname,'/v24.0/debug_token');
  assert.equal(oldDebug.url.searchParams.get('input_token'),old);
  assert.equal(oldDebug.options.headers.Authorization,'Bearer '+APP+'|'+secret);
  assert.equal(oldPhone.options.headers.Authorization,'Bearer '+old);
  assert.equal(refresh.url.pathname,'/v24.0/oauth/access_token');
  assert.deepEqual(Object.fromEntries(refresh.url.searchParams),{
    grant_type:'fb_exchange_token',client_id:APP,client_secret:secret,
    set_token_expires_in_60_days:'true',fb_exchange_token:old
  });
  assert.equal(newDebug.url.searchParams.get('input_token'),next);
  assert.equal(newPhone.options.headers.Authorization,'Bearer '+next);
  const w=h.writes[0];assert.equal(w.property,'tenant-A');assert.equal(w.expected,r.credentials);
  assert.equal(w.updated.access_token,undefined);
  assert.notEqual(w.updated.access_token_enc,r.credentials.access_token_enc);
  assert.equal(decryptCredentialsPartial(w.updated).access_token,next);
  assert.equal(w.updated.other,'preserved');
  assert.equal(w.updated.onboarding_mode,'coexistence');
  assert.equal(w.updated.token_maintenance.inspection.expiresAt,SEC+60*DAY);
  assert.ok(!JSON.stringify(w.updated).includes(next));
});

test('failed refresh retains exact encrypted old token and stores only safe status codes',async()=>{
  const r=row();const h=harness([debug(),hasPhone,{ok:false,body:{error:{code:190,error_subcode:463,message:'secret collision '+secret+' '+old}}}]);
  const result=await maintainTenantToken(r,h.cfg,h.cas,NOW);
  assert.deepEqual(result,{status:'refresh_failed',error:{stage:'refresh',code:190,subcode:463}});
  assert.equal(h.writes[0].updated.access_token_enc,r.credentials.access_token_enc);
  assert.ok(!JSON.stringify(result).includes(secret));
  assert.ok(!JSON.stringify(h.writes[0].updated).includes(old));
});

test('network/URL exception is discarded, old token retained and token not exposed',async()=>{
  const r=row(),h=harness([new Error('https://graph.facebook.com/debug_token?input_token='+old)]);
  const result=await maintainTenantToken(r,h.cfg,h.cas,NOW);
  assert.equal(result.status,'inspection_failed');assert.ok(!JSON.stringify(result).includes(old));
  assert.equal(h.writes[0].updated.access_token_enc,r.credentials.access_token_enc);
});

for(const [name,inspection,status] of [
  ['non-expiring token',debug({expires:0}),'non_expiring'],
  ['healthy expiry',debug({expires:SEC+40*DAY}),'healthy'],
  ['expired token',debug({expires:SEC-1}),'reauthorization_required'],
  ['revoked token',debug({valid:false}),'reauthorization_required'],
  ['other app',debug({app:'34567890'}),'reauthorization_required'],
  ['user token',debug({type:'USER'}),'unsupported_token_type'],
  ['missing messaging permission',debug({scopes:['whatsapp_business_management']}),'missing_permissions'],
]) test(name+' is not exchanged',async()=>{
  const r=row(),h=harness([inspection]);
  assert.equal((await maintainTenantToken(r,h.cfg,h.cas,NOW)).status,status);
  assert.equal(h.calls.length,1);
  assert.equal(h.writes[0].updated.access_token_enc,r.credentials.access_token_enc);
});

test('no token exchange for unbound, disabled, plaintext, or recently checked channel',async()=>{
  const h=harness([]);
  assert.equal((await maintainTenantToken(row({waba_id:null}),h.cfg,h.cas,NOW)).status,'missing_asset_binding');
  assert.equal((await maintainTenantToken({...row(),connected:false},h.cfg,h.cas,NOW)).status,'skipped');
  assert.equal((await maintainTenantToken({property_id:'A',connected:true,credentials:{access_token:old}},h.cfg,h.cas,NOW)).status,'skipped');
  assert.equal((await maintainTenantToken(row({token_maintenance:{checked_at:NOW-100}}),h.cfg,h.cas,NOW)).status,'not_due');
  assert.equal(h.calls.length,0);assert.equal(h.writes.length,0);
});

for(const [name,response] of [
  ['wrong user',debug({expires:SEC+60*DAY,user:'4567890123'})],
  ['other app',debug({expires:SEC+60*DAY,app:'5678901234'})],
  ['scope expansion',debug({expires:SEC+60*DAY,scopes:[...DEFAULT_SCOPES,'ads_management']})],
  ['scope reduction',debug({expires:SEC+60*DAY,scopes:DEFAULT_SCOPES.slice(0,2)})],
  ['granular asset change',debug({expires:SEC+60*DAY,granularScopes:[{scope:'whatsapp_business_messaging',target_ids:['6789012345']}]})],
  ['expiry not extended',debug({expires:SEC+10*DAY})],
]) test('rejects candidate: '+name,async()=>{
  const r=row(),h=harness([debug(),hasPhone,rotated,response]);
  assert.equal((await maintainTenantToken(r,h.cfg,h.cas,NOW)).status,'candidate_rejected');
  assert.equal(h.writes[0].updated.access_token_enc,r.credentials.access_token_enc);
});

test('requires original WABA membership and candidate membership',async()=>{
  let r=row(),h=harness([debug(),{data:[]}]);
  assert.equal((await maintainTenantToken(r,h.cfg,h.cas,NOW)).status,'asset_mismatch');
  assert.equal(h.calls.length,2); assert.equal(h.writes[0].updated.access_token_enc,r.credentials.access_token_enc);
  h=harness([debug(),hasPhone,rotated,debug({expires:SEC+60*DAY}),{data:[]}]);
  assert.equal((await maintainTenantToken(r,h.cfg,h.cas,NOW)).status,'candidate_rejected');
  assert.equal(h.writes[0].updated.access_token_enc,r.credentials.access_token_enc);
});

test('CAS conflict never overwrites reconnect; running another tenant uses only its own token',async()=>{
  const r=row(),h=harness(successResponses(),false);
  assert.deepEqual(await maintainTenantToken(r,h.cfg,h.cas,NOW),{status:'concurrent_change'});
  const other=row({},'fake-tenant-B-token','tenant-B'),h2=harness([debug({expires:0})]);
  await maintainTenantToken(other,h2.cfg,h2.cas,NOW);
  assert.equal(h2.calls[0].url.searchParams.get('input_token'),'fake-tenant-B-token');
  assert.equal(h2.writes[0].property,'tenant-B');
});

test('diagnosis uses only GET and returns sanitized token scope, health and membership',async()=>{
  const health={can_send_message:'BLOCKED',entities:[{entity_type:'WABA',id:WABA,can_send_message:'BLOCKED',errors:[{error_code:10,error_description:secret+' '+old}]}]};
  const h=harness([debug(),{health_status:health},{primary_funding_id:'9999999999',business_verification_status:'verified'},{health_status:health,platform_type:'CLOUD_API',is_on_biz_app:true},hasPhone]);
  const result=await diagnoseWhatsAppCredentials(row().credentials,h.cfg);
  assert.equal(result.status,'checked');assert.equal(result.token.valid,true);
  assert.equal(result.token.sameApp,true);assert.equal(result.token.missingScopes.length,0);
  assert.equal(result.phone.cloudApi,true);assert.equal(result.phone.coexistence,true);
  assert.equal(result.waba.canSendMessage,'BLOCKED');assert.deepEqual(result.waba.entities[0].errorCodes,[10]);
  assert.equal(result.membership,true);assert.deepEqual(result.wabaFunding,{fundingIdPresent:true,businessVerificationStatus:'verified'});
  assert.ok(h.calls.every(call=>call.options.method==='GET'));
  for(const value of [secret,old,WABA,PHONE,USER,APP,'9999999999','error_description']) assert.ok(!JSON.stringify(result).includes(value));
});

test('DB CAS scopes property, type, connected and exact previous credentials',async()=>{
  const calls=[];const q={update(x){calls.push(['update',x]);return this},eq(k,v){calls.push(['eq',k,v]);return this},select(x){calls.push(['select',x]);return this},async maybeSingle(){return {data:{property_id:'A'}}}};
  const db={from(t){calls.push(['from',t]);return q}};
  assert.equal(await createChannelTokenStore(db).compareAndSwap('A',{access_token_enc:{data:'ciphertext1'}},{access_token_enc:{data:'ciphertext2'}}),true);
  assert.deepEqual(calls,[['from','channels'],['update',{credentials:{access_token_enc:{data:'ciphertext2'}}}],['eq','property_id','A'],['eq','channel_type','whatsapp'],['eq','connected',true],['eq','credentials','{"access_token_enc":{"data":"ciphertext1"}}'],['select','property_id']]);
});

test('scheduled cycle separately checks each connected tenant and reports only counts',async()=>{
  const a=row({},'tenant-A-private','tenant-A'),b=row({},'tenant-B-private','tenant-B');
  const writes=[],eqs=[],logs=[];
  const db={from(){let updated,filters={};const q={select(){return this},eq(k,v){filters[k]=v;return this},order(){return this},limit(){return this},gt(){return this},update(x){updated=x;return this},maybeSingle(){writes.push({updated,filters});return Promise.resolve({data:{property_id:filters.property_id}})},then(ok){eqs.push(filters);return Promise.resolve({data:[a,b]}).then(ok)}};return q}};
  const h=harness([debug({expires:0}),debug({expires:0})]);
  const cycle=createTokenMaintenanceCycle({supabase:db,config:h.cfg,logger:{log:(...x)=>logs.push(x),error:()=>{}}});
  const result=await cycle();
  assert.deepEqual(result,{non_expiring:2});assert.deepEqual(eqs[0],{channel_type:'whatsapp',connected:true});
  assert.deepEqual(h.calls.map(x=>x.url.searchParams.get('input_token')),['tenant-A-private','tenant-B-private']);
  assert.deepEqual(writes.map(x=>x.filters.property_id),['tenant-A','tenant-B']);
  assert.ok(!JSON.stringify(logs).includes('tenant-A-private'));
});

// Exercise the actual server entry points without importing server.js (which
// would start an HTTP listener and require production credentials).
function routingHarness(result, legacyProperty='legacy-owner') {
  const fs=require('node:fs'), source=fs.readFileSync(require.resolve('../server'),'utf8');
  const inboundStart=source.indexOf('async function resolveWhatsAppConnection(phoneNumberId)');
  const inboundEnd=source.indexOf('\n/**',inboundStart);
  const manualStart=source.indexOf('async function sendReplyThroughChannel(');
  const manualEnd=source.indexOf("\n  if (channel === 'instagram')",manualStart);
  assert.ok(inboundStart>=0 && inboundEnd>inboundStart && manualStart>=0 && manualEnd>manualStart);
  const inbound=source.slice(inboundStart,inboundEnd);
  const manual=source.slice(manualStart,manualEnd)+'\n}';
  const calls=[], sends=[], logs=[];
  const query={select(){return this},eq(k,v){calls.push([k,v]);return this},contains(k,v){calls.push([k,v]);return this},limit(n){calls.push(['limit',n]);return this},async maybeSingle(){return result}};
  const supabase={from(){return query}},getProperty=async()=>({property_id:'exists'});
  const sendWhatsAppMessage=async(...args)=>{sends.push(args);return 'sent'};
  const keys=['supabase','getProperty','decryptCredentialsPartial','sendWhatsAppMessage','META_WHATSAPP_PROPERTY_ID','META_WHATSAPP_PHONE_NUMBER_ID','META_WHATSAPP_ACCESS_TOKEN','META_GRAPH_VERSION','console'];
  const api=new Function(...keys,inbound+'\n'+manual+'\nreturn {resolveWhatsAppConnection,sendReplyThroughChannel};')(
    supabase,getProperty,decryptCredentialsPartial,sendWhatsAppMessage,legacyProperty,PHONE,'legacy-only-token','v24.0',{error:(...x)=>logs.push(x)});
  return {api,calls,sends,logs};
}

test('actual WhatsApp webhook resolution uses the matching tenant; duplicate or disconnected channel never falls back',async()=>{
  const active=row(), h=routingHarness({data:active,error:null});
  const result=await h.api.resolveWhatsAppConnection(PHONE);
  assert.deepEqual(result,{propertyId:'tenant-A',accessToken:old,phoneNumberId:PHONE});
  assert.ok(h.calls.some(x=>x[0]==='limit'&&x[1]===2));
  const disconnected=routingHarness({data:{...active,connected:false},error:null});
  assert.equal(await disconnected.api.resolveWhatsAppConnection(PHONE),null);
  const duplicate=routingHarness({data:null,error:{message:'duplicate'}});
  assert.equal(await duplicate.api.resolveWhatsAppConnection(PHONE),null);
  const noRow=routingHarness({data:null,error:null},'');
  assert.equal(await noRow.api.resolveWhatsAppConnection(PHONE),null);
});

test('actual manual reply route cannot send another tenant’s global message even when no channel row exists',async()=>{
  let h=routingHarness({data:row(),error:null});
  assert.equal(await h.api.sendReplyThroughChannel('tenant-A','whatsapp','recipient','message'),'sent');
  assert.equal(h.sends[0][0],old);
  h=routingHarness({data:null,error:null});
  await assert.rejects(h.api.sendReplyThroughChannel('tenant-B','whatsapp','recipient','message'),/не підключено/);
  assert.equal(h.sends.length,0);
  assert.equal(await h.api.sendReplyThroughChannel('legacy-owner','whatsapp','recipient','message'),'sent');
  assert.equal(h.sends[0][0],'legacy-only-token');
  for(const result of [{data:{...row(),connected:false},error:null},{data:null,error:{message:'lookup error'}}]){
    h=routingHarness(result);
    await assert.rejects(h.api.sendReplyThroughChannel('legacy-owner','whatsapp','recipient','message'));
    assert.equal(h.sends.length,0);
  }
});

const {recoverDesignatedTestToken,DESIGNATED_TEST_PROPERTY}=require('../whatsapp-token-maintenance');
const PAID='9876543210';
const envCandidate='fake-existing-operator-system-token';
const testRow=()=>row({},old,DESIGNATED_TEST_PROPERTY);
const recoveryResponses=()=>[
  debug(),hasPhone,debug({expires:0,type:'SYSTEM_USER'}),
  {id:WABA},hasPhone,{id:PAID},{id:PHONE},
];
function recoveryArgs(r,h,apply=false) {
  return {row:r,expectedWaba:WABA,expectedPhone:PHONE,expectedPaidAccount:PAID,candidate:envCandidate,config:h.cfg,
    compareAndSwap:h.cas,apply,now:NOW};
}
test('one-time recovery dry-run validates current and candidate asset access, does not write',async()=>{
  const h=harness(recoveryResponses()),r=testRow();
  const result=await recoverDesignatedTestToken(recoveryArgs(r,h));
  assert.equal(result.status,'dry_run_ready');assert.equal(h.calls.length,7);assert.equal(h.writes.length,0);
  assert.ok(Object.values(result.checks).every(Boolean));
  for(const v of [envCandidate,old,secret,PAID,WABA,PHONE]) assert.ok(!JSON.stringify(result).includes(v));
  assert.ok(h.calls.every(x=>x.options.method==='GET'));
  assert.equal(h.calls[5].url.pathname,'/v24.0/'+PAID);
  assert.equal(h.calls[5].options.headers.Authorization,'Bearer '+envCandidate);
});
test('actual explicit apply writes only designated row with encrypted candidate and exact compare-and-swap',async()=>{
  const h=harness(recoveryResponses()),r=testRow();
  assert.equal((await recoverDesignatedTestToken(recoveryArgs(r,h,true))).status,'applied');
  assert.equal(h.writes.length,1);const w=h.writes[0];
  assert.equal(w.property,DESIGNATED_TEST_PROPERTY);assert.equal(w.expected,r.credentials);
  assert.equal(w.updated.phone_number_id,PHONE);assert.equal(w.updated.waba_id,WABA);
  assert.equal(w.updated.onboarding_mode,'coexistence');assert.equal(w.updated.token_source,'operator_test_only');
  assert.equal(decryptCredentialsPartial(w.updated).access_token,envCandidate);
  assert.ok(!JSON.stringify(w.updated).includes(envCandidate));
});
test('recovery rejects any other tenant, wrong asset ID or disconnected row before any network or write',async()=>{
  const h=harness([]);
  assert.equal((await recoverDesignatedTestToken(recoveryArgs(row(),h,true))).status,'wrong_or_disconnected_test_property');
  assert.equal((await recoverDesignatedTestToken(recoveryArgs({...testRow(),connected:false},h,true))).status,'wrong_or_disconnected_test_property');
  assert.equal((await recoverDesignatedTestToken({...recoveryArgs(testRow(),h,true),expectedPhone:'1111111111'})).status,'binding_or_configuration_mismatch');
  assert.equal((await recoverDesignatedTestToken({...recoveryArgs(testRow(),h,true),expectedPaidAccount:WABA})).status,'binding_or_configuration_mismatch');
  assert.equal(h.calls.length,0);assert.equal(h.writes.length,0);
});
test('recovery refuses expiring, wrong app, wrong type, or missing permissions candidate without writing',async()=>{
  for (const data of [debug(),debug({expires:0,app:'1111111111'}),debug({expires:0,type:'USER'}),debug({expires:0,scopes:['whatsapp_business_management']})]){
    const h=harness([debug(),hasPhone,data]);
    assert.equal((await recoverDesignatedTestToken(recoveryArgs(testRow(),h,true))).status,'candidate_not_eligible');
    assert.equal(h.writes.length,0);
  }
});
test('recovery refuses asset mismatch, paid account denial, phone mismatch, and concurrent reconnect',async()=>{
  let r=recoveryResponses();r[4]={data:[]};
  let h=harness(r);assert.equal((await recoverDesignatedTestToken(recoveryArgs(testRow(),h,true))).status,'candidate_asset_access_unverified');assert.equal(h.writes.length,0);
  r=recoveryResponses();r[5]={ok:false,body:{error:{code:100,error_subcode:33,message:envCandidate}}};
  h=harness(r);const denied=await recoverDesignatedTestToken(recoveryArgs(testRow(),h,true));assert.equal(denied.status,'recovery_validation_or_storage_failed');assert.equal(denied.error.code,100);assert.ok(!JSON.stringify(denied).includes(envCandidate));assert.equal(h.writes.length,0);
  r=recoveryResponses();r[6]={id:'1111111111'};
  h=harness(r);assert.equal((await recoverDesignatedTestToken(recoveryArgs(testRow(),h,true))).status,'candidate_asset_access_unverified');assert.equal(h.writes.length,0);
  h=harness(recoveryResponses(),false);assert.equal((await recoverDesignatedTestToken(recoveryArgs(testRow(),h,true))).status,'concurrent_change');
});
