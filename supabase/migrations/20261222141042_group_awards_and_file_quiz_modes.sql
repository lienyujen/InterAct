alter table public.participant_points add column if not exists group_award_id uuid;
alter table public.participant_points drop constraint if exists participant_points_points_check;
alter table public.participant_points add constraint participant_points_points_check
  check (points > 0 and (group_award_id is not null or points <= 10));

create table if not exists public.group_award_batches (
  session_id uuid not null references public.sessions(id) on delete cascade,
  request_id uuid not null,
  primary key (session_id, request_id)
);
alter table public.group_award_batches enable row level security;
revoke all on public.group_award_batches from public, anon, authenticated;
grant select, insert, update, delete on public.group_award_batches to service_role;

create or replace function public.award_classroom_groups(target_session uuid, batch_id uuid, awards jsonb)
returns integer language plpgsql set search_path = '' as $$
declare
  state jsonb;
  affected integer;
begin
  select classroom_groups into state from public.sessions where id = target_session for share;
  insert into public.group_award_batches values (target_session, batch_id) on conflict do nothing;
  if not found then return 0; end if;
  if jsonb_typeof(awards) is distinct from 'object' or awards = '{}'::jsonb then
    raise exception '請填寫至少一組的加分。';
  end if;
  if exists (
    select 1 from jsonb_each(awards) a
    where jsonb_typeof(a.value) <> 'number' or a.value::text !~ '^[1-9][0-9]{0,9}$'
      or (a.value::text)::numeric > 2147483647
      or not exists (select 1 from jsonb_array_elements(coalesce(state -> 'groups','[]'::jsonb)) g where g ->> 'id' = a.key)
  ) then
    raise exception '加分須為正整數，且組別須在目前名單中。';
  end if;
  insert into public.participant_points(session_id, participant_id, points, group_award_id)
  select target_session, p.id, a.value::integer, batch_id
  from public.participants p
  join jsonb_each_text(awards) a on a.key = state -> 'members' ->> p.id::text
  where p.session_id = target_session and p.removed_at is null;
  get diagnostics affected = row_count;
  return affected;
end;
$$;
revoke all on function public.award_classroom_groups(uuid, uuid, jsonb) from public, anon, authenticated;
grant execute on function public.award_classroom_groups(uuid, uuid, jsonb) to service_role;

alter table public.participants add column if not exists device_count integer not null default 1;
alter table public.participants add column if not exists identity_separated boolean not null default false;
create index if not exists participants_session_display_name_idx on public.participants (session_id, lower(btrim(name)));

create table if not exists public.participant_devices (
  session_id uuid not null references public.sessions(id) on delete cascade,
  device_id text not null,
  participant_id uuid not null references public.participants(id) on delete cascade,
  token_hash text not null,
  primary key (session_id, device_id)
);
create index if not exists participant_devices_participant_idx on public.participant_devices (participant_id);
create unique index if not exists participant_devices_token_idx on public.participant_devices (session_id, token_hash);
alter table public.participant_devices enable row level security;
revoke all on public.participant_devices from public, anon, authenticated;
grant select, insert, update, delete on public.participant_devices to service_role;

create or replace function public.join_classroom_device(target_session uuid, display_name text, device text, credential text)
returns jsonb language plpgsql set search_path = '' as $$
declare
  current_participant public.participants%rowtype;
  blocked boolean;
begin
  perform 1 from public.sessions where id = target_session and status = 'active' for update;
  if not found then raise exception '這個場次目前無法加入。'; end if;

  select p.* into current_participant from public.participant_devices d
    join public.participants p on p.id = d.participant_id
    where d.session_id = target_session and d.device_id = device;
  if not found then
    select p.* into current_participant from public.participants p
      where p.session_id = target_session and p.device_id = device;
  end if;

  if current_participant.removed_at is not null then
    delete from public.participant_devices where session_id = target_session and device_id = device;
    update public.participants set device_id = 'removed:' || id::text
      where session_id = target_session and device_id = device and removed_at is not null;
    current_participant := null;
  end if;

  if current_participant.id is null then
    select exists (
      select 1 from public.participants p where p.session_id = target_session
      and lower(btrim(p.name)) = lower(btrim(display_name)) and p.identity_separated and p.removed_at is null
    ) into blocked;
    if not blocked then
      select p.* into current_participant from public.participants p
        where p.session_id = target_session and p.removed_at is null
          and lower(btrim(p.name)) = lower(btrim(display_name))
        order by p.joined_at, p.id limit 1;
    end if;
    if current_participant.id is null then
      insert into public.participants(session_id, name, device_id, identity_separated)
        values (target_session, display_name, device, blocked) returning * into current_participant;
    end if;
  end if;

  insert into public.participant_devices(session_id, device_id, participant_id, token_hash)
  values (target_session, device, current_participant.id, credential)
  on conflict (session_id, device_id) do update set token_hash = excluded.token_hash,
    participant_id = excluded.participant_id;
  if current_participant.device_id = device then
    delete from public.participant_session_keys where participant_id = current_participant.id;
  end if;
  update public.participants p set device_count = (
    select count(*) from public.participant_devices d where d.participant_id = p.id and d.device_id <> p.device_id
  ) + 1, last_seen_at = now() where p.id = current_participant.id returning * into current_participant;
  return to_jsonb(current_participant);
