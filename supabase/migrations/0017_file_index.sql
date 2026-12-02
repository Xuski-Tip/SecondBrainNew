-- Поиск по содержимому файлов с диска.
--
-- Разборщик (серверная функция `files`, действие index) раз в несколько минут обходит папки разделов,
-- достаёт текст из новых и изменившихся файлов и кладёт его в общую базу записью с source = 'gdrive'.
-- Раздел записи — раздел папки, в которой лежит файл, поэтому права на текст те же, что на сам файл:
-- их проверяет private.doc_open (0014), и поиск закрытого раздела не покажет.
--
-- Заодно разборщик считает числовые отпечатки смысла (эмбеддинги) для кусков, у которых их ещё нет:
-- так поиск по смыслу начинает работать и по сессиям агентов, а не только по заметкам.

-- Что разборщик знает о каждом файле. Запись в documents появляется только у прочитанных (status = 'indexed').
create table public.file_index (
  file_id text primary key,
  name text not null,
  section_id smallint references public.sections (id) on delete set null,
  -- Время изменения файла в том виде, как его отдаёт Google: по нему видно, что файл пора перечитать.
  modified text not null,
  status text not null check (status in ('indexed', 'skipped', 'failed')),
  note text check (note is null or char_length(note) <= 300),
  attempts int not null default 1,
  document_id uuid references public.documents (id) on delete set null,
  updated_at timestamptz not null default now()
);

alter table public.file_index enable row level security;
revoke all on public.file_index from anon, authenticated;

create function public.files_index_state()
returns table (file_id text, name text, section_id smallint, modified text, status text, attempts int)
language sql stable set search_path = '' as $$
  select f.file_id, f.name, f.section_id, f.modified, f.status, f.attempts from public.file_index f;
$$;

-- Сохраняет прочитанный файл: запись базы, её куски с отпечатками смысла и отметку «прочитан».
create function public.files_index_save(
  p_file_id text, p_title text, p_content text, p_chunks jsonb, p_section_id smallint, p_modified text, p_meta jsonb
)
returns uuid language plpgsql volatile set search_path = '' as $$
declare
  v_shared constant uuid := '00000000-0000-0000-0000-000000000001';
  v_doc uuid;
begin
  insert into public.documents (space_id, title, content, source, source_ref, metadata, section_id, last_activity_at)
  values (v_shared, p_title, p_content, 'gdrive', p_file_id, p_meta, p_section_id, p_modified::timestamptz)
  on conflict on constraint documents_source_ref_unique
  do update set title = excluded.title, content = excluded.content, metadata = excluded.metadata,
                section_id = excluded.section_id, last_activity_at = excluded.last_activity_at, updated_at = now()
  returning id into v_doc;

  delete from public.chunks c where c.document_id = v_doc;
  insert into public.chunks (document_id, space_id, chunk_index, content, embedding)
  select v_doc, v_shared, (e.ord - 1)::int, e.item ->> 'content', (e.item ->> 'embedding')::extensions.vector(1536)
  from jsonb_array_elements(p_chunks) with ordinality as e(item, ord);

  insert into public.file_index as f (file_id, name, section_id, modified, status, note, attempts, document_id)
  values (p_file_id, p_title, p_section_id, p_modified, 'indexed', null, 1, v_doc)
  on conflict (file_id) do update
    set name = excluded.name, section_id = excluded.section_id, modified = excluded.modified,
        status = 'indexed', note = null, attempts = 1, document_id = excluded.document_id, updated_at = now();
  return v_doc;
end;
$$;

-- Файл не прочитан: формат не читается (skipped) или чтение сорвалось (failed).
-- Счётчик попыток растёт, пока файл не изменился: после трёх неудач разборщик его больше не трогает.
-- Прежняя запись базы, если была, остаётся: устаревший текст лучше, чем никакого.
create function public.files_index_mark(
  p_file_id text, p_name text, p_section_id smallint, p_modified text, p_status text, p_note text
)
returns void language sql volatile set search_path = '' as $$
  insert into public.file_index as f (file_id, name, section_id, modified, status, note, attempts)
  values (p_file_id, p_name, p_section_id, p_modified, p_status, left(p_note, 300), 1)
  on conflict (file_id) do update
    set name = excluded.name, section_id = excluded.section_id, status = excluded.status, note = excluded.note,
        attempts = case when f.modified = excluded.modified and f.status = 'failed' then f.attempts + 1 else 1 end,
        modified = excluded.modified, updated_at = now();
