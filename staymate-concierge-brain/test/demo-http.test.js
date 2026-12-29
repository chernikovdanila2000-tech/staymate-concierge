const test=require('node:test');
const assert=require('node:assert/strict');
const http=require('node:http');
const {once}=require('node:events');
function wav(samples=16000){
 const b=Buffer.alloc(44+samples*2);b.write('RIFF',0);b.writeUInt32LE(b.length-8,4);
 b.write('WAVEfmt ',8);b.writeUInt32LE(16,16);b.writeUInt16LE(1,20);b.writeUInt16LE(1,22);
 b.writeUInt32LE(16000,24);b.writeUInt32LE(32000,28);b.writeUInt16LE(2,32);b.writeUInt16LE(16,34);
 b.write('data',36);b.writeUInt32LE(samples*2,40);return b;
}
test('actual HTTP routes meter public demo before any provider call, and /chat requires owner',async(t)=>{
 const originalCreate=http.createServer;
 const realFetch=global.fetch;
 const realListen=http.Server.prototype.listen;
 const oldKey=process.env.SUPABASE_KEY;
 const oldUrl=process.env.SUPABASE_URL;
 process.env.SUPABASE_KEY='test-only';
 process.env.SUPABASE_URL='https://mock.invalid';
 let server,paidText=0,paidVoice=0,tenantAccess=0,remaining=5,voiceRemaining=3,voiceAllowed=true,quotaDown=false;
 let calls=[],voiceLanguages=[];
 const track=(target,exports)=>{
  const p=require.resolve(target);const old=require.cache[p];
  require.cache[p]={id:p,filename:p,loaded:true,exports};
  t.after(()=>{if(old) require.cache[p]=old;else delete require.cache[p];});
 };
 const fakeDb={
  rpc:async(name,args)=>{
   calls.push(args);assert.equal(name,'stayai_consume_demo_quota');
   if(quotaDown) return {error:{code:'test'}};
   if(remaining===0 || (args.p_kind==='voice'&&!voiceAllowed)) return {data:{allowed:false,remaining,voice_remaining:voiceAllowed?voiceRemaining:0,reason:remaining===0?'visitor_lifetime':'voice_lifetime',retry_after:null}};
   if(args.p_kind==='voice')voiceRemaining--;else remaining--;return {data:{allowed:true,remaining,voice_remaining:voiceRemaining}};
  },
  from:()=>{tenantAccess++;throw new Error('unexpected tenant access');}
 };
 track('@supabase/supabase-js',{createClient:()=>fakeDb});
 track('../onboarding',{runOnboardingTurn:async(id,message)=>{paidText++;assert.match(id,/^[0-9a-f]{64}$/);return {replyText:'demo '+message,profile:{}};}});
 track('../transcription',{MAX_AUDIO_BYTES:20*1024*1024,transcribeAudio:async({audio,durationSeconds,mediaType,language,demo})=>{paidVoice++;voiceLanguages.push(language);assert.equal(demo,true);assert.equal(audio.length,32044);assert.equal(durationSeconds,1);assert.equal(mediaType,'audio/wav');return 'voice';}});
 // Import the actual request handler but do not run production startup jobs.
 http.createServer=(...args)=>{
  server=originalCreate(...args);
  server.listen=()=>server;
  return server;
 };
 t.after(()=>{http.createServer=originalCreate;global.fetch=realFetch;if(oldKey===undefined)delete process.env.SUPABASE_KEY;else process.env.SUPABASE_KEY=oldKey;if(oldUrl===undefined)delete process.env.SUPABASE_URL;else process.env.SUPABASE_URL=oldUrl;server?.close();});
 require('../server');
 http.createServer=originalCreate;
 realListen.call(server,0,'127.0.0.1');
 await once(server,'listening');
 const url='http://127.0.0.1:'+server.address().port;
 const visitor='a'.repeat(48),session='b'.repeat(48);
 const post=(path,data)=>realFetch(url+path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data)});
 const chat=(message='Привіт',s=session)=>post('/api/onboarding-chat',{visitorId:visitor,sessionId:s,message});
 const voice=(buffer=wav(),language)=>{
  const f=new FormData();f.append('audio',new Blob([buffer],{type:'audio/wav'}),'voice.wav');f.append('visitorId',visitor);f.append('sessionId',session);if(language) f.append('language',language);
  return realFetch(url+'/api/onboarding-voice',{method:'POST',body:f});
 };
 let r=await chat();assert.equal(r.status,200);assert.equal((await r.json()).remaining,4);
 r=await voice();assert.equal(r.status,200);assert.equal((await r.json()).remaining,4);assert.deepEqual(voiceLanguages,[undefined]);
 r=await voice(Buffer.from('not wav'));assert.equal(r.status,400);assert.equal(paidVoice,1);
 r=await voice(wav(480001));assert.equal(r.status,413);assert.equal(paidVoice,1);
 for(const lang of ['uk','ru','en']){voiceRemaining=3;r=await voice(wav(),lang);assert.equal(r.status,200);}assert.deepEqual(voiceLanguages,[undefined,'uk','ru','en']);
 assert.equal(calls[0].p_visitor_key,calls[1].p_visitor_key);
 r=await chat('Hello','c'.repeat(48));assert.equal(r.status,200);assert.equal(calls.at(-1).p_visitor_key,calls[0].p_visitor_key);
 voiceAllowed=false;r=await voice();assert.equal(r.status,429);assert.equal((await r.json()).reason,'voice_lifetime');
 remaining=0;r=await chat();assert.equal(r.status,429);assert.equal(r.headers.get('retry-after'),null);
 r=await voice();assert.equal(r.status,429);assert.equal(paidText,2);assert.equal(paidVoice,4);
 quotaDown=true;r=await chat();assert.equal(r.status,503);assert.equal(paidText,2);
 r=await chat('x'.repeat(2001));assert.equal(r.status,400);assert.equal(paidText,2);
 r=await post('/api/onboarding-chat',{sessionId:session,visitorId:visitor,message:'x'.repeat(18000)});assert.equal(r.status,413);
 r=await realFetch(url+'/api/onboarding-profile/'+session);assert.equal(r.status,404);
 r=await post('/chat',{propertyId:'some-tenant',userId:'test-guest',message:'Make booking'});assert.equal(r.status,401);assert.equal(tenantAccess,0);
});
