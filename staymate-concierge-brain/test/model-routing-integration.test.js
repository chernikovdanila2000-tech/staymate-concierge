const test = require('node:test');
const assert = require('node:assert/strict');
let bookingExecutions=0, escalationExecutions=0, checks=0;
for (const [modulePath, exports] of [
 ['../hotel-info',{getHotelInfo:async()=>({})}],
 ['../business-info',{getBusinessInfo:async()=>({})}],
 ['../tools',{getToolDefinitions:()=>[],createTools:()=>({create_booking:async()=>{bookingExecutions++;return {ok:true};},escalate_to_human:async()=>{escalationExecutions++;return {ok:true};},check_availability:async()=>{checks++;return {ok:true};}})}],
]){
 const resolved=require.resolve(modulePath);
 require.cache[resolved]={id:resolved,filename:resolved,loaded:true,exports};
}
const {runConciergeTurn}=require('../claude-client');
const prop={propertyId:'mock',propertyName:'Mock'};
const routingTool=()=>({content:[{type:'tool_use',name:'request_advanced_reasoning',id:'route-1',input:{reason:'complex_reasoning'}}],stop_reason:'tool_use'});
const txt=(text)=>({content:[{type:'text',text}],stop_reason:'end_turn'});
const tool=()=>({content:[{type:'tool_use',name:'create_booking',id:'book-1',input:{}}],stop_reason:'tool_use'});
async function run(input,responses,enabled=true){
 let oldFetch=global.fetch, oldKey=process.env.ANTHROPIC_API_KEY, oldFlag=process.env.STAYAI_MODEL_ROUTING;
 process.env.ANTHROPIC_API_KEY='mock';process.env.STAYAI_MODEL_ROUTING=String(enabled);
 const requests=[]; bookingExecutions=0;escalationExecutions=0;checks=0;
 global.fetch=async(_url,opts)=>{
  requests.push(JSON.parse(opts.body));const response=responses.shift();assert.ok(response);
  if(response.error)return {ok:false,status:response.error,text:async()=>''};
  return {ok:true,json:async()=>response};
 };
 try{return {result:await runConciergeTurn(Array.isArray(input)?input:[{role:'user',content:input}],prop),requests,bookingExecutions,escalationExecutions,checks};}
 finally{global.fetch=oldFetch;if(oldKey===undefined)delete process.env.ANTHROPIC_API_KEY;else process.env.ANTHROPIC_API_KEY=oldKey;if(oldFlag===undefined)delete process.env.STAYAI_MODEL_ROUTING;else process.env.STAYAI_MODEL_ROUTING=oldFlag;}
}
test('routine FAQ runs only Haiku',async()=>{
 const x=await run('Яка ціна?',[txt('100 грн')]);assert.equal(x.result.replyText,'100 грн');
 assert.equal(x.requests[0].model,'claude-haiku-5-5');assert.equal(x.requests[0].thinking.type,'disabled');assert.equal(x.requests[0].cache_control.type,'ephemeral');
});
test('Haiku decides when to escalate using its normal reply call, then Sonnet sees the original request',async()=>{
 const input='Скасуйте бронювання, яке було оформлено з двома різними картками і перенесено двічі';
 const x=await run(input,[routingTool(),txt('Уточніть деталі')]);
 assert.deepEqual(x.requests.map(r=>r.model),['claude-haiku-5-5','claude-sonnet-5']);
 assert.ok(x.requests[0].tools.some(t=>t.name==='request_advanced_reasoning'));
 assert.ok(!x.requests[1].tools.some(t=>t.name==='request_advanced_reasoning'));
 assert.deepEqual(x.requests[0].messages,x.requests[1].messages);
 assert.equal(x.requests[1].messages[0].content,input);
 assert.doesNotMatch(JSON.stringify(x.result.updatedHistory),/request_advanced_reasoning/);
});
test('the exact same words can remain Haiku if a clarification is all that is needed',async()=>{
 const x=await run('Скасуйте бронювання, яке було оформлено з двома різними картками і перенесено двічі',[txt('Уточніть номер бронювання.')]);
 assert.deepEqual(x.requests.map(r=>r.model),['claude-haiku-5-5']);
});
test('semantic handoff after a read-only tool retains its result without re-running it',async()=>{
 const x=await run('Яке рішення краще для нашої сімʼї?',[namedTool('check_availability','check-1'),routingTool(),txt('Ось варіанти')]);
 assert.deepEqual(x.requests.map(r=>r.model),['claude-haiku-5-5','claude-haiku-5-5','claude-sonnet-5']);
 assert.equal(x.checks,1);
 assert.deepEqual(x.requests[1].messages,x.requests[2].messages);
 assert.doesNotMatch(JSON.stringify(x.result.updatedHistory),/request_advanced_reasoning/);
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

const namedTool=(name,id)=>({content:[{type:'tool_use',name,id,input:{}}],stop_reason:'tool_use'});
test('ordinary read-only availability stays Haiku across actual tool result',async()=>{
 const x=await run('А на завтра?',[namedTool('check_availability','check-1'),txt('Є місця')]);
 assert.deepEqual(x.requests.map(r=>r.model),['claude-haiku-5-5','claude-haiku-5-5']);assert.equal(x.checks,1);
});
test('escalation after read-only check requires Sonnet before saving it',async()=>{
 const x=await run('А на завтра?',[namedTool('check_availability','check-1'),namedTool('escalate_to_human','esc-1'),namedTool('escalate_to_human','esc-2'),txt('Передано')]);
 assert.deepEqual(x.requests.map(r=>r.model),['claude-haiku-5-5','claude-haiku-5-5','claude-sonnet-5','claude-sonnet-5']);
 assert.equal(x.checks,1);assert.equal(x.escalationExecutions,1);
});

test('same follow-up text has different conversation context, no word-based routing',async()=>{
 const hours=[{role:'user',content:'До котрої працює кафе?'},{role:'assistant',content:'Сьогодні до 22:00.'},{role:'user',content:'А на завтра?'}];
 const booking=[{role:'user',content:'Ми змінили три номери, а рахунок на іншу особу.'},{role:'assistant',content:'Уточніть, на яку дату потрібне перенесення.'},{role:'user',content:'А на завтра?'}];
 const routine=await run(hours,[txt('Завтра до 22:00.')]);
 const complex=await run(booking,[routingTool(),txt('Потрібно уточнити дані.')]);
 assert.deepEqual(routine.requests.map(r=>r.model),['claude-haiku-5-5']);
 assert.deepEqual(complex.requests.map(r=>r.model),['claude-haiku-5-5','claude-sonnet-5']);
 assert.deepEqual(routine.requests[0].messages,hours);
 assert.deepEqual(complex.requests[0].messages,booking);
});
test('handoff discards mixed tool proposals, then executes approved booking only once',async()=>{
 const mixed={content:[...routingTool().content,...tool().content],stop_reason:'tool_use'};
 const x=await run('Так, оформіть бронювання',[mixed,tool(),txt('Готово')]);
 assert.equal(x.bookingExecutions,1);
 assert.deepEqual(x.requests.map(r=>r.model),['claude-haiku-5-5','claude-sonnet-5','claude-sonnet-5']);
 assert.equal(x.requests[1].messages.length,1);
 assert.doesNotMatch(JSON.stringify(x.result.updatedHistory),/request_advanced_reasoning/);
});
