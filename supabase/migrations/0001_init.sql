-- Second Brain: общая база знаний + личные хранилища пользователей.
-- Запись документов идёт только через edge-функцию `mcp` (она режет текст на
-- фрагменты и считает эмбеддинги), поэтому у роли authenticated нет INSERT/UPDATE
-- на documents и chunks: только чтение и удаление в рамках RLS.

create extension if not exists vector with schema extensions;
create extension if not exists pgcrypto with schema extensions;

create schema if not exists private;

-- ---------------------------------------------------------------------------
-- Таблицы
-- ---------------------------------------------------------------------------

create type public.space_kind as enum ('personal', 'shared');
create type public.space_role as enum ('reader', 'editor', 'admin'); -- порядок важен: reader < editor < admin

create table public.profiles (
  id uuid primary key references auth.users (id) on delete cascade,
  display_name text,
  created_at timestamptz not null default now()
);

create table public.spaces (
  id uuid primary key default gen_random_uuid(),
  kind public.space_kind not null,
  owner_id uuid references auth.users (id) on delete cascade,
  name text not null check (char_length(name) between 1 and 200),
  created_at timestamptz not null default now(),
  constraint personal_has_owner check ((kind = 'personal') = (owner_id is not null))
);
create unique index spaces_one_personal_per_user on public.spaces (owner_id) where kind = 'personal';

create table public.space_members (
  space_id uuid not null references public.spaces (id) on delete cascade,
  user_id uuid not null references auth.users (id) on delete cascade,
  role public.space_role not null default 'reader',
  created_at timestamptz not null default now(),
  primary key (space_id, user_id)
);
create index space_members_user_idx on public.space_members (user_id);

