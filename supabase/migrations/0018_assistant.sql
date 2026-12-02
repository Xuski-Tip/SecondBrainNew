-- Ассистент на сайте: отвечает на вопрос текстом по материалам базы и показывает, на что опирался.
--
-- Материалы для ответа подбирают те же функции, что и поиск (agent_search), и новая assist_chunks:
-- обе проверяют права через private.doc_open, поэтому в ответ не попадёт текст из закрытого человеку раздела.
-- Диалоги личные: человек видит только свои, запись в них идёт только через серверную функцию `assist`.

create table public.chats (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  title text not null check (char_length(title) between 1 and 200),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index chats_user_idx on public.chats (user_id, updated_at desc);

create table public.chat_messages (
  id bigint generated always as identity primary key,
  chat_id uuid not null references public.chats (id) on delete cascade,
  role text not null check (role in ('user', 'assistant')),
  content text not null check (char_length(content) <= 40000),
  -- Материалы, по которым дан ответ: [{"n": 1, "id": "...", "title": "...", "source": "...", "section_id": 3, "at": "..."}]
  sources jsonb not null default '[]'::jsonb,
  created_at timestamptz not null default now()
);
create index chat_messages_chat_idx on public.chat_messages (chat_id, id);

alter table public.chats enable row level security;
alter table public.chat_messages enable row level security;
revoke all on public.chats, public.chat_messages from anon, authenticated;
grant select, delete on public.chats to authenticated;
grant select on public.chat_messages to authenticated;

create policy chats_select_own on public.chats for select to authenticated
  using (user_id = (select auth.uid()));
-- Свой диалог человек может удалить; сообщения уходят вместе с ним.
create policy chats_delete_own on public.chats for delete to authenticated
  using (user_id = (select auth.uid()));
create policy chat_messages_select_own on public.chat_messages for select to authenticated
  using (exists (select 1 from public.chats c where c.id = chat_id and c.user_id = (select auth.uid())));

-- Начало хода: проверяет, что человек в общей базе и не превысил суточный предел, заводит диалог или
-- находит свой, записывает вопрос и возвращает предыдущие реплики для контекста.
create function public.assist_begin(p_user_id uuid, p_chat_id uuid, p_message text)
returns jsonb language plpgsql volatile set search_path = '' as $$
declare
  v_chat uuid := p_chat_id;
  v_history jsonb;
begin
  if private.space_role_of('00000000-0000-0000-0000-000000000001', p_user_id) is null then
    raise exception 'not a member';
  end if;
  if (select count(*) from public.chat_messages m join public.chats c on c.id = m.chat_id
      where c.user_id = p_user_id and m.role = 'user' and m.created_at > now() - interval '24 hours') >= 300 then
    raise exception 'daily limit';
  end if;

  if v_chat is null then
    insert into public.chats (user_id, title)
    values (p_user_id, left(regexp_replace(btrim(p_message), '\s+', ' ', 'g'), 80))
    returning id into v_chat;
  elsif not exists (select 1 from public.chats c where c.id = v_chat and c.user_id = p_user_id) then
    raise exception 'chat not found';
  end if;

  select coalesce(jsonb_agg(jsonb_build_object('role', h.role, 'content', left(h.content, 2000)) order by h.id), '[]'::jsonb)
  into v_history
  from (select m.id, m.role, m.content from public.chat_messages m where m.chat_id = v_chat order by m.id desc limit 8) h;

  insert into public.chat_messages (chat_id, role, content) values (v_chat, 'user', p_message);
  update public.chats c set updated_at = now() where c.id = v_chat;
  return jsonb_build_object('chat_id', v_chat, 'history', v_history);
end;
$$;

create function public.assist_finish(p_user_id uuid, p_chat_id uuid, p_content text, p_sources jsonb)
returns bigint language plpgsql volatile set search_path = '' as $$
declare
  v_id bigint;
begin
  if not exists (select 1 from public.chats c where c.id = p_chat_id and c.user_id = p_user_id) then
    raise exception 'chat not found';
  end if;
  insert into public.chat_messages (chat_id, role, content, sources)
  values (p_chat_id, 'assistant', left(p_content, 40000), coalesce(p_sources, '[]'::jsonb))
  returning id into v_id;
  update public.chats c set updated_at = now() where c.id = p_chat_id;
  return v_id;
end;
$$;

-- Лучшие по запросу фрагменты выбранных записей. Запись из закрытого раздела не отдаётся,
-- даже если её идентификатор передан: права проверяются здесь, а не у вызывающего.
create function public.assist_chunks(p_user_id uuid, p_document_ids uuid[], p_query text, p_per_doc int default 3)
returns table (document_id uuid, chunk_index int, content text)
language sql stable set search_path = '' as $$
  select x.document_id, x.chunk_index, x.content
  from (
    select c.document_id, c.chunk_index, c.content,
           row_number() over (partition by c.document_id order by ts_rank_cd(c.fts, q.tsq) desc, c.chunk_index) as rn
    from public.chunks c
    join public.documents d on d.id = c.document_id
    cross join (select replace(plainto_tsquery('russian', p_query)::text, '&', '|')::tsquery as tsq) q
    where c.document_id = any (p_document_ids)
      and private.doc_open(d.space_id, d.section_id, d.created_by, p_user_id)
  ) x
  where x.rn <= least(greatest(p_per_doc, 1), 5)
  order by x.document_id, x.chunk_index;
$$;

-- Раздел найденных записей: поиск его не возвращает, а в списке источников он нужен.
create function public.assist_sections(p_user_id uuid, p_document_ids uuid[])
returns table (document_id uuid, section_id smallint)
language sql stable set search_path = '' as $$
  select d.id, d.section_id from public.documents d
  where d.id = any (p_document_ids)
    and private.doc_open(d.space_id, d.section_id, d.created_by, p_user_id);
$$;

revoke all on function
  public.assist_begin(uuid, uuid, text),
  public.assist_finish(uuid, uuid, text, jsonb),
  public.assist_chunks(uuid, uuid[], text, int),
  public.assist_sections(uuid, uuid[])
from public, anon, authenticated;

grant execute on function
  public.assist_begin(uuid, uuid, text),
  public.assist_finish(uuid, uuid, text, jsonb),
  public.assist_chunks(uuid, uuid[], text, int),
  public.assist_sections(uuid, uuid[])
to service_role;
