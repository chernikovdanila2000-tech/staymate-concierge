const test=require('node:test');
const assert=require('node:assert/strict');
const {selectTenantKnowledge,EXPAND_KNOWLEDGE_TOOL}=require('../tenant-knowledge');
const {buildSystemPrompt}=require('../system-prompt');
const large=()=>{
 const fields={};
 for(let i=0;i<30;i++)fields['Товар B'+i]='Опис екземпляра B'+i+' шовковий матеріал. '+('нейтральний опис тканини '.repeat(40));
 fields['Манікюр класичний']='Класичний манікюр коштує 500 грн. Зняття окремо.';
 fields['Манікюр комбінований']='Комбінований манікюр 700 грн; покриття 100 грн.';
 fields['Умови оплати']='Передоплата не потрібна.';
 fields['Додаткові правила']='У свята години роботи можуть відрізнятися.';
 fields['Збірний запис']='Для манікюру важливо попередити про алергію.';
 fields['Графік роботи']='Щодня 10:00–20:00.';
 return {fields};
}
const hist=(s)=>[{role:'user',content:s}];
test('small facts preserved byte-for-byte with full information',()=>{
 const source={fields:{'Ціна':'200 грн','Режим':'8:00-20:00'}};
 const x=selectTenantKnowledge({businessInfo:source,businessType:'salon',history:hist('Скільки?')});
 assert.equal(x.mode,'full');assert.equal(x.businessInfo,source);
});
test('large specific matched request retains exact full fields and safety policies, drops irrelevant items',()=>{
 const source=large(),x=selectTenantKnowledge({businessInfo:source,businessType:'salon',history:hist('Класичний манікюр?')});
 assert.equal(x.mode,'partial');assert.equal(x.businessInfo.fields['Манікюр класичний'],source.fields['Манікюр класичний']);
 assert.equal(x.businessInfo.fields['Манікюр комбінований'],source.fields['Манікюр комбінований']);
 assert.equal(x.businessInfo.fields['Умови оплати'],source.fields['Умови оплати']);
 assert.equal(x.businessInfo.fields['Збірний запис'],source.fields['Збірний запис']);
 assert.equal(x.businessInfo.fields['Графік роботи'],source.fields['Графік роботи']);
 assert.ok(!Object.hasOwn(x.businessInfo.fields,'Товар B1'));
 assert.ok(x.selectedBytes<x.totalBytes*.75);
});
test('unknown, broad, price-only, date follow-up queries retain all records',()=>{
 const source=large();
 for(const q of ['Все ваши услуги','А завтра?','Ціна?','У вас є щось ще?','Do you offer a rare imported treatment?']){
  const x=selectTenantKnowledge({businessInfo:source,businessType:'salon',history:hist(q)});
  assert.equal(x.mode,'full',q);assert.equal(x.businessInfo,source);
 }
});
test('cross-language synonyms select matching field, never guess from weak translation',()=>{
 const source=large();
 source.fields['Massage therapeutic']='Масаж терапевтичний, 900 грн.';
 const strong=selectTenantKnowledge({businessInfo:source,businessType:'salon',history:hist('Масаж терапевтичний?')});
 assert.ok(['full','partial'].includes(strong.mode));assert.equal(strong.businessInfo.fields['Massage therapeutic'],source.fields['Massage therapeutic']);
 const weak=selectTenantKnowledge({businessInfo:source,businessType:'salon',history:hist('Was kostet eine Heilbehandlung?')});
 assert.equal(weak.mode,'full');
});
test('disable flag preserves full, source object and tenant isolation',()=>{
 const a=large(),b={fields:{'СЕКРЕТ_ІНШОГО_БІЗНЕСУ':'other tenant'}};
 const x=selectTenantKnowledge({businessType:'salon',businessInfo:a,hotelInfo:b,history:hist('Класичний манікюр?'),enabled:false});
 assert.equal(x.mode,'full');assert.equal(x.businessInfo,a);
 const y=selectTenantKnowledge({businessType:'salon',businessInfo:a,hotelInfo:b,history:hist('Класичний манікюр?')});
 assert.ok(!JSON.stringify(y.businessInfo).includes('СЕКРЕТ_ІНШОГО_БІЗНЕСУ'));
 assert.deepEqual(a,large());
});
test('partial prompt explicitly demands expansion before missing facts, full prompt unchanged',()=>{
 const p=buildSystemPrompt({businessType:'salon',knowledgePartial:true,businessInfo:{fields:{'Сервіс':'100 грн'}}});
 assert.match(p,new RegExp(EXPAND_KNOWLEDGE_TOOL));assert.doesNotMatch(p,/Це ВСЯ інформація/);
 const full=buildSystemPrompt({businessType:'salon',businessInfo:{fields:{'Сервіс':'100 грн'}}});
 assert.match(full,/Це ВСЯ інформація/);assert.doesNotMatch(full,new RegExp(EXPAND_KNOWLEDGE_TOOL));
});