create table public.documents (
  id uuid primary key default gen_random_uuid(),
  space_id uuid not null references public.spaces (id) on delete cascade,
  title text not null check (char_length(title) between 1 and 500),
  content text not null,
  source text not null default 'manual' check (source in ('manual', 'agent', 'gdrive', 'yadisk')),
  source_ref text,
  metadata jsonb not null default '{}'::jsonb,
  created_by uuid references auth.users (id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint documents_source_ref_unique unique (space_id, source, source_ref)
);
create index documents_space_idx on public.documents (space_id, updated_at desc);

create table public.chunks (
  id bigint generated always as identity primary key,
  document_id uuid not null references public.documents (id) on delete cascade,
  space_id uuid not null references public.spaces (id) on delete cascade,
  chunk_index int not null,
  content text not null,
  embedding extensions.vector(1536),
  fts tsvector generated always as (to_tsvector('russian', content)) stored
);
create index chunks_document_idx on public.chunks (document_id);
create index chunks_space_idx on public.chunks (space_id);
create index chunks_fts_idx on public.chunks using gin (fts);
create index chunks_embedding_idx on public.chunks using hnsw (embedding extensions.vector_cosine_ops);

-- Токены, с которыми агенты ходят в MCP-сервер. Хранится только SHA-256 хеш.
create table public.api_tokens (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  name text not null check (char_length(name) between 1 and 100),
  token_hash text not null unique,
  created_at timestamptz not null default now(),
  last_used_at timestamptz,
  revoked_at timestamptz
);
create index api_tokens_user_idx on public.api_tokens (user_id);

-- Общая база знаний: одна, с фиксированным id.
insert into public.spaces (id, kind, owner_id, name)
values ('00000000-0000-0000-0000-000000000001', 'shared', null, 'Общая база знаний');

-- ---------------------------------------------------------------------------
-- Права доступа (RLS)
-- ---------------------------------------------------------------------------

create function private.space_role_of(p_space_id uuid, p_user_id uuid)
returns public.space_role
language sql stable security definer set search_path = ''
as $$
  select m.role from public.space_members m
  where m.space_id = p_space_id and m.user_id = p_user_id;
$$;
revoke all on function private.space_role_of(uuid, uuid) from public;
grant usage on schema private to authenticated, service_role;
grant execute on function private.space_role_of(uuid, uuid) to authenticated, service_role;

alter table public.profiles enable row level security;
alter table public.spaces enable row level security;
alter table public.space_members enable row level security;
alter table public.documents enable row level security;
alter table public.chunks enable row level security;
alter table public.api_tokens enable row level security;

revoke all on public.profiles, public.spaces, public.space_members,
  public.documents, public.chunks, public.api_tokens from anon, authenticated;

grant select, update (display_name) on public.profiles to authenticated;
grant select on public.spaces, public.space_members, public.chunks to authenticated;
grant select, delete on public.documents to authenticated;
grant select (id, user_id, name, created_at, last_used_at, revoked_at), delete
  on public.api_tokens to authenticated;

create policy profiles_select_own on public.profiles for select to authenticated
  using (id = (select auth.uid()));
create policy profiles_update_own on public.profiles for update to authenticated
  using (id = (select auth.uid())) with check (id = (select auth.uid()));

create policy spaces_select_member on public.spaces for select to authenticated
  using (private.space_role_of(id, (select auth.uid())) is not null);

create policy members_select_own on public.space_members for select to authenticated
  using (user_id = (select auth.uid()));

create policy documents_select_member on public.documents for select to authenticated
  using (private.space_role_of(space_id, (select auth.uid())) is not null);
create policy documents_delete_editor on public.documents for delete to authenticated
  using (private.space_role_of(space_id, (select auth.uid())) >= 'editor');

create policy chunks_select_member on public.chunks for select to authenticated
  using (private.space_role_of(space_id, (select auth.uid())) is not null);

create policy tokens_select_own on public.api_tokens for select to authenticated
  using (user_id = (select auth.uid()));
create policy tokens_delete_own on public.api_tokens for delete to authenticated
  using (user_id = (select auth.uid()));

-- ---------------------------------------------------------------------------
-- Регистрация: профиль + личное хранилище + доступ к общей базе
-- ---------------------------------------------------------------------------

create function private.handle_new_user()
returns trigger
language plpgsql security definer set search_path = ''
as $$
declare
  v_shared constant uuid := '00000000-0000-0000-0000-000000000001';
  v_space uuid;
  v_first boolean;
begin
  insert into public.profiles (id, display_name)
  values (new.id, left(coalesce(new.raw_user_meta_data ->> 'display_name', split_part(new.email, '@', 1)), 100));

  insert into public.spaces (kind, owner_id, name)
  values ('personal', new.id, 'Личное хранилище')
  returning id into v_space;

  insert into public.space_members (space_id, user_id, role) values (v_space, new.id, 'admin');

  -- Первый зарегистрированный становится администратором общей базы, остальные редакторами.
  select not exists (select 1 from public.space_members m where m.space_id = v_shared) into v_first;
  insert into public.space_members (space_id, user_id, role)
  values (v_shared, new.id, case when v_first then 'admin' else 'editor' end::public.space_role);

  return new;
end;
$$;
revoke all on function private.handle_new_user() from public;

create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function private.handle_new_user();

-- ---------------------------------------------------------------------------
-- Выпуск токена для агента. Открытый токен возвращается один раз.
-- ---------------------------------------------------------------------------

create function public.create_api_token(p_name text)
returns text
language plpgsql security definer set search_path = ''
as $$
declare
  v_user uuid := auth.uid();
  v_token text;
begin
  if v_user is null then
    raise exception 'not authenticated';
  end if;
  if (select count(*) from public.api_tokens t where t.user_id = v_user and t.revoked_at is null) >= 20 then
    raise exception 'token limit reached';
  end if;
  v_token := 'sbr_' || encode(extensions.gen_random_bytes(32), 'hex');
  insert into public.api_tokens (user_id, name, token_hash)
  values (v_user, p_name, encode(sha256(convert_to(v_token, 'UTF8')), 'hex'));
  return v_token;
end;
$$;
revoke all on function public.create_api_token(text) from public, anon;
grant execute on function public.create_api_token(text) to authenticated;

-- ---------------------------------------------------------------------------
-- Функции для MCP-сервера. Вызываются только с service_role; доступ к
-- пространствам проверяется по p_user_id внутри каждой функции.
-- ---------------------------------------------------------------------------

create function public.agent_resolve_token(p_token_hash text)
returns uuid
language sql volatile set search_path = ''
as $$
  update public.api_tokens t set last_used_at = now()
  where t.token_hash = p_token_hash and t.revoked_at is null
  returning t.user_id;
$$;

create function public.agent_list_spaces(p_user_id uuid)
returns table (id uuid, name text, kind public.space_kind, role public.space_role, documents bigint)
language sql stable set search_path = ''
as $$
  select s.id, s.name, s.kind, m.role,
         (select count(*) from public.documents d where d.space_id = s.id)
  from public.space_members m
  join public.spaces s on s.id = m.space_id
  where m.user_id = p_user_id
  order by s.kind, s.name;
$$;

create function public.agent_search(
  p_user_id uuid,
  p_query text,
  p_embedding text default null,
  p_space_id uuid default null,
  p_limit int default 8
)
returns table (document_id uuid, title text, space_id uuid, space_name text, chunk text, score double precision)
language sql stable set search_path = ''
as $$
  with allowed as (
    select m.space_id as sid from public.space_members m
    where m.user_id = p_user_id and (p_space_id is null or m.space_id = p_space_id)
  ),
  q as (
    -- Слова запроса объединяются через ИЛИ: вопрос на естественном языке
    -- не обязан содержать все слова фрагмента. Порядок задаёт ранжирование.
    select replace(plainto_tsquery('russian', p_query)::text, '&', '|')::tsquery as tsq,
           p_embedding::extensions.vector(1536) as emb
  ),
  fts as (
    select c.id, row_number() over (order by ts_rank_cd(c.fts, q.tsq) desc) as rn
    from public.chunks c cross join q
    where c.space_id in (select a.sid from allowed a) and c.fts @@ q.tsq
    order by ts_rank_cd(c.fts, q.tsq) desc
    limit 40
  ),
  vec as (
    select c.id, row_number() over (order by c.embedding operator(extensions.<=>) q.emb) as rn
    from public.chunks c cross join q
    where q.emb is not null and c.embedding is not null
      and c.space_id in (select a.sid from allowed a)
    order by c.embedding operator(extensions.<=>) q.emb
    limit 40
  ),
  merged as (
    select u.id, sum(1.0 / (60 + u.rn)) as score
    from (select * from fts union all select * from vec) u
    group by u.id
  )
  select d.id, d.title, s.id, s.name, c.content, m.score::double precision
  from merged m
  join public.chunks c on c.id = m.id
  join public.documents d on d.id = c.document_id
  join public.spaces s on s.id = d.space_id
  order by m.score desc
  limit least(greatest(p_limit, 1), 30);
$$;

create function public.agent_save_document(
  p_user_id uuid,
  p_title text,
  p_content text,
  p_chunks jsonb,
  p_space_id uuid default null,
  p_source text default 'agent',
  p_source_ref text default null,
  p_document_id uuid default null
)
returns uuid
language plpgsql volatile set search_path = ''
as $$
declare
  v_space uuid := p_space_id;
  v_doc uuid;
begin
  if p_document_id is not null then
    select d.space_id into v_space from public.documents d where d.id = p_document_id;
    if v_space is null then
      raise exception 'document not found';
    end if;
  elsif v_space is null then
    select s.id into v_space from public.spaces s where s.owner_id = p_user_id and s.kind = 'personal';
  end if;

  if coalesce(private.space_role_of(v_space, p_user_id) >= 'editor', false) is not true then
    raise exception 'no write access to this space';
  end if;

  if p_document_id is not null then
    update public.documents d
    set title = p_title, content = p_content, updated_at = now()
    where d.id = p_document_id
    returning d.id into v_doc;
  else
    insert into public.documents (space_id, title, content, source, source_ref, created_by)
    values (v_space, p_title, p_content, p_source, p_source_ref, p_user_id)
    on conflict on constraint documents_source_ref_unique
    do update set title = excluded.title, content = excluded.content, updated_at = now()
    returning id into v_doc;
  end if;

  delete from public.chunks c where c.document_id = v_doc;

  insert into public.chunks (document_id, space_id, chunk_index, content, embedding)
  select v_doc, v_space, (e.ord - 1)::int, e.item ->> 'content',
         (e.item ->> 'embedding')::extensions.vector(1536)
  from jsonb_array_elements(p_chunks) with ordinality as e(item, ord);

  return v_doc;
end;
$$;

create function public.agent_get_document(p_user_id uuid, p_document_id uuid)
returns table (id uuid, title text, content text, space_id uuid, space_name text, source text, updated_at timestamptz)
language sql stable set search_path = ''
as $$
  select d.id, d.title, d.content, s.id, s.name, d.source, d.updated_at
  from public.documents d
  join public.spaces s on s.id = d.space_id
  where d.id = p_document_id
    and private.space_role_of(d.space_id, p_user_id) is not null;
$$;

create function public.agent_list_documents(p_user_id uuid, p_space_id uuid default null, p_limit int default 30)
returns table (id uuid, title text, space_id uuid, space_name text, source text, updated_at timestamptz)
language sql stable set search_path = ''
as $$
  select d.id, d.title, s.id, s.name, d.source, d.updated_at
  from public.documents d
  join public.spaces s on s.id = d.space_id
  join public.space_members m on m.space_id = d.space_id and m.user_id = p_user_id
  where p_space_id is null or d.space_id = p_space_id
  order by d.updated_at desc
  limit least(greatest(p_limit, 1), 100);
$$;

revoke all on function
  public.agent_resolve_token(text),
  public.agent_list_spaces(uuid),
  public.agent_search(uuid, text, text, uuid, int),
  public.agent_save_document(uuid, text, text, jsonb, uuid, text, text, uuid),
  public.agent_get_document(uuid, uuid),
  public.agent_list_documents(uuid, uuid, int)
from public, anon, authenticated;

grant execute on function
  public.agent_resolve_token(text),
  public.agent_list_spaces(uuid),
  public.agent_search(uuid, text, text, uuid, int),
  public.agent_save_document(uuid, text, text, jsonb, uuid, text, text, uuid),
  public.agent_get_document(uuid, uuid),
  public.agent_list_documents(uuid, uuid, int)
to service_role;
