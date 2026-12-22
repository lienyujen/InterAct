alter table public.questions add column if not exists audio_ai_grading boolean not null default true;
alter table public.hotspot_pins add column if not exists pin_times jsonb not null default '{}';
alter table public.hotspot_scorecards add column if not exists scored_at timestamptz;
alter table public.hotspot_scorecards add column if not exists stage_ids uuid[] not null default '{}';

create or replace function interact_private.stamp_hotspot_pins()
returns trigger language plpgsql security invoker set search_path = '' as $$
declare
  saved_times jsonb := '{}';
begin
  if tg_op = 'UPDATE' then saved_times := old.pin_times; end if;
  select coalesce(jsonb_object_agg(pin, coalesce(saved_times -> pin, to_jsonb(clock_timestamp()))), '{}')
    into new.pin_times
    from unnest(new.positions) pin;
  return new;
end;
$$;

revoke all on function interact_private.stamp_hotspot_pins() from public, anon, authenticated;
drop trigger if exists stamp_hotspot_pins on public.hotspot_pins;
create trigger stamp_hotspot_pins before insert or update of positions on public.hotspot_pins
for each row execute function interact_private.stamp_hotspot_pins();

create or replace function interact_private.freeze_hotspot_pins()
returns trigger language plpgsql security invoker set search_path = '' as $$
begin
  if new.answer_round <> old.answer_round or (old.status = 'stopped' and new.status = 'active') then
    raise exception '已鎖定的圖上點選無法重新開放。';
  end if;
  if old.status = 'active' and new.status = 'stopped' then
    insert into public.answers (session_id, question_id, participant_id, participant_name, answer_values, round)
    select new.session_id, new.id, p.id, p.name, pins.positions, new.answer_round
    from public.hotspot_pins pins join public.participants p on p.id = pins.participant_id
    where pins.question_id = new.id and p.removed_at is null
      and (cardinality(pins.positions) > 0 or exists (
        select 1 from public.answers a where a.question_id = new.id and a.participant_id = p.id and a.round = new.answer_round
      ))
    on conflict (question_id, participant_id, round) do update set answer_values = excluded.answer_values;
    perform realtime.send('{}'::jsonb, 'refresh', 'hotspot:' || new.id, false);
  end if;
  return new;
end;
$$;

create or replace function public.award_hotspot_stage(target_session uuid, target_question uuid, stage_id uuid, area jsonb)
returns boolean language plpgsql security invoker set search_path = '' as $$
declare
  q public.questions%rowtype;
  card public.hotspot_scorecards%rowtype;
  left_edge numeric := (area->>'left')::numeric;
  right_edge numeric := (area->>'right')::numeric;
  top_edge numeric := (area->>'top')::numeric;
  bottom_edge numeric := (area->>'bottom')::numeric;
  stage_time timestamptz;
begin
  -- Pin saves take a shared lock on this row, so the stage uses exactly the
  -- pins accepted up to the instant this exclusive lock is acquired.
  select * into q from public.questions where id = target_question and session_id = target_session
    and hotspot_live and status in ('active','stopped') for update;
  if not found or stage_id is null or left_edge is null or right_edge is null or top_edge is null or bottom_edge is null
    or left_edge < 0 or top_edge < 0 or right_edge > 1 or bottom_edge > 1 or left_edge >= right_edge or top_edge >= bottom_edge then
    return false;
  end if;
  select * into card from public.hotspot_scorecards where question_id = target_question;
  if stage_id = any(card.stage_ids) then return true; end if;
  if card.question_id is not null and (card.scored_at is null or jsonb_array_length(card.areas) >= 10) then
    return false;
  end if;
  stage_time := clock_timestamp();
  insert into public.hotspot_scorecards (question_id, areas, scored_at, stage_ids)
    values (target_question, jsonb_build_array(area), stage_time, array[stage_id])
  on conflict (question_id) do update set areas = hotspot_scorecards.areas || excluded.areas,
    scored_at = excluded.scored_at, stage_ids = hotspot_scorecards.stage_ids || excluded.stage_ids;

  insert into public.answers (session_id, question_id, participant_id, participant_name, round, hotspot_score)
  select target_session, target_question, p.id, p.name, q.answer_round, 2
  from public.hotspot_pins draft join public.participants p on p.id = draft.participant_id
  where draft.question_id = target_question and p.removed_at is null and exists (
    select 1 from unnest(draft.positions) pin
    where (card.scored_at is null or (draft.pin_times ->> pin)::timestamptz > card.scored_at)
      and split_part(pin, ',', 1)::numeric between left_edge and right_edge
      and split_part(pin, ',', 2)::numeric between top_edge and bottom_edge
  )
  on conflict (question_id, participant_id, round) do update
    set hotspot_score = least(20, coalesce(answers.hotspot_score, 0) + excluded.hotspot_score);
  perform realtime.send('{}'::jsonb, 'refresh', 'hotspot:' || target_question, false);
  return true;
end;
$$;

revoke all on function public.award_hotspot_stage(uuid, uuid, uuid, jsonb) from public, anon, authenticated;
grant execute on function public.award_hotspot_stage(uuid, uuid, uuid, jsonb) to service_role;
notify pgrst, 'reload schema';
