-- Отмеченный проект открывается инвестору целиком: и пересказ, и полный текст записей.
-- Отдельная настройка «доступ к записям» из 0011 убрана: доступ задаётся одним действием — отметкой проекта.
--
-- Границы прежние: только назначенные проекты и только общая база (private.investor_docs).
-- Поиска по тексту всей базы и записи у инвестора по-прежнему нет.

create or replace function public.investor_list_documents(p_user_id uuid, p_project text default null, p_limit int default 30)
returns table (id uuid, title text, project_name text, summary text, last_activity_at timestamptz)
language sql stable set search_path = '' as $$
  select d.id, d.title, d.project, d.summary, d.at
  from private.investor_docs(p_user_id, p_project) d
  order by d.at desc
  limit least(greatest(p_limit, 1), 100);
$$;

create or replace function public.investor_get_document(p_user_id uuid, p_document_id uuid)
returns table (
  id uuid, title text, content text, project_name text, source text,
  last_activity_at timestamptz, summary text, atoms jsonb
)
language sql stable set search_path = '' as $$
  select d.id, v.title, d.content, v.project, d.source, v.at, v.summary,
         coalesce((select jsonb_agg(jsonb_build_object('kind', a.kind, 'content', a.content) order by a.id)
                   from public.atoms a where a.document_id = d.id), '[]'::jsonb)
  from private.investor_docs(p_user_id) v
  join public.documents d on d.id = v.id
  where v.id = p_document_id;
$$;

create or replace function public.admin_set_investor(p_user_id uuid, p_investor boolean)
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

drop function public.admin_set_investor_records(uuid, boolean);
drop function public.investor_level(uuid);
alter table public.profiles drop column investor_records;

revoke all on function
  public.investor_list_documents(uuid, text, int),
  public.investor_get_document(uuid, uuid),
  public.admin_set_investor(uuid, boolean),
  public.admin_list_users()
from public, anon, authenticated;

grant execute on function
  public.investor_list_documents(uuid, text, int),
  public.investor_get_document(uuid, uuid),
  public.admin_set_investor(uuid, boolean),
  public.admin_list_users()
to service_role;
