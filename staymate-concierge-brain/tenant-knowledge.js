'use strict';

// Local, conservative retrieval over the current tenant's already-loaded
// facts. No database scan across properties, vector store, external calls, or
// additional paid classifier. The entire source remains available for review.
const FULL_CONTEXT_BYTES=24*1024;
const TARGET_CONTEXT_BYTES=16*1024;
const MAX_SELECTED_FIELDS=20;
const EXPAND_KNOWLEDGE_TOOL='expand_business_knowledge';
const EXPAND_KNOWLEDGE_DEFINITION={
  name:EXPAND_KNOWLEDGE_TOOL,
  description:'Read the complete owner-provided information for this same business when the initial excerpt is insufficient, ambiguous, missing a relevant detail or policy, or conflicting. No external side effect.',
  input_schema:{type:'object',properties:{reason:{type:'string',enum:['missing_detail','conflicting_facts','broader_request','uncertain_match']}},required:['reason'],additionalProperties:false},
};

const HOTEL_LABELS={
 directions:'адреса як дістатися',check_in_time:'час заїзду',check_out_time:'час виїзду',
 parking:'паркування',breakfast:'сніданок',wifi:'Wi-Fi',pets_policy:'тварини',
 house_rules:'правила проживання',cancellation_policy:'скасування оплата',payment_methods:'способи оплати',
 amenities:'зручності послуги',contacts:'контакти',late_checkout:'пізній виїзд',
 early_checkin:'ранній заїзд',transfer:'трансфер',additional_info:'додатково',
};

