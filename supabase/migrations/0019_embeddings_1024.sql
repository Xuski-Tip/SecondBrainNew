-- Поиск по смыслу переходит на модель embed/bge-m3 того же поставщика, что пишет пересказы записей.
-- Она многоязычная (русский, узбекский, английский) и возвращает 1024 числа вместо 1536, поэтому
-- меняется размер колонки chunks.embedding и всех мест, где текст превращается в вектор.
--
-- Потери данных нет: на момент миграции отпечатков смысла не было ни у одного куска (ключа OpenAI,
-- под который колонка заводилась, на сервере никогда не было). Разборщик досчитает их сам.

do $$
begin
  if exists (select 1 from public.chunks c where c.embedding is not null) then
    raise exception 'chunks already have embeddings of the old size; recompute them deliberately instead';
  end if;
end;
$$;

drop index public.chunks_embedding_idx;
alter table public.chunks alter column embedding type extensions.vector(1024) using null::extensions.vector(1024);
create index chunks_embedding_idx on public.chunks using hnsw (embedding extensions.vector_cosine_ops);

-- Насколько далёким по смыслу может быть кусок, чтобы всё ещё считаться найденным (косинусное расстояние, 0 — то же самое).
-- Без порога поиск по смыслу возвращал бы ближайшие записи на любой вопрос, даже совсем посторонний,
-- и ассистент не мог бы сразу сказать «данных нет». Значение подбирается на живых данных и лежит в настройках,
-- чтобы его можно было менять без миграции.
insert into private.settings (key, value) values ('search_max_distance', '0.55')
on conflict (key) do nothing;

create function private.search_max_distance()
returns double precision language sql stable security definer set search_path = '' as $$
  select coalesce((select s.value::double precision from private.settings s where s.key = 'search_max_distance'), 0.55);
$$;
revoke all on function private.search_max_distance() from public;
grant execute on function private.search_max_distance() to service_role;

-- Функции, где размер вектора записан в теле: поиск, сохранение заметки, сохранение файла, досчёт отпечатков.
-- Их определения переписываются на месте заменой размера: тела длинные, и повторять их здесь целиком значило бы
-- рисковать разойтись с миграциями 0014 и 0017. В поиск заодно добавляется порог расстояния.
do $$
declare
  r record;
  v_def text;
  v_patched int := 0;
begin
  for r in
    select p.oid, p.proname, pg_get_functiondef(p.oid) as def
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.prokind = 'f' and pg_get_functiondef(p.oid) like '%extensions.vector(1536)%'
  loop
    v_def := replace(r.def, 'extensions.vector(1536)', 'extensions.vector(1024)');
    if r.proname = 'agent_search' then
      if position('where q.emb is not null and c.embedding is not null' in v_def) = 0 then
        raise exception 'agent_search has an unexpected body: the distance threshold cannot be added';
      end if;
      v_def := replace(v_def, 'where q.emb is not null and c.embedding is not null',
        'where q.emb is not null and c.embedding is not null' || E'\n'
        || '      and (c.embedding operator(extensions.<=>) q.emb) < private.search_max_distance()');
    end if;
    execute v_def;
    v_patched := v_patched + 1;
  end loop;

  -- Ровно четыре: agent_search, agent_save_document, files_index_save, embed_backlog_save.
  if v_patched <> 4 then
    raise exception 'expected 4 functions with the old vector size, patched %', v_patched;
  end if;
  if exists (
    select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname in ('public', 'private') and p.prokind = 'f' and pg_get_functiondef(p.oid) like '%vector(1536)%'
  ) then
    raise exception 'a function still refers to the old vector size';
  end if;
end;
$$;
