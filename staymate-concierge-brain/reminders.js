'use strict';

/* Owner-written reminders that the business's own bot sends to a customer
   at a chosen time. Only channels where a bot may write first to someone who
   has already started a chat with it (Telegram, Viber) are allowed —
   Instagram, Messenger and WhatsApp limit business-initiated messages. */

const REMINDER_CHANNELS = ['telegram', 'viber'];
const MAX_TEXT = 1000;
const MAX_AHEAD_MS = 366 * 24 * 60 * 60 * 1000;
const PAST_GRACE_MS = 60 * 1000;
const MISSING_TABLE = '42P01';

function validateReminderInput(input, now = new Date()) {
  const channel = String(input && input.channel || '');
  if (!REMINDER_CHANNELS.includes(channel)) return { ok: false, error: 'Нагадування можна надсилати лише в Telegram або Viber.' };
  const chatId = String(input.chatId == null ? '' : input.chatId).trim();
  if (!chatId || chatId.length > 128) return { ok: false, error: 'Оберіть клієнта.' };
  const text = String(input.text || '').trim();
  if (!text) return { ok: false, error: 'Напишіть текст нагадування.' };
  if (text.length > MAX_TEXT) return { ok: false, error: `Текст задовгий — до ${MAX_TEXT} символів.` };
  const sendAt = new Date(input.sendAt);
  if (!input.sendAt || Number.isNaN(sendAt.getTime())) return { ok: false, error: 'Вкажіть дату й час.' };
  if (sendAt.getTime() < now.getTime() - PAST_GRACE_MS) return { ok: false, error: 'Цей час уже минув.' };
  if (sendAt.getTime() > now.getTime() + MAX_AHEAD_MS) return { ok: false, error: 'Можна запланувати не більше ніж на рік уперед.' };
  return { ok: true, value: { channel, chatId, text, sendAt: sendAt.toISOString() } };
}

function shortError(error) {
  const message = String(error && error.message || error || 'Помилка відправки');
  return message.slice(0, 300);
}

/* One pass of the scheduler. `repo` hides the database; `claim` must be
   atomic (scheduled -> sending) so two server instances never send the same
   reminder twice. */
async function runDueReminders({ repo, send, canSend, onSent, now = new Date(), limit = 25 }) {
  const due = await repo.listDue(now.toISOString(), limit);
  const results = [];
  for (const reminder of due) {
    const claimed = await repo.claim(reminder.id);
    if (!claimed) continue;
    try {
      if (canSend && !(await canSend(reminder.property_id))) {
        await repo.markFailed(reminder.id, 'Підписка неактивна — нагадування не надіслано.');
        results.push({ id: reminder.id, status: 'failed' });
        continue;
      }
      await send(reminder.property_id, reminder.channel, reminder.chat_id, reminder.text);
      await repo.markSent(reminder.id, new Date().toISOString());
      results.push({ id: reminder.id, status: 'sent' });
      if (onSent) {
        try { await onSent(reminder); } catch (error) { /* history is best-effort */ }
      }
    } catch (error) {
      await repo.markFailed(reminder.id, shortError(error));
      results.push({ id: reminder.id, status: 'failed' });
    }
  }
  return results;
}

function createSupabaseReminderRepo(supabase) {
  return {
    async listDue(nowIso, limit) {
      const { data, error } = await supabase
        .from('reminders')
        .select('id, property_id, channel, chat_id, text')
        .eq('status', 'scheduled')
        .lte('send_at', nowIso)
        .order('send_at', { ascending: true })
        .limit(limit);
      if (error) throw error;
      return data || [];
    },
    async claim(id) {
      const { data, error } = await supabase
        .from('reminders')
        .update({ status: 'sending' })
        .eq('id', id)
        .eq('status', 'scheduled')
        .select('id');
      if (error) throw error;
      return Array.isArray(data) && data.length > 0;
    },
    async markSent(id, sentAt) {
      await supabase.from('reminders').update({ status: 'sent', sent_at: sentAt, error: null }).eq('id', id);
    },
    async markFailed(id, message) {
      await supabase.from('reminders').update({ status: 'failed', error: message }).eq('id', id);
    },
  };
}

module.exports = {
  REMINDER_CHANNELS, MAX_TEXT, MISSING_TABLE,
  validateReminderInput, runDueReminders, createSupabaseReminderRepo,
};
