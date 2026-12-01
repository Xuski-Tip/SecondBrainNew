-- Вкладка Google Drive: сайт показывает общий диск компании и меняет его от имени сервисного аккаунта.
--
-- Люди в Google не входят, поэтому права проверяет серверная функция `files` по тем же разделам, что и записи:
-- папка верхнего уровня на диске соответствует разделу базы. Что человеку открыто, решает одна функция
-- ниже (files_access); серверная функция своих правил не выдумывает.

-- Папка раздела на общем диске. Пусто, пока администратор не открыл вкладку и папка не создана.
alter table public.sections add column drive_folder_id text;

-- Кто что сделал с файлами. Google видит только сервисный аккаунт, поэтому человека записываем сами.
create table public.file_log (
  id bigint generated always as identity primary key,
  at timestamptz not null default now(),
  user_id uuid references auth.users (id) on delete set null,
  action text not null check (action in ('create_folder', 'upload', 'rename', 'trash', 'download', 'connect')),
  file_id text not null,
  name text not null check (char_length(name) <= 500),
  section_id smallint references public.sections (id) on delete set null
);
create index file_log_at_idx on public.file_log (at desc);

-- Журнал закрыт для обращений с сайта: его пишет только серверная функция.
alter table public.file_log enable row level security;
revoke all on public.file_log from anon, authenticated;

-- Что открыто пользователю на диске. role = null — человек не в общей базе (например, инвестор): диска у него нет.
-- Читать раздел может администратор и тот, кому раздел открыт; менять — администратор и редактор с правом записи.
create function public.files_access(p_user_id uuid)
returns jsonb language sql stable set search_path = '' as $$
  with me as (
    select private.space_role_of('00000000-0000-0000-0000-000000000001', p_user_id) as role
  )
  select jsonb_build_object(
    'role', (select me.role::text from me),
    'sections', (
      select coalesce(jsonb_agg(jsonb_build_object(
        'id', s.id,
        'name', s.name,
        'folder_id', s.drive_folder_id,
        'read', coalesce(me.role = 'admin' or (me.role is not null and a.user_id is not null), false),
        'write', coalesce(me.role = 'admin' or (me.role >= 'editor' and a.can_write), false)
      ) order by s.id), '[]'::jsonb)
      from public.sections s
      cross join me
      left join public.section_access a on a.section_id = s.id and a.user_id = p_user_id
    )
  );
$$;

create function public.files_section_folder_set(p_section_id smallint, p_folder_id text)
returns void language sql volatile set search_path = '' as $$
  update public.sections s set drive_folder_id = p_folder_id where s.id = p_section_id;
$$;

-- Подключает общий диск. Папки разделов принадлежали прежнему диску, поэтому забываются.
create function public.files_drive_set(p_drive_id text)
returns void language plpgsql volatile set search_path = '' as $$
begin
  if p_drive_id is distinct from public.drive_setting_get('shared_drive_id') then
    update public.sections s set drive_folder_id = null where s.drive_folder_id is not null;
  end if;
  perform public.drive_setting_set('shared_drive_id', p_drive_id);
end;
$$;

create function public.files_log_add(p_user_id uuid, p_action text, p_file_id text, p_name text, p_section_id smallint)
returns void language sql volatile set search_path = '' as $$
  insert into public.file_log (user_id, action, file_id, name, section_id)
  values (p_user_id, p_action, p_file_id, left(p_name, 500), p_section_id);
$$;

-- Вкладка «Google Drive» скрывается у пользователя так же, как остальные.
create or replace function public.admin_set_tabs(p_user_id uuid, p_tabs text[])
returns void language plpgsql volatile set search_path = '' as $$
begin
  if not (p_tabs <@ array['overview', 'graph', 'projects', 'records', 'drive', 'new']) then
    raise exception 'unknown tab';
  end if;
  update public.profiles p set hidden_tabs = p_tabs where p.id = p_user_id;
end;
$$;

revoke all on function
  public.files_access(uuid),
  public.files_section_folder_set(smallint, text),
  public.files_drive_set(text),
  public.files_log_add(uuid, text, text, text, smallint)
from public, anon, authenticated;

grant execute on function
  public.files_access(uuid),
  public.files_section_folder_set(smallint, text),
  public.files_drive_set(text),
  public.files_log_add(uuid, text, text, text, smallint)
to service_role;
