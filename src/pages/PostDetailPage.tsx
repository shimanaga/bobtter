import { useState, useEffect, useRef } from 'react'
import { useParams, useNavigate, useLocation } from 'react-router-dom'
import { ArrowLeft } from 'lucide-react'
import { supabase } from '../lib/supabase'
import { POST_SELECT, fetchPostsMeta, metaOf } from '../lib/queries'
import { beginLoading } from '../lib/loadingBus'
import { useAuth } from '../contexts/AuthContext'
import PostCard from '../components/PostCard'
import PostComposer from '../components/PostComposer'
import type { Channel, PostWithMeta } from '../lib/database.types'

interface Props {
  channels: Channel[]
}

// 一度開いた投稿詳細（戻る・進むで再訪したとき即表示する。裏で取り直す）
const detailCache = new Map<string, { post: PostWithMeta; parent: PostWithMeta | null; replies: PostWithMeta[] }>()

export default function PostDetailPage({ channels }: Props) {
  const { id } = useParams<{ id: string }>()
  const navigate = useNavigate()
  // profile の取得完了を待たず、セッションの user.id で読み始める
  const { user } = useAuth()
  // タイムラインから開いたときは、その投稿のデータが渡ってくる
  const passedPost = (useLocation().state as { post?: PostWithMeta } | null)?.post

  const [post, setPost] = useState<PostWithMeta | null>(null)
  const [parent, setParent] = useState<PostWithMeta | null>(null)
  const [replies, setReplies] = useState<PostWithMeta[]>([])
  const [loading, setLoading] = useState(true)
  // 別の投稿へ移ったあとに、前の投稿の読み込み結果で上書きしないための番号
  const loadTokenRef = useRef(0)

  useEffect(() => {
    if (!id || !user) return
    load()
  }, [id, user?.id])

  // 表示内容が変わるたび、再訪用に覚えておく
  useEffect(() => {
    if (id && post && post.id === id) detailCache.set(id, { post, parent, replies })
  }, [id, post, parent, replies])

  async function load() {
    const token = ++loadTokenRef.current
    // 手元にあるもの（前回の詳細 → タイムラインから渡された投稿）を先に出す
    const known = id ? detailCache.get(id) : undefined
    const initialPost = known?.post ?? (passedPost && passedPost.id === id ? passedPost : null)
    setPost(initialPost)
    setParent(known?.parent ?? null)
    setReplies(known?.replies ?? [])
    setLoading(!initialPost)

    // 何も出せていないときだけ読み込み中を表示する（出せているときは長引いたときだけ）
    const endPosts = beginLoading('投稿を読み込んでいます...', { quiet: !!initialPost })

    try {
      // 投稿本体と返信一覧は独立しているので並列で取得
      const [{ data: postData }, { data: repliesData }] = await Promise.all([
        supabase.from('posts').select(POST_SELECT).eq('id', id!).single(),
        supabase.from('posts').select(POST_SELECT).eq('parent_id', id!).order('created_at', { ascending: true }),
      ])
      if (token !== loadTokenRef.current) return
      if (!postData) {
        // 削除された投稿など。手元の古い表示を残さない
        if (id) detailCache.delete(id)
        setPost(null)
        return
      }

      // メタ集計は親 ID も先に含められるので、親の行取得と並列で 1 往復にまとめる
      const metaIds = [postData.id, ...(repliesData ?? []).map(r => r.id)]
      if (postData.parent_id) metaIds.push(postData.parent_id)

      const endMeta = beginLoading('リアクションを読み込んでいます...', { quiet: true })
      const [metaMap, parentRes] = await Promise.all([
        fetchPostsMeta(metaIds),
        postData.parent_id
          ? supabase.from('posts').select(POST_SELECT).eq('id', postData.parent_id).single()
          : Promise.resolve(null),
      ]).finally(endMeta)
      if (token !== loadTokenRef.current) return

      const withMeta = (p: any): PostWithMeta => ({ ...p, ...metaOf(metaMap, p.id) })
      setPost(withMeta(postData))
      setReplies((repliesData ?? []).map(withMeta))
      if (parentRes?.data) setParent(withMeta(parentRes.data))
    } finally {
      endPosts()
      setLoading(false)
    }
  }

  function handleReplyPosted(newReply: PostWithMeta) {
    setReplies(prev => [...prev, newReply])
    setPost(prev => prev ? { ...prev, replies_count: prev.replies_count + 1 } : prev)
  }

  if (loading) {
    return (
      <div className="max-w-xl mx-auto py-6 px-4">
        <div className="space-y-4">
          {[...Array(3)].map((_, i) => (
            <div key={i} className="rounded-xl h-24 animate-pulse"
              style={{ backgroundColor: 'var(--bg-surface)', border: '1px solid var(--border)', animationDelay: `${i * 80}ms` }} />
          ))}
        </div>
      </div>
    )
  }

  if (!post) {
    return (
      <div className="max-w-xl mx-auto py-16 px-4 text-center" style={{ color: 'var(--text-3)' }}>
        投稿が見つかりません
      </div>
    )
  }

  return (
    <div className="max-w-xl mx-auto py-6 px-4">
      <button
        onClick={() => navigate(-1)}
        className="flex items-center gap-2 text-sm mb-4 transition-colors"
        style={{ color: 'var(--text-3)' }}
      >
        <ArrowLeft size={16} />
        戻る
      </button>

      <div className="rounded-xl overflow-hidden" style={{ border: '1px solid var(--border)', backgroundColor: 'var(--bg-surface)' }}>
        {parent && (
          <PostCard
            post={parent}
            channels={channels}
            onUpdate={p => setParent(p)}
            showChannel
            noBorderBottom
          />
        )}

        <PostCard
          post={post}
          channels={channels}
          onUpdate={p => setPost(p)}
          onDelete={() => navigate(-1)}
          showChannel
          noNavigate
        />

        <div style={{ borderTop: '1px solid var(--border)' }} className="px-5 py-3">
          <PostComposer
            channels={channels}
            defaultChannelId={post.channel_id}
            parentId={post.id}
            replyTargetIsAnonymous={post.is_anonymous}
            onPosted={handleReplyPosted}
            compact
          />
        </div>

        {replies.length > 0 && (
          <div style={{ borderTop: '1px solid var(--border)' }}>
            {replies.map(r => (
              <PostCard
                key={r.id}
                post={r}
                channels={channels}
                onUpdate={updated => setReplies(prev => prev.map(x => x.id === updated.id ? updated : x))}
                onDelete={rid => setReplies(prev => prev.filter(x => x.id !== rid))}
                showChannel={false}
                depth={1}
              />
            ))}
          </div>
        )}
      </div>
    </div>
  )
}
