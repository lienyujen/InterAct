alter table public.sessions add column if not exists classroom_groups jsonb;
alter table public.sessions add column if not exists classroom_group_revision integer not null default 0;

create or replace function public.change_classroom_groups(
  target_session uuid, actor uuid, operation text, input jsonb
) returns jsonb language plpgsql security invoker set search_path = '' as $$
declare
  state jsonb;
  item jsonb;
  group_id text := input->>'id';
  label text;
  label_key text;
  icon text;
begin
  select classroom_groups into state from public.sessions
  where id=target_session and status='active' for update;
  if not found then raise exception '課程已結束。'; end if;
  state := coalesce(state, '{"groups": [], "members": {}, "chosen": {}, "round": null, "allowCustom": false}'::jsonb);

  if actor is not null then
    if operation <> 'choose' or not exists (
      select 1 from public.participants where id=actor and session_id=target_session and removed_at is null
    ) then raise exception '學員無法操作分組。'; end if;
    if state->>'round' is null or state->>'round' is distinct from input->>'round' then
      raise exception '這一輪選組已結束。';
    end if;
    if (state->'chosen') ? actor::text then return state; end if;
    if group_id is null and not (state->>'allowCustom')::boolean then raise exception '老師尚未開放自訂組名。'; end if;
  elsif operation = 'choose' then raise exception '缺少學員身分。';
  end if;

  if operation in ('add','rename') or (operation='choose' and group_id is null) then
    label := btrim(regexp_replace(normalize(coalesce(input->>'name',''), NFKC), '[[:space:]]+', ' ', 'g'));
    if char_length(label) not between 1 and 32 then raise exception '組名請輸入 1 到 32 個字。'; end if;
    label_key := lower(label);
    select value into item from jsonb_array_elements(state->'groups')
      where lower(value->>'name')=label_key and (operation<>'rename' or value->>'id'<>group_id);
    if found then
      if operation <> 'choose' then raise exception '這個組名已存在。'; end if;
      group_id := item->>'id';
    elsif operation = 'rename' then
      if not exists(select 1 from jsonb_array_elements(state->'groups') where value->>'id'=group_id) then
        raise exception '找不到此組別。';
      end if;
      state := jsonb_set(state, '{groups}', (
        select jsonb_agg(case when value->>'id'=group_id then value || jsonb_build_object('name',label,'icon',coalesce(input->>'icon', value->>'icon')) else value end order by ord)
        from jsonb_array_elements(state->'groups') with ordinality as g(value,ord)
      ));
    else
      if jsonb_array_length(state->'groups') >= 100 then raise exception '每場最多 100 組。'; end if;
      group_id := gen_random_uuid()::text;
      icon := case when actor is null then left(coalesce(nullif(input->>'icon',''),'🎨'),12) else '🌱' end;
      state := jsonb_set(state, '{groups}', (state->'groups') || jsonb_build_array(jsonb_build_object('id',group_id,'name',label,'icon',icon)));
    end if;
  end if;

  case operation
    when 'generate' then
      if jsonb_typeof(input->'groups') is distinct from 'array' then raise exception '組別資料格式不正確。'; end if;
      if jsonb_array_length(state->'groups')+jsonb_array_length(input->'groups')>100 then raise exception '每場最多 100 組。'; end if;
      for item in select value from jsonb_array_elements(input->'groups') loop
        label := btrim(regexp_replace(normalize(coalesce(item->>'name',''), NFKC), '[[:space:]]+', ' ', 'g'));
        if char_length(label) not between 1 and 32 then raise exception '組名請輸入 1 到 32 個字。'; end if;
        if exists(select 1 from jsonb_array_elements(state->'groups') where lower(value->>'name')=lower(label)) then
          raise exception '這個組名已存在。';
        end if;
        icon := left(coalesce(nullif(item->>'icon',''),'🎨'),12);
        state := jsonb_set(state, '{groups}', (state->'groups') || jsonb_build_array(
          jsonb_build_object('id',gen_random_uuid(),'name',label,'icon',icon)));
      end loop;
    when 'import' then
      if jsonb_array_length(state->'groups')>0 then return state; end if;
      if jsonb_typeof(input->'legacy') is distinct from 'object' then raise exception '舊組別資料格式不正確。'; end if;
      for item in select jsonb_build_object('name',key,'ids',value) from jsonb_each(input->'legacy') limit 100 loop
        label := btrim(regexp_replace(normalize(item->>'name', NFKC), '[[:space:]]+', ' ', 'g'));
        if char_length(label) not between 1 and 32 or jsonb_typeof(item->'ids') <> 'array' then continue; end if;
        select value->>'id' into group_id from jsonb_array_elements(state->'groups') where lower(value->>'name')=lower(label);
        if not found then
          group_id := gen_random_uuid()::text;
          state := jsonb_set(state, '{groups}', (state->'groups') || jsonb_build_array(jsonb_build_object('id',group_id,'name',label,'icon','🎨')));
        end if;
        state := jsonb_set(state, '{members}', (state->'members') || coalesce((
          select jsonb_object_agg(id::text,group_id) from public.participants
          where session_id=target_session and removed_at is null and (item->'ids') ? id::text
        ),'{}'::jsonb));
      end loop;
    when 'assign' then
      if not exists(select 1 from public.participants where id=(input->>'participantId')::uuid and session_id=target_session and removed_at is null) then raise exception '找不到此學員。'; end if;
      if group_id is null then
        state := jsonb_set(state, '{members}', (state->'members') - (input->>'participantId'));
      else
        if not exists(select 1 from jsonb_array_elements(state->'groups') where value->>'id'=group_id) then raise exception '找不到此組別。'; end if;
        state := jsonb_set(state, array['members',input->>'participantId'], to_jsonb(group_id));
      end if;
      if state->>'round' is not null then
        state := jsonb_set(state, array['chosen',input->>'participantId'], 'true'::jsonb);
      end if;
    when 'choose' then
      if not exists(select 1 from jsonb_array_elements(state->'groups') where value->>'id'=group_id) then raise exception '找不到此組別。'; end if;
      state := jsonb_set(state, array['members',actor::text], to_jsonb(group_id));
      state := jsonb_set(state, array['chosen',actor::text], 'true'::jsonb);
    when 'remove' then
      if not exists(select 1 from jsonb_array_elements(state->'groups') where value->>'id'=group_id) then
        raise exception '找不到此組別。';
      end if;
      state := jsonb_set(state, '{groups}', (select coalesce(jsonb_agg(value order by ord),'[]'::jsonb) from jsonb_array_elements(state->'groups') with ordinality as g(value,ord) where value->>'id'<>group_id));
      state := jsonb_set(state, '{members}', (select coalesce(jsonb_object_agg(key,value),'{}'::jsonb) from jsonb_each(state->'members') where value<>to_jsonb(group_id)));
    when 'open' then
      if jsonb_array_length(state->'groups')=0 and not coalesce((input->>'allowCustom')::boolean,false) then raise exception '請先新增組別。'; end if;
      state := state || jsonb_build_object('round',gen_random_uuid(),'allowCustom',coalesce((input->>'allowCustom')::boolean,false),'chosen','{}'::jsonb);
    when 'close' then state := state || '{"round":null}'::jsonb;
    when 'add' then null;
    when 'rename' then null;
    else raise exception '不支援的分組操作。';
  end case;
  update public.sessions set classroom_groups=state, classroom_group_revision=classroom_group_revision+1 where id=target_session;
  return state;
end;
$$;
revoke all on function public.change_classroom_groups(uuid,uuid,text,jsonb) from public, anon, authenticated;
grant execute on function public.change_classroom_groups(uuid,uuid,text,jsonb) to service_role;
notify pgrst, 'reload schema';
