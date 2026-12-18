import { createContext, useContext, useEffect, useState, type ReactNode } from 'react'
import type { Session, User } from '@supabase/supabase-js'
import { supabase } from '../lib/supabase'
import { PROFILE_COLS } from '../lib/queries'
import { clearLocalCaches } from '../lib/localCache'
import type { Profile } from '../lib/database.types'

interface AuthContextValue {
  session: Session | null
  user: User | null
  profile: Profile | null
  /** サーバーから最新のプロフィールを取得し終えたか（キャッシュ表示中は false） */
  profileLoaded: boolean
  loading: boolean
  signOut: () => Promise<void>
  refreshProfile: () => Promise<void>
}

const AuthContext = createContext<AuthContextValue | null>(null)

// 前回のプロフィールを保存しておき、起動直後からアバター・名前・管理者メニューを出す
const profileCacheKey = (uid: string) => `bobtter:profile:${uid}`

function readProfileCache(uid: string): Profile | null {
  try { return JSON.parse(localStorage.getItem(profileCacheKey(uid)) ?? 'null') } catch { return null }
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [session, setSession] = useState<Session | null>(null)
  const [profile, setProfile] = useState<Profile | null>(null)
  const [profileLoaded, setProfileLoaded] = useState(false)
  const [loading, setLoading] = useState(true)

  async function fetchProfile(userId: string) {
    const { data } = await supabase
      .from('profiles')
      .select(PROFILE_COLS)
      .eq('id', userId)
      .single()
    setProfile(data)
    setProfileLoaded(true)
    try {
      if (data) localStorage.setItem(profileCacheKey(userId), JSON.stringify(data))
    } catch { /* ignore */ }
  }

  function applySession(next: Session | null) {
    setSession(next)
    if (next) {
      setProfile(prev => (prev?.id === next.user.id ? prev : readProfileCache(next.user.id)))
      fetchProfile(next.user.id)
    } else {
      setProfile(null)
      setProfileLoaded(false)
    }
  }

  useEffect(() => {
    supabase.auth.getSession().then(({ data: { session } }) => {
      applySession(session)
      // プロフィール取得を待たずに描画を開始する（1 往復ぶん初回表示が速くなる）。
      setLoading(false)
    })

    const { data: { subscription } } = supabase.auth.onAuthStateChange((event, session) => {
      // 初回は getSession 側で処理済み。トークン更新のたびにプロフィールを取り直さない。
      if (event === 'INITIAL_SESSION' || event === 'TOKEN_REFRESHED') {
        setSession(session)
        return
      }
      applySession(session)
    })

    return () => subscription.unsubscribe()
  }, [])

  async function signOut() {
    // 共有端末で次の人に前の人のタイムラインが見えないよう、端末内のキャッシュを消す
    clearLocalCaches()
    await supabase.auth.signOut()
  }

  async function refreshProfile() {
    if (session) await fetchProfile(session.user.id)
  }

  return (
    <AuthContext.Provider value={{ session, user: session?.user ?? null, profile, profileLoaded, loading, signOut, refreshProfile }}>
      {children}
    </AuthContext.Provider>
  )
}

export function useAuth() {
  const ctx = useContext(AuthContext)
  if (!ctx) throw new Error('useAuth must be used within AuthProvider')
  return ctx
}
