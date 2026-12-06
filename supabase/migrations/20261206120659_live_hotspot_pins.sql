-- Live drafts belong to the student who made them and the teacher. The public
-- Realtime topic carries only a refresh hint, never names or coordinates.
alter table public.questions add column if not exists hotspot_live boolean not null default false;

create table if not exists public.hotspot_pins (
  question_id uuid not null references public.questions(id) on delete cascade,
  participant_id uuid not null references public.participants(id) on delete cascade,
  positions text[] not null,
  primary key (question_id, participant_id)
);
create index if not exists hotspot_pins_participant_idx on public.hotspot_pins (participant_id);

create table if not exists public.hotspot_scorecards (
  question_id uuid primary key references public.questions(id) on delete cascade,
  areas jsonb not null
);
alter table public.hotspot_pins enable row level security;
alter table public.hotspot_scorecards enable row level security;
revoke all on public.hotspot_pins, public.hotspot_scorecards from public, anon, authenticated;
grant select, insert, update, delete on public.hotspot_pins, public.hotspot_scorecards to service_role;

alter table public.answers add column if not exists hotspot_score integer
  check (hotspot_score between 0 and 20 and mod(hotspot_score, 2) = 0);

drop policy if exists "live hotspots use verified pin updates" on public.answers;
create policy "live hotspots use verified pin updates" on public.answers as restrictive for insert
to anon, authenticated with check (
  hotspot_score is null
  and not exists (select 1 from public.questions q where q.id = question_id and q.hotspot_live)
);

create or replace function public.save_hotspot_pins(target_session uuid, target_question uuid, actor uuid, pins text[])
returns boolean language plpgsql security invoker set search_path = '' as $$
declare
  q public.questions%rowtype;
begin
  perform 1 from public.sessions where id = target_session and status = 'active'
    and current_question_id = target_question for share;
  if not found then return false; end if;

  -- Writers can share this lock with each other. Stopping the question waits
  -- for accepted edits, then archives that exact snapshot in the same transaction.
  select * into q from public.questions where id = target_question and session_id = target_session for share;
  if not found or not q.hotspot_live or q.status <> 'active'
    or (q.target_participant_ids is not null and not (actor = any(q.target_participant_ids)))
    or (q.answer_seconds is not null and q.started_at is not null
        and clock_timestamp() > q.started_at + make_interval(secs => q.answer_seconds + 3))
    or not exists (select 1 from public.participants where id = actor and session_id = target_session and removed_at is null)
    or pins is null or cardinality(pins) > coalesce(q.max_pins, 1)
    or exists (select 1 from unnest(pins) p where p is null or length(p) <> 13 or p !~ '^(0[.][0-9]{4}|1[.]0000),(0[.][0-9]{4}|1[.]0000)')
  then return false; end if;

  insert into public.hotspot_pins (question_id, participant_id, positions)
  values (target_question, actor, pins)
  on conflict (question_id, participant_id) do update set positions = excluded.positions
  where public.hotspot_pins.positions is distinct from excluded.positions;

  if found then perform realtime.send('{}'::jsonb, 'refresh', 'hotspot:' || target_question, false); end if;
  return true;
end;
$$;
revoke all on function public.save_hotspot_pins(uuid, uuid, uuid, text[]) from public, anon, authenticated;
grant execute on function public.save_hotspot_pins(uuid, uuid, uuid, text[]) to service_role;

create or replace function interact_private.freeze_hotspot_pins()
returns trigger language plpgsql security invoker set search_path = '' as $$
begin
  if new.answer_round <> old.answer_round or (old.status = 'stopped' and new.status = 'active') then
    raise exception '已鎖定的圖上點選無法重新開放。';
  end if;

  if old.status = 'active' and new.status = 'stopped' then
    insert into public.answers (session_id, question_id, participant_id, participant_name, answer_values, round)
    select new.session_id, new.id, p.id, p.name, pins.positions, new.answer_round
      from public.hotspot_pins pins
      join public.participants p on p.id = pins.participant_id
      where pins.question_id = new.id and p.removed_at is null and cardinality(pins.positions) > 0
    on conflict (question_id, participant_id, round) do nothing;
    perform realtime.send('{}'::jsonb, 'refresh', 'hotspot:' || new.id, false);
  end if;
  return new;
end;
$$;
revoke all on function interact_private.freeze_hotspot_pins() from public, anon, authenticated;
drop trigger if exists freeze_hotspot_pins on public.questions;
create trigger freeze_hotspot_pins after update of status, answer_round on public.questions
for each row when (old.hotspot_live and (old.status is distinct from new.status or old.answer_round is distinct from new.answer_round))
execute function interact_private.freeze_hotspot_pins();

create or replace function public.confirm_hotspot_score(target_session uuid, target_question uuid, areas jsonb, scores jsonb)
returns boolean language plpgsql security invoker set search_path = '' as $$
declare
  max_pins integer;
  locked_round integer;
begin
  select coalesce(q.max_pins, 1), q.answer_round into max_pins, locked_round from public.questions q
  where q.id = target_question and q.session_id = target_session and q.hotspot_live and q.status = 'stopped'
  for update;
  if not found or jsonb_typeof(areas) is distinct from 'array' then return false; end if;
  if jsonb_array_length(areas) not between 1 and max_pins then return false; end if;

  -- Commit the scorecard and answer grades together. A retried confirmation
  -- keeps the original grades.
  insert into public.hotspot_scorecards (question_id, areas) values (target_question, areas)
  on conflict (question_id) do nothing;
  if not found then return false; end if;

  with scored_answers as (
    select a.id,
      2 * least(greatest(coalesce(score.hits, 0), 0), cardinality(a.answer_values), jsonb_array_length(areas)) as points
    from public.answers a
    left join jsonb_to_recordset(scores) as score(participant_id uuid, hits integer)
      on score.participant_id = a.participant_id
    where a.question_id = target_question and a.round = locked_round
  )
  update public.answers a
  set hotspot_score = scored_answers.points
  from scored_answers where a.id = scored_answers.id;
  perform realtime.send('{}'::jsonb, 'refresh', 'hotspot:' || target_question, false);
  return true;
end;
$$;
revoke all on function public.confirm_hotspot_score(uuid, uuid, jsonb, jsonb) from public, anon, authenticated;
grant execute on function public.confirm_hotspot_score(uuid, uuid, jsonb, jsonb) to service_role;

notify pgrst, 'reload schema';
