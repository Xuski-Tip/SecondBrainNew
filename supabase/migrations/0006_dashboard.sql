-- Сводки для дашборда. Функции выполняются с правами вошедшего пользователя,
-- поэтому считают только то, что ему разрешает RLS.

create function public.dashboard_overview()
returns jsonb
language sql stable set search_path = ''
as $$
  with docs as (
    select d.id, d.source, d.project_id, d.card_status, d.updated_at,
           coalesce(d.last_activity_at, d.updated_at) as at
    from public.documents d
  )
  select jsonb_build_object(
    'records', (select count(*) from docs),
    'active_7d', (select count(*) from docs where at > now() - interval '7 days'),
    'by_source', (select coalesce(jsonb_object_agg(s.source, s.n), '{}'::jsonb)
                  from (select source, count(*) as n from docs group by source) s),
    'projects', (select count(distinct project_id) from docs where project_id is not null),
    'projects_30d', (select count(distinct project_id) from docs
                     where project_id is not null and at > now() - interval '30 days'),
    'atoms', (select coalesce(jsonb_object_agg(s.kind, s.n), '{}'::jsonb)
              from (select a.kind, count(*) as n from public.atoms a group by a.kind) s),
    'cards_done', (select count(*) from docs where card_status = 'done'),
    'cards_skipped', (select count(*) from docs where card_status = 'skipped'),
    'cards_queue', (select count(*) from docs where card_status in ('pending', 'processing')),
    'cards_failed', (select count(*) from docs where card_status = 'failed'),
    'last_sync', (select max(updated_at) from docs),
    'weekly', (select coalesce(jsonb_agg(jsonb_build_object('week', s.week, 'source', s.source, 'n', s.n)
                                         order by s.week, s.source), '[]'::jsonb)
               from (select date_trunc('week', at)::date as week, source, count(*) as n
                     from docs group by 1, 2) s)
  );
$$;

-- Данные для графа: последние записи с ключевыми словами и их проекты.
create function public.dashboard_graph(p_limit int default 300)
returns jsonb
language sql stable set search_path = ''
as $$
  with recs as (
    select d.id, d.title, d.source, d.project_id, coalesce(d.last_activity_at, d.updated_at) as at,
           coalesce(k.keywords, '{}'::text[]) as keywords
    from public.documents d
    left join public.cards k on k.document_id = d.id
    order by coalesce(d.last_activity_at, d.updated_at) desc
    limit least(greatest(p_limit, 1), 600)
  )
  select jsonb_build_object(
    'records', (select coalesce(jsonb_agg(jsonb_build_object(
                  'id', r.id, 'title', r.title, 'source', r.source, 'project_id', r.project_id,
                  'at', r.at, 'keywords', r.keywords)), '[]'::jsonb) from recs r),
    'projects', (select coalesce(jsonb_agg(jsonb_build_object('id', p.id, 'name', p.name)), '[]'::jsonb)
                 from public.projects p where p.id in (select r.project_id from recs r))
  );
$$;

revoke all on function public.dashboard_overview(), public.dashboard_graph(int) from public, anon;
grant execute on function public.dashboard_overview(), public.dashboard_graph(int) to authenticated;
