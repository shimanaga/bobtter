-- ============================================================
-- 2026-12-14 セキュリティ強化・不具合修正・高速化
--
-- 既存の本番 DB に対して SQL Editor でそのまま実行してください。
-- 何度実行しても同じ結果になる（冪等）ように書いてあります。
--
-- 実行後にやること:
--   1) 末尾の「設定値」で app_settings に R2 の公開 URL と招待ユーザー名を登録する
--   2) Edge Functions を再デプロイする（このマイグレーションの RPC を使うため）
-- ============================================================

-- ------------------------------------------------------------
-- 0) 非公開の設定テーブル
--    RLS 有効・ポリシーなしなので一般クライアントからは一切読めない。
--    security definer の関数と service_role（Edge Function）だけが参照する。
-- ------------------------------------------------------------
create table if not exists public.app_settings (
  key   text primary key,
  value text not null
);
alter table public.app_settings enable row level security;
revoke all on public.app_settings from anon, authenticated;

create table if not exists public.invited_usernames (
  username text primary key check (username = lower(username))
);
alter table public.invited_usernames enable row level security;
revoke all on public.invited_usernames from anon, authenticated;

-- ------------------------------------------------------------
-- 1) メンバー判定関数
--    「JWT を持っている」だけでなく「profiles に行がある（＝招待済みで登録した）」
--    ことを条件にする。Supabase Auth のサインアップや匿名サインインが
--    有効になっていても、外部の人はデータを読めない。
--    ポリシー内では (select public.is_member()) と書き、行ごとではなく
--    クエリごとに 1 回だけ評価させる（InitPlan 化して高速化）。
-- ------------------------------------------------------------
create or replace function public.is_member()
returns boolean
language sql stable security definer
set search_path = public
as $$
  select exists (select 1 from public.profiles where id = auth.uid());
$$;

create or replace function public.is_admin()
returns boolean
language sql stable security definer
set search_path = public
as $$
  select exists (select 1 from public.profiles where id = auth.uid() and is_admin = true);
$$;

revoke all on function public.is_member() from public, anon;
revoke all on function public.is_admin()  from public, anon;
grant execute on function public.is_member() to authenticated;
grant execute on function public.is_admin()  to authenticated;

-- ------------------------------------------------------------
-- 2) RLS ポリシーの貼り替え
--    本番にはダッシュボードで手作りされた別名のポリシー（例: reactions の「誰でも読める」
--    = 未ログインでも読める）が残っていたため、対象テーブルのポリシーを名前に関係なく
--    すべて削除してから、正しい一式を作り直す。
-- ------------------------------------------------------------
do $$
declare r record;
begin
  for r in
    select tablename, policyname from pg_policies
    where schemaname = 'public'
      and tablename in ('profiles', 'channels', 'posts', 'likes', 'bookmarks', 'reaction_types', 'reactions')
  loop
    execute format('drop policy %I on public.%I', r.policyname, r.tablename);
  end loop;
end $$;

-- profiles（更新できる列は列単位の権限で制限済み）
create policy "profiles: member read" on public.profiles for select to authenticated
  using ((select public.is_member()));
create policy "profiles: own update" on public.profiles for update to authenticated
  using (auth.uid() = id) with check (auth.uid() = id);

-- channels
create policy "channels: member read" on public.channels for select to authenticated
  using ((select public.is_member()));
create policy "channels: admin write" on public.channels for all to authenticated
  using ((select public.is_admin())) with check ((select public.is_admin()));

-- posts
create policy "posts: member read" on public.posts for select to authenticated
  using ((select public.is_member()));
