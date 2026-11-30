-- AoC Time Starts When You Do schema.
-- Run once in the Supabase dashboard: SQL Editor -> New query -> paste -> Run.
-- Safe to re-run.

create table if not exists public.puzzle_events (
  member_id bigint not null,
  year      int    not null,
  day       int    not null,
  opened_at timestamptz not null,
  part1_at  timestamptz,
  part2_at  timestamptz,
  primary key (member_id, year, day)
);

alter table public.puzzle_events enable row level security;

drop policy if exists "puzzle_events are readable by everyone" on public.puzzle_events;
create policy "puzzle_events are readable by everyone"
  on public.puzzle_events for select
  to anon, authenticated
  using (true);

-- All writes go through the functions below.
revoke insert, update, delete, truncate on public.puzzle_events from anon, authenticated;
grant select on public.puzzle_events to anon, authenticated;

-- Puzzles unlock at midnight EST (UTC-5).
create or replace function public.puzzle_unlock_at(p_year int, p_day int)
returns timestamptz
language sql
stable
as $$
  select make_timestamptz(p_year, 12, p_day, 5, 0, 0, 'UTC');
$$;

create or replace function public.check_puzzle(p_member_id bigint, p_year int, p_day int)
returns void
language plpgsql
stable
as $$
begin
  if p_member_id is null or p_member_id <= 0 then
    raise exception 'invalid member id';
  end if;
  if p_year is null or p_year < 2015 or p_day is null or p_day < 1 or p_day > 25 then
    raise exception 'invalid puzzle %/%', p_year, p_day;
  end if;
  if now() < public.puzzle_unlock_at(p_year, p_day) then
    raise exception 'puzzle %/% is not unlocked yet', p_year, p_day;
  end if;
end;
$$;

-- p_at is only sent when a failed request is retried later. It may move the
-- time back by at most 15 minutes, and never before the puzzle unlocked.
create or replace function public.effective_time(p_year int, p_day int, p_at timestamptz)
returns timestamptz
language sql
stable
as $$
  select greatest(
    public.puzzle_unlock_at(p_year, p_day),
    now() - interval '15 minutes',
    least(now(), coalesce(p_at, now()))
  );
$$;

-- First open wins: later calls never change opened_at.
create or replace function public.record_open(
  p_member_id bigint,
  p_year int,
  p_day int,
  p_at timestamptz default null
)
returns timestamptz
language plpgsql
security definer
set search_path = public
as $$
declare
  v_opened_at timestamptz;
begin
  perform public.check_puzzle(p_member_id, p_year, p_day);

  insert into public.puzzle_events (member_id, year, day, opened_at)
  values (p_member_id, p_year, p_day, public.effective_time(p_year, p_day, p_at))
  on conflict (member_id, year, day) do nothing;

  select opened_at into v_opened_at
  from public.puzzle_events
  where member_id = p_member_id and year = p_year and day = p_day;

  return v_opened_at;
end;
$$;

-- Only fills a part once, and only for puzzles with a recorded open.
create or replace function public.record_solve(
  p_member_id bigint,
  p_year int,
  p_day int,
  p_part int,
  p_at timestamptz default null
)
returns timestamptz
language plpgsql
security definer
set search_path = public
as $$
declare
  v_at timestamptz := public.effective_time(p_year, p_day, p_at);
  v_solved_at timestamptz;
begin
  perform public.check_puzzle(p_member_id, p_year, p_day);
  if p_part not in (1, 2) then
    raise exception 'invalid part %', p_part;
  end if;

  update public.puzzle_events
  set part1_at = case when p_part = 1 then coalesce(part1_at, greatest(v_at, opened_at)) else part1_at end,
      part2_at = case when p_part = 2 then coalesce(part2_at, greatest(v_at, opened_at)) else part2_at end
  where member_id = p_member_id and year = p_year and day = p_day
  returning case when p_part = 1 then part1_at else part2_at end into v_solved_at;

  return v_solved_at;
end;
$$;

revoke all on function public.puzzle_unlock_at(int, int) from public, anon, authenticated;
revoke all on function public.check_puzzle(bigint, int, int) from public, anon, authenticated;
revoke all on function public.effective_time(int, int, timestamptz) from public, anon, authenticated;
revoke all on function public.record_open(bigint, int, int, timestamptz) from public, anon, authenticated;
revoke all on function public.record_solve(bigint, int, int, int, timestamptz) from public, anon, authenticated;
grant execute on function public.record_open(bigint, int, int, timestamptz) to anon, authenticated;
grant execute on function public.record_solve(bigint, int, int, int, timestamptz) to anon, authenticated;
