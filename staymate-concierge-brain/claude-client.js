/* ============================================================
   StayAI — клієнт Claude API з підтримкою tool-calling
   Мультитенантна версія: runConciergeTurn приймає propertyId і
   propertyName, щоб системний промпт і всі інструменти працювали
   з даними конкретного готелю, а не одного захардкодженого.
   ============================================================ */

const { buildSystemPrompt } = require('./system-prompt');
const { getToolDefinitions, createTools } = require('./tools');
const { getHotelInfo } = require('./hotel-info');
const { getBusinessInfo } = require('./business-info');
const { toApiMessages } = require('./message-alternation');

const ANTHROPIC_API_URL = 'https://api.anthropic.com/v1/messages';
const { SONNET, HAIKU, chooseModel, estimateUsage, stripOldThinking, reasoningHandoffReason, ADVANCED_REASONING_TOOL, ADVANCED_REASONING_DEFINITION, HAIKU_ROUTING_PROMPT } = require('./model-routing');
const MAX_TOOL_ROUNDS = 5;
const INITIAL_MAX_TOKENS = 4096;
const RETRY_MAX_TOKENS = 8192;
const EMPTY_REPLY_FALLBACK = 'Вибачте, зараз не можу підготувати відповідь. Спробуйте, будь ласка, ще раз або зверніться до адміністратора.'; // запобіжник від нескінченного циклу викликів інструментів

async function callClaude(messages, { propertyName, businessType, hotelInfo, businessInfo, model = SONNET, routingEnabled = false, reason = 'legacy', channel }, maxTokens = INITIAL_MAX_TOKENS) {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    throw new Error('ANTHROPIC_API_KEY не встановлено в змінних середовища.');
  }

  const response = await fetch(ANTHROPIC_API_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify({
      model,
      max_tokens: maxTokens,
      ...(model === HAIKU ? { thinking: { type: 'disabled' } } : {}),
      ...(routingEnabled ? { cache_control: { type: 'ephemeral' } } : {}),
      system: buildSystemPrompt({ propertyName, businessType, hotelInfo, businessInfo }) + (model===HAIKU ? HAIKU_ROUTING_PROMPT : ''),
      tools: model===HAIKU ? [...getToolDefinitions(businessType),ADVANCED_REASONING_DEFINITION] : getToolDefinitions(businessType),
      messages,
    }),
  });

  if (!response.ok) {
    const errText = await response.text();
    throw new Error(`Anthropic API помилка ${response.status}: ${errText}`);
  }

  const result = await response.json();
  const usage = estimateUsage(model, result.usage);
  if (usage) console.info('[ai-usage]', JSON.stringify({ ...usage, reason, channel:['telegram','viber','whatsapp','instagram','messenger','website','test','phone'].includes(channel)?channel:'other' }));
  return result;
}

/**
 * Веде повний обмін з гостем, включно з виконанням tool-calls,
 * для конкретного готелю (property).
 * @param {Array} conversationHistory - масив повідомлень у форматі Claude API
 * @param {{ propertyId: string, propertyName: string, channel?: string, chatId?: string }} property
 *   channel/chatId — звідки прийшло це повідомлення (telegram/viber/whatsapp/
 *   instagram/messenger/website/test) — потрібні лише для того, щоб
 *   escalate_to_human зберіг, до якої саме розмови прив'язана ескалація
 *   (щоб власник міг відкрити її в кабінеті й відповісти гостю звідти).
 * @returns {Promise<{ replyText: string, updatedHistory: Array }>}
 */