create policy "posts: member insert" on public.posts for insert to authenticated with check (
  (select public.is_member())
  and (
    (is_anonymous = true  and user_id is null) or   -- 匿名: user_id は必ず NULL
    (is_anonymous = false and user_id = auth.uid())  -- 記名: 自分の ID のみ
  )
  and (is_notice = false or (select public.is_admin()))
);
-- 本人は自分の記名投稿を、管理者はすべての投稿（匿名を含む）を削除できる。
-- 匿名投稿の投稿者は記録していないので、管理者が削除しても誰の投稿かは分からない。
create policy "posts: own or admin delete" on public.posts for delete to authenticated
  using (user_id = auth.uid() or (select public.is_admin()));

-- likes
create policy "likes: member read" on public.likes for select to authenticated
  using ((select public.is_member()));
create policy "likes: own insert" on public.likes for insert to authenticated
  with check (auth.uid() = user_id);
create policy "likes: own delete" on public.likes for delete to authenticated
  using (auth.uid() = user_id);

-- bookmarks（非公開。自分の分だけ）
create policy "bookmarks: own read" on public.bookmarks for select to authenticated
  using (auth.uid() = user_id);
create policy "bookmarks: own insert" on public.bookmarks for insert to authenticated
  with check (auth.uid() = user_id);
create policy "bookmarks: own delete" on public.bookmarks for delete to authenticated
  using (auth.uid() = user_id);

-- reaction_types
create policy "reaction_types: member read" on public.reaction_types for select to authenticated
  using ((select public.is_member()));
create policy "reaction_types: admin write" on public.reaction_types for all to authenticated
  using ((select public.is_admin())) with check ((select public.is_admin()));

-- reactions
create policy "reactions: member read" on public.reactions for select to authenticated
  using ((select public.is_member()));
create policy "reactions: own insert" on public.reactions for insert to authenticated
  with check (auth.uid() = user_id);
create policy "reactions: own delete" on public.reactions for delete to authenticated
  using (auth.uid() = user_id);

-- ------------------------------------------------------------
-- 3) 投稿の整合性をサーバー側で強制する
--    ・返信は親と同じチャンネル
--    ・匿名投稿への返信は匿名
--    ・abyss チャンネルは匿名限定
--    ・画像は 4 件まで、R2 の公開 URL のみ（app_settings に登録されていれば）
-- ------------------------------------------------------------
create or replace function public.posts_before_insert()
returns trigger
language plpgsql security definer
set search_path = public
as $$
declare
  parent_row  record;
  ch_slug     text;
  media_base  text;
  u           text;
begin
  if new.parent_id is not null then
    select channel_id, is_anonymous into parent_row from posts where id = new.parent_id;
    if not found then
      raise exception '返信先の投稿が見つかりません' using errcode = '23503';
    end if;
    if new.channel_id <> parent_row.channel_id then
      raise exception '返信は親投稿と同じチャンネルにしか投稿できません' using errcode = '23514';
    end if;
    if parent_row.is_anonymous and not new.is_anonymous then
      raise exception '匿名投稿への返信は匿名になります' using errcode = '23514';
    end if;
  end if;

  select slug into ch_slug from channels where id = new.channel_id;
  if ch_slug = 'abyss' and not new.is_anonymous then
    raise exception 'このチャンネルは匿名投稿限定です' using errcode = '23514';
  end if;

  if coalesce(array_length(new.image_urls, 1), 0) > 4 then
    raise exception '添付は 4 件までです' using errcode = '23514';
  end if;

  select value into media_base from app_settings where key = 'media_base_url';
  if media_base is not null then
    foreach u in array new.image_urls loop
      if left(u, length(media_base) + 1) <> media_base || '/' then
        raise exception '添付 URL が不正です' using errcode = '23514';
      end if;
    end loop;
  end if;

  return new;
end $$;

drop trigger if exists posts_before_insert on public.posts;
create trigger posts_before_insert before insert on public.posts
  for each row execute function public.posts_before_insert();

-- ------------------------------------------------------------
-- 4) プロフィールの入力値をサーバー側で強制する
--    NOT VALID: 既存行は検査せず、これからの INSERT/UPDATE だけを検査する
-- ------------------------------------------------------------
do $$ begin
  alter table public.profiles add constraint profiles_display_name_len
    check (char_length(btrim(display_name)) between 1 and 40) not valid;
