-- Длинная сессия даёт сотни совпадающих фрагментов и вытесняла из выдачи все
-- остальные документы. Теперь от каждого документа в ранжирование идёт один лучший фрагмент.
create or replace function public.agent_search(
  p_user_id uuid,
  p_query text,
  p_embedding text default null,
  p_space_id uuid default null,
  p_limit int default 8
)
returns table (
  document_id uuid, title text, space_id uuid, space_name text, project_name text,
  source text, last_activity_at timestamptz, chunk text, score double precision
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
  fts as (
    select x.id, row_number() over (order by x.r desc) as rn
    from (
      select distinct on (c.document_id) c.id, ts_rank_cd(c.fts, q.tsq) as r
      from public.chunks c cross join q
      where c.space_id in (select a.sid from allowed a) and c.fts @@ q.tsq
      order by c.document_id, ts_rank_cd(c.fts, q.tsq) desc
    ) x
    order by x.r desc
    limit 200
  ),
  vec as (
    select c.id, row_number() over (order by c.embedding operator(extensions.<=>) q.emb) as rn
    from public.chunks c cross join q
    where q.emb is not null and c.embedding is not null
      and c.space_id in (select a.sid from allowed a)
    order by c.embedding operator(extensions.<=>) q.emb
    limit 200
  ),
  merged as (
    select u.id, sum(1.0 / (60 + u.rn)) as score
    from (select * from fts union all select * from vec) u
    group by u.id
  ),
  scored as (
    select c.document_id as doc_id, c.content,
           m.score * power(0.5, greatest(extract(epoch from now() - coalesce(d.last_activity_at, d.updated_at)), 0)
                                / (120 * 86400.0)) as score
    from merged m
    join public.chunks c on c.id = m.id
    join public.documents d on d.id = c.document_id
  ),
  best as (
    select distinct on (s.doc_id) s.doc_id, s.content, s.score
    from scored s
    order by s.doc_id, s.score desc
  )
  select d.id, d.title, sp.id, sp.name, p.name, d.source,
         coalesce(d.last_activity_at, d.updated_at), b.content, b.score::double precision
  from best b
  join public.documents d on d.id = b.doc_id
  join public.spaces sp on sp.id = d.space_id
  left join public.projects p on p.id = d.project_id
  order by b.score desc
  limit least(greatest(p_limit, 1), 30);
$$;
