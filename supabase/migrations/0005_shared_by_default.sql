-- Запись без указания хранилища идёт в общую базу знаний (раньше — в личное).
-- Если у пользователя там нет прав на запись, остаётся личное хранилище.
create or replace function public.agent_save_document(
  p_user_id uuid,
  p_title text,
  p_content text,
  p_chunks jsonb,
  p_space_id uuid default null,
  p_source text default 'agent',
  p_source_ref text default null,
  p_document_id uuid default null
)
returns uuid
language plpgsql volatile set search_path = ''
as $$
declare
  v_shared constant uuid := '00000000-0000-0000-0000-000000000001';
  v_space uuid := p_space_id;
  v_doc uuid;
begin
  if p_document_id is not null then
    select d.space_id into v_space from public.documents d where d.id = p_document_id;
    if v_space is null then
      raise exception 'document not found';
    end if;
  elsif v_space is null then
    if coalesce(private.space_role_of(v_shared, p_user_id) >= 'editor', false) then
      v_space := v_shared;
    else
      select s.id into v_space from public.spaces s where s.owner_id = p_user_id and s.kind = 'personal';
    end if;
  end if;

  if coalesce(private.space_role_of(v_space, p_user_id) >= 'editor', false) is not true then
    raise exception 'no write access to this space';
  end if;

  if p_document_id is not null then
    update public.documents d
    set title = p_title, content = p_content, updated_at = now()
    where d.id = p_document_id
    returning d.id into v_doc;
  else
    insert into public.documents (space_id, title, content, source, source_ref, created_by)
    values (v_space, p_title, p_content, p_source, p_source_ref, p_user_id)
    on conflict on constraint documents_source_ref_unique
    do update set title = excluded.title, content = excluded.content, updated_at = now()
    returning id into v_doc;
  end if;

  delete from public.chunks c where c.document_id = v_doc;

  insert into public.chunks (document_id, space_id, chunk_index, content, embedding)
  select v_doc, v_space, (e.ord - 1)::int, e.item ->> 'content',
         (e.item ->> 'embedding')::extensions.vector(1536)
  from jsonb_array_elements(p_chunks) with ordinality as e(item, ord);

  return v_doc;
end;
$$;

-- Общая база идёт первой в списке: сайт выбирает первое хранилище по умолчанию.
create or replace function public.agent_list_spaces(p_user_id uuid)
returns table (id uuid, name text, kind public.space_kind, role public.space_role, documents bigint)
language sql stable set search_path = ''
as $$
  select s.id, s.name, s.kind, m.role,
         (select count(*) from public.documents d where d.space_id = s.id)
  from public.space_members m
  join public.spaces s on s.id = m.space_id
  where m.user_id = p_user_id
  order by s.kind desc, s.name;
$$;
