-- Этап 4: Google Drive.
-- Выгрузка: записи общей базы сохраняются в Drive файлами Markdown по папкам проектов.
-- Загрузка: файлы из выбранной папки Drive становятся документами общей базы (source = 'gdrive').
-- Все функции вызывает только edge-функция `drive` (service_role).

alter table public.documents
  add column drive_file_id text,
  add column drive_synced_at timestamptz;
alter table public.projects add column drive_folder_id text;

-- Настройки Drive лежат в закрытой таблице; функции видят только ключи с приставкой gdrive_.
create function public.drive_setting_get(p_key text)
returns text language sql stable security definer set search_path = '' as $$
  select s.value from private.settings s where s.key = 'gdrive_' || p_key;
$$;

create function public.drive_setting_set(p_key text, p_value text)
returns void language sql volatile security definer set search_path = '' as $$
  insert into private.settings (key, value) values ('gdrive_' || p_key, p_value)
  on conflict (key) do update set value = excluded.value;
$$;

-- Что пора выгрузить: записи общей базы, у которых карточка уже решена (готова, не нужна
-- или не получилась) и которые изменились после прошлой выгрузки.
create function public.drive_export_claim(p_limit int default 10)
returns table (
  doc_id uuid, title text, content text, source text, at timestamptz, file_id text,
  project_id uuid, project_name text, project_folder text,
  summary text, questions text[], keywords text[], atoms jsonb
)
language sql stable set search_path = '' as $$
  select d.id, d.title, d.content, d.source, coalesce(d.last_activity_at, d.updated_at), d.drive_file_id,
         p.id, p.name, p.drive_folder_id, k.summary, k.questions, k.keywords,
         coalesce((select jsonb_agg(jsonb_build_object('kind', a.kind, 'content', a.content) order by a.id)
                   from public.atoms a where a.document_id = d.id), '[]'::jsonb)
  from public.documents d
  left join public.projects p on p.id = d.project_id
  left join public.cards k on k.document_id = d.id
  where d.space_id = '00000000-0000-0000-0000-000000000001'
    and d.source <> 'gdrive'
    and d.card_status in ('done', 'skipped', 'failed')
    and (d.drive_synced_at is null or d.drive_synced_at < d.updated_at
         or (k.created_at is not null and d.drive_synced_at < k.created_at))
  order by d.updated_at
  limit least(greatest(p_limit, 1), 50);
$$;

create function public.drive_export_done(p_document_id uuid, p_file_id text)
returns void language sql volatile set search_path = '' as $$
  update public.documents d set drive_file_id = p_file_id, drive_synced_at = now() where d.id = p_document_id;
$$;

create function public.drive_project_folder_set(p_project_id uuid, p_folder_id text)
returns void language sql volatile set search_path = '' as $$
  update public.projects p set drive_folder_id = p_folder_id where p.id = p_project_id;
$$;

-- Что уже известно о файлах Drive: загруженные (с датой изменения) и выгруженные нами же,
-- чтобы не загрузить обратно собственную выгрузку.
create function public.drive_import_state()
returns table (file_id text, modified text) language sql stable set search_path = '' as $$
  select d.source_ref, d.metadata ->> 'modified' from public.documents d
  where d.source = 'gdrive' and d.source_ref is not null
  union all
  select d.drive_file_id, 'exported' from public.documents d where d.drive_file_id is not null;
$$;

create function public.drive_import_document(
  p_file_id text, p_title text, p_content text, p_chunks jsonb, p_modified text, p_link text
)
returns uuid language plpgsql volatile set search_path = '' as $$
declare
  v_shared constant uuid := '00000000-0000-0000-0000-000000000001';
  v_doc uuid;
begin
  insert into public.documents (space_id, title, content, source, source_ref, metadata, last_activity_at)
  values (v_shared, p_title, p_content, 'gdrive', p_file_id,
          jsonb_build_object('modified', p_modified, 'link', p_link), p_modified::timestamptz)
  on conflict on constraint documents_source_ref_unique
  do update set title = excluded.title, content = excluded.content, metadata = excluded.metadata,
                last_activity_at = excluded.last_activity_at, updated_at = now()
  returning id into v_doc;

  delete from public.chunks c where c.document_id = v_doc;
  insert into public.chunks (document_id, space_id, chunk_index, content)
  select v_doc, v_shared, (e.ord - 1)::int, e.item ->> 'content'
  from jsonb_array_elements(p_chunks) with ordinality as e(item, ord);
  return v_doc;
end;
$$;

revoke all on function
  public.drive_setting_get(text), public.drive_setting_set(text, text),
  public.drive_export_claim(int), public.drive_export_done(uuid, text),
  public.drive_project_folder_set(uuid, text), public.drive_import_state(),
  public.drive_import_document(text, text, text, jsonb, text, text)
from public, anon, authenticated;
grant execute on function
  public.drive_setting_get(text), public.drive_setting_set(text, text),
  public.drive_export_claim(int), public.drive_export_done(uuid, text),
  public.drive_project_folder_set(uuid, text), public.drive_import_state(),
  public.drive_import_document(text, text, text, jsonb, text, text)
to service_role;

-- Каждые 15 минут планировщик будит функцию `drive`.
select cron.schedule(
  'second-brain-drive',
  '7,22,37,52 * * * *',
  $job$
  select net.http_post(
    url := 'https://zfrtaexjofgxkzhqgrmz.supabase.co/functions/v1/drive',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-cron-secret', (select s.value from private.settings s where s.key = 'cron_secret')
    ),
    body := '{}'::jsonb,
    timeout_milliseconds := 140000
  );
  $job$
);