async function runConciergeTurn(conversationHistory, property) {
  const { propertyId, propertyName, channel, chatId, businessType = 'hospitality' } = property;
  const toolImplementations = createTools(propertyId, channel, chatId, businessType);
  // hotel_info/business_facts are separate tables (see system-prompt.js) —
  // only fetch the one this account's business_type actually uses.
  const hotelInfo = businessType === 'hospitality' ? await getHotelInfo(propertyId) : null;
  const businessInfo = businessType === 'hospitality' ? null : await getBusinessInfo(propertyId);
  // `messages` keeps every field (e.g. from_owner, used only by the widget
  // and cabinet to style/display an owner's reply) and is what gets saved
  // back as the conversation's history. The Anthropic API rejects any
  // field on a message besides role/content, so each call sends a
  // stripped, alternation-normalized copy instead of `messages` itself.
  let messages = [...conversationHistory];
  const routingEnabled = process.env.STAYAI_MODEL_ROUTING === 'true';
  let { model, reason } = chooseModel(messages, { enabled: routingEnabled });
  // Prior completed turns may contain model-specific signatures. Keep all tool pairs;
  // remove only old thinking blocks before starting the new model's turn.
  let apiHistory = routingEnabled ? stripOldThinking(messages) : messages;
  let currentTurnStart = messages.length;
  for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
    let apiMessages = toApiMessages(routingEnabled ? [...apiHistory, ...messages.slice(currentTurnStart)] : messages);
    let data;
    try {
      data = await callClaude(apiMessages, { propertyName, businessType, hotelInfo, businessInfo, model, routingEnabled, reason, channel });
    } catch (err) {
      // Do not replay a request after a tool was executed. Only fall back on initial
      // Haiku request errors that indicate unavailable or incompatible model.
      if (model !== HAIKU || round !== 0 || !/Anthropic API .* (400|403|404):/.test(String(err.message))) throw err;
      model = SONNET; reason = 'haiku_unavailable';
      data = await callClaude(apiMessages, { propertyName, businessType, hotelInfo, businessInfo, model, routingEnabled, reason, channel });
    }

    let blocks = Array.isArray(data.content) ? data.content : [];
    let toolUseBlocks = blocks.filter(b => b && b.type === 'tool_use');
    let textBlocks = blocks.filter(b => b && b.type === 'text' && typeof b.text === 'string' && b.text.trim());

    // Claude Sonnet 5 uses adaptive thinking by default. A low max_tokens
    // limit can be exhausted by thinking before any reply text is emitted.
    // Retry once with a larger budget, without saving the incomplete turn.
    if (toolUseBlocks.length === 0 && textBlocks.length === 0 && data.stop_reason === 'max_tokens') {
      console.warn('[concierge] Claude exhausted output tokens before producing guest-visible content; retrying.');
      if (model === HAIKU && round === 0) { model = SONNET; reason = 'haiku_empty'; }
      data = await callClaude(apiMessages, { propertyName, businessType, hotelInfo, businessInfo, model, routingEnabled, reason, channel }, RETRY_MAX_TOKENS);
      blocks = Array.isArray(data.content) ? data.content : [];
      toolUseBlocks = blocks.filter(b => b && b.type === 'tool_use');
      textBlocks = blocks.filter(b => b && b.type === 'text' && typeof b.text === 'string' && b.text.trim());
    }

    // Haiku requests the stronger model only when the full message/history
    // needs more reasoning. Every non-read-only tool is also guarded here.
    // Discard the unexecuted Haiku proposal completely, retaining prior
    // read-only tool results, and never persist private routing tool calls.
    const handoffReason=model===HAIKU && reasoningHandoffReason(toolUseBlocks);
    if(handoffReason) {
      model = SONNET; reason = handoffReason;
      data = await callClaude(apiMessages, { propertyName, businessType, hotelInfo, businessInfo, model, routingEnabled, reason, channel });
      blocks = Array.isArray(data.content) ? data.content : [];
      toolUseBlocks = blocks.filter(b => b && b.type === 'tool_use');
      textBlocks = blocks.filter(b => b && b.type === 'text' && typeof b.text === 'string' && b.text.trim());
    }

    if(toolUseBlocks.some(b=>b.name===ADVANCED_REASONING_TOOL)){
      // Sonnet is not given this tool. A malformed response must never
      // persist the internal tool request or execute anything in that response.
      messages.push({role:'assistant',content:EMPTY_REPLY_FALLBACK});
      return {replyText:EMPTY_REPLY_FALLBACK,updatedHistory:messages};
    }

    // Never silently send an empty Instagram/Messenger/WhatsApp reply or save
    // an assistant message containing only hidden thinking blocks.
    if (toolUseBlocks.length === 0 && textBlocks.length === 0) {
      console.error('[concierge] Claude returned no usable text/tool call:', { stopReason: data.stop_reason || null });
      messages.push({ role: 'assistant', content: EMPTY_REPLY_FALLBACK });
      return { replyText: EMPTY_REPLY_FALLBACK, updatedHistory: messages };
    }

    if (toolUseBlocks.length === 0) {
      const replyText = textBlocks.map(b => b.text).join('\n');
      messages.push({ role: 'assistant', content: data.content });
      return { replyText, updatedHistory: messages };
    }

    messages.push({ role: 'assistant', content: data.content });

    const toolResults = [];
    for (const block of toolUseBlocks) {
      const impl = block.name!==ADVANCED_REASONING_TOOL && Object.hasOwn(toolImplementations,block.name) ? toolImplementations[block.name] : null;
      let resultPayload;
      try {
        resultPayload = impl ? await impl(block.input) : { error: `Невідомий інструмент: ${block.name}` };
      } catch (err) {
        resultPayload = { error: String(err.message || err) };
      }
      toolResults.push({
        type: 'tool_result',
        tool_use_id: block.id,
        content: JSON.stringify(resultPayload),
      });
    }

    messages.push({ role: 'user', content: toolResults });
  }

  throw new Error('Перевищено ліміт викликів інструментів за один хід розмови.');
}

module.exports = { runConciergeTurn };
