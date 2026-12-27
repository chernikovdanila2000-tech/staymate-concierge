const test = require('node:test');
const assert = require('node:assert/strict');
let bookingExecutions=0;
for (const [modulePath, exports] of [
 ['../hotel-info',{getHotelInfo:async()=>({})}],
 ['../business-info',{getBusinessInfo:async()=>({})}],
 ['../tools',{getToolDefinitions:()=>[],createTools:()=>({create_booking:async()=>{bookingExecutions++;return {ok:true};}})}],
]){
 const resolved=require.resolve(modulePath);
 require.cache[resolved]={id:resolved,filename:resolved,loaded:true,exports};
}
const {runConciergeTurn}=require('../claude-client');
const prop={propertyId:'mock',propertyName:'Mock'};
const txt=(text)=>({content:[{type:'text',text}],stop_reason:'end_turn'});
const tool=()=>({content:[{type:'tool_use',name:'create_booking',id:'book-1',input:{}}],stop_reason:'tool_use'});
async function run(input,responses,enabled=true){
 let oldFetch=global.fetch, oldKey=process.env.ANTHROPIC_API_KEY, oldFlag=process.env.STAYAI_MODEL_ROUTING;
 process.env.ANTHROPIC_API_KEY='mock';process.env.STAYAI_MODEL_ROUTING=String(enabled);
 const requests=[]; bookingExecutions=0;
 global.fetch=async(_url,opts)=>{
  requests.push(JSON.parse(opts.body));const response=responses.shift();assert.ok(response);
  if(response.error)return {ok:false,status:response.error,text:async()=>''};
  return {ok:true,json:async()=>response};
 };
 try{return {result:await runConciergeTurn([{role:'user',content:input}],prop),requests,bookingExecutions};}
 finally{global.fetch=oldFetch;if(oldKey===undefined)delete process.env.ANTHROPIC_API_KEY;else process.env.ANTHROPIC_API_KEY=oldKey;if(oldFlag===undefined)delete process.env.STAYAI_MODEL_ROUTING;else process.env.STAYAI_MODEL_ROUTING=oldFlag;}
}
test('routine FAQ runs only Haiku',async()=>{
 const x=await run('Яка ціна?',[txt('100 грн')]);assert.equal(x.result.replyText,'100 грн');
 assert.equal(x.requests[0].model,'claude-haiku-5-5');assert.equal(x.requests[0].thinking.type,'disabled');assert.equal(x.requests[0].cache_control.type,'ephemeral');
});
test('complex request runs Sonnet directly',async()=>{
 const x=await run('Скасуйте бронювання',[txt('Уточніть деталі')]);assert.deepEqual(x.requests.map(r=>r.model),['claude-sonnet-5']);
});
test('unavailable Haiku falls back to Sonnet before side effects',async()=>{
 const x=await run('Яка ціна?',[{error:404},txt('100 грн')]);assert.deepEqual(x.requests.map(r=>r.model),['claude-haiku-5-5','claude-sonnet-5']);assert.equal(x.bookingExecutions,0);
});
test('booking proposed by Haiku passes to Sonnet before execution',async()=>{
 const x=await run('Яка ціна?',[tool(),tool(),txt('Підтверджено')]);assert.deepEqual(x.requests.map(r=>r.model),['claude-haiku-5-5','claude-sonnet-5','claude-sonnet-5']);assert.equal(x.bookingExecutions,1);
});
test('flag off preserves legacy request',async()=>{
 const x=await run('Яка ціна?',[txt('100 грн')],false);assert.equal(x.requests[0].model,'claude-sonnet-5');assert.equal(x.requests[0].cache_control,undefined);
});