end;
$$;

create or replace function public.split_classroom_devices(target_session uuid, actor uuid)
returns integer language plpgsql set search_path = '' as $$
declare
  state jsonb;
  original public.participants%rowtype;
  device record;
  new_participant uuid;
  group_id text;
  moved integer := 0;
begin
  select classroom_groups into state from public.sessions where id = target_session for update;
  select * into original from public.participants where id = actor and session_id = target_session and removed_at is null for update;
  if not found or original.device_count < 2 then return 0; end if;

  group_id := state -> 'members' ->> actor::text;
  for device in select device_id from public.participant_devices
    where participant_id = actor and session_id = target_session and device_id <> original.device_id
  loop
    insert into public.participants(session_id, name, device_id, identity_separated)
      values (target_session, original.name, device.device_id, true)
      returning id into new_participant;
    update public.participant_devices d set participant_id = new_participant
      where d.session_id = target_session and d.device_id = device.device_id;
    if group_id is not null then
      state := jsonb_set(state, array['members', new_participant::text], to_jsonb(group_id), true);
    end if;
    update public.questions set target_participant_ids = array_append(target_participant_ids, new_participant)
      where session_id = target_session and status = 'active' and actor = any(target_participant_ids);
    moved := moved + 1;
  end loop;
  update public.sessions set classroom_groups = state, classroom_group_revision = classroom_group_revision + 1
    where id = target_session and group_id is not null;
  update public.participants set device_count = 1, identity_separated = true where id = actor;
  return moved;
end;
$$;
revoke all on function public.join_classroom_device(uuid,text,text,text), public.split_classroom_devices(uuid,uuid)
  from public, anon, authenticated;
grant execute on function public.join_classroom_device(uuid,text,text,text), public.split_classroom_devices(uuid,uuid)
  to service_role;

create or replace function interact_private.valid_group_member(target_session uuid, target_participant uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  with credential as (
    select encode(sha256(convert_to(nullif(current_setting('request.headers', true), '')::jsonb
      ->> 'x-interact-participant-token', 'UTF8')), 'hex') as hash
  )
  select exists (
    select 1 from public.participants p cross join credential c
    where p.id = target_participant and p.session_id = target_session and p.removed_at is null
      and (
        exists (select 1 from public.participant_session_keys k where k.participant_id = p.id and k.token_hash = c.hash)
        or exists (select 1 from public.participant_devices d where d.participant_id = p.id and d.session_id = target_session and d.token_hash = c.hash)
      )
  );
$$;

drop policy if exists "verify shared answer identity" on public.answers;
create policy "verify shared answer identity" on public.answers as restrictive for insert to anon, authenticated
with check (not exists (select 1 from public.participants p where p.id = answers.participant_id
  and (p.device_count > 1 or p.identity_separated))
  or interact_private.valid_group_member(answers.session_id, answers.participant_id));

drop policy if exists "verify shared message identity" on public.messages;
create policy "verify shared message identity" on public.messages as restrictive for insert to anon, authenticated
with check (not exists (select 1 from public.participants p where p.id = messages.participant_id
  and (p.device_count > 1 or p.identity_separated))
  or interact_private.valid_group_member(messages.session_id, messages.participant_id));

notify pgrst, 'reload schema';

alter table public.shared_files add column if not exists downloadable boolean not null default false;
alter table public.shared_files add column if not exists storage_bucket text not null default 'interact-files';
insert into storage.buckets (id, name, public) values ('interact-teacher-files', 'interact-teacher-files', false)
on conflict (id) do update set public = false;
drop policy if exists "public read shared files" on public.shared_files;
create policy "public read shared files" on public.shared_files for select to anon, authenticated using (downloadable);

alter table public.quizzes add column if not exists graded boolean not null default true;
alter table public.quizzes drop constraint if exists quizzes_total_points_check;
alter table public.quizzes alter column total_points type numeric(10,2);
alter table public.quizzes add constraint quizzes_total_points_check check (total_points >= 0 and (graded = (total_points > 0)));
alter table public.quiz_items add column if not exists allow_multiple boolean not null default false;
alter table public.quiz_items drop constraint if exists quiz_items_position_check;
alter table public.quiz_items add constraint quiz_items_position_check check (position between 1 and 100);
alter table public.quiz_items drop constraint if exists quiz_items_prompt_text_check;
alter table public.quiz_items add constraint quiz_items_prompt_text_check check (char_length(prompt_text) between 1 and 12000);
alter table public.quiz_items drop constraint if exists quiz_items_points_check;
alter table public.quiz_items alter column points type numeric(10,2);
alter table public.quiz_items add constraint quiz_items_points_check check (points >= 0);
alter table public.quiz_attempts drop constraint if exists quiz_attempts_max_score_check;
alter table public.quiz_attempts drop constraint if exists quiz_attempts_total_score_check;
alter table public.quiz_attempts alter column max_score type numeric(10,2), alter column total_score type numeric(10,2);
alter table public.quiz_attempts add constraint quiz_attempts_max_score_check check (max_score >= 0);
alter table public.quiz_attempts add constraint quiz_attempts_total_score_check check (total_score between 0 and max_score);
alter table public.quiz_item_answers alter column score type numeric(10,2);

notify pgrst, 'reload schema';
