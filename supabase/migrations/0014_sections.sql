-- Разделы общей базы и доступ к ним.
--
-- Общая база делится на десять разделов. У каждого участника свой список открытых разделов;
-- администратор видит все. Запись из закрытого раздела человек не получает нигде: ни на сайте
-- (правила RLS), ни в поиске, ни через подключённого агента (функции agent_*).
--
-- Правило видимости записано один раз, в private.doc_open, и все места чтения зовут её:
--   личное хранилище — как раньше, достаточно быть его участником;
--   общая база — администратор, автор записи или участник с открытым разделом.
-- Автор всегда видит своё: иначе человек сохранил бы заметку или сессию и тут же её потерял.
--
-- Инвесторов разделы не касаются: они по-прежнему видят назначенные проекты целиком (0010, 0012).

create table public.sections (
  id smallint primary key check (id between 1 and 99),
  name text not null unique check (char_length(name) between 1 and 100)
);

insert into public.sections (id, name) values
  (1, 'Компания'),
  (2, 'Продукт'),
  (3, 'Разработка'),
  (4, 'Маркетинг и креативы'),
  (5, 'Контент'),
  (6, 'Презентации'),
  (7, 'Отчёты и аналитика'),
  (8, 'Поставщики и партнёры'),
  (9, 'История ИИ'),
  (10, 'Входящие');

-- Строка означает «раздел открыт на чтение»; can_write добавляет право менять и удалять чужие записи в нём.
create table public.section_access (
  user_id uuid not null references auth.users (id) on delete cascade,
  section_id smallint not null references public.sections (id) on delete cascade,
  can_write boolean not null default false,
  granted_at timestamptz not null default now(),
  primary key (user_id, section_id)
);

alter table public.documents add column section_id smallint references public.sections (id);
create index documents_section_idx on public.documents (section_id, updated_at desc);

-- Новая запись общей базы без раздела: сессии агентов идут в «Историю ИИ», остальное во «Входящие».
-- В личных хранилищах разделов нет.
create function private.documents_default_section()
returns trigger language plpgsql set search_path = '' as $$
begin
  if new.space_id = '00000000-0000-0000-0000-000000000001' then
    if new.section_id is null then
      new.section_id := case when new.source in ('claude_code', 'codex') then 9 else 10 end;
    end if;
  else
    new.section_id := null;
  end if;
  return new;
end;
$$;
revoke all on function private.documents_default_section() from public;
create trigger documents_default_section before insert on public.documents
  for each row execute function private.documents_default_section();

update public.documents d
set section_id = case when d.source in ('claude_code', 'codex') then 9 else 10 end
where d.space_id = '00000000-0000-0000-0000-000000000001';

alter table public.documents add constraint documents_section_matches_space
  check ((space_id = '00000000-0000-0000-0000-000000000001') = (section_id is not null));

-- Те, кто уже в общей базе и не администратор, получают заготовку «Разработчик»:
-- Продукт и История ИИ на чтение, Разработка на чтение и запись.
insert into public.section_access (user_id, section_id, can_write)
select m.user_id, s.id, s.can_write
from public.space_members m
cross join (values (2::smallint, false), (3::smallint, true), (9::smallint, false)) as s (id, can_write)
where m.space_id = '00000000-0000-0000-0000-000000000001' and m.role <> 'admin';

-- ---------------------------------------------------------------------------
-- Правило доступа
-- ---------------------------------------------------------------------------

-- Видит ли пользователь запись. Высокая стоимость подсказывает планировщику проверять её последней,
-- после дешёвых условий по индексам.
create function private.doc_open(p_space_id uuid, p_section_id smallint, p_created_by uuid, p_user_id uuid)
returns boolean
language sql stable security definer set search_path = '' cost 200
as $$
  select coalesce((
    select p_space_id <> '00000000-0000-0000-0000-000000000001'
        or m.role = 'admin'
        or p_created_by = p_user_id
        or exists (select 1 from public.section_access a
                   where a.user_id = p_user_id and a.section_id = p_section_id)
    from public.space_members m
    where m.space_id = p_space_id and m.user_id = p_user_id
  ), false);
$$;

