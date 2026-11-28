-- Доступ инвестора: человек видит только назначенные ему проекты и только пересказ работы по ним
-- (карточки записей, решения, задачи, исправления). Полный текст сессий, поиск по тексту и запись ему недоступны.
--
-- Инвестор не входит в общую базу, поэтому правила доступа к таблицам (RLS) не отдают ему ничего.
-- Данные он получает только через функции ниже, которые вызывает серверная функция `mcp`
-- после проверки его учётной записи.

alter table public.profiles add column investor boolean not null default false;

create table public.project_viewers (
  user_id uuid not null references auth.users (id) on delete cascade,
  project_id uuid not null references public.projects (id) on delete cascade,
  granted_at timestamptz not null default now(),
  primary key (user_id, project_id)
);
create index project_viewers_project_idx on public.project_viewers (project_id);

-- Таблица закрыта для обращений с сайта: её читают и меняют только функции ниже.
alter table public.project_viewers enable row level security;
revoke all on public.project_viewers from anon, authenticated;

create function public.investor_is(p_user_id uuid)
returns boolean language sql stable set search_path = '' as $$
  select coalesce((select p.investor from public.profiles p where p.id = p_user_id), false);
$$;

-- Записи назначенных проектов. Берутся только из общей базы: личные хранилища участников сюда не попадают.
create function private.investor_docs(p_user_id uuid, p_project text default null)
returns table (id uuid, title text, at timestamptz, project text, summary text)
language sql stable set search_path = '' as $$
  select d.id, coalesce(k.title, d.title), coalesce(d.last_activity_at, d.updated_at), p.name, k.summary
  from public.project_viewers v
  join public.profiles pr on pr.id = v.user_id and pr.investor
  join public.projects p on p.id = v.project_id
  join public.documents d on d.project_id = p.id and d.space_id = '00000000-0000-0000-0000-000000000001'
  left join public.cards k on k.document_id = d.id
  where v.user_id = p_user_id
    and (p_project is null or lower(p.name) = lower(p_project) or position(lower(p_project) in lower(p.name)) > 0);
$$;

create function public.investor_list_projects(p_user_id uuid)
returns table (name text, records bigint, last_activity_at timestamptz)
language sql stable set search_path = '' as $$
  select p.name, count(d.id), max(coalesce(d.last_activity_at, d.updated_at))
  from public.project_viewers v
  join public.profiles pr on pr.id = v.user_id and pr.investor
  join public.projects p on p.id = v.project_id
  left join public.documents d on d.project_id = p.id and d.space_id = '00000000-0000-0000-0000-000000000001'
  where v.user_id = p_user_id
  group by p.id
  order by max(coalesce(d.last_activity_at, d.updated_at)) desc nulls last;
$$;

create function public.investor_list_atoms(
  p_user_id uuid,
  p_kind text default null,
  p_project text default null,
  p_query text default null,
  p_limit int default 30
)
returns table (kind text, content text, record_title text, project_name text, recorded_at timestamptz)
language sql stable set search_path = '' as $$
  select a.kind, a.content, d.title, d.project, d.at
  from private.investor_docs(p_user_id, p_project) d
  join public.atoms a on a.document_id = d.id
  where (p_kind is null or a.kind = p_kind)
    and (p_query is null
         or a.fts @@ replace(plainto_tsquery('russian', p_query)::text, '&', '|')::tsquery)
  order by d.at desc, a.id
  limit least(greatest(p_limit, 1), 100);
$$;

create function public.investor_project_context(p_user_id uuid, p_project text, p_limit int default 10)
returns jsonb
language sql stable set search_path = '' as $$
  with docs as (
    select * from private.investor_docs(p_user_id, p_project)
  ),
  atom_rows as (
    select a.kind, a.content, d.at, row_number() over (partition by a.kind order by d.at desc, a.id) as rn
    from public.atoms a join docs d on d.id = a.document_id
  )
  select jsonb_build_object(
    'projects', (select coalesce(jsonb_agg(distinct d.project), '[]'::jsonb) from docs d),
    'records_total', (select count(*) from docs),
    'last_activity_at', (select max(d.at) from docs d),
    'recent_work', (select coalesce(jsonb_agg(r), '[]'::jsonb) from (
        select d.title, d.summary, d.at as last_activity_at
        from docs d order by d.at desc limit least(greatest(p_limit, 1), 30)) r),
    'decisions', (select coalesce(jsonb_agg(jsonb_build_object('content', a.content, 'at', a.at) order by a.rn), '[]'::jsonb)
                  from atom_rows a where a.kind = 'decision' and a.rn <= 20),
    'tasks', (select coalesce(jsonb_agg(jsonb_build_object('content', a.content, 'at', a.at) order by a.rn), '[]'::jsonb)
              from atom_rows a where a.kind = 'task' and a.rn <= 20),
    'fixes', (select coalesce(jsonb_agg(jsonb_build_object('content', a.content, 'at', a.at) order by a.rn), '[]'::jsonb)
              from atom_rows a where a.kind = 'fix' and a.rn <= 20)
  );
