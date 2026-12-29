const test=require('node:test');
const assert=require('node:assert/strict');
const ids=[];
let escalation=0;
const dataA={fields:{'Манікюр класичний':'Манікюр класичний 500 грн.','Графік роботи':'10–20','Правила':'Не вигадувати додаткові послуги'}};
for(let i=0;i<30;i++)dataA.fields['Виріб B'+i]=('звичайна тканина '.repeat(100))+i;
dataA.fields['Незвичайний запис Q']='Рідкісний факт, потрібний для уточнення.';
const dataB={fields:{'Манікюр класичний':'1200 грн ІНШИЙ_КЛІЄНТ'}};
const mockModules={
 '../hotel-info':{getHotelInfo:async()=>{throw new Error('wrong tenant source');}},
 '../business-info':{getBusinessInfo:async(id)=>{ids.push(id);return id==='a'?dataA:dataB;}},
 '../tools':{getToolDefinitions:()=>[],createTools:()=>({escalate_to_human:async()=>{escalation++;return {ok:true}}})}
};
for(const [name,exports] of Object.entries(mockModules)){const id=require.resolve(name);require.cache[id]={id,filename:id,loaded:true,exports};}
const {runConciergeTurn}=require('../claude-client');
const txt=(text)=>({content:[{type:'text',text}],stop_reason:'end_turn'});
const tool=(name)=>({content:[{type:'tool_use',name,id:'tool-'+name,input:{}}],stop_reason:'tool_use'});
async function run(replies,history=[{role:'user',content:'Класичний манікюр?'}],propertyId='a',enabled=true){
 const prev={fetch:global.fetch,key:process.env.ANTHROPIC_API_KEY,flag:process.env.STAYAI_MODEL_ROUTING,rag:process.env.STAYAI_KNOWLEDGE_RETRIEVAL};
 process.env.ANTHROPIC_API_KEY='mock';process.env.STAYAI_MODEL_ROUTING='true';
 process.env.STAYAI_KNOWLEDGE_RETRIEVAL=String(enabled);
 let reqs=[];escalation=0;ids.length=0;
 global.fetch=async(_url,opts)=>{reqs.push(JSON.parse(opts.body));const r=replies.shift();assert.ok(r,'unexpected paid call');return {ok:true,json:async()=>r};};
 try {
  const result=await runConciergeTurn(history,{propertyId,propertyName:'Test',businessType:'salon',channel:'website',chatId:'mock'});
  return {result,reqs,escalation,ids:[...ids]};
 }finally{global.fetch=prev.fetch;for(const [key,value] of Object.entries({ANTHROPIC_API_KEY:prev.key,STAYAI_MODEL_ROUTING:prev.flag,STAYAI_KNOWLEDGE_RETRIEVAL:prev.rag})){if(value===undefined)delete process.env[key];else process.env[key]=value;}}
}
test('one paid Haiku call for clear partial match, exact tenant scope',async()=>{
 const x=await run([txt('500 грн')]);assert.deepEqual(x.ids,['a']);
 assert.equal(x.reqs.length,1);assert.equal(x.reqs[0].model,'claude-haiku-5-5');assert.match(x.reqs[0].system,/500 грн/);
 assert.doesNotMatch(x.reqs[0].system,/ІНШИЙ_КЛІЄНТ|Незвичайний запис Q/);
 assert.ok(x.reqs[0].tools.some(t=>t.name==='expand_business_knowledge'));
});
test('missing detail expands full data in Haiku before any Sonnet or human action',async()=>{
 const x=await run([tool('expand_business_knowledge'),txt('Уточнений факт')]);
 assert.deepEqual(x.reqs.map(r=>r.model),['claude-haiku-5-5','claude-haiku-5-5']);
 assert.match(x.reqs[1].system,/Незвичайний запис Q/);
 assert.ok(!x.reqs[1].tools.some(t=>t.name==='expand_business_knowledge'));
 assert.doesNotMatch(JSON.stringify(x.result.updatedHistory),/expand_business_knowledge/);
 assert.equal(x.escalation,0);
});
test('advanced model request prompts full lookup first; real escalation executes once only',async()=>{
 const x=await run([tool('request_advanced_reasoning'),tool('escalate_to_human'),tool('escalate_to_human'),txt('Передано')]);
 assert.deepEqual(x.reqs.map(r=>r.model),['claude-haiku-5-5','claude-haiku-5-5','claude-sonnet-5','claude-sonnet-5']);
 assert.match(x.reqs[2].system,/Незвичайний запис Q/);assert.equal(x.escalation,1);
});
test('small other tenant always full, no cross-tenant prior data',async()=>{
 const x=await run([txt('1200 грн')],undefined,'b');
 assert.deepEqual(x.ids,['b']);assert.match(x.reqs[0].system,/1200 грн/);
 assert.doesNotMatch(x.reqs[0].system,/500 грн|Незвичайний запис Q/);assert.ok(!x.reqs[0].tools.some(t=>t.name==='expand_business_knowledge'));
});
test('kill switch uses full prompt immediately and preserves Haiku route',async()=>{
 const x=await run([txt('500 грн')],undefined,'a',false);
 assert.equal(x.reqs[0].model,'claude-haiku-5-5');assert.match(x.reqs[0].system,/Незвичайний запис Q/);
});
