const test=require('node:test');
const assert=require('node:assert/strict');
const {Readable}=require('node:stream');
const {getDemoIdentity,networkAddress,admitDemo,readBoundedBody}=require('../demo-quota');
const env={SUPABASE_KEY:'mock-key'};
const req=(address,header)=>({headers:header?{'x-real-ip':header}:{},socket:{remoteAddress:address}});
const visitor='a'.repeat(48), visitor2='b'.repeat(48),session='c'.repeat(48),session2='d'.repeat(48);
test('browser visitor same across new sessions or networks, separate session and network keys',()=>{
 const a=getDemoIdentity(req('192.0.2.1'),visitor,session,env);
 const b=getDemoIdentity(req('192.0.2.2'),visitor,session2,env);
 assert.equal(a.visitorKey,b.visitorKey);assert.notEqual(a.networkKey,b.networkKey);assert.notEqual(a.sessionKey,b.sessionKey);
 assert.notEqual(a.visitorKey,getDemoIdentity(req('192.0.2.1'),visitor2,session,env).visitorKey);
});
test('older clients cannot reset quota by rotating sessionId',()=>{
 const a=getDemoIdentity(req('192.0.2.1'),undefined,session,env);
 const b=getDemoIdentity(req('192.0.2.1'),undefined,session2,env);
 assert.equal(a.visitorKey,b.visitorKey);assert.notEqual(a.sessionKey,b.sessionKey);
});
test('untrusted forwarded header ignored; explicitly trusted Railway IPv6 normalized',()=>{
 assert.equal(networkAddress(req('192.0.2.1','192.0.2.2'),env),'192.0.2.1');
 assert.equal(networkAddress(req('192.0.2.1','192.0.2.2'),{...env,STAYAI_DEMO_TRUST_RAILWAY_IP:'true'}),'192.0.2.1');
 const edge={...env,STAYAI_DEMO_TRUST_RAILWAY_IP:'true',RAILWAY_SERVICE_ID:'mock'};
 assert.equal(networkAddress(req('192.0.2.1','192.0.2.2'),edge),'192.0.2.2');
 assert.equal(networkAddress(req('192.0.2.1','garbage'),edge),'192.0.2.1');
 assert.equal(networkAddress(req('2001:db8:1234:5678::1'),env),networkAddress(req('2001:0db8:1234:5678:1234:1234:1234:1234'),env));
 assert.equal(networkAddress(req('::ffff:192.0.2.2'),env),'192.0.2.2');
 assert.equal(networkAddress(req('::ffff:c000:0202'),env),'192.0.2.2');
});
test('quota RPC gets only hashed IDs and no paid action for malformed data',async()=>{
 let calls=0;
 const supabase={rpc:async(name,args)=>{calls++;assert.equal(name,'stayai_consume_demo_quota');
  assert.deepEqual(Object.keys(args).sort(),['p_kind','p_network_key','p_visitor_key']);
  assert.match(args.p_visitor_key,/^[a-f0-9]{64}$/);assert.notEqual(args.p_visitor_key,visitor);
  return {data:{allowed:true,remaining:4,voice_remaining:3}};
 }};
 const ctx={req:req('192.0.2.1'),visitorId:visitor,sessionId:session,kind:'text',supabase,env};
 assert.equal((await admitDemo(ctx)).status,200);
 assert.equal((await admitDemo({...ctx,visitorId:'x'})).status,400);
 assert.equal((await admitDemo({...ctx,sessionId:undefined})).status,400);
 assert.equal(calls,1);
});
test('quota rejects limit instead of invoking service and unavailable DB fails closed',async()=>{
 const ctx={req:req('192.0.2.1'),visitorId:visitor,sessionId:session,kind:'voice',env};
 const limited=await admitDemo({...ctx,supabase:{rpc:async()=>({data:{allowed:false,remaining:3,voice_remaining:0,reason:'voice_lifetime',retry_after:null}})}});
 assert.equal(limited.status,429);assert.equal(limited.reason,'voice_lifetime');assert.equal(limited.retryAfter,null);
 const failed=await admitDemo({...ctx,supabase:{rpc:async()=>({error:{code:'mock'}})}});
 assert.equal(failed.status,503);
});
test('both chunked and announced body size limits enforced',async()=>{
 const small=Readable.from([Buffer.from('1234'),Buffer.from('56')]);small.headers={};
 assert.equal(String(await readBoundedBody(small,6)),'123456');
 const huge=Readable.from([Buffer.from('12345'),Buffer.from('6')]);huge.headers={};
 await assert.rejects(readBoundedBody(huge,5),{status:413});
 const announced=Readable.from([]);announced.headers={'content-length':'6'};
 await assert.rejects(readBoundedBody(announced,5),{status:413});
});
