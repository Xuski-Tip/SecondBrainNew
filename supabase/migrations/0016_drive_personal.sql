-- Вкладка Google Drive может хранить файлы двумя способами:
--   shared   — общий диск Google Workspace, обращения идут от сервисного аккаунта;
--   personal — папка в обычном Google Drive, обращения идут от имени владельца диска (тот же вход,
--              что у выгрузки записей; право drive.file — только созданное самой системой).
-- Способ и корень хранения задаются вместе. Папки разделов принадлежат корню, поэтому при его смене забываются.

drop function public.files_drive_set(text);

create function public.files_root_set(p_mode text, p_root_id text)
returns void language plpgsql volatile set search_path = '' as $$
begin
  if p_mode is null or p_mode not in ('shared', 'personal') then
    raise exception 'unknown storage mode';
  end if;
  if p_root_id is null or p_root_id !~ '^[A-Za-z0-9_-]{8,128}$' then
    raise exception 'bad root id';
  end if;
  if p_root_id is distinct from public.drive_setting_get('files_root_id') then
    update public.sections s set drive_folder_id = null where s.drive_folder_id is not null;
  end if;
  perform public.drive_setting_set('files_mode', p_mode);
  perform public.drive_setting_set('files_root_id', p_root_id);
end;
$$;

revoke all on function public.files_root_set(text, text) from public, anon, authenticated;
grant execute on function public.files_root_set(text, text) to service_role;
