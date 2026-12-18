/**
 * request-verification
 *
 * フロントエンドから呼ばれる Edge Function。
 * 1. 招待済みユーザー名か確認（invited_usernames テーブル）
 * 2. Discord ユーザー名をボットに問い合わせて discord_id を解決
 * 3. 認証コード（6桁）を生成し pending_verifications に保存
 * 4. Discord Bot の HTTP エンドポイントを叩いて DM 送信を依頼
 * 5. 推測不能な request_id を返す（discord_id はクライアントに返さない）
 *
 * 環境変数（Supabase ダッシュボード → Project Settings → Edge Functions → Secrets）:
 *   SUPABASE_URL              自動設定済み
 *   SUPABASE_SERVICE_ROLE_KEY 自動設定済み
 *   DISCORD_BOT_ENDPOINT      Bot サーバーのベース URL（例: https://your-bot-server.example.com）
 *   DISCORD_BOT_SECRET        Bot エンドポイントへの認証トークン（必須）
 */

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
}

// 同じ Discord ID へのコード送信の間隔と上限（DM 連打・総当たりの抑止）
const RESEND_INTERVAL_MS = 60 * 1000
const MAX_REQUESTS_PER_HOUR = 5
const CODE_TTL_MS = 15 * 60 * 1000

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders })
  }

  try {
    const { username } = await req.json() as { username?: string }
    // @ と大文字を正規化して照合
    const normalized = (username ?? '').trim().toLowerCase().replace(/^@+/, '')
    if (!normalized) {
      return json({ error: 'Discord ユーザー名が必要です' }, 400)
    }

    const botBase = Deno.env.get('DISCORD_BOT_ENDPOINT')
    const botSecret = Deno.env.get('DISCORD_BOT_SECRET')
    if (!botBase || !botSecret) {
      console.error('DISCORD_BOT_ENDPOINT / DISCORD_BOT_SECRET が未設定です')
      return json({ error: 'サーバーの設定が不足しています' }, 500)
    }

    // service_role クライアント（RLS をバイパス）
    const supabase = createClient(
      Deno.env.get('SUPABASE_URL')!,
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
    )

    // 招待制をサーバー側で強制
    const { data: invited } = await supabase
      .from('invited_usernames')
      .select('username')
      .eq('username', normalized)
      .maybeSingle()
    if (!invited) {
      return json({ error: '招待されていないユーザー名です。' }, 403)
    }

    const botHeaders = { 'Content-Type': 'application/json', 'X-Bot-Secret': botSecret }

    // ユーザー名 → discord_id を解決
    const resolveRes = await fetch(`${botBase}/resolve-user`, {
      method: 'POST',
      headers: botHeaders,
      body: JSON.stringify({ username: normalized }),
    })
    if (!resolveRes.ok) {
      console.error('resolve-user failed:', resolveRes.status, await resolveRes.text())
      return json({ error: 'Discord ユーザーが見つかりません。ユーザー名を確認してください。' }, 404)
    }
    const { discord_id, display_name: discordDisplayName } = await resolveRes.json() as {
      discord_id: string
      display_name: string
    }

    // 送信間隔・回数の制限
    const hourAgo = new Date(Date.now() - 60 * 60 * 1000).toISOString()
    const { data: recent } = await supabase
      .from('pending_verifications')
      .select('created_at')
      .eq('discord_id', discord_id)
      .gt('created_at', hourAgo)
      .order('created_at', { ascending: false })
    if (recent && recent.length > 0) {
      const last = new Date(recent[0].created_at).getTime()
      if (Date.now() - last < RESEND_INTERVAL_MS) {
        return json({ error: '少し時間をおいてから再度お試しください（1分に1回まで）' }, 429)
      }
      if (recent.length >= MAX_REQUESTS_PER_HOUR) {
        return json({ error: '認証コードの送信回数が多すぎます。1時間ほど待ってからお試しください' }, 429)
      }
    }

    // 既存ユーザーか確認（表示名の引き継ぎ用）
    const { data: existingProfile } = await supabase
      .from('profiles')
      .select('display_name')
      .eq('discord_id', discord_id)
      .maybeSingle()

    // 古い未使用コードは無効化する（削除すると失敗回数の記録まで消えるため used にする）
    await supabase
      .from('pending_verifications')
      .update({ used: true })
      .eq('discord_id', discord_id)
      .eq('used', false)

    // 1 週間より古い行は掃除
    await supabase
      .from('pending_verifications')
      .delete()
      .lt('created_at', new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString())

    const code = secureSixDigitCode()
    const resolvedName = existingProfile?.display_name ?? discordDisplayName ?? 'ユーザー'

    const { data: inserted, error: insErr } = await supabase
      .from('pending_verifications')
      .insert({
        discord_id,
        display_name: resolvedName,
        code,
        expires_at: new Date(Date.now() + CODE_TTL_MS).toISOString(),
      })
      .select('id')
      .single()
    if (insErr || !inserted) {
      console.error('insert verification error:', insErr)
      return json({ error: 'サーバーエラーが発生しました' }, 500)
    }

    // Discord Bot に DM 送信を依頼
    const botRes = await fetch(`${botBase}/send-dm`, {
      method: 'POST',
      headers: botHeaders,
      body: JSON.stringify({
        discord_id,
        message: `**bobtter** の認証コード: \`${code}\`\n有効期限: 15分\n\nこのコードをbobtterにボブってください。\n心当たりがない場合は無視してください。`,
      }),
    })
    if (!botRes.ok) {
      console.error('Bot DM error:', botRes.status, await botRes.text())
      return json({ error: 'DM の送信に失敗しました。Discord の DM 設定を確認してください。' }, 502)
    }

    return json({ ok: true, request_id: inserted.id })
  } catch (err) {
    console.error(err)
    return json({ error: 'サーバーエラーが発生しました' }, 500)
  }
})

/** 暗号論的乱数で 100000〜999999 を偏りなく生成する */
function secureSixDigitCode(): string {
  const buf = new Uint32Array(1)
  const limit = Math.floor(0x100000000 / 900000) * 900000
  let n: number
  do {
    crypto.getRandomValues(buf)
    n = buf[0]
  } while (n >= limit)
  return String(100000 + (n % 900000))
}

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  })
}
