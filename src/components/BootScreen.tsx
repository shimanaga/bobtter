import { useEffect, useState } from 'react'

// これより長く同じ段階に留まったら「時間がかかっています」と出す
const SLOW_AFTER_MS = 10_000

/**
 * 起動中の全画面表示。index.html に直書きした起動画面と同じ見た目にして、
 * JS の読み込み → ログイン確認 … と段階が進んでも画面が切り替わったように見せない。
 * いまの段階を文字で出すので、開けなかったときにどこで止まったかも分かる。
 */
export default function BootScreen({ status }: { status: string }) {
  const [slow, setSlow] = useState(false)

  useEffect(() => {
    setSlow(false)
    const t = setTimeout(() => setSlow(true), SLOW_AFTER_MS)
    return () => clearTimeout(t)
  }, [status])

  return (
    <div className="boot-screen" role="status" aria-live="polite">
      <div className="boot-title">Bobtter</div>
      <div className="boot-status">{status}</div>
      {slow && (
        <div className="boot-slow">
          時間がかかっています。通信状況を確認するか、再読み込みしてみてください。
        </div>
      )}
    </div>
  )
}
