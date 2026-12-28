// Operator-only read-only CLI. Run in the deployed service's private shell
// with its existing environment, never via a public route or with pasted tokens.
const { createClient } = require('@supabase/supabase-js');
const { diagnoseWhatsAppCredentials } = require('./whatsapp-token-maintenance');
async function main() {
  const propertyId = process.argv[2];
  if (process.argv.length !== 3 || !/^[A-Za-z0-9_-]{1,128}$/.test(propertyId || '')) {
    console.log(JSON.stringify({status:'usage', command:'node diagnose-whatsapp-token.js <property_id>'}));
    process.exitCode=1; return;
  }
  const {SUPABASE_URL, SUPABASE_KEY, META_APP_ID, META_MESSENGER_APP_SECRET, META_GRAPH_VERSION='v24.0'}=process.env;
  if (!SUPABASE_URL || !SUPABASE_KEY || !META_APP_ID || !META_MESSENGER_APP_SECRET) {
    console.log(JSON.stringify({status:'missing_server_configuration'})); process.exitCode=1; return;
  }
  const db=createClient(SUPABASE_URL,SUPABASE_KEY,{auth:{persistSession:false,autoRefreshToken:false}});
  const {data,error}=await db.from('channels').select('credentials,connected')
    .eq('property_id',propertyId).eq('channel_type','whatsapp').maybeSingle();
  if (error || !data?.credentials) {
    console.log(JSON.stringify({status:error?'channel_lookup_failed':'channel_not_found'})); process.exitCode=1; return;
  }
  const result=await diagnoseWhatsAppCredentials(data.credentials,{
    appId:META_APP_ID, appSecret:META_MESSENGER_APP_SECRET, graphVersion:META_GRAPH_VERSION,
  });
  console.log(JSON.stringify({channelConnected:data.connected===true,...result},null,2));
}
main().catch(()=>{console.log(JSON.stringify({status:'diagnostic_failed'}));process.exitCode=1;});
