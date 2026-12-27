const test = require('node:test');
const assert = require('node:assert/strict');
const {SONNET,HAIKU,chooseModel,estimateUsage,stripOldThinking}=require('../model-routing');
const hist = (content) => [{role:'user',content}];

test('disabled flag keeps existing model',()=>assert.equal(chooseModel(hist('Ціна?')).model,SONNET));
test('routine questions use Haiku',()=> {
  for(const s of ['Яка ціна?', 'Скільки коштує?', 'Где находится?', 'What are your hours?', 'Привіт']) assert.equal(chooseModel(hist(s),{enabled:true}).model,HAIKU,s);
});
test('complex and ambiguous requests preserve Sonnet',()=> {
  for(const s of ['Скасуйте бронювання', 'Скільки коштує бронювання на двох?', 'А на завтра?', 'I need a refund','Пожалуйста, перенесите запись','Мені потрібен лікар']) assert.equal(chooseModel(hist(s),{enabled:true}).model,SONNET,s);
});
test('prior booking prevents downgrade',()=>assert.equal(chooseModel([{role:'assistant',content:[{type:'tool_use',name:'create_booking'}]},...hist('Ціна?')],{enabled:true}).model,SONNET));
test('exact metered cost from API usage',()=>{
  const u={input_tokens:35000,output_tokens:4000};
  assert.equal(estimateUsage(SONNET,u).estimated_usd,.11);
  assert.equal(estimateUsage(HAIKU,u).estimated_usd,.0055);
  assert.equal(estimateUsage(HAIKU,null),null);
});
test('cache billing counts hits and writes separately',()=>{
 const u={input_tokens:100,output_tokens:100,cache_read_input_tokens:1000,cache_creation_input_tokens:1000};
 assert.equal(estimateUsage(SONNET,u).estimated_usd,.0039);
});
test('strip only old thinking, preserving tool use and tool results',()=>{
  const h=[{role:'assistant',content:[{type:'thinking',signature:'x'},{type:'tool_use',id:'a',name:'check_availability'}]},{role:'user',content:[{type:'tool_result',tool_use_id:'a',content:'ok'}]}];
  const clean=stripOldThinking(h);
  assert.equal(clean[0].content.length,1);assert.equal(clean[1].content[0].tool_use_id,'a');assert.equal(h[0].content.length,2);
});