-- Может ли пользователь менять или удалять запись: нужна роль редактора и своё авторство,
-- либо право записи в разделе, либо роль администратора.
create function private.doc_writable(p_space_id uuid, p_section_id smallint, p_created_by uuid, p_user_id uuid)
returns boolean
language sql stable security definer set search_path = '' cost 200
as $$
  select coalesce((
    select m.role >= 'editor' and (
           p_space_id <> '00000000-0000-0000-0000-000000000001'
        or m.role = 'admin'
        or p_created_by = p_user_id
        or exists (select 1 from public.section_access a
                   where a.user_id = p_user_id and a.section_id = p_section_id and a.can_write))
    from public.space_members m
    where m.space_id = p_space_id and m.user_id = p_user_id
  ), false);
$$;

revoke all on function
  private.doc_open(uuid, smallint, uuid, uuid),
  private.doc_writable(uuid, smallint, uuid, uuid)
from public;
grant execute on function
  private.doc_open(uuid, smallint, uuid, uuid),
  private.doc_writable(uuid, smallint, uuid, uuid)
to authenticated, service_role;

-- ---------------------------------------------------------------------------
-- Правила для обращений с сайта (RLS)
-- ---------------------------------------------------------------------------

alter table public.sections enable row level security;
alter table public.section_access enable row level security;
revoke all on public.sections, public.section_access from anon, authenticated;
grant select on public.sections, public.section_access to authenticated;

-- Названия разделов видит любой участник общей базы; свой список открытых разделов — только сам человек.
create policy sections_select_team on public.sections for select to authenticated
  using (private.space_role_of('00000000-0000-0000-0000-000000000001', (select auth.uid())) is not null);
create policy section_access_select_own on public.section_access for select to authenticated
  using (user_id = (select auth.uid()));

drop policy documents_select_member on public.documents;
create policy documents_select_open on public.documents for select to authenticated
  using (private.doc_open(space_id, section_id, created_by, (select auth.uid())));

drop policy documents_delete_editor on public.documents;
create policy documents_delete_writer on public.documents for delete to authenticated
  using (private.doc_writable(space_id, section_id, created_by, (select auth.uid())));

drop policy chunks_select_member on public.chunks;
create policy chunks_select_open on public.chunks for select to authenticated
  using (exists (select 1 from public.documents d
                 where d.id = document_id
                   and private.doc_open(d.space_id, d.section_id, d.created_by, (select auth.uid()))));

drop policy cards_select_member on public.cards;
create policy cards_select_open on public.cards for select to authenticated
  using (exists (select 1 from public.documents d
                 where d.id = document_id
                   and private.doc_open(d.space_id, d.section_id, d.created_by, (select auth.uid()))));

drop policy atoms_select_member on public.atoms;
create policy atoms_select_open on public.atoms for select to authenticated
  using (exists (select 1 from public.documents d
                 where d.id = document_id
                   and private.doc_open(d.space_id, d.section_id, d.created_by, (select auth.uid()))));

-- Проект виден, только если в нём есть хотя бы одна видимая запись: имена чужих проектов не показываются.
drop policy projects_select_team on public.projects;
create policy projects_select_open on public.projects for select to authenticated
  using (exists (select 1 from public.documents d
                 where d.project_id = projects.id
                   and private.doc_open(d.space_id, d.section_id, d.created_by, (select auth.uid()))));

-- ---------------------------------------------------------------------------
-- Функции для подключённых агентов (вызывает серверная функция `mcp`)
-- ---------------------------------------------------------------------------

create or replace function public.agent_list_spaces(p_user_id uuid)
returns table (id uuid, name text, kind public.space_kind, role public.space_role, documents bigint)
language sql stable set search_path = ''
as $$
  select s.id, s.name, s.kind, m.role,
         (select count(*) from public.documents d
          where d.space_id = s.id and private.doc_open(d.space_id, d.section_id, d.created_by, p_user_id))
  from public.space_members m
  join public.spaces s on s.id = m.space_id
  where m.user_id = p_user_id
  order by s.kind desc, s.name;
$$;