$$;

-- Файл переименовали или перенесли в другой раздел: текст тот же, меняются название и права.
create function public.files_index_touch(p_file_id text, p_name text, p_section_id smallint)
returns void language plpgsql volatile set search_path = '' as $$
begin
  update public.file_index f set name = p_name, section_id = p_section_id, updated_at = now() where f.file_id = p_file_id;
  update public.documents d set title = p_name, section_id = coalesce(p_section_id, d.section_id)
  where d.space_id = '00000000-0000-0000-0000-000000000001' and d.source = 'gdrive' and d.source_ref = p_file_id
    and exists (select 1 from public.file_index f where f.file_id = p_file_id);
end;
$$;

-- Файла на диске больше нет: его текст убирается из поиска. Удаляются только записи, которые создал разборщик.
create function public.files_index_remove(p_file_ids text[])
returns int language plpgsql volatile set search_path = '' as $$
declare
  v_count int;
begin
  delete from public.documents d
  where d.space_id = '00000000-0000-0000-0000-000000000001' and d.source = 'gdrive'
    and d.source_ref = any (p_file_ids)
    and exists (select 1 from public.file_index f where f.file_id = d.source_ref);
  delete from public.file_index f where f.file_id = any (p_file_ids);
  get diagnostics v_count = row_count;
  return v_count;
end;
$$;

-- Состояние разбора для списка файлов во вкладке.
create function public.files_index_status(p_file_ids text[])
returns table (file_id text, status text, note text, modified text)
language sql stable set search_path = '' as $$
  select f.file_id, f.status, f.note, f.modified from public.file_index f where f.file_id = any (p_file_ids);
$$;

-- Папки разделов для обхода диска.
create function public.files_sections()
returns table (id smallint, name text, folder_id text)
language sql stable set search_path = '' as $$
  select s.id, s.name, s.drive_folder_id from public.sections s where s.drive_folder_id is not null order by s.id;
$$;

-- Куски без отпечатка смысла, сначала свежие. Их дают сессии агентов и старый импорт из Drive.
create function public.embed_backlog_claim(p_limit int default 100)
returns table (id bigint, content text)
language sql stable set search_path = '' as $$
  select c.id, c.content from public.chunks c
  where c.embedding is null
  order by c.id desc
  limit least(greatest(p_limit, 1), 500);
$$;

create function public.embed_backlog_save(p_items jsonb)
returns int language plpgsql volatile set search_path = '' as $$
declare
  v_count int;
begin
  update public.chunks c
  set embedding = (e.item ->> 'embedding')::extensions.vector(1536)
  from jsonb_array_elements(p_items) as e(item)
  where c.id = (e.item ->> 'id')::bigint and c.embedding is null and e.item ->> 'embedding' is not null;
  get diagnostics v_count = row_count;
  return v_count;
end;
$$;

revoke all on function
  public.files_index_state(),
  public.files_index_save(text, text, text, jsonb, smallint, text, jsonb),
  public.files_index_mark(text, text, smallint, text, text, text),
  public.files_index_touch(text, text, smallint),
  public.files_index_remove(text[]),
  public.files_index_status(text[]),
  public.files_sections(),
  public.embed_backlog_claim(int),
  public.embed_backlog_save(jsonb)
from public, anon, authenticated;

grant execute on function
  public.files_index_state(),
  public.files_index_save(text, text, text, jsonb, smallint, text, jsonb),
  public.files_index_mark(text, text, smallint, text, text, text),
  public.files_index_touch(text, text, smallint),
  public.files_index_remove(text[]),
  public.files_index_status(text[]),
  public.files_sections(),
  public.embed_backlog_claim(int),
  public.embed_backlog_save(jsonb)
to service_role;

-- Каждые пять минут планировщик будит разборщик; тот сам решает, есть ли работа.
select cron.schedule(
  'sbrezat-file-index',
  '2-59/5 * * * *',
  $job$
  select net.http_post(
    url := 'https://zfrtaexjofgxkzhqgrmz.supabase.co/functions/v1/files',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-cron-secret', (select s.value from private.settings s where s.key = 'cron_secret')
    ),
    body := '{"action":"index"}'::jsonb,
    timeout_milliseconds := 140000
  );
  $job$
);
