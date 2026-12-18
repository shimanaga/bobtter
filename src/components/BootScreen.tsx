import { useEffect } from 'react'
import { beginLoading } from '../lib/loadingBus'

/**
 * 起動中の全画面表示。index.html に直書きした起動画面と同じ見た目にして、
 * 段階が進んでも画面が切り替わったように見せない。
 * いまの段階は、ほかの読み込みと同じ画面下の表示（LoadingToast）に出す。
 */
export default function BootScreen({ status }: { status: string }) {
  useEffect(() => beginLoading(status), [status])

  return (
    <div className="boot-screen">
      <div className="boot-title">Bobtter</div>
    </div>
  )
}