create or replace function public.agent_search(
  p_user_id uuid,
  p_query text,
  p_embedding text default null,
  p_space_id uuid default null,
  p_limit int default 8,
  p_project text default null
)
returns table (
  document_id uuid, title text, space_id uuid, space_name text, project_name text, source text,
  last_activity_at timestamptz, summary text, chunk text, score double precision
)
language sql stable set search_path = ''
as $$
  with q as (
    select replace(plainto_tsquery('russian', p_query)::text, '&', '|')::tsquery as tsq,
           p_embedding::extensions.vector(1536) as emb
  ),
  proj as (
    select d.id from public.documents d join public.projects p on p.id = d.project_id
    where p_project is not null
      and (lower(p.name) = lower(p_project) or p.key ilike '%' || p_project || '%')
  ),
  chunk_hits as (
    select distinct on (c.document_id) c.document_id as doc_id, c.content, ts_rank_cd(c.fts, q.tsq) as r
    from public.chunks c join public.documents d on d.id = c.document_id cross join q
    where c.fts @@ q.tsq
      and (p_space_id is null or d.space_id = p_space_id)
      and (p_project is null or c.document_id in (select pr.id from proj pr))
      and private.doc_open(d.space_id, d.section_id, d.created_by, p_user_id)
    order by c.document_id, ts_rank_cd(c.fts, q.tsq) desc
  ),
  card_hits as (
    select k.document_id as doc_id, ts_rank_cd(k.fts, q.tsq) as r
    from public.cards k join public.documents d on d.id = k.document_id cross join q
    where k.fts @@ q.tsq
      and (p_space_id is null or d.space_id = p_space_id)
      and (p_project is null or k.document_id in (select pr.id from proj pr))
      and private.doc_open(d.space_id, d.section_id, d.created_by, p_user_id)
  ),
  vec_hits as (
    select distinct on (c.document_id) c.document_id as doc_id,
           c.embedding operator(extensions.<=>) q.emb as dist
    from public.chunks c join public.documents d on d.id = c.document_id cross join q
    where q.emb is not null and c.embedding is not null
      and (p_space_id is null or d.space_id = p_space_id)
      and (p_project is null or c.document_id in (select pr.id from proj pr))
      and private.doc_open(d.space_id, d.section_id, d.created_by, p_user_id)
    order by c.document_id, c.embedding operator(extensions.<=>) q.emb
  ),
  ranked as (
    select h.doc_id, row_number() over (order by h.r desc) as rn, 1.0 as w from chunk_hits h
    union all
    select h.doc_id, row_number() over (order by h.r desc), 2.0 from card_hits h
    union all
    select h.doc_id, row_number() over (order by h.dist), 1.0 from vec_hits h
  ),
  merged as (
    select r.doc_id, sum(r.w / (60 + r.rn)) as score from ranked r where r.rn <= 200 group by r.doc_id
  )
  select d.id, d.title, sp.id, sp.name, p.name, d.source,
         coalesce(d.last_activity_at, d.updated_at), k.summary,
         coalesce(ch.content, left(d.content, 600)),
         (m.score * power(0.5, greatest(extract(epoch from now() - coalesce(d.last_activity_at, d.updated_at)), 0)
                               / (120 * 86400.0)))::double precision as final_score
  from merged m
  join public.documents d on d.id = m.doc_id
  join public.spaces sp on sp.id = d.space_id
  left join public.projects p on p.id = d.project_id
  left join public.cards k on k.document_id = d.id
  left join chunk_hits ch on ch.doc_id = d.id
  order by final_score desc
  limit least(greatest(p_limit, 1), 30);
$$;

create or replace function public.agent_get_document(p_user_id uuid, p_document_id uuid)
returns table (
  id uuid, title text, content text, space_id uuid, space_name text, project_name text, source text,
  updated_at timestamptz, summary text, questions text[], keywords text[], atoms jsonb
)
language sql stable set search_path = ''
as $$
  select d.id, d.title, d.content, s.id, s.name, p.name, d.source, d.updated_at,
         k.summary, k.questions, k.keywords,
         coalesce((select jsonb_agg(jsonb_build_object('kind', a.kind, 'content', a.content) order by a.id)
                   from public.atoms a where a.document_id = d.id), '[]'::jsonb)
  from public.documents d
  join public.spaces s on s.id = d.space_id
  left join public.projects p on p.id = d.project_id
  left join public.cards k on k.document_id = d.id
  where d.id = p_document_id
    and private.doc_open(d.space_id, d.section_id, d.created_by, p_user_id);
$$;

create or replace function public.agent_list_documents(p_user_id uuid, p_space_id uuid default null, p_limit int default 30)
returns table (id uuid, title text, space_id uuid, space_name text, source text, updated_at timestamptz)
language sql stable set search_path = ''
as $$
  select d.id, d.title, s.id, s.name, d.source, d.updated_at
  from public.documents d
  join public.spaces s on s.id = d.space_id
  where (p_space_id is null or d.space_id = p_space_id)
    and private.doc_open(d.space_id, d.section_id, d.created_by, p_user_id)
  order by d.updated_at desc
  limit least(greatest(p_limit, 1), 100);
$$;

