-- 전단채 수정·삭제 — 앱에서 등록한 전단채를 고치거나 지울 수 있게 합니다.
-- band.sql, band_paste.sql 다음에 Supabase SQL Editor에서 한 번 실행합니다. 여러 번 실행해도 됩니다.

drop policy if exists team_edit on public.cp_items;
create policy team_edit on public.cp_items for update using (public.is_member()) with check (public.is_member());
drop policy if exists team_delete on public.cp_items;
create policy team_delete on public.cp_items for delete using (public.is_member());
grant update, delete on public.cp_items to authenticated;

drop policy if exists team_delete on public.cp_matches;
create policy team_delete on public.cp_matches for delete using (public.is_member());
grant insert, delete on public.cp_matches to authenticated;

drop policy if exists team_delete on public.band_posts;
create policy team_delete on public.band_posts for delete using (public.is_member());
grant delete on public.band_posts to authenticated;

notify pgrst, 'reload schema';
