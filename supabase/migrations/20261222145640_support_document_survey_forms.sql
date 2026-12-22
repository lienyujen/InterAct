alter table public.quizzes add column if not exists survey_description text;
alter table public.quiz_items add column if not exists survey_details jsonb;
create or replace function public.submit_classroom_survey(
  target_session uuid, target_question uuid, target_quiz uuid, actor uuid,
  participant_display_name text, attempt_id uuid, responses jsonb
) returns jsonb language plpgsql set search_path = '' as $$
declare
  activity public.questions%rowtype;
  attempt public.quiz_attempts%rowtype;
begin
  perform 1 from public.sessions where id = target_session and status = 'active' for share;
  if not found then raise exception '問卷已停止填答。'; end if;
  select * into activity from public.questions
    where id = target_question and session_id = target_session and status = 'active' for share;
  if not found then raise exception '問卷已停止填答。'; end if;
  if activity.answer_seconds is not null and activity.started_at is not null
    and clock_timestamp() > activity.started_at + make_interval(secs => activity.answer_seconds + 3) then
    raise exception '填答時間已結束。';
  end if;
  if not exists (select 1 from public.quizzes where id = target_quiz and question_id = target_question and not graded) then
    raise exception '找不到可填答的問卷。';
  end if;
  insert into public.quiz_attempts(id, session_id, question_id, quiz_id, participant_id, participant_name, status, max_score)
    values (attempt_id, target_session, target_question, target_quiz, actor, participant_display_name, 'graded', 0)
    returning * into attempt;
  insert into public.quiz_item_answers(attempt_id, item_id, answer_text, answer_values)
    select attempt_id, r.item_id, r.answer_text, r.answer_values
    from jsonb_to_recordset(responses) as r(item_id uuid, answer_text text, answer_values text[]);
  insert into public.answers(session_id, question_id, participant_id, participant_name, answer_text, round)
    values (target_session, target_question, actor, participant_display_name, '[問卷已送出]', activity.answer_round);
  return to_jsonb(attempt);
end;
$$;
revoke all on function public.submit_classroom_survey(uuid,uuid,uuid,uuid,text,uuid,jsonb) from public, anon, authenticated;
grant execute on function public.submit_classroom_survey(uuid,uuid,uuid,uuid,text,uuid,jsonb) to service_role;
notify pgrst, 'reload schema';
