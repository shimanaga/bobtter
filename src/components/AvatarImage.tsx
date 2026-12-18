import { useState } from 'react'

interface AvatarImageProps {
  url: string | null | undefined
  /** 画像がない・読み込みに失敗したときに表示する文字 */
  fallback: string
}

/**
 * アバター画像。読み込みに失敗したら壊れた画像アイコンではなく頭文字を表示する。
 * ・loading="lazy" / decoding="async" で画面外のアバターは後回しにする
 * ・referrerPolicy="no-referrer" で外部 CDN にリファラーを送らない
 *   （一部のブラウザ・拡張機能はリファラー付きの外部画像をブロックするため）
 */
export default function AvatarImage({ url, fallback }: AvatarImageProps) {
  const [failedUrl, setFailedUrl] = useState<string | null>(null)

  if (!url || failedUrl === url) return <>{fallback}</>

  return (
    <img
      src={url}
      alt=""
      className="w-full h-full object-cover"
      loading="lazy"
      decoding="async"
      referrerPolicy="no-referrer"
      onError={() => setFailedUrl(url)}
    />
  )
}
