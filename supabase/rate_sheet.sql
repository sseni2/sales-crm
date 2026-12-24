-- 법인금리제안서 금리표 — 매주 내부 금리자료를 Claude가 넣고, 앱 '제안서' 메뉴가 읽습니다.
-- Supabase SQL Editor에서 한 번 실행합니다. 여러 번 실행해도 됩니다.

create table if not exists public.rate_sheet (
  product text primary key,                  -- 상품 키 (RP, MMT, MMW, MMF, MMDA, TD, CP, KRWB, FXRP, FXTD, FXSWAP, FXB)
  as_of date,                                -- 금리 기준일
  rows jsonb not null default '[]',          -- [{ "label": "수시", "rate": 2.85, "note": "" }]
  note text,
  updated_at timestamptz not null default now()
);
alter table public.rate_sheet enable row level security;
drop policy if exists team_read on public.rate_sheet;
create policy team_read on public.rate_sheet for select using (public.is_member());
revoke all on public.rate_sheet from anon, authenticated;
grant select on public.rate_sheet to authenticated;
grant all on public.rate_sheet to service_role;
notify pgrst, 'reload schema';
