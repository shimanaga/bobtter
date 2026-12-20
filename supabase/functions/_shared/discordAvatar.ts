/**
 * Discord のアイコンを取得し、R2 にコピーして使う。
 *
 * Discord の画像 URL はユーザーがアイコンを変えると 404 になる一方、
 * 一度表示した端末には長期間キャッシュが残るため、端末によって見た目が食い違う。
 * R2 に「アイコンごとに別のキー」でコピーしておけば、URL が切れず、変わったときは URL ごと変わる。
 *
 * 環境変数: DISCORD_BOT_TOKEN, R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY,
 *           R2_BUCKET_NAME, R2_PUBLIC_URL
 */
import { AwsClient } from 'https://esm.sh/aws4fetch@1.0.11'

const KEY_PREFIX = 'avatars/discord-'

function publicBase(): string {
  return (Deno.env.get('R2_PUBLIC_URL') ?? '').replace(/\/$/, '')
}

/** Discord 由来のアイコン（Discord の画像 URL、またはこの仕組みで R2 にコピーしたもの）か */
export function isDiscordDerivedAvatar(url: string | null | undefined): boolean {
  if (!url) return true
  if (url.startsWith('https://cdn.discordapp.com/')) return true
  const base = publicBase()
  return !!base && url.startsWith(`${base}/${KEY_PREFIX}`)
}

/** Discord API で今のアイコンの画像 URL を得る。取得できなければ null */
async function fetchDiscordCdnUrl(discordId: string): Promise<string | null> {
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
      // WebP を表示できない環境があるため PNG で取得する
      return `https://cdn.discordapp.com/avatars/${discordId}/${user.avatar}.png?size=256`
    }
    // アイコン未設定時は Discord の既定アイコン
    const index = Number(BigInt(discordId) >> 22n) % 6
    return `https://cdn.discordapp.com/embed/avatars/${index}.png`
  } catch {
    return null
  }
}

async function sha256Hex(text: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('')
}

/** 画像を R2 にコピーして公開 URL を返す。失敗したら null */
async function copyToR2(cdnUrl: string, discordId: string): Promise<string | null> {
  const accountId = Deno.env.get('R2_ACCOUNT_ID')
  const bucket = Deno.env.get('R2_BUCKET_NAME')
  const accessKeyId = Deno.env.get('R2_ACCESS_KEY_ID')
  const secretAccessKey = Deno.env.get('R2_SECRET_ACCESS_KEY')
  const base = publicBase()
  if (!accountId || !bucket || !accessKeyId || !secretAccessKey || !base) return null

  try {
    const img = await fetch(cdnUrl, { signal: AbortSignal.timeout(5000) })
    if (!img.ok) return null
    const bytes = new Uint8Array(await img.arrayBuffer())
    if (bytes.byteLength === 0 || bytes.byteLength > 2 * 1024 * 1024) return null

    // 公開 URL に Discord ID が出ないよう、ID と元画像 URL から作ったハッシュをキーにする。
    // 同じアイコンなら同じキー（重複しない）、アイコンが変われば別のキーになる。
    const key = `${KEY_PREFIX}${(await sha256Hex(`${discordId}:${cdnUrl}`)).slice(0, 32)}.png`
    const r2 = new AwsClient({ accessKeyId, secretAccessKey, service: 's3', region: 'auto' })
    const put = await r2.fetch(`https://${accountId}.r2.cloudflarestorage.com/${bucket}/${key}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'image/png' },
      body: bytes,
    })
    if (!put.ok) {
      console.error('R2 put failed:', put.status)
      return null
    }
    return `${base}/${key}`
  } catch (err) {
    console.error('copy avatar failed:', err)
    return null
  }
}

/**
 * 今の Discord アイコンを R2 にコピーした URL を返す。
 * R2 へのコピーに失敗したときは Discord の画像 URL、Discord から取れなければ null。
 */
export async function currentDiscordAvatar(discordId: string): Promise<{ cdnUrl: string; url: string } | null> {
  const cdnUrl = await fetchDiscordCdnUrl(discordId)
  if (!cdnUrl) return null
  return { cdnUrl, url: (await copyToR2(cdnUrl, discordId)) ?? cdnUrl }
}
