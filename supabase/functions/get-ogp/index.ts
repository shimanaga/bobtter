import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
}

function getMeta(html: string, ...names: string[]): string | null {
  for (const name of names) {
    let m = html.match(new RegExp(`<meta[^>]+(?:property|name)=["']${name}["'][^>]+content=["']([^"'<>]+)["']`, 'i'))
    if (m?.[1]) return decodeEntities(m[1].trim())
    m = html.match(new RegExp(`<meta[^>]+content=["']([^"'<>]+)["'][^>]+(?:property|name)=["']${name}["']`, 'i'))
    if (m?.[1]) return decodeEntities(m[1].trim())
  }
  return null
}

function decodeEntities(str: string): string {
  return str
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
}

/** 相対 URL を絶対 URL にし、http(s) 以外（javascript: など）は捨てる */
function toAbsoluteUrl(url: string, base: string): string | null {
  if (!url) return null
  try {
    const u = new URL(url.startsWith('//') ? 'https:' + url : url, base)
    return ['http:', 'https:'].includes(u.protocol) ? u.href : null
  } catch { return null }
}

// <meta charset> / Content-Type から文字コードを推定する（Shift_JIS や EUC-JP のサイト対策）
function detectCharset(contentType: string | null, head: Uint8Array): string {
  const fromHeader = contentType?.match(/charset=["']?([\w-]+)/i)?.[1]
  if (fromHeader) return fromHeader
  const ascii = new TextDecoder('latin1').decode(head.subarray(0, 4096))
  return ascii.match(/<meta[^>]+charset=["']?([\w-]+)/i)?.[1] ?? 'utf-8'
}

// ----------------------------------------------------------------
// SSRF 対策: 内部・予約済みアドレスへのリクエストを遮断する。
// ユーザー指定 URL をサーバー側で fetch するため、メタデータエンドポイント
// (169.254.169.254) やローカル/プライベート網に到達できないようにする。
// ----------------------------------------------------------------
function ipv4InBlockedRange(ip: string): boolean {
  const parts = ip.split('.').map(Number)
  if (parts.length !== 4 || parts.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return true
  const [a, b] = parts
  if (a === 0 || a === 10 || a === 127) return true
  if (a === 169 && b === 254) return true                 // link-local / クラウドメタデータ
  if (a === 172 && b >= 16 && b <= 31) return true        // 172.16.0.0/12
  if (a === 192 && b === 168) return true                 // 192.168.0.0/16
  if (a === 192 && b === 0) return true                   // 192.0.0.0/24
  if (a === 100 && b >= 64 && b <= 127) return true       // CGNAT 100.64.0.0/10
  if (a === 198 && (b === 18 || b === 19)) return true     // ベンチマーク用
  if (a >= 224) return true                               // マルチキャスト/予約
  return false
}

function isBlockedHost(hostname: string): boolean {
  let host = hostname.toLowerCase()
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1)

  if (host === 'localhost' || host.endsWith('.localhost')) return true
  if (host.endsWith('.internal') || host.endsWith('.local')) return true

  // IPv6
  if (host.includes(':')) {
    if (host === '::1' || host === '::') return true
    if (host.startsWith('fe80') || host.startsWith('fc') || host.startsWith('fd')) return true
    const tail = host.split(':').pop() ?? ''
    if (tail.includes('.')) return ipv4InBlockedRange(tail)   // ::ffff:127.0.0.1 等
    return false
  }

  // 整数・16進などで難読化された IP は一律ブロック
  if (/^\d+$/.test(host) || /^0x/i.test(host)) return true

  // ドット区切りの数値 = IPv4 リテラル
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return ipv4InBlockedRange(host)

  // 単一ラベル（ドットなし）のホスト名はイントラネット扱いで遮断
  if (!host.includes('.')) return true

  return false
}

// リダイレクトを手動で辿り、各ホップのホストを毎回検証する。
// （公開 URL が 302 で内部アドレスへ飛ばす SSRF を防ぐ）
async function safeFetch(start: URL, signal: AbortSignal): Promise<Response> {
  let url = start
  for (let hop = 0; hop < 5; hop++) {
    if (isBlockedHost(url.hostname) || await resolvesToBlocked(url.hostname)) throw new Error('blocked host')
    const res = await fetch(url.href, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (compatible; Bobtter/1.0)',
        'Accept': 'text/html,application/xhtml+xml',
        'Accept-Language': 'ja,en;q=0.9',
      },
      signal,
      redirect: 'manual',
    })
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location')
      if (!loc) return res
      const next = new URL(loc, url)
      if (!['http:', 'https:'].includes(next.protocol)) throw new Error('invalid redirect protocol')
      url = next
      continue
    }
    return res
  }
  throw new Error('too many redirects')
}

// ホスト名を DNS で引き、内部アドレスに解決される名前（例: 127.0.0.1.nip.io）を遮断する
async function resolvesToBlocked(hostname: string): Promise<boolean> {
  if (/^[\d.]+$/.test(hostname) || hostname.includes(':')) return false  // IP リテラルは isBlockedHost で判定済み
  // 実行環境が DNS 解決 API を提供していない場合はこの追加チェックだけ省略する
  if (typeof Deno.resolveDns !== 'function') return false
  const lookup = (type: 'A' | 'AAAA') =>
    Deno.resolveDns(hostname, type).then(r => r as string[], () => null)
  const [a, aaaa] = await Promise.all([lookup('A'), lookup('AAAA')])
  const ips = [...(a ?? []), ...(aaaa ?? [])]
  return ips.some(ip => isBlockedHost(ip.includes(':') ? `[${ip}]` : ip))
}

const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), {
  status,
  headers: { ...corsHeaders, 'Content-Type': 'application/json', 'Cache-Control': 'private, max-age=3600' },
})

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders })

  // 招待済みメンバーのみ利用可（誰でも使える汎用プロキシにしない）
  const authHeader = req.headers.get('Authorization')
  if (!authHeader) return json({ error: 'unauthorized' }, 401)
  const supabase = createClient(
    Deno.env.get('SUPABASE_URL')!,
    Deno.env.get('SUPABASE_ANON_KEY')!,
    { global: { headers: { Authorization: authHeader } } },
  )
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return json({ error: 'unauthorized' }, 401)
  const { data: member } = await supabase.from('profiles').select('id').eq('id', user.id).maybeSingle()
  if (!member) return json({ error: 'forbidden' }, 403)

  const urlParam = new URL(req.url).searchParams.get('url')
  if (!urlParam) return json({ error: 'missing url' }, 400)

  let targetUrl: URL
  try {
    targetUrl = new URL(urlParam)
    if (!['http:', 'https:'].includes(targetUrl.protocol)) throw new Error('invalid protocol')
    if (isBlockedHost(targetUrl.hostname)) throw new Error('blocked host')
  } catch {
    return json({ error: 'invalid url' }, 400)
  }

  try {
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), 8000)

    const response = await safeFetch(targetUrl, controller.signal)
    if (!response.ok) throw new Error(`HTTP ${response.status}`)

    const reader = response.body?.getReader()
    if (!reader) throw new Error('no body')
    // 先頭 200KB まで（</head> が来たら打ち切り）をバイト列で集め、最後に一度だけデコードする。
    // （以前は断片ごとに TextDecoder を作り直していたため、断片の境目で日本語が化けていた）
    const chunks: Uint8Array[] = []
    let bytes = 0
    const asciiProbe = new TextDecoder('latin1')
    while (bytes < 200 * 1024) {
      const { done, value } = await reader.read()
      if (done) break
      chunks.push(value)
      bytes += value.length
      if (asciiProbe.decode(value).includes('</head>')) break
    }
    reader.cancel().catch(() => {})
    const buf = new Uint8Array(bytes)
    let off = 0
    for (const c of chunks) { buf.set(c, off); off += c.length }
    let decoder: TextDecoder
    try { decoder = new TextDecoder(detectCharset(response.headers.get('content-type'), buf)) }
    catch { decoder = new TextDecoder('utf-8') }
    const html = decoder.decode(buf)
    clearTimeout(timeout)

    const title = getMeta(html, 'og:title') ?? html.match(/<title[^>]*>([^<]+)<\/title>/i)?.[1]?.trim() ?? null
    const description = getMeta(html, 'og:description', 'description')
    const rawImage = getMeta(html, 'og:image', 'og:image:url')
    const image = rawImage ? toAbsoluteUrl(rawImage, targetUrl.href) : null
    const siteName = getMeta(html, 'og:site_name')

    return json({ title, description, image, siteName })
  } catch (e) {
    console.error('get-ogp error:', e)
    return json({ error: 'fetch failed' }, 502)
  }
})
