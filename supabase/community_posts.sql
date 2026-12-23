create table if not exists public.community_posts (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  author_id uuid not null references auth.users(id) on delete cascade,
  author_name text not null,
  parent_id uuid references public.community_posts(id) on delete cascade,
  content text not null,
  constraint community_posts_content_length check (
    char_length(pg_catalog.btrim(content)) between 1 and 1000
  )
);

create index if not exists community_posts_created_at_desc_idx
  on public.community_posts (created_at desc);

create index if not exists community_posts_parent_id_idx
  on public.community_posts (parent_id);

alter table public.community_posts enable row level security;

revoke all on public.community_posts from public, anon, authenticated;
grant select on public.community_posts to anon, authenticated;
grant insert (content, parent_id), delete on public.community_posts to authenticated;

drop policy if exists "Community posts are public" on public.community_posts;
create policy "Community posts are public"
  on public.community_posts
  for select
  to anon, authenticated
  using (true);

drop policy if exists "Authenticated users can create community posts" on public.community_posts;
create policy "Authenticated users can create community posts"
  on public.community_posts
  for insert
  to authenticated
  with check (auth.uid() is not null and auth.uid() = author_id);

drop policy if exists "Authors and Hunters can delete community posts" on public.community_posts;
create policy "Authors and Hunters can delete community posts"
  on public.community_posts
  for delete
  to authenticated
  using (
    auth.uid() = author_id
    or exists (
      select 1
      from public.profiles as p
      where p.id = auth.uid()
        and p.is_admin is true
    )
  );

create or replace function public.set_community_post_author()
returns trigger
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_author_id uuid := auth.uid();
  v_author_name text;
begin
  if v_author_id is null then
    raise exception 'Authentication required' using errcode = '42501';
  end if;

  new.author_id := v_author_id;

  select nullif(pg_catalog.btrim(p.display_name), '')
    into v_author_name
    from public.profiles as p
    where p.id = v_author_id;

  if v_author_name is null
    or v_author_name ~* '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$' then
    v_author_name := 'Tragač';
  end if;
  new.author_name := v_author_name;

  if new.parent_id is not null and not exists (
    select 1
    from public.community_posts as parent
    where parent.id = new.parent_id
      and parent.parent_id is null
  ) then
    raise exception 'Replies must refer to a top-level community post.'
      using errcode = '22023';
  end if;

  return new;
end;
$function$;

revoke all on function public.set_community_post_author() from public, anon, authenticated;

drop trigger if exists community_posts_set_author on public.community_posts;
create trigger community_posts_set_author
  before insert on public.community_posts
  for each row execute function public.set_community_post_author();
