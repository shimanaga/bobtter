import { useState, useEffect, useLayoutEffect, useRef, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'
import { subscribeLoading, currentLoadingLabel } from '../lib/loadingBus'

// 表示までの猶予。これより速く終わる読み込みではトーストを出さない（チラつき防止）
const SHOW_DELAY_MS = 250
const FADE_MS = 200
// 読み込みが終わってから消し始めるまでの猶予
const HIDE_GRACE_MS = 300
// 同じ段階にこれより長く留まったら「時間がかかっています」と添える（止まった場所の手がかりにもなる）
const SLOW_AFTER_MS = 10_000

// index.html の起動時表示（JS が届く前から出ている）。最初の描画でこちらに引き継ぐ
const bootToastAtLoad = typeof document !== 'undefined' && !!document.getElementById('boot-toast')

export default function LoadingToast() {
  const label = useSyncExternalStore(subscribeLoading, currentLoadingLabel)
  const [shown, setShown] = useState<string | null>(null)
  const [visible, setVisible] = useState(false)
  // 起動時表示を引き継ぐ間は、待ち時間なしで表示する（段階が変わっても表示が一瞬消えないように）
  const handoffRef = useRef(bootToastAtLoad)

  useLayoutEffect(() => {
    if (!handoffRef.current) return
    if (label) {
      // React 側の表示に切り替えてから、起動時表示を消す
      handoffRef.current = false
      setShown(label)
      setVisible(true)
      document.getElementById('boot-toast')?.remove()
      return
    }
    // 読み込み中のものがない（ログイン画面など）ときは、少し待って起動時表示を消す
    const t = setTimeout(() => {
      if (!handoffRef.current) return
      handoffRef.current = false
      document.getElementById('boot-toast')?.remove()
    }, 300)
    return () => clearTimeout(t)
  }, [label])

  const [slow, setSlow] = useState(false)
  useEffect(() => {
    setSlow(false)
    if (!label) return
    const t = setTimeout(() => setSlow(true), SLOW_AFTER_MS)
    return () => clearTimeout(t)
  }, [label])

  useEffect(() => {
    if (handoffRef.current) return
    if (label) {
      // 既に表示中ならラベルだけ差し替え（投稿→リアクション等の遷移）
      if (visible) { setShown(label); return }
      const t = setTimeout(() => { setShown(label); setVisible(true) }, SHOW_DELAY_MS)
      return () => clearTimeout(t)
    }
    // フェードアウトしてから要素を外す（以前は visible の変化で待ち時間が取り消され、透明な要素が残っていた）
    // 段階の切り替わり（ログイン確認 → 投稿の読み込み など）で一瞬途切れても消さない
    if (visible) {
      const t = setTimeout(() => setVisible(false), HIDE_GRACE_MS)
      return () => clearTimeout(t)
    }
    if (shown) {
      const t = setTimeout(() => setShown(null), FADE_MS)
      return () => clearTimeout(t)
    }
  }, [label, visible, shown])

  if (!shown) return null

  return createPortal(
    <div
      role="status"
      aria-live="polite"
      className="fixed left-1/2 z-50 flex items-center gap-2.5 rounded-full pl-3.5 pr-4 py-2 bottom-[4.25rem] md:bottom-6 pointer-events-none"
      style={{
        backgroundColor: '#ffffff',
        border: '1px solid rgba(0,0,0,0.08)',
        boxShadow: '0 4px 16px rgba(0,0,0,0.18), 0 1px 3px rgba(0,0,0,0.1)',
        transform: `translateX(-50%) translateY(${visible ? '0' : '8px'})`,
        opacity: visible ? 1 : 0,
        transition: `opacity ${FADE_MS}ms ease, transform ${FADE_MS}ms ease`,
      }}
    >
      <span
        aria-hidden
        className="w-3.5 h-3.5 rounded-full animate-spin shrink-0"
        style={{ border: '2px solid #3b82f6', borderTopColor: 'transparent' }}
      />
      <span className="text-xs font-semibold whitespace-nowrap" style={{ color: '#4b5563' }}>
        {shown}{slow && label === shown ? '（時間がかかっています）' : ''}
      </span>
    </div>,
    document.body
  )
}
