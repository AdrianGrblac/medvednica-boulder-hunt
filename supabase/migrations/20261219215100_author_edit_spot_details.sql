drop function if exists public.update_own_spot_lidar_rating(text, integer);

create or replace function public.update_own_spot_details(
  p_spot_id text,
  p_changes jsonb
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_changes public.spots%rowtype;
begin
  if auth.uid() is null then
    raise exception 'Authentication required' using errcode = '42501';
  end if;

  if p_changes is null or pg_catalog.jsonb_typeof(p_changes) <> 'object' then
    raise exception 'Invalid spot data' using errcode = '22023';
  end if;

  if not (p_changes ?& array['name', 'lat', 'lon', 'elevation', 'status', 'lidar_rating', 'sheet_code', 'description'])
    or p_changes - 'name' - 'lat' - 'lon' - 'elevation' - 'status' - 'lidar_rating' - 'sheet_code' - 'description' <> '{}'::jsonb then
    raise exception 'Invalid spot data fields' using errcode = '22023';
  end if;

  v_changes := pg_catalog.jsonb_populate_record(null::public.spots, p_changes);

  if v_changes.name is null or pg_catalog.btrim(v_changes.name) = '' then
    raise exception 'Spot name is required' using errcode = '22023';
  end if;

  if v_changes.lat is null or v_changes.lat < -90 or v_changes.lat > 90
    or v_changes.lon is null or v_changes.lon < -180 or v_changes.lon > 180 then
    raise exception 'Invalid GPS coordinates' using errcode = '22023';
  end if;

  if v_changes.status::text not in ('unexplored', 'promising', 'confirmed', 'nothing', 'restricted') then
    raise exception 'Invalid spot status' using errcode = '22023';
  end if;

  if v_changes.lidar_rating is not null and (v_changes.lidar_rating < 1 or v_changes.lidar_rating > 5) then
    raise exception 'LiDAR rating must be between 1 and 5' using errcode = '22023';
  end if;

  update public.spots
  set name = v_changes.name,
      lat = v_changes.lat,
      lon = v_changes.lon,
      elevation = v_changes.elevation,
      status = v_changes.status,
      lidar_rating = v_changes.lidar_rating,
      sheet_code = v_changes.sheet_code,
      description = v_changes.description
  where id::text = p_spot_id
    and created_by = auth.uid();

  if not found then
    raise exception 'Spot not found or user is not its author' using errcode = '42501';
  end if;

  return true;
end;
$function$;

revoke all on function public.update_own_spot_details(text, jsonb) from public;
grant execute on function public.update_own_spot_details(text, jsonb) to authenticated;