create or replace function public.agent_list_projects(p_user_id uuid)
returns table (name text, key text, records bigint, last_activity_at timestamptz)
language sql stable set search_path = ''
as $$
  select p.name, p.key, count(d.id), max(coalesce(d.last_activity_at, d.updated_at))
  from public.projects p
  join public.documents d on d.project_id = p.id
  where private.doc_open(d.space_id, d.section_id, d.created_by, p_user_id)
  group by p.id
  order by max(coalesce(d.last_activity_at, d.updated_at)) desc
  limit 300;
$$;

create or replace function public.agent_list_atoms(
  p_user_id uuid,
  p_kind text default null,
  p_project text default null,
  p_query text default null,
  p_limit int default 30
)
returns table (kind text, content text, document_id uuid, title text, project_name text, recorded_at timestamptz)
language sql stable set search_path = ''
as $$
  select a.kind, a.content, d.id, d.title, p.name, coalesce(d.last_activity_at, d.updated_at)
  from public.atoms a
  join public.documents d on d.id = a.document_id
  left join public.projects p on p.id = d.project_id
  where (p_kind is null or a.kind = p_kind)
    and (p_project is null or lower(p.name) = lower(p_project) or p.key ilike '%' || p_project || '%')
    and (p_query is null
         or a.fts @@ replace(plainto_tsquery('russian', p_query)::text, '&', '|')::tsquery)
    and private.doc_open(d.space_id, d.section_id, d.created_by, p_user_id)
  order by coalesce(d.last_activity_at, d.updated_at) desc, a.id
  limit least(greatest(p_limit, 1), 100);
$$;

create or replace function public.agent_project_context(p_user_id uuid, p_project text, p_limit int default 10)
returns jsonb
language sql stable set search_path = ''
as $$
  with docs as (
    select d.id, d.title, d.source, coalesce(d.last_activity_at, d.updated_at) as at, p.name as project, k.summary
    from public.documents d
    join public.projects p on p.id = d.project_id
    left join public.cards k on k.document_id = d.id
    where (lower(p.name) = lower(p_project) or p.key ilike '%' || p_project || '%')
      and private.doc_open(d.space_id, d.section_id, d.created_by, p_user_id)
  ),
  atom_rows as (
    select a.kind, a.content, d.at, row_number() over (partition by a.kind order by d.at desc, a.id) as rn
    from public.atoms a join docs d on d.id = a.document_id
  )
  select jsonb_build_object(
    'projects', (select coalesce(jsonb_agg(distinct d.project), '[]'::jsonb) from docs d),
    'records_total', (select count(*) from docs),
    'recent_records', (select coalesce(jsonb_agg(r), '[]'::jsonb) from (
        select d.id as document_id, d.title, d.summary, d.source, d.at as last_activity_at
        from docs d order by d.at desc limit least(greatest(p_limit, 1), 30)) r),
    'decisions', (select coalesce(jsonb_agg(jsonb_build_object('content', a.content, 'at', a.at) order by a.rn), '[]'::jsonb)
                  from atom_rows a where a.kind = 'decision' and a.rn <= 15),
    'tasks', (select coalesce(jsonb_agg(jsonb_build_object('content', a.content, 'at', a.at) order by a.rn), '[]'::jsonb)
              from atom_rows a where a.kind = 'task' and a.rn <= 15),
    'fixes', (select coalesce(jsonb_agg(jsonb_build_object('content', a.content, 'at', a.at) order by a.rn), '[]'::jsonb)
              from atom_rows a where a.kind = 'fix' and a.rn <= 15)
  );
$$;

