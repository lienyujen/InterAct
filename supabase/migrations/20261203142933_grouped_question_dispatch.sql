alter table public.questions add column if not exists target_participant_ids uuid[];

create schema if not exists interact_private;
grant usage on schema interact_private to anon, authenticated;

create or replace function interact_private.valid_group_member(target_session uuid, target_participant uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.participant_session_keys k
    join public.participants p on p.id = k.participant_id
    where p.id = target_participant and p.session_id = target_session and p.removed_at is null
      and k.token_hash = encode(sha256(convert_to(
        nullif(current_setting('request.headers', true), '')::jsonb ->> 'x-interact-participant-token',
        'UTF8'
      )), 'hex')
  );
$$;
revoke all on function interact_private.valid_group_member(uuid, uuid) from public;
grant execute on function interact_private.valid_group_member(uuid, uuid) to anon, authenticated;

drop policy if exists "answer assigned questions" on public.answers;
create policy "answer assigned questions" on public.answers as restrictive for insert
to anon, authenticated
with check (exists (
  select 1 from public.questions q
  where q.id = answers.question_id and q.session_id = answers.session_id
    and (q.target_participant_ids is null or (
      answers.participant_id = any(q.target_participant_ids)
      and interact_private.valid_group_member(answers.session_id, answers.participant_id)
    ))
));

drop policy if exists "post to assigned boards" on public.board_posts;
create policy "post to assigned boards" on public.board_posts as restrictive for insert
to anon, authenticated
with check (exists (
  select 1 from public.questions q
  where q.id = board_posts.question_id and q.session_id = board_posts.session_id
    and (q.target_participant_ids is null or (
      board_posts.participant_id = any(q.target_participant_ids)
      and interact_private.valid_group_member(board_posts.session_id, board_posts.participant_id)
    ))
));

drop policy if exists "read ungrouped board posts" on public.board_posts;
create policy "read ungrouped board posts" on public.board_posts as restrictive for select
to anon, authenticated
using (exists (
  select 1 from public.questions q
  where q.id = board_posts.question_id and q.session_id = board_posts.session_id
    and q.target_participant_ids is null
));

-- Broadcast an invalidation hint. Post contents stay behind the member check.
create or replace function interact_private.notify_group_board_change()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  changed jsonb;
  board_id uuid;
begin
  if TG_OP = 'DELETE' then changed := to_jsonb(OLD); else changed := to_jsonb(NEW); end if;
  if TG_TABLE_NAME = 'board_posts' then
    board_id := (changed->>'question_id')::uuid;
  else
    select question_id into board_id from public.board_posts where id = (changed->>'post_id')::uuid;
  end if;
  if exists (select 1 from public.questions where id = board_id and target_participant_ids is not null) then
    perform realtime.send('{}'::jsonb, 'refresh', 'group-board:' || board_id, false);
  end if;
  return null;
end;
$$;
revoke all on function interact_private.notify_group_board_change() from public, anon, authenticated;

drop trigger if exists group_board_refresh on public.board_posts;
create trigger group_board_refresh after insert or update or delete on public.board_posts
for each row execute function interact_private.notify_group_board_change();

drop trigger if exists group_board_refresh on public.board_reactions;
create trigger group_board_refresh after insert or delete on public.board_reactions
for each row execute function interact_private.notify_group_board_change();

create or replace function public.repeat_assignment(target_session uuid, target_question uuid, request_id uuid)
returns jsonb language plpgsql security invoker set search_path = '' as $$
declare
  q public.questions%rowtype; source public.questions%rowtype;
  quiz public.quizzes%rowtype; item public.quiz_items%rowtype;
  old_quiz uuid; old_item uuid; new_quiz uuid;
