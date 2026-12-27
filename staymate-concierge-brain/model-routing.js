'use strict';

const SONNET = 'claude-sonnet-5';
const HAIKU = 'claude-haiku-5-5';
const RATES = { [SONNET]: [2, 10], [HAIKU]: [0.1, 0.5] };

// Conservative route for a first rollout: ambiguous, state-changing and sensitive
// requests retain Sonnet. FAQ questions can use Haiku only when they are clearly routine.
const HARD = /брон|book|reserv|cancel|скасу|відмін|отмен|оплат|payment|refund|повернен|возврат|скарг|жалоб|complaint|термінов|urgent|emergency|безпек|security|медич|medical|лікар|доктор|запис|appointment|перенес|confirm|підтверд|подтверд|зниж|скид|discount|не працю|не работ|неправ|помил|ошиб|change|змін|измен|\bне\b|\bnot\b/iu;
const FAQ = /ціна|ціни|вартіст|кошту|скільки|сколько|цена|цены|стоим|price|cost|how much|адрес|address|де знаходит|где находит|where|годин|графік|график|розклад|schedule|hours|відчин|зачин|откры|закры|open|close|wifi|wi-fi|парку|parking|снідан|завтрак|breakfast|наяв|налич|available|контакт|contact|привіт|добрий день|здравствуйте|hello|^hi[!.? ]*$/iu;
function lastText(history) {
  for (let i=history.length-1;i>=0;i--) {
    const m=history[i];
    if(m.role !== 'user') continue;
    if(typeof m.content === 'string') return m.content.trim();
    if(Array.isArray(m.content)) {
      const text=m.content.filter(b=>b && b.type==='text').map(b=>b.text).join(' ').trim();
      if(text) return text;
    }
  }
  return '';
}
function chooseModel(history, { enabled=false }={}) {
  if(!enabled) return { model: SONNET, reason:'disabled' };
  const text=lastText(history);
  if(!text || text.length>300 || HARD.test(text) || !FAQ.test(text)) return {model:SONNET,reason:'complex_or_unknown'};
  // Do not downgrade in the middle of an unresolved transactional conversation.
  if(history.slice(-6).some(m=>m.role==='assistant' && Array.isArray(m.content) && m.content.some(b=>b&&b.type==='tool_use'&&b.name==='create_booking'))) return {model:SONNET,reason:'transaction_context'};
  return {model:HAIKU,reason:'routine_faq'};
}
function estimateUsage(model, usage) {
  if(!usage || !RATES[model]) return null;
  const [i,o]=RATES[model];
  const input=Number(usage.input_tokens||0), output=Number(usage.output_tokens||0);
  const read=Number(usage.cache_read_input_tokens||0), write=Number(usage.cache_creation_input_tokens||0);
  const extended=usage.cache_creation||{};
  const hour=Number(extended.ephemeral_1h_input_tokens||0);
  const cost=(input*i+output*o+read*i*.1+(write-hour)*i*1.25+hour*i*2)/1e6;
  return { model,input,output,cache_read:read,cache_write:write,estimated_usd:cost };
}
function stripOldThinking(messages) {
  return messages.map(m=>Array.isArray(m.content)?{...m,content:m.content.filter(b=>!b||!['thinking','redacted_thinking'].includes(b.type))}:m).filter(m=>!Array.isArray(m.content)||m.content.length>0);
}
module.exports = {SONNET,HAIKU,chooseModel,estimateUsage,stripOldThinking};
