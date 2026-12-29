const test = require('node:test');
const assert = require('node:assert/strict');
const {SONNET,HAIKU,chooseModel,estimateUsage,stripOldThinking,reasoningHandoffReason,ADVANCED_REASONING_TOOL,HAIKU_ROUTING_PROMPT}=require('../model-routing');
const hist = (content) => [{role:'user',content}];

test('disabled flag keeps existing model',()=>assert.equal(chooseModel(hist('Ціна?')).model,SONNET));
test('routine questions use Haiku',()=> {
  for(const s of ['Яка ціна?', 'Скільки коштує?', 'Где находится?', 'What are your hours?', 'Привіт', 'Привет', 'А на завтра?', 'Скільки коштує бронювання на двох?', 'Есть номера с завтраком?', 'Добрый вечер', 'Мне не нужно парковочное место', 'Як оплатити?', 'Когда работает доктор?', 'Які є знижки?', 'Можно забронировать на завтра?']) assert.equal(chooseModel(hist(s),{enabled:true}).model,HAIKU,s);
});
test('complex wording and prior history also start Haiku rather than keyword routing',()=>{
  for (const s of ['Скасуйте бронювання','Забронюйте номер','Confirm my booking','I need a refund of my payment','Довільний новий запит','x'.repeat(1500)]) {
    assert.equal(chooseModel(hist(s),{enabled:true}).model,HAIKU,s);
  }
  assert.equal(chooseModel([{role:'assistant',content:[{type:'tool_use',name:'create_booking'}]},...hist('Ціна?')],{enabled:true}).model,HAIKU);
});
test('tool-side handoff guards all unknown and non-read-only actions while allowing availability',()=>{
 assert.equal(reasoningHandoffReason([{name:'check_availability'}]),null);
 assert.equal(reasoningHandoffReason([{name:'create_booking'}]),'side_effect_tool');
 assert.equal(reasoningHandoffReason([{name:'future_charge_customer'}]),'side_effect_tool');
 assert.equal(reasoningHandoffReason([{name:ADVANCED_REASONING_TOOL}]),'semantic_handoff');
 assert.match(HAIKU_ROUTING_PROMPT,/missing fact/);
});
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

test('Haiku long-context tier counts cached and uncached tokens',()=>{
 const u={input_tokens:20000,cache_read_input_tokens:80001,output_tokens:1000};
 assert.equal(estimateUsage(HAIKU,u).estimated_usd,.01650005);
});
