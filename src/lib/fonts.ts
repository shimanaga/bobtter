// テーマごとに必要な Web フォントだけを読み込む。
// 日本語フォント（M PLUS Rounded 1c）の指定 CSS は約 0.5MB あり、かわいいテーマでしか使わないため、
// 通常テーマでは読み込まない。index.html の起動スクリプトも同じ URL を使っている（変えるときは両方）。
import type { Theme } from '../contexts/ThemeContext'

const BASE = 'family=Syne:wght@400;500;600;700;800&family=Nunito:wght@300;400;500;600;700&family=JetBrains+Mono:wght@400;500'
const CUTE_EXTRA = 'family=M+PLUS+Rounded+1c:wght@400;500;700;800'

export function fontHref(theme: Theme): string {
  const families = theme === 'cute' ? `${BASE}&${CUTE_EXTRA}` : BASE
  return `https://fonts.googleapis.com/css2?${families}&display=swap`
}

/** テーマ切り替え時に、そのテーマのフォントがまだなら読み込む（読み込み済みのものは残す） */
export function ensureFonts(theme: Theme) {
  const href = fontHref(theme)
  if (document.querySelector(`link[rel="stylesheet"][href="${href}"]`)) return
  // かわいいテーマ用は通常テーマ用を含むので、通常テーマに戻すときに読み直す必要はない
  if (theme === 'cyber' && document.querySelector(`link[rel="stylesheet"][href="${fontHref('cute')}"]`)) return
  const link = document.createElement('link')
  link.rel = 'stylesheet'
  link.href = href
  document.head.appendChild(link)
}
