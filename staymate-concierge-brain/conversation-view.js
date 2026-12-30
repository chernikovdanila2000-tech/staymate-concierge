'use strict';

/* Turns stored conversations (Claude API message format, see conversations.js)
   into what the owner's cabinet shows: only the words people actually saw —
   no tool calls, tool results or hidden reasoning. */

const PREVIEW_LENGTH = 140;

function messageText(message) {
  if (!message) return '';
  const { content } = message;
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  return content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join(' ')
    .trim();
}

function visibleMessages(messages) {
  if (!Array.isArray(messages)) return [];
  const out = [];
  for (const message of messages) {
    if (!message || (message.role !== 'user' && message.role !== 'assistant')) continue;
    const text = messageText(message);
    if (!text) continue;
    const from = message.role === 'user' ? 'guest' : (message.from_owner ? 'owner' : 'bot');
    out.push({ from, text });
  }
  return out;
}

function summarizeConversation(row) {
  const visible = visibleMessages(row && row.messages);
  const last = visible[visible.length - 1];
  const preview = last
    ? (last.text.length > PREVIEW_LENGTH ? last.text.slice(0, PREVIEW_LENGTH - 1) + '…' : last.text)
    : '';
  return {
    channel: row.channel || null,
    chatId: row.chat_id == null ? null : String(row.chat_id),
    updatedAt: row.updated_at || null,
    count: visible.length,
    preview,
    lastFrom: last ? last.from : null,
  };
}

function summarizeConversations(rows) {
  return (Array.isArray(rows) ? rows : [])
    .map(summarizeConversation)
    .filter((c) => c.count > 0 && c.channel && c.chatId);
}

module.exports = { messageText, visibleMessages, summarizeConversation, summarizeConversations, PREVIEW_LENGTH };