exception when duplicate_object then null; end $$;
do $$ begin
  alter table public.profiles add constraint profiles_username_format
    check (username ~ '^[^[:space:]@/]{1,15}$') not valid;  -- 既存の日本語ユーザー名も許す
exception when duplicate_object then null; end $$;
do $$ begin
  alter table public.profiles add constraint profiles_bio_len
    check (bio is null or char_length(bio) <= 160) not valid;
exception when duplicate_object then null; end $$;

-- アバター URL は R2 の公開 URL か Discord CDN のみ（他サイトの画像で閲覧者の IP を集められないように）
create or replace function public.profiles_check_avatar()
returns trigger
language plpgsql security definer
set search_path = public
as $$
declare
  media_base text;
begin
  if new.avatar_url is null or new.avatar_url is not distinct from old.avatar_url then
    return new;
  end if;
  if new.avatar_url like 'https://cdn.discordapp.com/%' then
    return new;
  end if;
  select value into media_base from app_settings where key = 'media_base_url';
  if media_base is null or left(new.avatar_url, length(media_base) + 1) = media_base || '/' then
    return new;
  end if;
  raise exception 'アバター URL が不正です' using errcode = '23514';
end $$;

drop trigger if exists profiles_check_avatar on public.profiles;
create trigger profiles_check_avatar before update of avatar_url on public.profiles
  for each row execute function public.profiles_check_avatar();

-- ------------------------------------------------------------
-- 5) 認証コード: 試行回数の制限と原子的な消費
-- ------------------------------------------------------------
alter table public.pending_verifications add column if not exists attempts integer not null default 0;
create index if not exists pending_created_at_idx on public.pending_verifications(created_at);

-- コードを検証して消費する。成功時のみ 1 行返す。
--   ・1 リクエスト（id）あたり 5 回まで
--   ・同じ Discord ID で 24 時間に 10 回失敗したら、その間はすべて拒否
--   ・FOR UPDATE で行ロックするので、同時に送られても 2 回成功しない
create or replace function public.consume_verification(p_id uuid, p_code text)
returns table (discord_id text, display_name text)
language plpgsql security definer
set search_path = public
as $$
declare
  v pending_verifications%rowtype;
  recent_failures integer;
begin
  select * into v from pending_verifications pv where pv.id = p_id for update;
  if not found or v.used or v.expires_at < now() or v.attempts >= 5 then
    return;
  end if;

  select coalesce(sum(pv.attempts), 0) into recent_failures
  from pending_verifications pv
  where pv.discord_id = v.discord_id and pv.created_at > now() - interval '24 hours';
  if recent_failures >= 10 then
    return;
  end if;

  if v.code <> p_code then
    update pending_verifications set attempts = attempts + 1 where id = p_id;
    return;
  end if;

  update pending_verifications set used = true where id = p_id;
  return query select v.discord_id, v.display_name;
end $$;

revoke all on function public.consume_verification(uuid, text) from public, anon, authenticated;
grant execute on function public.consume_verification(uuid, text) to service_role;

