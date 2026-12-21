create table if not exists public.activity_log (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  actor_id uuid,
  actor_name text,
  table_name text not null check (table_name in ('spots', 'comments')),
  record_id text not null,
  action text not null check (action in ('INSERT', 'UPDATE', 'DELETE')),
  old_data jsonb,
  new_data jsonb,
  reverted_at timestamptz,
  reverted_by uuid
);

create index if not exists activity_log_created_at_desc_idx
  on public.activity_log (created_at desc);

alter table public.activity_log enable row level security;

revoke all on public.activity_log from public, anon, authenticated;
grant select on public.activity_log to anon, authenticated;

drop policy if exists "Activity log is public" on public.activity_log;
create policy "Activity log is public"
  on public.activity_log
  for select
  to anon, authenticated
  using (true);

create or replace function public.capture_activity_log()
returns trigger
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_actor_id uuid := auth.uid();
  v_actor_name text;
  v_old_data jsonb;
  v_new_data jsonb;
  v_record_id text;
begin
  if tg_op = 'UPDATE' then
    if old is not distinct from new then
      return new;
    end if;
    v_old_data := pg_catalog.to_jsonb(old);
    v_new_data := pg_catalog.to_jsonb(new);
  elsif tg_op = 'INSERT' then
    v_new_data := pg_catalog.to_jsonb(new);
  else
    v_old_data := pg_catalog.to_jsonb(old);
  end if;

  v_record_id := coalesce(v_new_data ->> 'id', v_old_data ->> 'id');

  if v_actor_id is not null then
    select nullif(pg_catalog.btrim(p.display_name), '')
      into v_actor_name
      from public.profiles as p
      where p.id = v_actor_id;
    if v_actor_name ~* '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$' then
      v_actor_name := null;
    end if;
  end if;

  insert into public.activity_log (
    actor_id, actor_name, table_name, record_id, action, old_data, new_data
  )
  values (
    v_actor_id, v_actor_name, tg_table_name, v_record_id, tg_op, v_old_data, v_new_data
  );

  if tg_op = 'DELETE' then
    return old;
  end if;
  return new;
end;
$function$;

revoke all on function public.capture_activity_log() from public, anon, authenticated;

drop trigger if exists activity_log_spots on public.spots;
create trigger activity_log_spots
  after insert or update or delete on public.spots
  for each row execute function public.capture_activity_log();

drop trigger if exists activity_log_comments on public.comments;
create trigger activity_log_comments
  after insert or update or delete on public.comments
  for each row execute function public.capture_activity_log();

create or replace function public.revert_activity_log(p_log_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_log public.activity_log%rowtype;
  v_table_name text;
  v_insert_columns text;
  v_update_columns text;
  v_row_count bigint;
begin
  if auth.uid() is null or not exists (
    select 1
      from public.profiles as p
      where p.id = auth.uid()
        and p.is_admin is true
  ) then
    raise exception 'Samo Lovci mogu vraćati promjene.'
      using errcode = '42501';
  end if;

  select *
    into v_log
    from public.activity_log
    where id = p_log_id
    for update;

  if not found then
    raise exception 'Zapis aktivnosti nije pronađen.'
      using errcode = 'P0002';
  end if;

  if v_log.reverted_at is not null then
    raise exception 'Ova je promjena već vraćena.'
      using errcode = '22023';
  end if;

  if v_log.table_name not in ('spots', 'comments') then
    raise exception 'Nepodržana tablica aktivnosti.'
      using errcode = '22023';
  end if;

  v_table_name := v_log.table_name;

  if v_log.action = 'INSERT' then
    execute pg_catalog.format(
      'delete from public.%1$I where id::text = $1',
      v_table_name
    )
    using v_log.record_id;
    get diagnostics v_row_count = row_count;
    if v_row_count = 0 then
      raise exception 'Zapis koji se želi vratiti više ne postoji.'
        using errcode = 'P0002';
    end if;
  elsif v_log.action = 'UPDATE' then
    if v_log.old_data is null then
      raise exception 'Nedostaju izvorni podaci za vraćanje.'
        using errcode = '22023';
    end if;

    select pg_catalog.string_agg(pg_catalog.format('%I', a.attname), ', ' order by a.attnum)
      into v_update_columns
      from pg_catalog.pg_attribute as a
      where a.attrelid = pg_catalog.to_regclass(pg_catalog.format('public.%I', v_table_name))
        and a.attnum > 0
        and not a.attisdropped
        and a.attname <> 'id'
        and a.attgenerated = '';

    if v_update_columns is null then
      raise exception 'Nije moguće utvrditi polja za vraćanje.'
        using errcode = '22023';
    end if;

    execute pg_catalog.format(
      'update public.%1$I as target set (%2$s) = ' ||
      '(select %2$s from pg_catalog.jsonb_populate_record(null::public.%1$I, $1)) ' ||
      'where target.id::text = $2',
      v_table_name,
      v_update_columns
    )
    using v_log.old_data, v_log.record_id;
    get diagnostics v_row_count = row_count;
    if v_row_count = 0 then
      raise exception 'Zapis koji se želi vratiti više ne postoji.'
        using errcode = 'P0002';
    end if;
  elsif v_log.action = 'DELETE' then
    if v_log.old_data is null or v_log.old_data ->> 'id' is distinct from v_log.record_id then
      raise exception 'Izvorni zapis za vraćanje nije valjan.'
        using errcode = '22023';
    end if;

    select pg_catalog.string_agg(pg_catalog.format('%I', a.attname), ', ' order by a.attnum)
      into v_insert_columns
      from pg_catalog.pg_attribute as a
      where a.attrelid = pg_catalog.to_regclass(pg_catalog.format('public.%I', v_table_name))
        and a.attnum > 0
        and not a.attisdropped
        and a.attgenerated = '';

    if v_insert_columns is null then
      raise exception 'Nije moguće utvrditi polja za vraćanje.'
        using errcode = '22023';
    end if;

    execute pg_catalog.format(
      'insert into public.%1$I (%2$s) overriding system value ' ||
      'select %2$s from pg_catalog.jsonb_populate_record(null::public.%1$I, $1)',
      v_table_name,
      v_insert_columns
    )
    using v_log.old_data;
  else
    raise exception 'Nepodržana radnja aktivnosti.'
      using errcode = '22023';
  end if;

  update public.activity_log
    set reverted_at = pg_catalog.now(),
        reverted_by = auth.uid()
    where id = p_log_id;
end;
$function$;

revoke all on function public.revert_activity_log(uuid) from public, anon;
grant execute on function public.revert_activity_log(uuid) to authenticated;
