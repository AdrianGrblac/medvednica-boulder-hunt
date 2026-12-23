create or replace function public.get_explorer_leaderboard()
returns table (
  user_id uuid,
  display_name text,
  unique_locations_count bigint,
  total_reports_count bigint,
  confirmed_found_count bigint
)
language sql
stable
security definer
set search_path = ''
as $function$
  with report_totals as (
    select
      c.user_id,
      count(distinct c.spot_id)::bigint as unique_locations_count,
      count(*)::bigint as total_reports_count,
      count(distinct c.spot_id) filter (where c.suggested_status::text = 'confirmed')::bigint
        as confirmed_found_count
    from public.comments as c
    where c.user_id is not null
      and c.is_visit is true
    group by c.user_id
  )
  select
    totals.user_id,
    case
      when nullif(pg_catalog.btrim(p.display_name), '') is null then 'Tragač'
      when pg_catalog.btrim(p.display_name) ~* '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$' then 'Tragač'
      else pg_catalog.btrim(p.display_name)
    end as display_name,
    totals.unique_locations_count,
    totals.total_reports_count,
    totals.confirmed_found_count
  from report_totals as totals
  left join public.profiles as p on p.id = totals.user_id
  order by
    totals.unique_locations_count desc,
    totals.confirmed_found_count desc,
    totals.total_reports_count desc;
$function$;

revoke all on function public.get_explorer_leaderboard() from public, anon, authenticated;
grant execute on function public.get_explorer_leaderboard() to anon, authenticated;
