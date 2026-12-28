alter table public.quizzes add column if not exists original_exam jsonb;
alter table public.quiz_item_answers add column if not exists image_path text;
alter table public.quiz_items drop constraint if exists quiz_items_type_check;
alter table public.quiz_items add constraint quiz_items_type_check
  check (type in ('multiple_choice', 'fill_blank', 'short_answer', 'ordering', 'matching'));
alter table public.questions drop constraint if exists questions_answer_seconds_check;
alter table public.questions add constraint questions_answer_seconds_check
  check (answer_seconds is null or answer_seconds between 5 and (case when type='custom_quiz' then 10800 else 600 end));

insert into storage.buckets(id, name, public, file_size_limit, allowed_mime_types)
values ('interact-exam-answers', 'interact-exam-answers', false, 5242880, array['image/jpeg','image/png','image/webp'])
on conflict (id) do update set public=false, file_size_limit=excluded.file_size_limit, allowed_mime_types=excluded.allowed_mime_types;

create or replace function public.publish_original_exam(target_session uuid, draft_id uuid, draft_title text, audience uuid[], answer_time integer, exam jsonb, items jsonb)
returns jsonb language plpgsql security invoker set search_path = '' as $$
declare
  q public.questions%rowtype;
  exam_id uuid := gen_random_uuid();
  item jsonb;
  item_id uuid;
  item_position integer := 0;
begin
  perform 1 from public.sessions where id=target_session and status='active' for update;
  if not found then raise exception '場次已停止。'; end if;
  select * into q from public.questions where id=draft_id and session_id=target_session and type='custom_quiz';
  if found then return to_jsonb(q); end if;
  update public.questions set status='stopped', stopped_at=now()
    where session_id=target_session and status='active' and type<>'board';
  insert into public.questions(id,session_id,type,status,title,target_participant_ids,assignment_audience,answer_seconds)
    values (draft_id,target_session,'custom_quiz','active',draft_title,audience,audience,answer_time)
    returning * into q;
  insert into public.quizzes(id,session_id,question_id,title,direction,requested_type,total_points,graded,original_exam)
    values (exam_id,target_session,q.id,draft_title,'','random',
      (select sum((entry->>'points')::numeric) from jsonb_array_elements(items) entry),true,exam);
  for item in select value from jsonb_array_elements(items) loop
    item_position := item_position + 1;
    insert into public.quiz_items(quiz_id, position, type, prompt_text, options, points, allow_multiple)
      values (exam_id,item_position,item->>'type',item->>'prompt_text',item->'options',(item->>'points')::numeric,
        coalesce((item->>'allow_multiple')::boolean,false))
      returning id into item_id;
    insert into public.quiz_item_keys(item_id,accepted_answers,rubric)
      values (item_id,array(select jsonb_array_elements_text(item->'accepted_answers')),item->>'rubric');
  end loop;
  update public.sessions set current_question_id=q.id where id=target_session;
  return to_jsonb(q);
end;
$$;

create or replace function public.submit_original_exam(target_session uuid, target_question uuid, target_quiz uuid,
  actor uuid, actor_name text, attempt_id uuid, responses jsonb)
returns jsonb language plpgsql security invoker set search_path = '' as $$
declare
  q public.questions%rowtype;
  quiz public.quizzes%rowtype;
  attempt public.quiz_attempts%rowtype;
begin
  perform 1 from public.sessions where id=target_session and status='active' for share;
  if not found then raise exception '測驗已停止作答。'; end if;
  select * into q from public.questions where id=target_question and session_id=target_session and status='active' for share;
  if not found or (q.target_participant_ids is not null and not (actor=any(q.target_participant_ids))) then
    raise exception '測驗已停止或未派送給你。';
  end if;
  if q.answer_seconds is not null and clock_timestamp() > q.started_at + make_interval(secs => q.answer_seconds + 3) then
    raise exception '作答時間已結束。';
  end if;
  select * into quiz from public.quizzes where id=target_quiz and question_id=q.id and original_exam is not null;
  if not found then raise exception '找不到原卷。'; end if;
  insert into public.quiz_attempts(id,session_id,question_id,quiz_id,participant_id,participant_name,max_score,status)
    values (attempt_id,target_session,q.id,quiz.id,actor,actor_name,quiz.total_points,
      case when quiz.original_exam->>'collectOnly'='true' then 'graded' else 'grading' end)
    returning * into attempt;
  insert into public.quiz_item_answers(attempt_id,item_id,answer_text,answer_values,image_path)
    select attempt.id,r.item_id,r.answer_text,r.answer_values,r.image_path
    from jsonb_to_recordset(responses) as r(item_id uuid,answer_text text,answer_values text[],image_path text)
    join public.quiz_items i on i.id=r.item_id and i.quiz_id=quiz.id;
  insert into public.answers(session_id,question_id,participant_id,participant_name,answer_text,round)
    values (target_session,q.id,actor,actor_name,case when attempt.status='graded' then '[原卷已交卷]' else '[自訂測驗評分中]' end,q.answer_round);
  return to_jsonb(attempt);
end;
$$;

revoke all on function public.publish_original_exam(uuid,uuid,text,uuid[],integer,jsonb,jsonb),
  public.submit_original_exam(uuid,uuid,uuid,uuid,text,uuid,jsonb) from public,anon,authenticated;
grant execute on function public.publish_original_exam(uuid,uuid,text,uuid[],integer,jsonb,jsonb),
  public.submit_original_exam(uuid,uuid,uuid,uuid,text,uuid,jsonb) to service_role;
notify pgrst, 'reload schema';
