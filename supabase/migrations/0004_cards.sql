-- Этап 2: карточки и атомы знаний (решения, задачи, исправления), очередь их
-- составления дешёвой моделью, поиск по карточкам и контекст проектов для MCP.

create extension if not exists pg_net with schema extensions;
create extension if not exists pg_cron with schema pg_catalog;

-- Очередь: каждый документ ждёт карточку, пока её не напишет edge-функция `cards`.
alter table public.documents
  add column card_status text not null default 'pending'
    check (card_status in ('pending', 'processing', 'done', 'failed', 'skipped')),
  add column card_attempts int not null default 0,
  add column card_claimed_at timestamptz;
create index documents_card_queue_idx on public.documents (updated_at)
  where card_status in ('pending', 'processing');

-- Текст изменился: карточка устарела, документ возвращается в очередь.
create function private.documents_requeue_card()
returns trigger language plpgsql set search_path = '' as $$
begin
  if new.content is distinct from old.content then
    new.card_status := 'pending';
    new.card_attempts := 0;
    new.card_claimed_at := null;
  end if;
  return new;
end;
$$;
create trigger documents_requeue_card before update on public.documents
  for each row execute function private.documents_requeue_card();

create table public.cards (
  document_id uuid primary key references public.documents (id) on delete cascade,
  title text not null,
  summary text not null,
  questions text[] not null default '{}',
  keywords text[] not null default '{}',
  model text,
  created_at timestamptz not null default now(),
  fts tsvector
);
create index cards_fts_idx on public.cards using gin (fts);

-- Заголовок и ключевые слова весят больше, чем вопросы и пересказ.
create function private.cards_set_fts()
returns trigger language plpgsql set search_path = '' as $$
begin
  new.fts :=
    setweight(to_tsvector('russian', coalesce(new.title, '')), 'A') ||
    setweight(to_tsvector('russian', array_to_string(new.keywords, ' ')), 'A') ||
    setweight(to_tsvector('russian', array_to_string(new.questions, ' ')), 'B') ||
    setweight(to_tsvector('russian', coalesce(new.summary, '')), 'B');
  return new;
end;
$$;
create trigger cards_set_fts before insert or update on public.cards
  for each row execute function private.cards_set_fts();

create table public.atoms (
  id bigint generated always as identity primary key,
  document_id uuid not null references public.documents (id) on delete cascade,
  kind text not null check (kind in ('decision', 'task', 'fix')),
  content text not null,
  fts tsvector generated always as (to_tsvector('russian', content)) stored
);
create index atoms_document_idx on public.atoms (document_id);
create index atoms_kind_idx on public.atoms (kind);
create index atoms_fts_idx on public.atoms using gin (fts);

alter table public.cards enable row level security;
alter table public.atoms enable row level security;
revoke all on public.cards, public.atoms from anon, authenticated;
grant select on public.cards, public.atoms to authenticated;

create policy cards_select_member on public.cards for select to authenticated
  using (exists (select 1 from public.documents d
                 where d.id = document_id and private.space_role_of(d.space_id, (select auth.uid())) is not null));
create policy atoms_select_member on public.atoms for select to authenticated
  using (exists (select 1 from public.documents d
                 where d.id = document_id and private.space_role_of(d.space_id, (select auth.uid())) is not null));

-- Секрет, которым планировщик подтверждает себя перед функцией `cards`. Из базы не выходит.
create table private.settings (key text primary key, value text not null);
revoke all on private.settings from public, anon, authenticated, service_role;
insert into private.settings (key, value)
values ('cron_secret', encode(extensions.gen_random_bytes(32), 'hex'));

create function public.cards_check_secret(p_secret text)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (select 1 from private.settings s where s.key = 'cron_secret' and s.value = p_secret);
$$;

