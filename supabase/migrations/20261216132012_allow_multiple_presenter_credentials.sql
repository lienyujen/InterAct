-- Existing presenter tokens remain valid while another device joins.
do $$
begin
  if exists (
    select 1 from pg_constraint
    where conrelid = 'public.presenter_session_keys'::regclass
      and conname = 'presenter_session_keys_pkey'
      and cardinality(conkey) = 1
  ) then
    alter table public.presenter_session_keys
      drop constraint presenter_session_keys_pkey,
      add primary key (session_id, token_hash);
  end if;
end;
$$;