-- ------------------------------------------------------------
-- 6) メタ集計 RPC: 「自分」を引数で受けず auth.uid() を使う
--    旧シグネチャ（p_uid あり）は、フロントの更新が行き渡るまでの互換用に残し、
--    p_uid を無視して auth.uid() を使うようにする。
-- ------------------------------------------------------------
create or replace function public.get_posts_meta(p_ids uuid[])
returns table (
  post_id          uuid,
  likes_count      bigint,
  replies_count    bigint,
  liked_by_me      boolean,
  bookmarked_by_me boolean,
  reactions        jsonb
)
language sql stable security invoker
set search_path = public
as $$
  select
    p.id,
    (select count(*) from likes l where l.post_id = p.id),
    (select count(*) from posts r where r.parent_id = p.id),
    exists (select 1 from likes l where l.post_id = p.id and l.user_id = auth.uid()),
    exists (select 1 from bookmarks b where b.post_id = p.id and b.user_id = auth.uid()),
    coalesce((
      select jsonb_agg(
               jsonb_build_object('type', g.reaction_type, 'count', g.cnt, 'reacted_by_me', g.mine)
               order by g.reaction_type
             )
      from (
        select rx.reaction_type,
               count(*)                          as cnt,
               bool_or(rx.user_id = auth.uid())  as mine
        from reactions rx
        where rx.post_id = p.id
        group by rx.reaction_type
      ) g
    ), '[]'::jsonb)
  from posts p
  where p.id = any(p_ids);
$$;

create or replace function public.get_posts_meta(p_ids uuid[], p_uid uuid)
returns table (
  post_id          uuid,
  likes_count      bigint,
  replies_count    bigint,
  liked_by_me      boolean,
  bookmarked_by_me boolean,
  reactions        jsonb
)
language sql stable security invoker
set search_path = public
as $$
  select * from public.get_posts_meta(p_ids);
$$;

revoke all on function public.get_posts_meta(uuid[])       from public, anon;
revoke all on function public.get_posts_meta(uuid[], uuid) from public, anon;
grant execute on function public.get_posts_meta(uuid[])       to authenticated;
grant execute on function public.get_posts_meta(uuid[], uuid) to authenticated;

-- ------------------------------------------------------------
-- 7) likes の主キーを (post_id, user_id) にする
--    RLS 有効テーブルの Realtime DELETE イベントには主キー列しか載らないため、
--    主キーが id だけだと「いいね取り消し」がどの投稿のものか分からず、
--    他の人の画面に反映されなかった。
-- ------------------------------------------------------------
do $$
begin
  if exists (
    select 1 from pg_constraint c
    join pg_attribute a on a.attrelid = c.conrelid and a.attnum = any(c.conkey)
    where c.conrelid = 'public.likes'::regclass and c.contype = 'p'
    group by c.oid having array_agg(a.attname::text) = array['id']
  ) then
    alter table public.likes drop constraint likes_pkey;
    alter table public.likes add constraint likes_pkey primary key (post_id, user_id);
  end if;
end $$;
-- 主キーと同じ列のユニーク制約は不要
alter table public.likes drop constraint if exists likes_post_id_user_id_key;

-- ------------------------------------------------------------
-- 8) インデックス
-- ------------------------------------------------------------
-- タイムライン（全体・チャンネル別）を (created_at, id) のカーソルで引くため
create index if not exists posts_created_at_id_idx         on public.posts(created_at desc, id desc);
create index if not exists posts_channel_created_at_id_idx on public.posts(channel_id, created_at desc, id desc);
create index if not exists bookmarks_user_created_idx      on public.bookmarks(user_id, created_at desc);
-- 主キー・ユニーク制約と重複していたもの
drop index if exists public.likes_post_id_idx;
drop index if exists public.reactions_post_id_idx;
drop index if exists public.posts_created_at_idx;
drop index if exists public.posts_channel_id_idx;
drop index if exists public.bookmarks_user_id_idx;

-- ------------------------------------------------------------
-- 設定値（初回だけ、値を書き換えてから実行）
-- ------------------------------------------------------------
-- R2 の公開 URL（get-upload-url の R2_PUBLIC_URL と同じ値。末尾の / は付けない）
-- insert into public.app_settings (key, value) values ('media_base_url', 'https://pub-xxxx.r2.dev')
--   on conflict (key) do update set value = excluded.value;
--
-- 招待ユーザー名（Discord のユーザー名。小文字で）
-- insert into public.invited_usernames (username) values
--   ('example_user_1'), ('example_user_2')
-- on conflict do nothing;