-- Берёт из очереди до p_limit документов. Сессии ждут 20 минут тишины, чтобы
-- не пересказывать заново разговор, который ещё идёт. Зависшие в обработке возвращаются через 15 минут.
create function public.cards_claim(p_limit int default 1)
returns table (doc_id uuid, doc_title text, doc_content text, doc_source text, doc_project text)
language plpgsql volatile set search_path = '' as $$
begin
  update public.documents d set card_status = 'skipped'
  where d.card_status = 'pending' and char_length(d.content) < 400;

  return query
  with picked as (
    select d.id from public.documents d
    where (d.card_status = 'pending'
           and (d.source not in ('claude_code', 'codex') or d.updated_at < now() - interval '20 minutes'))
       or (d.card_status = 'processing' and d.card_claimed_at < now() - interval '15 minutes')
    order by d.updated_at
    limit least(greatest(p_limit, 1), 20)
    for update skip locked
  ),
  claimed as (
    update public.documents d
    set card_status = 'processing', card_claimed_at = now()
    from picked where d.id = picked.id
    returning d.id, d.title, d.content, d.source, d.project_id
  )
  select c.id, c.title, c.content, c.source, p.name
  from claimed c left join public.projects p on p.id = c.project_id;
end;
$$;

create function public.cards_complete(p_document_id uuid, p_card jsonb, p_model text)
returns void language plpgsql volatile set search_path = '' as $$
begin
  insert into public.cards as k (document_id, title, summary, questions, keywords, model)
  values (
    p_document_id, p_card ->> 'title', p_card ->> 'summary',
    array(select jsonb_array_elements_text(coalesce(p_card -> 'questions', '[]'::jsonb))),
    array(select jsonb_array_elements_text(coalesce(p_card -> 'keywords', '[]'::jsonb))),
    p_model
  )
  on conflict (document_id) do update
    set title = excluded.title, summary = excluded.summary, questions = excluded.questions,
        keywords = excluded.keywords, model = excluded.model, created_at = now();

  delete from public.atoms a where a.document_id = p_document_id;
  insert into public.atoms (document_id, kind, content)
  select p_document_id, 'decision', x from jsonb_array_elements_text(coalesce(p_card -> 'decisions', '[]'::jsonb)) x
  union all
  select p_document_id, 'task', x from jsonb_array_elements_text(coalesce(p_card -> 'tasks', '[]'::jsonb)) x
  union all
  select p_document_id, 'fix', x from jsonb_array_elements_text(coalesce(p_card -> 'fixes', '[]'::jsonb)) x;

  -- Если текст успел измениться, статус уже снова 'pending' и карточка будет переписана.
  update public.documents d set card_status = 'done', card_claimed_at = null
  where d.id = p_document_id and d.card_status = 'processing';
end;
$$;

create function public.cards_fail(p_document_id uuid)
returns void language sql volatile set search_path = '' as $$
  update public.documents d
  set card_attempts = d.card_attempts + 1,
      card_status = case when d.card_attempts + 1 >= 3 then 'failed' else 'pending' end,
      card_claimed_at = null
  where d.id = p_document_id and d.card_status = 'processing';
$$;

create function public.cards_queue_size()
returns bigint language sql stable set search_path = '' as $$
  select count(*) from public.documents d where d.card_status in ('pending', 'processing');
$$;

-- Поиск на уровне документов: совпадения по карточке весят вдвое больше, чем по тексту.
drop function public.agent_search(uuid, text, text, uuid, int);

