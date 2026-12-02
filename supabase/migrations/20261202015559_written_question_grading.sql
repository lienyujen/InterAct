alter table public.questions add column if not exists written_grading boolean not null default false;

create table if not exists public.written_question_keys (
  question_id uuid primary key references public.questions(id) on delete cascade,
  rubric text not null,
  reference_answer text not null
);

create table if not exists public.written_answer_grades (
  answer_id uuid primary key references public.answers(id) on delete cascade,
  status text not null default 'pending' check (status in ('pending', 'graded', 'failed', 'reviewed')),
  score numeric(5,2) check (score between 0 and 100),
  feedback text not null default '',
  feedback_en text not null default '',
  updated_at timestamptz not null default clock_timestamp()
);

alter table public.written_question_keys enable row level security;
alter table public.written_answer_grades enable row level security;
revoke all on public.written_question_keys, public.written_answer_grades from public, anon, authenticated;
grant select, insert, update, delete on public.written_question_keys, public.written_answer_grades to service_role;

drop policy if exists "submit written assessments via function" on public.answers;
create policy "submit written assessments via function" on public.answers as restrictive for insert
to anon, authenticated with check (not exists (
  select 1 from public.questions where id = answers.question_id and written_grading
));

create or replace function public.copy_written_question_key() returns trigger
language plpgsql security invoker set search_path = '' as $$
begin
  insert into public.written_question_keys(question_id, rubric, reference_answer)
  select NEW.id, rubric, reference_answer from public.written_question_keys where question_id = NEW.repeat_root_id;
  if not found then raise exception '找不到原題的評分標準。'; end if;
  return NEW;
end;
$$;
revoke all on function public.copy_written_question_key() from public, anon, authenticated;
drop trigger if exists copy_written_question_key on public.questions;
create trigger copy_written_question_key after insert on public.questions for each row
when (NEW.written_grading and NEW.repeat_root_id is not null)
execute function public.copy_written_question_key();

create or replace function public.publish_written_question(target_session uuid, target_question uuid, rubric_text text, reference_text text)
returns jsonb language plpgsql security invoker set search_path = '' as $$
declare
  q public.questions%rowtype;
begin
  perform 1 from public.sessions where id = target_session and status = 'active' for update;
  if not found then raise exception '課堂已結束。'; end if;
  select * into q from public.questions where id = target_question and session_id = target_session
    and status = 'draft' and type = 'short_answer' and written_grading for update;
  if not found then raise exception '找不到待派送的問答題。'; end if;
  insert into public.written_question_keys values (q.id, rubric_text, reference_text);
  update public.questions set status = 'stopped', stopped_at = now()
    where session_id = target_session and status = 'active' and type <> 'board';
  update public.questions set status = 'active', started_at = now() where id = q.id returning * into q;
  update public.sessions set current_question_id = q.id where id = target_session;
  return to_jsonb(q);
end;
$$;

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
  if not found then return null; end if;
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

revoke all on function public.publish_written_question(uuid, uuid, text, text),
  public.submit_written_answer(uuid, uuid, uuid, integer, text) from public, anon, authenticated;
grant execute on function public.publish_written_question(uuid, uuid, text, text),
  public.submit_written_answer(uuid, uuid, uuid, integer, text) to service_role;
notify pgrst, 'reload schema';
