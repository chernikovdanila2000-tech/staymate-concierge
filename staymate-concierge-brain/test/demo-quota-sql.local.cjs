// Run with PGLITE_PATH=/path/to/@electric-sql/pglite on an isolated machine.
// No Supabase network/database or external paid service is used.
const {PGlite}=require(process.env.PGLITE_PATH||'@electric-sql/pglite');
const {readFileSync}=require('node:fs');
const path=require('node:path');
const {strict:assert}=require('node:assert');
(async()=>{
 const db=new PGlite();
 const visitor='a'.repeat(64), visitor2='b'.repeat(64),net='c'.repeat(64),net2='d'.repeat(64);
 await db.exec('CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;');
 await db.exec(readFileSync(path.join(__dirname,'../demo-quota-migration.sql'),'utf8'));
 // Seed a previous day with paid attempts; lifetime migration carries them.
 const historic='1'.repeat(64);
 await db.query("INSERT INTO public.stayai_demo_quota_buckets(bucket_type,bucket_key,window_start,used) VALUES('visitor_day',$1,date_trunc('day',now(),'UTC')-interval '1 day',2),('voice_day',$1,date_trunc('day',now(),'UTC')-interval '1 day',1)",[historic]);
 await db.exec(readFileSync(path.join(__dirname,'../demo-quota-lifetime-migration.sql'),'utf8'));

 const consume=async(v,n,k='text')=>(await db.query('SELECT public.stayai_consume_demo_quota($1,$2,$3) AS q',[v,n,k])).rows[0].q;
 // Test permission denial and role grant.
 await db.exec('SET ROLE anon;');
 await assert.rejects(consume(visitor,net),/permission denied/);
 await db.exec('RESET ROLE; SET ROLE service_role;');
 await assert.rejects(db.query('SELECT * FROM public.stayai_demo_quota_buckets'),/permission denied/);
 await assert.rejects(db.query('SELECT * FROM public.stayai_demo_visitor_lifetime'),/permission denied/);
 assert.deepEqual(await consume(historic,'2'.repeat(64)),{allowed:true,remaining:2,voice_remaining:2});
 for(let i=0;i<3;i++) assert.deepEqual(await consume(visitor,net,'voice'),{allowed:true,remaining:5,voice_remaining:2-i});
 assert.equal((await consume(visitor,net,'voice')).reason,'voice_lifetime');
 for(let i=0;i<3;i++) assert.equal((await consume(visitor,net)).allowed,true);
 assert.equal((await consume(visitor2,net)).reason,'network_minute');
 // Visitor can switch networks but cannot reset quota; unrelated visitor works.
 for(let i=0;i<2;i++) assert.equal((await consume(visitor,net2)).allowed,true);
 assert.equal((await consume(visitor,net2)).reason,'visitor_lifetime');
 assert.deepEqual(await consume(visitor2,net2),{allowed:true,remaining:4,voice_remaining:3});
 // Concurrent attempts on the same visitor / network never exceed limits.
 const net3='e'.repeat(64),v3='f'.repeat(64);
 const results=await Promise.all(Array.from({length:15},()=>consume(v3,net3)));
 assert.equal(results.filter(r=>r.allowed).length,5);
 assert.equal(results.filter(r=>!r.allowed&&r.reason==='visitor_lifetime').length,10);
 // Force network-day ceiling without waiting an hour; another network remains available.
 await db.exec("RESET ROLE; DELETE FROM public.stayai_demo_quota_buckets WHERE bucket_type='network_minute'; UPDATE public.stayai_demo_quota_buckets SET used=60 WHERE bucket_type='network_day' AND bucket_key='"+net3+"'; SET ROLE service_role;");
 assert.equal((await consume(visitor2,net3)).reason,'network_day');
 assert.equal((await consume(visitor2,net2)).allowed,true);
 await db.exec('RESET ROLE;');
 // Network counters reset next day; visitor quotas do NOT reset.
 await db.exec("UPDATE public.stayai_demo_quota_buckets SET window_start=window_start-interval '1 day' WHERE bucket_type IN ('network_day','network_minute'); SET ROLE service_role;");
 assert.equal((await consume(visitor,net)).reason,'visitor_lifetime');
 assert.equal((await consume(visitor2,net3)).allowed,true);
 await db.exec('RESET ROLE;');
 // Rerun is idempotent and cannot refund previous lifetime admissions.
 await db.exec(readFileSync(path.join(__dirname,'../demo-quota-lifetime-migration.sql'),'utf8'));
 await db.exec('SET ROLE service_role;');
 assert.equal((await consume(visitor,net)).reason,'visitor_lifetime');
 await db.close();
 console.log('SQL quota: permissions, 3 voice + 5 chat, network rate/day caps, concurrent admissions, independent visitor, backfill, idempotence, lifetime across day rollover PASS');
})().catch(e=>{console.error(e);process.exitCode=1;});
