-- 회사채 발행정보 → 제안할 대상 기업 추천 + 서울 법인영업목록 칸 (2026-12-30 추가)
-- Supabase SQL Editor에 전체를 붙여넣고 Run 한 번만 누르면 됩니다. (여러 번 실행해도 안전)
-- 채우는 쪽: 앱 제안서 탭 [회사채 발행정보 올리기] (두 사람 모두 가능)

-- 1) 기업: 법인영업목록의 기업규모·영업등급·당사 거래 상세
alter table public.companies add column if not exists biz_size text;     -- 기업규모 (대기업·중기업·소기업·소상공인)
alter table public.companies add column if not exists sales_grade text;  -- 영업등급 (S등급(500억+) …)
alter table public.companies add column if not exists acct_detail text;  -- 당사거래구분 · 관리자구분 · 관리점 · 계좌수 (원문)

-- 2) 회사채 발행 예정 (엑셀 한 줄 = 한 건). 새 엑셀을 올리면 같은 건은 고치고, 빠진 건은 지웁니다.
create table if not exists public.bond_items (
  id bigint generated always as identity primary key,
  k text not null unique,                    -- 같은 건 판정: 발행회사|발행일|만기
  as_of date,                                -- 자료 기준일 (엑셀 오른쪽 위 날짜)
  section text,                              -- 공모 / 사모
  idx int,                                   -- 엑셀 순서
  issuer text not null,                      -- 발행회사 (원문)
  rating text,                               -- 신용등급
  co_rating text,                            -- 회사 신용등급 (사모)
  demand_txt text,                           -- 수요예측일 (원문)
  issue_txt text,                            -- 발행일 (원문)
  issue_on date,                             -- 발행일 (날짜)
  tenor text,                                -- 만기 (2/3년 …)
  amount_txt text,                           -- 발행금액(억원)(증액) 원문
  amount numeric,                            -- 첫 트랜치 금액(억) — 제안 금액 상한
  rate_base text,                            -- 금리 기준 (개별 민평 …)
  band text,                                 -- 금리밴드 / 발행금리 (원문)
  mp_txt text,                               -- 민평 (원문, % 표기)
  mp_head text,                              -- 민평 기준일 (머리글 원문)
  rate numeric,                              -- 첫 트랜치 민평(%) — 예시 계산용
  rate_src text,                             -- rate가 무엇인지 (민평 / 절대금리 하단)
  managers text,                             -- 대표주관(인수) / 비고
  note text,                                 -- 비고
  warn text,                                 -- 자료 점검 경고 (요일이 다른 해와 맞음 등)
  uploaded_by uuid references public.members(user_id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
alter table public.bond_items enable row level security;
drop policy if exists team_all on public.bond_items;
create policy team_all on public.bond_items for all using (public.is_member()) with check (public.is_member());
revoke all on public.bond_items from anon, authenticated;
grant select, insert, update, delete on public.bond_items to authenticated;

-- 3) 추천 대상 기업 — 앱에서 검토해 '제안'/'제외'로 바꿉니다
create table if not exists public.bond_matches (
  id bigint generated always as identity primary key,
  item_id bigint not null references public.bond_items(id) on delete cascade,
  company_id bigint not null references public.companies(id) on delete cascade,
  score int not null default 0,
  reasons text,
  status text not null default 'new' check (status in ('new', 'proposed', 'excluded')),
  reviewed_by uuid references public.members(user_id) on delete set null,
  reviewed_at timestamptz,
  created_at timestamptz not null default now(),
  unique (item_id, company_id)
);
create index if not exists bond_matches_item_idx on public.bond_matches (item_id, score desc);
create index if not exists bond_matches_company_idx on public.bond_matches (company_id);
alter table public.bond_matches enable row level security;
drop policy if exists team_all on public.bond_matches;
create policy team_all on public.bond_matches for all using (public.is_member()) with check (public.is_member());
revoke all on public.bond_matches from anon, authenticated;
grant select, insert, update, delete on public.bond_matches to authenticated;

grant all on public.bond_items, public.bond_matches to service_role;
grant usage, select on all sequences in schema public to authenticated, service_role;
notify pgrst, 'reload schema';
