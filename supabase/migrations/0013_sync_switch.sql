-- Выключатель синхронизации: администратор решает, принимает ли база сессии от пользователя.
-- Пока выключатель снят, функция приёма (ingest) отказывает сборщику и ничего не сохраняет.
-- Уже сохранённые записи выключатель не трогает; заметки, которые агент сохраняет сам (save_note), тоже.
--
-- Колонку видит сам пользователь (чтение своего профиля), но менять её может только администратор:
-- у authenticated есть право обновлять в profiles одну колонку display_name (0001).

alter table public.profiles add column sync_enabled boolean not null default true;

-- Без профиля считаем синхронизацию выключенной: лучше не принять запись, чем принять лишнюю.
create function public.agent_sync_enabled(p_user_id uuid)
returns boolean language sql stable set search_path = '' as $$
  select coalesce((select p.sync_enabled from public.profiles p where p.id = p_user_id), false);
$$;

create function public.admin_set_sync(p_user_id uuid, p_enabled boolean)
returns void language sql volatile set search_path = '' as $$
  update public.profiles p set sync_enabled = p_enabled where p.id = p_user_id;
$$;

drop function public.admin_list_users();
create function public.admin_list_users()
returns table (
  id uuid, email text, display_name text, role public.space_role, hidden_tabs text[],
  created_at timestamptz, last_sign_in_at timestamptz, records bigint, investor boolean, project_ids uuid[],
  sync_enabled boolean
)
language sql stable security definer set search_path = '' as $$
  select u.id, u.email::text, p.display_name, m.role, coalesce(p.hidden_tabs, '{}'::text[]),
         u.created_at, u.last_sign_in_at,
         (select count(*) from public.documents d where d.created_by = u.id),
         coalesce(p.investor, false),
         coalesce((select array_agg(v.project_id) from public.project_viewers v where v.user_id = u.id), '{}'::uuid[]),
         coalesce(p.sync_enabled, false)
  from auth.users u
  left join public.profiles p on p.id = u.id
  left join public.space_members m
    on m.user_id = u.id and m.space_id = '00000000-0000-0000-0000-000000000001'
  order by u.created_at;
$$;

revoke all on function
  public.agent_sync_enabled(uuid),
  public.admin_set_sync(uuid, boolean),
  public.admin_list_users()
from public, anon, authenticated;

grant execute on function
  public.agent_sync_enabled(uuid),
  public.admin_set_sync(uuid, boolean),
  public.admin_list_users()
to service_role;