create function public.agent_search(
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
  with allowed as (
    select m.space_id as sid from public.space_members m
    where m.user_id = p_user_id and (p_space_id is null or m.space_id = p_space_id)
  ),
  q as (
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
    from public.chunks c cross join q
    where c.space_id in (select a.sid from allowed a) and c.fts @@ q.tsq
      and (p_project is null or c.document_id in (select pr.id from proj pr))
    order by c.document_id, ts_rank_cd(c.fts, q.tsq) desc
  ),
  card_hits as (
    select k.document_id as doc_id, ts_rank_cd(k.fts, q.tsq) as r
    from public.cards k cross join q join public.documents d on d.id = k.document_id
    where d.space_id in (select a.sid from allowed a) and k.fts @@ q.tsq
      and (p_project is null or k.document_id in (select pr.id from proj pr))
  ),
  vec_hits as (
    select distinct on (c.document_id) c.document_id as doc_id,
           c.embedding operator(extensions.<=>) q.emb as dist
    from public.chunks c cross join q
    where q.emb is not null and c.embedding is not null
      and c.space_id in (select a.sid from allowed a)
      and (p_project is null or c.document_id in (select pr.id from proj pr))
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

drop function public.agent_get_document(uuid, uuid);

create function public.agent_get_document(p_user_id uuid, p_document_id uuid)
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
    and private.space_role_of(d.space_id, p_user_id) is not null;
$$;

create function public.agent_list_projects(p_user_id uuid)
returns table (name text, key text, records bigint, last_activity_at timestamptz)
language sql stable set search_path = ''
as $$
  select p.name, p.key, count(d.id), max(coalesce(d.last_activity_at, d.updated_at))
  from public.projects p
  join public.documents d on d.project_id = p.id
  join public.space_members m on m.space_id = d.space_id and m.user_id = p_user_id
  group by p.id
  order by max(coalesce(d.last_activity_at, d.updated_at)) desc
  limit 300;
$$;

create function public.agent_list_atoms(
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
  join public.space_members m on m.space_id = d.space_id and m.user_id = p_user_id
  left join public.projects p on p.id = d.project_id
  where (p_kind is null or a.kind = p_kind)
    and (p_project is null or lower(p.name) = lower(p_project) or p.key ilike '%' || p_project || '%')
    and (p_query is null
         or a.fts @@ replace(plainto_tsquery('russian', p_query)::text, '&', '|')::tsquery)
  order by coalesce(d.last_activity_at, d.updated_at) desc, a.id
  limit least(greatest(p_limit, 1), 100);
$$;

-- Сводка по проекту для начала работы: последние записи и свежие знания.
create function public.agent_project_context(p_user_id uuid, p_project text, p_limit int default 10)
returns jsonb
language sql stable set search_path = ''
as $$
  with docs as (
    select d.id, d.title, d.source, coalesce(d.last_activity_at, d.updated_at) as at, p.name as project, k.summary
    from public.documents d
    join public.projects p on p.id = d.project_id
    join public.space_members m on m.space_id = d.space_id and m.user_id = p_user_id
    left join public.cards k on k.document_id = d.id
    where lower(p.name) = lower(p_project) or p.key ilike '%' || p_project || '%'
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

revoke all on function
  public.cards_check_secret(text),
  public.cards_claim(int),
  public.cards_complete(uuid, jsonb, text),
  public.cards_fail(uuid),
  public.cards_queue_size(),
  public.agent_search(uuid, text, text, uuid, int, text),
  public.agent_get_document(uuid, uuid),
  public.agent_list_projects(uuid),
  public.agent_list_atoms(uuid, text, text, text, int),
  public.agent_project_context(uuid, text, int)
from public, anon, authenticated;

grant execute on function
  public.cards_check_secret(text),
  public.cards_claim(int),
  public.cards_complete(uuid, jsonb, text),
  public.cards_fail(uuid),
  public.cards_queue_size(),
  public.agent_search(uuid, text, text, uuid, int, text),
  public.agent_get_document(uuid, uuid),
  public.agent_list_projects(uuid),
  public.agent_list_atoms(uuid, text, text, text, int),
  public.agent_project_context(uuid, text, int)
to service_role;

-- Каждые 5 минут планировщик будит функцию `cards`; та сама решает, есть ли работа.
select cron.schedule(
  'second-brain-cards',
  '*/5 * * * *',
  $job$
  select net.http_post(
    url := 'https://zfrtaexjofgxkzhqgrmz.supabase.co/functions/v1/cards',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-cron-secret', (select s.value from private.settings s where s.key = 'cron_secret')
    ),
    body := '{}'::jsonb,
    timeout_milliseconds := 140000
  );
  $job$
);