$$;

-- ---------------------------------------------------------------------------
-- Управление: только через серверную функцию `admin`, которая проверяет администратора.
-- ---------------------------------------------------------------------------

-- Делает учётную запись инвестором (и убирает её из общей базы) или возвращает обратно.
-- При возврате доступ к общей базе не выдаётся: его задаёт отдельный выбор роли.
create function public.admin_set_investor(p_user_id uuid, p_investor boolean)
returns void language plpgsql volatile set search_path = '' as $$
begin
  update public.profiles p set investor = p_investor where p.id = p_user_id;
  if p_investor then
    delete from public.space_members m
    where m.user_id = p_user_id and m.space_id = '00000000-0000-0000-0000-000000000001';
    -- Токены, выпущенные до смены уровня доступа, перестают действовать.
    delete from public.api_tokens t where t.user_id = p_user_id;
  else
    delete from public.project_viewers v where v.user_id = p_user_id;
  end if;
end;
$$;

-- Заменяет список проектов инвестора целиком. Несуществующие проекты пропускаются.
create function public.admin_set_projects(p_user_id uuid, p_project_ids uuid[])
returns void language plpgsql volatile set search_path = '' as $$
begin
  if not public.investor_is(p_user_id) then
    raise exception 'not an investor';
  end if;
  delete from public.project_viewers v where v.user_id = p_user_id and not (v.project_id = any (p_project_ids));
  insert into public.project_viewers (user_id, project_id)
  select p_user_id, p.id from public.projects p where p.id = any (p_project_ids)
  on conflict do nothing;
end;
$$;

-- Роль в общей базе несовместима с доступом инвестора: назначение роли его снимает.
create or replace function public.admin_set_role(p_user_id uuid, p_role public.space_role)
returns void language plpgsql volatile set search_path = '' as $$
begin
  perform public.admin_set_investor(p_user_id, false);
  insert into public.space_members (space_id, user_id, role)
  values ('00000000-0000-0000-0000-000000000001', p_user_id, p_role)
  on conflict (space_id, user_id) do update set role = excluded.role;
end;
$$;

drop function public.admin_list_users();
create function public.admin_list_users()
returns table (
  id uuid, email text, display_name text, role public.space_role, hidden_tabs text[],
  created_at timestamptz, last_sign_in_at timestamptz, records bigint, investor boolean, project_ids uuid[]
)
language sql stable security definer set search_path = '' as $$
  select u.id, u.email::text, p.display_name, m.role, coalesce(p.hidden_tabs, '{}'::text[]),
         u.created_at, u.last_sign_in_at,
         (select count(*) from public.documents d where d.created_by = u.id),
         coalesce(p.investor, false),
         coalesce((select array_agg(v.project_id) from public.project_viewers v where v.user_id = u.id), '{}'::uuid[])
  from auth.users u
  left join public.profiles p on p.id = u.id
  left join public.space_members m
    on m.user_id = u.id and m.space_id = '00000000-0000-0000-0000-000000000001'
  order by u.created_at;
$$;

create function public.admin_list_projects()
returns table (id uuid, name text, records bigint)
language sql stable set search_path = '' as $$
  select p.id, p.name, count(d.id)
  from public.projects p
  left join public.documents d on d.project_id = p.id
  group by p.id
  order by lower(p.name);
$$;

revoke all on function
  public.investor_is(uuid),
  private.investor_docs(uuid, text),
  public.investor_list_projects(uuid),
  public.investor_list_atoms(uuid, text, text, text, int),
  public.investor_project_context(uuid, text, int),
  public.admin_set_investor(uuid, boolean),
  public.admin_set_projects(uuid, uuid[]),
  public.admin_set_role(uuid, public.space_role),
  public.admin_list_users(),
  public.admin_list_projects()
from public, anon, authenticated;

grant execute on function
  public.investor_is(uuid),
  private.investor_docs(uuid, text),
  public.investor_list_projects(uuid),
  public.investor_list_atoms(uuid, text, text, text, int),
  public.investor_project_context(uuid, text, int),
  public.admin_set_investor(uuid, boolean),
  public.admin_set_projects(uuid, uuid[]),
  public.admin_set_role(uuid, public.space_role),
  public.admin_list_users(),
  public.admin_list_projects()
to service_role;