const STOP=new Set('а і й та в у на до від по із з за для чи що як де коли це цей ця є не ні мене мені ми ви ваш ваша я у вас у нас про нащо можна будь ласка ще да и а но как где когда что это этот эта есть нет мне меня мы вы ваш ваша я пожалуйста можно ли на в у для по о от к из за the a an of in at and or to is are was be on for with do does can could would should is it you your i we our me please tell about what when where how'.split(' '));
const GROUPS=[
 ['price','cost','ціна','ціни','цін','вартість','коштує','ціною','прайс','тариф','цена','цены','стоимость','стоит','сколько','скільки','pricing','rates'],
 ['hours','schedule','opening','розклад','графік','години','працює','відчинено','зачинено','расписание','график','часы','работает','открыто','закрыто'],
 ['today','tomorrow','date','dates','day','сьогодні','завтра','післязавтра','дата','дати','дні','день','сегодня','послезавтра','даты','дни'],
 ['parking','парковка','паркінг','паркування','парковку','гараж','garage'],
 ['breakfast','сніданок','сніданки','сніданку','завтрак','завтраки','завтрака'],
 ['wifi','wi-fi','інтернет','интернет','internet'],
 ['pets','pet','animals','dog','dogs','cat','cats','тварини','тварин','собака','собаки','собакою','кіт','котом','животные','животных','собакой','кошка'],
 ['payment','pay','card','оплата','оплати','оплатити','оплатить','платіж','платеж','картка','карта','переказ','перевод'],
 ['cancellation','cancel','refund','скасування','скасувати','відміна','повернення','отмена','отменить','возврат','возвращение'],
 ['address','location','directions','адреса','адрес','знаходитесь','знаходиться','находитесь','расположение','локація'],
 ['appointment','appointments','book','booking','reservation','запис','записатися','бронювання','забронювати','записаться','бронь','забронировать'],
 ['delivery','shipping','доставка','доставки','доставити','доставить','самовивіз','самовывоз'],
 ['discount','discounts','offer','акція','акції','акция','акции','знижка','знижки','скидка','скидки'],
 ['manicure','манікюр','маникюр'], ['pedicure','педикюр','педікюр'],
 ['haircut','стрижка','стрижки','підстригти','подстричь'], ['massage','масаж','массаж'],
 ['room','rooms','номер','номери','номерів','номера','номеров','кімната','комната'],
 ['transfer','shuttle','трансфер','трансфера'],['pool','басейн','бассейн'],
];
const SYNONYMS=new Map();
for(const group of GROUPS) for(const word of group) SYNONYMS.set(word,new Set(group));
function terms(text){
 return [...new Set(String(text||'').toLowerCase().normalize('NFKC').replace(/ё/g,'е').match(/[\p{L}\p{N}][\p{L}\p{N}\p{M}-]*/gu)||[])]
  .filter(w=>w.length>=2&&!STOP.has(w)).slice(0,80);
}
const bytes=value=>Buffer.byteLength(JSON.stringify(value??{}),'utf8');
const textOf=value=>typeof value==='string'?value:JSON.stringify(value??'');
function messageText(message){
 if(typeof message?.content==='string')return message.content;
 return Array.isArray(message?.content)?message.content.filter(b=>b?.type==='text'&&typeof b.text==='string').map(b=>b.text).join(' '):'';
}
function related(word,vocabulary){
 if(vocabulary.has(word))return true;
 const alternatives=SYNONYMS.get(word);
 if(alternatives&&[...alternatives].some(w=>vocabulary.has(w)))return true;
 // Small inflection tolerance, not approximate fuzzy spelling across subjects.
 if(word.length>=5) for(const candidate of vocabulary){
  if(candidate.length>=5&&(candidate.startsWith(word.slice(0,-1))||word.startsWith(candidate.slice(0,-1)))) return true;
 }
 return false;
}
const CORE=/(?:політик|политик|policy|правил|rule|умов|услов|condition|оплат|payment|refund|повернен|возврат|скасув|отмен|cancel|безпек|безопас|safety|алерг|аллерг|allerg|протипоказ|contraindic|обмеж|огранич|restriction|контакт|contact|адрес|address|графік|график|schedule|hours|розклад|расписан|режим роб|режим раб|час заїзду|час виїзду|check.in|check.out|винят|исключен|exception|важлив|важн|important|попередж|warning|^додатков|^дополнит|^additional|зниж|скид|discount|акці|акци|promotion|сезон|season|holiday|свят|праздник|\bдата\b|\bdate\b)/iu;
const BROAD=/(?:всі|усі|все|весь|увесь|полный|повний|обзор|огляд|everything|all (?:services|products|offers|prices)|перелік|перечень|порівня|сравн|compare|будь-як|любой)/iu;
function getFields(info,businessType){
 if(!info||typeof info!=='object')return [];
 const raw=businessType==='hospitality'?info:info.fields;
 if(!raw||typeof raw!=='object'||Array.isArray(raw))return [];
 return Object.entries(raw).filter(([key,value])=>value!=null&&textOf(value).trim()&&
  (businessType!=='hospitality'||Object.hasOwn(HOTEL_LABELS,key)))
 .map(([key,value])=>{
   const label=businessType==='hospitality'?HOTEL_LABELS[key]:key;
   const labelTerms=new Set(terms(label+' '+key));
   const bodyTerms=new Set(termsForRecord(textOf(value)));
   return {key,label,value,labelTerms,bodyTerms,core:CORE.test(label+' '+key+' '+textOf(value))};
 });
}
function termsForRecord(text){
 // Index whole field, not only first N tokens. De-duplicate before signing.
 return [...new Set(String(text||'').toLowerCase().normalize('NFKC').replace(/ё/g,'е').match(/[\p{L}\p{N}][\p{L}\p{N}\p{M}-]*/gu)||[])]
  .filter(w=>w.length>=2&&!STOP.has(w));
}
function selectTenantKnowledge({hotelInfo=null,businessInfo=null,businessType='hospitality',history=[],enabled=true}={}){
 const source=businessType==='hospitality'?hotelInfo:businessInfo;
 const fields=getFields(source,businessType);
 const totalBytes=bytes(fields.map(f=>[f.key,f.value]));
 const full={mode:'full',hotelInfo,businessInfo,totalBytes,selectedBytes:totalBytes,omittedLabels:[]};
 if(!enabled||totalBytes<=FULL_CONTEXT_BYTES||fields.length<8)return full;
 const userMessages=history.filter(m=>m?.role==='user'&&messageText(m));
 const latest=messageText(userMessages.at(-1));
 // "Tomorrow?", "How much?" etc. depend on the conversation. Recent context
 // participates, but a broad or very ambiguous request gets every fact.
 const current=terms(latest);
 const recent=history.slice(-8).map(messageText).filter(Boolean).join(' ');
 if(!current.length||BROAD.test(latest))return full;
 const contextual=terms(recent);
 const ranked=fields.map(f=>{
  const currentLabel=current.filter(w=>related(w,f.labelTerms));
  const currentBody=current.filter(w=>related(w,f.bodyTerms));
  const context=contextual.filter(w=>related(w,f.labelTerms));
  const score=currentLabel.length*5+currentBody.length*2+context.length;
  return {...f,currentLabel,currentBody,context,score};
 }).sort((a,b)=>b.score-a.score);
 // Require strong direct evidence; weak cross-language matches, pronouns,
 // date-only queries, and "all available" intentionally keep full context.
 const best=ranked.find(f=>!f.core);
 if(!best||best.currentLabel.length===0||best.score<7||
   (best.currentLabel.length<2&&best.currentBody.length===0&&best.context.length<2))return full;
 const matched=ranked.filter(f=>f.score>=5&&(f.currentLabel.length||f.currentBody.length));
 // All plausibly related matches and business-wide safety/policy fields;
 // no truncating a selected price/condition/record halfway.
 const chosen=ranked.filter(f=>f.core||matched.includes(f));
 const covered=current.filter(w=>chosen.some(f=>related(w,f.labelTerms)||related(w,f.bodyTerms)));
 if(covered.length<Math.max(2,Math.ceil(current.length*.75))||chosen.length>MAX_SELECTED_FIELDS)return full;
 const selectedBytes=bytes(chosen.map(f=>[f.key,f.value]));
 const omitted=fields.filter(f=>!chosen.some(c=>c.key===f.key));
 if(!omitted.length||selectedBytes>TARGET_CONTEXT_BYTES||selectedBytes>=totalBytes*.75)return full;
 // Never leak fields via other table/source. The returned keys were loaded
 // before retrieval with property_id equality by getHotel/BusinessInfo.
 const selected=Object.fromEntries(chosen.map(f=>[f.key,f.value]));
 return {
   mode:'partial',hotelInfo:businessType==='hospitality'?selected:null,
   businessInfo:businessType==='hospitality'?null:{fields:selected},
   totalBytes,selectedBytes,omittedLabels:omitted.map(f=>f.label).slice(0,60),
 };
}

module.exports={selectTenantKnowledge,FULL_CONTEXT_BYTES,TARGET_CONTEXT_BYTES,EXPAND_KNOWLEDGE_TOOL,EXPAND_KNOWLEDGE_DEFINITION};
