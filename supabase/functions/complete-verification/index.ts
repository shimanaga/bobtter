/**
 * complete-verification
 *
 * フロントエンドから呼ばれる Edge Function。
 * 1. コードを検証（request_id + 6桁コード。試行回数制限あり）
 * 2. 新規ユーザーなら auth.users + profiles を作成
 * 3. 既存ユーザーなら認証のみ
 * 4. Supabase セッション（access_token / refresh_token）を返す
 *
 * 環境変数:
 *   SUPABASE_URL              自動設定済み
 *   SUPABASE_SERVICE_ROLE_KEY 自動設定済み
 *   DISCORD_BOT_TOKEN         Bot トークン（初回登録時のアバター取得に使用）
 */

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders })
  }

  try {
    const { request_id, code } = await req.json() as {
      request_id?: string
      code?: string
    }

    if (!request_id || !code || !/^[0-9a-f-]{36}$/i.test(request_id) || !/^\d{6}$/.test(code)) {
      return json({ error: 'パラメーターが不正です' }, 400)
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL')!,
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
    )

    // コードを検証して消費する（試行回数の制限・同時実行の排他は DB 関数側で行う）
    const { data: consumed, error: vErr } = await supabase
      .rpc('consume_verification', { p_id: request_id, p_code: code })
    const verification = Array.isArray(consumed) ? consumed[0] : null

    if (vErr || !verification) {
      if (vErr) console.error('consume_verification error:', vErr)
      return json({ error: 'コードが無効か期限切れです。何度も間違えた場合は新しいコードを取得してください' }, 401)
    }
    const discord_id: string = verification.discord_id

    // 既存ユーザーか確認
    const { data: profile } = await supabase
      .from('profiles')
      .select('id, avatar_url, discord_avatar_url')
      .eq('discord_id', discord_id)
      .maybeSingle()

    let userId: string

    if (!profile) {
      // Discord アバターを取得（失敗してもアカウント作成は続行）
      const avatarUrl = await fetchDiscordAvatar(discord_id)

      // 新規ユーザー: auth.users に追加（プレースホルダーメール使用）
      const placeholderEmail = `${discord_id}@discord.bobtter.internal`
      const tempPassword = crypto.randomUUID()

      const { data: newUser, error: createErr } = await supabase.auth.admin.createUser({
        email: placeholderEmail,
        password: tempPassword,
        email_confirm: true,
        user_metadata: { discord_id },
      })

      if (createErr || !newUser.user) {
        console.error('create user error:', createErr)
        return json({ error: 'アカウント作成に失敗しました' }, 500)
      }

      userId = newUser.user.id

      // discord_id を晒さないランダムなユーザー名を生成し、衝突したら別名で再試行する。
      // （旧方式 user_<下6桁> は ID 衝突で登録不能になり得たうえ、ID の一部が漏れていた）
      const randomUsername = () => `user_${crypto.randomUUID().replace(/-/g, '').slice(0, 10)}`

      let profileErr: { code?: string; message?: string } | null = null
      for (let attempt = 0; attempt < 5; attempt++) {
        const { error } = await supabase.from('profiles').insert({
          id: userId,
          discord_id,
          username: randomUsername(),
          display_name: verification.display_name,
          avatar_url: avatarUrl,
          discord_avatar_url: avatarUrl,  // 初期アバターとして永続保存
        })
        if (!error) { profileErr = null; break }
        profileErr = error
        // 23505 = unique_violation。username 衝突のときだけ別名で再試行する
        if (!(error.code === '23505' && /username/i.test(error.message ?? ''))) break
      }

      if (profileErr) {
        await supabase.auth.admin.deleteUser(userId)
        console.error('profile insert error:', profileErr)
        return json({ error: 'プロフィール作成に失敗しました' }, 500)
      }
    } else {
      // 既存ユーザー: auth.users の ID を取得
      const { data: authUser } = await supabase.auth.admin.getUserById(profile.id)
      if (!authUser.user) {
        return json({ error: 'ユーザーが見つかりません' }, 404)
      }
      userId = authUser.user.id

      // Discord 側でアバターを変えると旧 URL は 404 になるため、ログインのたびに取り直す。
      // ユーザーが自分でアップロードした画像を使っている場合は avatar_url には触れない。
      const latest = await fetchDiscordAvatar(discord_id)
      if (latest && latest !== profile.discord_avatar_url) {
        const usingDiscordAvatar = !profile.avatar_url || profile.avatar_url === profile.discord_avatar_url
        await supabase
          .from('profiles')
          .update(usingDiscordAvatar
            ? { discord_avatar_url: latest, avatar_url: latest }
            : { discord_avatar_url: latest })
          .eq('id', profile.id)
      }
    }

    // セッション生成（magic link 経由でトークンを取得）
    const placeholderEmail = `${discord_id}@discord.bobtter.internal`
    const { data: linkData, error: linkErr } = await supabase.auth.admin.generateLink({
      type: 'magiclink',
      email: placeholderEmail,
    })

    if (linkErr || !linkData.properties) {
      console.error('generate link error:', linkErr)
      return json({ error: 'セッション生成に失敗しました' }, 500)
    }

    // hashed_token を使ってセッションを発行
    const { data: sessionData, error: sessionErr } = await supabase.auth.verifyOtp({
      token_hash: linkData.properties.hashed_token,
      type: 'magiclink',
    })

    if (sessionErr || !sessionData.session) {
      console.error('verify otp error:', sessionErr)
      return json({ error: 'セッション発行に失敗しました' }, 500)
    }

    return json({
      access_token: sessionData.session.access_token,
      refresh_token: sessionData.session.refresh_token,
    })
  } catch (err) {
    console.error(err)
    return json({ error: 'サーバーエラーが発生しました' }, 500)
  }
})

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  })
}

/**
 * Discord API でユーザーのアバター URL を取得する。
 * アバターが未設定の場合はデフォルトアバター URL を返す。
 * Bot トークンが未設定または API 失敗時は null を返す（アカウント作成は続行）。
 */
async function fetchDiscordAvatar(discordId: string): Promise<string | null> {
  const token = Deno.env.get('DISCORD_BOT_TOKEN')
  if (!token) return null

  try {
    const res = await fetch(`https://discord.com/api/v10/users/${discordId}`, {
      headers: { Authorization: `Bot ${token}` },
      signal: AbortSignal.timeout(3000),
    })
    if (!res.ok) return null

    const user = await res.json() as { avatar: string | null }

    if (user.avatar) {
      // カスタムアバター（256px）。WebP を表示できない環境があるため PNG で取得する
      return `https://cdn.discordapp.com/avatars/${discordId}/${user.avatar}.png?size=256`
    } else {
      // アバター未設定時は Discord のデフォルトアバター
      const index = Number(BigInt(discordId) >> 22n) % 6
      return `https://cdn.discordapp.com/embed/avatars/${index}.png`
    }
  } catch {
    return null
  }
}
