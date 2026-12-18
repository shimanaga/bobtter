// localStorage を使った小さなキャッシュ（ページを開き直したときの即時表示用）。
// キーはすべて "bobtter:" で始め、ログアウト時に clearLocalCaches() でまとめて消す。
// ※ テーマ設定（bobtter-theme）はログイン状態と無関係なので対象外。

const PREFIX = 'bobtter:'

export function readCache<T>(key: string, maxAgeMs?: number): T | null {
  try {
    const raw = localStorage.getItem(PREFIX + key)
    if (!raw) return null
    const { t, v } = JSON.parse(raw) as { t: number; v: T }
    if (maxAgeMs !== undefined && Date.now() - t > maxAgeMs) return null
    return v
  } catch {
    return null
  }
}

export function writeCache(key: string, value: unknown) {
  try {
    localStorage.setItem(PREFIX + key, JSON.stringify({ t: Date.now(), v: value }))
  } catch {
    // 容量超過などは無視（キャッシュなので失敗しても動作には影響しない）
  }
}

export function clearLocalCaches() {
  try {
    const keys: string[] = []
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i)
      if (k?.startsWith(PREFIX)) keys.push(k)
    }
    keys.forEach(k => localStorage.removeItem(k))
  } catch { /* ignore */ }
}
