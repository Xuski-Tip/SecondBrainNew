-- Управление пользователями для администратора общей базы.
-- Все функции вызывает только edge-функция `admin` (service_role), которая перед этим
-- проверяет, что вызывающий — администратор.

-- Вкладки дашборда, скрытые у пользователя. Это настройка интерфейса, а не прав доступа:
-- права на данные задаёт роль в общей базе (reader / editor / admin).
alter table public.profiles add column hidden_tabs text[] not null default '{}';

create function public.admin_is_admin(p_user_id uuid)
returns boolean language sql stable set search_path = '' as $$
  select coalesce(private.space_role_of('00000000-0000-0000-0000-000000000001', p_user_id) = 'admin', false);
$$;

create function public.admin_list_users()
returns table (
  id uuid, email text, display_name text, role public.space_role, hidden_tabs text[],
  created_at timestamptz, last_sign_in_at timestamptz, records bigint
)
language sql stable security definer set search_path = '' as $$
  select u.id, u.email::text, p.display_name, m.role, coalesce(p.hidden_tabs, '{}'::text[]),
         u.created_at, u.last_sign_in_at,
         (select count(*) from public.documents d where d.created_by = u.id)
  from auth.users u
  left join public.profiles p on p.id = u.id
  left join public.space_members m
    on m.user_id = u.id and m.space_id = '00000000-0000-0000-0000-000000000001'
  order by u.created_at;
$$;

create function public.admin_set_role(p_user_id uuid, p_role public.space_role)
returns void language sql volatile set search_path = '' as $$
  insert into public.space_members (space_id, user_id, role)
  values ('00000000-0000-0000-0000-000000000001', p_user_id, p_role)
  on conflict (space_id, user_id) do update set role = excluded.role;
$$;

create function public.admin_set_tabs(p_user_id uuid, p_tabs text[])
returns void language plpgsql volatile set search_path = '' as $$
begin
  if not (p_tabs <@ array['overview', 'graph', 'projects', 'records', 'new']) then
    raise exception 'unknown tab';
  end if;
  update public.profiles p set hidden_tabs = p_tabs where p.id = p_user_id;
end;
$$;

revoke all on function
  public.admin_is_admin(uuid), public.admin_list_users(),
  public.admin_set_role(uuid, public.space_role), public.admin_set_tabs(uuid, text[])
from public, anon, authenticated;
grant execute on function
  public.admin_is_admin(uuid), public.admin_list_users(),
  public.admin_set_role(uuid, public.space_role), public.admin_set_tabs(uuid, text[])
to service_role;
