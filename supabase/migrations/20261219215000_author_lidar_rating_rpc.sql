create or replace function public.update_own_spot_lidar_rating(
  p_spot_id text,
  p_lidar_rating integer
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $function$
begin
  if auth.uid() is null then
    raise exception 'Authentication required' using errcode = '42501';
  end if;

  if p_lidar_rating is not null and (p_lidar_rating < 1 or p_lidar_rating > 5) then
    raise exception 'LiDAR rating must be between 1 and 5' using errcode = '22023';
  end if;

  update public.spots
  set lidar_rating = p_lidar_rating
  where id::text = p_spot_id
    and created_by = auth.uid();

  if not found then
    raise exception 'Spot not found or user is not its author' using errcode = '42501';
  end if;

  return true;
end;
$function$;

revoke all on function public.update_own_spot_lidar_rating(text, integer) from public;
grant execute on function public.update_own_spot_lidar_rating(text, integer) to authenticated;
