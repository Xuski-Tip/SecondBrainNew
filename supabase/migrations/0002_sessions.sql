-- Этап 1: записи сессий из Claude Code / Codex и проекты.
-- Сессия хранится как документ в общей базе знаний (source = 'claude_code' | 'codex'),
-- поэтому поиск, права и MCP-инструменты работают с ней без изменений.

create table public.projects (
  id uuid primary key default gen_random_uuid(),
  -- Ключ одинаков у всех участников: адрес git-репозитория, а если его нет — имя папки.
  key text not null unique check (char_length(key) between 1 and 300),
  name text not null check (char_length(name) between 1 and 200),
  created_at timestamptz not null default now()
);

alter table public.projects enable row level security;
revoke all on public.projects from anon, authenticated;
grant select on public.projects to authenticated;
create policy projects_select_team on public.projects for select to authenticated
  using (private.space_role_of('00000000-0000-0000-0000-000000000001', (select auth.uid())) is not null);

alter table public.documents
  add column project_id uuid references public.projects (id) on delete set null,
  add column started_at timestamptz,
  add column last_activity_at timestamptz;
create index documents_project_idx on public.documents (project_id, last_activity_at desc);

alter table public.documents drop constraint documents_source_check;
alter table public.documents add constraint documents_source_check
  check (source in ('manual', 'agent', 'gdrive', 'yadisk', 'claude_code', 'codex', 'github', 'gmail', 'notion'));

-- Приём записи от сборщика. Вызывается только edge-функцией `ingest` (service_role).
create function public.agent_ingest_record(
  p_user_id uuid,
  p_source text,
  p_external_id text,
  p_title text,
  p_content text,
  p_chunks jsonb,
  p_project_key text,
  p_project_name text,
  p_started_at timestamptz,
  p_last_activity_at timestamptz,
  p_metadata jsonb default '{}'::jsonb
)
returns uuid
language plpgsql volatile set search_path = ''
as $$
declare
  v_shared constant uuid := '00000000-0000-0000-0000-000000000001';
  v_project uuid;
  v_doc uuid;
  v_owner uuid;
begin
  if coalesce(private.space_role_of(v_shared, p_user_id) >= 'editor', false) is not true then
    raise exception 'no write access to this space';
  end if;

  if p_project_key is not null then
    insert into public.projects as p (key, name) values (p_project_key, p_project_name)
    on conflict (key) do update set name = p.name
    returning p.id into v_project;
  end if;

  select d.id, d.created_by into v_doc, v_owner
  from public.documents d
  where d.space_id = v_shared and d.source = p_source and d.source_ref = p_external_id;

  -- Повторная отправка обновляет запись, но только свою: чужую сессию перезаписать нельзя.
  if v_doc is not null and v_owner is distinct from p_user_id then
    raise exception 'record belongs to another user';
  end if;

  if v_doc is null then
    insert into public.documents
      (space_id, title, content, source, source_ref, metadata, created_by, project_id, started_at, last_activity_at)
    values
      (v_shared, p_title, p_content, p_source, p_external_id, p_metadata, p_user_id, v_project, p_started_at, p_last_activity_at)
    returning id into v_doc;
  else
    update public.documents d
    set title = p_title, content = p_content, metadata = p_metadata, project_id = v_project,
        started_at = p_started_at, last_activity_at = p_last_activity_at, updated_at = now()
    where d.id = v_doc;
  end if;

  delete from public.chunks c where c.document_id = v_doc;
  insert into public.chunks (document_id, space_id, chunk_index, content)
  select v_doc, v_shared, (e.ord - 1)::int, e.item ->> 'content'
  from jsonb_array_elements(p_chunks) with ordinality as e(item, ord);

  return v_doc;
end;
$$;
revoke all on function public.agent_ingest_record(uuid, text, text, text, text, jsonb, text, text, timestamptz, timestamptz, jsonb)
  from public, anon, authenticated;
grant execute on function public.agent_ingest_record(uuid, text, text, text, text, jsonb, text, text, timestamptz, timestamptz, jsonb)
  to service_role;

-- Поиск: один лучший фрагмент на документ, поправка на свежесть (вес падает вдвое
-- каждые 120 дней), в ответе — проект, источник и дата последней активности.
drop function public.agent_search(uuid, text, text, uuid, int);

create function public.agent_search(
  p_user_id uuid,
  p_query text,
  p_embedding text default null,
  p_space_id uuid default null,
  p_limit int default 8
)
returns table (
  document_id uuid, title text, space_id uuid, space_name text, project_name text,
  source text, last_activity_at timestamptz, chunk text, score double precision
)
language sql stable set search_path = ''
as $$
  with allowed as (
    select m.space_id as sid from public.space_members m
    where m.user_id = p_user_id and (p_space_id is null or m.space_id = p_space_id)
  ),
  q as (
    select replace(plainto_tsquery('russian', p_query)::text, '&', '|')::tsquery as tsq,
           p_embedding::extensions.vector(1536) as emb
  ),
  fts as (
    select c.id, row_number() over (order by ts_rank_cd(c.fts, q.tsq) desc) as rn
    from public.chunks c cross join q
    where c.space_id in (select a.sid from allowed a) and c.fts @@ q.tsq
    order by ts_rank_cd(c.fts, q.tsq) desc
    limit 200
  ),
  vec as (
    select c.id, row_number() over (order by c.embedding operator(extensions.<=>) q.emb) as rn
    from public.chunks c cross join q
    where q.emb is not null and c.embedding is not null
      and c.space_id in (select a.sid from allowed a)
    order by c.embedding operator(extensions.<=>) q.emb
    limit 200
  ),
  merged as (
    select u.id, sum(1.0 / (60 + u.rn)) as score
    from (select * from fts union all select * from vec) u
    group by u.id
  ),
  scored as (
    select c.document_id as doc_id, c.content,
           m.score * power(0.5, greatest(extract(epoch from now() - coalesce(d.last_activity_at, d.updated_at)), 0)
                                / (120 * 86400.0)) as score
    from merged m
    join public.chunks c on c.id = m.id
    join public.documents d on d.id = c.document_id
  ),
  best as (
    select distinct on (s.doc_id) s.doc_id, s.content, s.score
    from scored s
    order by s.doc_id, s.score desc
  )
  select d.id, d.title, sp.id, sp.name, p.name, d.source,
         coalesce(d.last_activity_at, d.updated_at), b.content, b.score::double precision
  from best b
  join public.documents d on d.id = b.doc_id
  join public.spaces sp on sp.id = d.space_id
  left join public.projects p on p.id = d.project_id
  order by b.score desc
  limit least(greatest(p_limit, 1), 30);
$$;
revoke all on function public.agent_search(uuid, text, text, uuid, int) from public, anon, authenticated;
grant execute on function public.agent_search(uuid, text, text, uuid, int) to service_role;
