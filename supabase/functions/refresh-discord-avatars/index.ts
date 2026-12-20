/**
 * refresh-discord-avatars
 *
 * 全員の Discord アイコンを取り直し、R2 にコピーした URL に更新する保守用の関数。
 * ログインし直さない限りアイコンは更新されないため、必要なときに運営側から呼ぶ。
 * 自分でアップロードした画像を使っている人の avatar_url は変更しない。
 *
 * 呼び出しには service_role キーが必要（Authorization: Bearer <service_role>）。
 * verify_jwt を有効のままデプロイすること（署名の検証をそちらに任せている）。
 */
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'
import { currentDiscordAvatar, isDiscordDerivedAvatar } from '../_shared/discordAvatar.ts'

// 署名の検証は Functions の入口（verify_jwt）で済んでいるので、ここでは role だけ確認する
function isServiceRole(req: Request): boolean {
  const token = (req.headers.get('Authorization') ?? '').replace(/^Bearer /, '')
  const part = token.split('.')[1]
  if (!part) return false
  try {
    const payload = JSON.parse(atob(part.replace(/-/g, '+').replace(/_/g, '/')))
    return payload.role === 'service_role'
  } catch {
    return false
  }
}

Deno.serve(async (req) => {
  if (req.method !== 'POST' || !isServiceRole(req)) {
    return new Response(JSON.stringify({ error: 'forbidden' }), { status: 403 })
  }

  const supabase = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!)
  const { data: profiles, error } = await supabase
    .from('profiles')
    .select('id, discord_id, avatar_url, discord_avatar_url')
    .not('discord_id', 'is', null)
  if (error || !profiles) {
    console.error(error)
    return new Response(JSON.stringify({ error: 'query failed' }), { status: 500 })
  }

  const result = { total: profiles.length, updated: 0, unchanged: 0, failed: 0 }
  for (const p of profiles) {
    const latest = (await currentDiscordAvatar(p.discord_id))?.url
    if (!latest) { result.failed++; continue }
    if (latest === p.discord_avatar_url && (!isDiscordDerivedAvatar(p.avatar_url) || p.avatar_url === latest)) {
      result.unchanged++
      continue
    }
    const usingDiscordAvatar = p.avatar_url === p.discord_avatar_url || isDiscordDerivedAvatar(p.avatar_url)
    const { error: uErr } = await supabase
      .from('profiles')
      .update(usingDiscordAvatar ? { discord_avatar_url: latest, avatar_url: latest } : { discord_avatar_url: latest })
      .eq('id', p.id)
    if (uErr) { console.error(uErr); result.failed++ } else result.updated++
  }

  return new Response(JSON.stringify(result), { headers: { 'Content-Type': 'application/json' } })
})