begin
  perform 1 from public.sessions where id=target_session and status='active' for update;
  if not found then raise exception '課堂已結束。'; end if;
  select * into q from public.questions where session_id=target_session and repeat_request_id=request_id;
  if found then return to_jsonb(q); end if;
  select * into source from public.questions where id=target_question and session_id=target_session;
  if not found then raise exception '找不到題目。'; end if;
  if source.type='camera_poll' then raise exception '相機作答請重新拍攝。'; end if;
  q:=source;
  q.id:=gen_random_uuid(); q.repeat_request_id:=request_id;
  q.repeat_root_id:=coalesce(source.repeat_root_id,source.id);
  select coalesce(max(greatest(repeat_number,answer_round)),1)+1 into q.repeat_number from public.questions
    where id=q.repeat_root_id or repeat_root_id=q.repeat_root_id;
  select title into q.title from public.questions where id=q.repeat_root_id;
  q.title:=coalesce(q.title,source.title) || '（第' || q.repeat_number || '輪）';
  q.status:='active'; q.answer_round:=1; q.created_at:=now(); q.started_at:=now(); q.stopped_at:=null;
  q.assignment_audience:=source.target_participant_ids;
  if q.board_revealed_at is not null then q.board_revealed_at:=now(); end if;
  if source.type <> 'send_screen' then
    update public.questions set status='stopped',stopped_at=now()
      where session_id=target_session and status='active' and type<>'board';
  end if;
  insert into public.questions select q.* returning * into q;
  insert into public.question_keys(question_id,session_id,correct_values)
    select q.id,target_session,correct_values from public.question_keys where question_id=source.id;
  if q.type='custom_quiz' then
    select * into quiz from public.quizzes where question_id=source.id;
    if not found or not exists(select 1 from public.quiz_items where quiz_id=quiz.id) then
      raise exception '測驗尚未出題完成，請稍後重試。';
    end if;
    old_quiz:=quiz.id; quiz.id:=gen_random_uuid(); new_quiz:=quiz.id;
    quiz.question_id:=q.id; quiz.created_at:=now();
    insert into public.quizzes select quiz.*;
    for item in select * from public.quiz_items where quiz_id=old_quiz order by position loop
      old_item:=item.id; item.id:=gen_random_uuid(); item.quiz_id:=new_quiz; item.created_at:=now();
      insert into public.quiz_items select item.*;
      insert into public.quiz_item_keys(item_id,accepted_answers,rubric)
        select item.id,accepted_answers,rubric from public.quiz_item_keys where item_id=old_item;
    end loop;
  end if;
  update public.sessions set current_question_id=case when q.type='send_screen'
      then coalesce((select id from public.questions where session_id=target_session and status='active'
        and type not in ('send_screen','board') order by created_at desc limit 1),q.id) else q.id end,
    board_question_id=case when q.type='board' then q.id else board_question_id end where id=target_session;
  return to_jsonb(q);
end; $$;
revoke all on function public.repeat_assignment(uuid,uuid,uuid) from public,anon,authenticated;
grant execute on function public.repeat_assignment(uuid,uuid,uuid) to service_role;

create or replace function public.assignment_progress(target_session uuid, target_question uuid)
returns jsonb language sql security invoker set search_path = '' as $$
  with q as (select * from public.questions where id=target_question and session_id=target_session),
  submitted as (
    select a.participant_id from public.answers a join q on q.id=a.question_id where a.round=q.answer_round
    union select a.participant_id from public.audio_responses a join q on q.id=a.question_id
    union select a.participant_id from public.file_responses a join q on q.id=a.question_id
    union select a.participant_id from public.quiz_attempts a join q on q.id=a.question_id
  )
  select jsonb_build_object('questionId',q.id,'status',q.status,'type',q.type,'round',q.repeat_number,
    'expectedIds',coalesce((select jsonb_agg(p.id) from public.participants p where p.session_id=target_session
      and p.removed_at is null and (
        (q.target_participant_ids is not null and p.id=any(q.target_participant_ids))
        or (q.target_participant_ids is null and (p.id=any(q.assignment_audience)
          or (q.assignment_audience is null and p.joined_at<=q.created_at)
          or p.joined_at between q.created_at and coalesce(q.stopped_at,now())
          or p.id in(select participant_id from submitted))))), '[]'::jsonb),
    'submittedIds',coalesce((select jsonb_agg(participant_id) from submitted
      where q.target_participant_ids is null or participant_id=any(q.target_participant_ids)),'[]'::jsonb)) from q;
$$;
revoke all on function public.assignment_progress(uuid,uuid) from public,anon,authenticated;
grant execute on function public.assignment_progress(uuid,uuid) to service_role;
create or replace function public.submit_written_answer(target_session uuid, target_question uuid, target_participant uuid, target_round integer, response_text text)
returns jsonb language plpgsql security invoker set search_path = '' as $$
declare
  q public.questions%rowtype;
  a public.answers%rowtype;
  student_name text;
  session_status text;
begin
  select status into session_status from public.sessions where id = target_session for share;
  if not found then return null; end if;
  select * into q from public.questions where id = target_question and session_id = target_session
    and type = 'short_answer' and written_grading for share;
  if not found then return null; end if;
  select name into student_name from public.participants where id = target_participant
    and session_id = target_session and removed_at is null;
  if not found or (q.target_participant_ids is not null and not(target_participant = any(q.target_participant_ids))) then
    return null;
  end if;
  select * into a from public.answers where question_id = q.id and participant_id = target_participant and round = target_round;
  if found then return jsonb_build_object('answer', to_jsonb(a), 'created', false); end if;
  if q.status <> 'active' or q.answer_round <> target_round
    or session_status <> 'active'
    or now() > q.started_at + make_interval(secs => q.answer_seconds + 3)
    or response_text is null or char_length(trim(response_text)) not between 1 and 1000 then return null; end if;
  insert into public.answers(session_id, question_id, participant_id, participant_name, answer_text, round)
    values (target_session, q.id, target_participant, student_name, response_text, target_round)
    on conflict (question_id, participant_id, round) do nothing returning * into a;
  if not found then
    select * into a from public.answers where question_id = q.id and participant_id = target_participant and round = target_round;
    return jsonb_build_object('answer', to_jsonb(a), 'created', false);
  end if;
  insert into public.written_answer_grades(answer_id) values (a.id);
  return jsonb_build_object('answer', to_jsonb(a), 'created', true);
end;
$$;

notify pgrst, 'reload schema';
