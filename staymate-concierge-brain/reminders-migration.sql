-- StayAI: нагадування клієнтам (вкладка «Нагадування» в кабінеті)
-- і імена клієнтів з Telegram/Viber, щоб власник бачив, кому пише.
-- Виконати один раз у Supabase → SQL Editor → Run.

create table if not exists reminders (
  id uuid primary key default gen_random_uuid(),
  property_id text not null references properties(property_id) on delete cascade,
  channel text not null check (channel in ('telegram', 'viber')),
  chat_id text not null,
  text text not null check (char_length(text) between 1 and 1000),
  send_at timestamptz not null,
  status text not null default 'scheduled' check (status in ('scheduled', 'sending', 'sent', 'failed', 'cancelled')),
  sent_at timestamptz,
  error text,
  created_at timestamptz default now()
);

create index if not exists reminders_due_idx on reminders (status, send_at);
create index if not exists reminders_property_idx on reminders (property_id, send_at desc);

alter table reminders enable row level security;
-- Пише сервер (service_role обходить RLS); власник може лише читати свої.
drop policy if exists "Owners can view their own reminders" on reminders;
create policy "Owners can view their own reminders"
  on reminders for select
  using (property_id in (select property_id from properties where owner_id = auth.uid()));

create table if not exists chat_contacts (
  property_id text not null references properties(property_id) on delete cascade,
  channel text not null,
  chat_id text not null,
  name text,
  updated_at timestamptz default now(),
  primary key (property_id, channel, chat_id)
);

alter table chat_contacts enable row level security;
drop policy if exists "Owners can view their own chat contacts" on chat_contacts;
create policy "Owners can view their own chat contacts"
  on chat_contacts for select
  using (property_id in (select property_id from properties where owner_id = auth.uid()));
