// Exceptional operator-only recovery: NEVER use as a normal onboarding flow.
// Default dry-run; explicit --apply required. No public route, no global fallback.
const {createClient}=require('@supabase/supabase-js');
const {recoverDesignatedTestToken,DESIGNATED_TEST_PROPERTY,createChannelTokenStore}=require('./whatsapp-token-maintenance');
async function main(){
  const args=process.argv.slice(2), apply=args.length===4&&args[3]==='--apply';
  if (!(args.length===3||apply)||!args.slice(0,3).every(x=>/^\d{5,30}$/.test(x))) {
    console.log(JSON.stringify({status:'usage',command:'node recover-test-whatsapp-token.js <expected_waba_id> <expected_phone_id> <paid_account_id> [--apply]'}));
    process.exitCode=1;return;
  }
  const [expectedWaba,expectedPhone,expectedPaidAccount]=args;
  const e=process.env;
  if (!e.SUPABASE_URL||!e.SUPABASE_KEY||!e.META_APP_ID||!e.META_MESSENGER_APP_SECRET||!e.META_WHATSAPP_ACCESS_TOKEN) {
    console.log(JSON.stringify({status:'missing_server_configuration'}));process.exitCode=1;return;
  }
  const db=createClient(e.SUPABASE_URL,e.SUPABASE_KEY,{auth:{persistSession:false,autoRefreshToken:false}});
  const {data:row,error}=await db.from('channels').select('property_id,credentials,connected')
    .eq('property_id',DESIGNATED_TEST_PROPERTY).eq('channel_type','whatsapp').maybeSingle();
  if(error||!row){
    console.log(JSON.stringify({status:'designated_test_channel_lookup_failed'}));process.exitCode=1;return;
  }
  const result=await recoverDesignatedTestToken({row,expectedWaba,expectedPhone,expectedPaidAccount,
    candidate:e.META_WHATSAPP_ACCESS_TOKEN,config:{appId:e.META_APP_ID,appSecret:e.META_MESSENGER_APP_SECRET,graphVersion:e.META_GRAPH_VERSION||'v24.0'},
    compareAndSwap:createChannelTokenStore(db).compareAndSwap,apply});
  console.log(JSON.stringify(result,null,2));
  if (!['dry_run_ready','already_installed','applied'].includes(result.status))process.exitCode=1;
}
main().catch(()=>{console.log(JSON.stringify({status:'recovery_failed'}));process.exitCode=1});
