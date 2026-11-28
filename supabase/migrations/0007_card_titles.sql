-- У сессий исходный заголовок — это первая реплика пользователя, часто служебная или обрывочная.
-- Когда карточка готова, заголовком записи становится название из карточки.
create or replace function public.cards_complete(p_document_id uuid, p_card jsonb, p_model text)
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
  update public.documents d
  set card_status = 'done', card_claimed_at = null,
      title = case when d.source in ('claude_code', 'codex') and coalesce(p_card ->> 'title', '') <> ''
                   then p_card ->> 'title' else d.title end
  where d.id = p_document_id and d.card_status = 'processing';
end;
$$;

update public.documents d
set title = k.title
from public.cards k
where k.document_id = d.id and d.source in ('claude_code', 'codex') and k.title <> '';