-- Перезаписать можно только запись, которую пользователь вправе менять: свою, из раздела с правом записи,
-- либо любую — администратору. Раньше хватало роли редактора. Новая запись раздел получает от триггера.
create or replace function public.agent_save_document(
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
  v_shared constant uuid := '00000000-0000-0000-0000-000000000001';
  v_space uuid := p_space_id;
  v_doc uuid;
begin
  if p_document_id is not null then
    select d.space_id into v_space from public.documents d
    where d.id = p_document_id
      and private.doc_writable(d.space_id, d.section_id, d.created_by, p_user_id);
    -- Один ответ и для несуществующей записи, и для чужой: наличие закрытой записи не раскрывается.
    if v_space is null then
      raise exception 'document not found';
    end if;
  elsif v_space is null then
    if coalesce(private.space_role_of(v_shared, p_user_id) >= 'editor', false) then
      v_space := v_shared;
    else
      select s.id into v_space from public.spaces s where s.owner_id = p_user_id and s.kind = 'personal';
    end if;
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

-- ---------------------------------------------------------------------------
-- Управление: только через серверную функцию `admin`, которая проверяет администратора
-- ---------------------------------------------------------------------------

-- Заменяет список открытых разделов человека целиком. Элемент списка: {"id": 3, "write": true}.
-- Если раздел указан дважды, право записи даётся, только когда оно есть в обоих: сомнение решается в пользу меньших прав.
create function public.admin_set_sections(p_user_id uuid, p_sections jsonb)
returns void language plpgsql volatile set search_path = '' as $$
begin
  if jsonb_typeof(p_sections) is distinct from 'array' then
    raise exception 'sections must be an array';
  end if;
  if exists (
    select 1 from jsonb_array_elements(p_sections) e
    where jsonb_typeof(e) <> 'object'
       or jsonb_typeof(e -> 'id') is distinct from 'number'
       or jsonb_typeof(e -> 'write') is distinct from 'boolean'
       or not exists (select 1 from public.sections s where s.id = (e ->> 'id')::numeric)
  ) then
    raise exception 'unknown section';
  end if;
  if public.investor_is(p_user_id) then
    raise exception 'sections are not assigned to an investor';
  end if;

  delete from public.section_access a where a.user_id = p_user_id;
  insert into public.section_access (user_id, section_id, can_write)
  select p_user_id, (e ->> 'id')::smallint, bool_and((e ->> 'write')::boolean)
  from jsonb_array_elements(p_sections) e
  group by (e ->> 'id')::smallint;
end;
$$;

-- Переносит запись общей базы в другой раздел.
create function public.admin_move_document(p_document_id uuid, p_section_id smallint)
returns void language plpgsql volatile set search_path = '' as $$
begin
  update public.documents d set section_id = p_section_id
  where d.id = p_document_id and d.space_id = '00000000-0000-0000-0000-000000000001';
  if not found then
    raise exception 'document not found';
  end if;
end;
$$;

-- Инвестор в общую базу не входит, поэтому и открытых разделов у него нет.
create or replace function public.admin_set_investor(p_user_id uuid, p_investor boolean)
returns void language plpgsql volatile set search_path = '' as $$
begin
  update public.profiles p set investor = p_investor where p.id = p_user_id;
  if p_investor then
    delete from public.space_members m
    where m.user_id = p_user_id and m.space_id = '00000000-0000-0000-0000-000000000001';
    delete from public.section_access a where a.user_id = p_user_id;
    -- Токены, выпущенные до смены уровня доступа, перестают действовать.
    delete from public.api_tokens t where t.user_id = p_user_id;
  else
    delete from public.project_viewers v where v.user_id = p_user_id;
  end if;
end;
$$;

drop function public.admin_list_users();
create function public.admin_list_users()
returns table (
  id uuid, email text, display_name text, role public.space_role, hidden_tabs text[],
  created_at timestamptz, last_sign_in_at timestamptz, records bigint, investor boolean, project_ids uuid[],
  sync_enabled boolean, sections jsonb
)
language sql stable security definer set search_path = '' as $$
  select u.id, u.email::text, p.display_name, m.role, coalesce(p.hidden_tabs, '{}'::text[]),
         u.created_at, u.last_sign_in_at,
         (select count(*) from public.documents d where d.created_by = u.id),
         coalesce(p.investor, false),
         coalesce((select array_agg(v.project_id) from public.project_viewers v where v.user_id = u.id), '{}'::uuid[]),
         coalesce(p.sync_enabled, false),
         coalesce((select jsonb_agg(jsonb_build_object('id', a.section_id, 'write', a.can_write) order by a.section_id)
                   from public.section_access a where a.user_id = u.id), '[]'::jsonb)
  from auth.users u
  left join public.profiles p on p.id = u.id
  left join public.space_members m
    on m.user_id = u.id and m.space_id = '00000000-0000-0000-0000-000000000001'
  order by u.created_at;
$$;

revoke all on function
  public.admin_set_sections(uuid, jsonb),
  public.admin_move_document(uuid, smallint),
  public.admin_set_investor(uuid, boolean),
  public.admin_list_users()
from public, anon, authenticated;

grant execute on function
  public.admin_set_sections(uuid, jsonb),
  public.admin_move_document(uuid, smallint),
  public.admin_set_investor(uuid, boolean),
  public.admin_list_users()
to service_role;
