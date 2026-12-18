import { lazy, Suspense, useEffect, useState } from 'react'
import { BrowserRouter, Routes, Route, Navigate } from 'react-router-dom'
import { AuthProvider, useAuth } from './contexts/AuthContext'
import { ChannelPrefsProvider } from './contexts/ChannelPrefsContext'
import { ThemeProvider } from './contexts/ThemeContext'
import { supabase } from './lib/supabase'
import type { Channel } from './lib/database.types'
import Layout from './components/Layout'
import BootScreen from './components/BootScreen'
import LoadingToast from './components/LoadingToast'
import { beginLoading } from './lib/loadingBus'
import LoginPage from './pages/LoginPage'
import HomePage from './pages/HomePage'
import ChannelPage from './pages/ChannelPage'
import PostDetailPage from './pages/PostDetailPage'

// 開く頻度の低い画面は別ファイルに分け、最初に読み込む JS を小さくする
const BookmarksPage = lazy(() => import('./pages/BookmarksPage'))
const ProfilePage = lazy(() => import('./pages/ProfilePage'))
const AdminPage = lazy(() => import('./pages/AdminPage'))

const CHANNELS_CACHE_KEY = 'bobtter:channels'

function readChannelsCache(): Channel[] {
  try { return JSON.parse(localStorage.getItem(CHANNELS_CACHE_KEY) ?? '[]') } catch { return [] }
}

function AppRoutes() {
  const { session, loading } = useAuth()
  // 前回のチャンネル一覧を即座に使い、サーバー応答で差し替える
  const [channels, setChannels] = useState<Channel[]>(readChannelsCache)

  useEffect(() => {
    if (!session) return
    // 前回の一覧がない（初回・ログアウト後）ときだけ、読み込み中であることを表示する
    const end = readChannelsCache().length === 0 ? beginLoading('チャンネル一覧を読み込んでいます...') : () => {}
    supabase.from('channels').select('*').order('position').then(({ data }) => {
      end()
      if (!data) return
      setChannels(data)
      try { localStorage.setItem(CHANNELS_CACHE_KEY, JSON.stringify(data)) } catch { /* ignore */ }
    })
    return end
  }, [session?.user.id])

  if (loading) {
    return <BootScreen status="ログイン状態を確認しています..." />
  }

  if (!session) {
    return (
      <Routes>
        <Route path="/login" element={<LoginPage />} />
        <Route path="*" element={<Navigate to="/login" replace />} />
      </Routes>
    )
  }

  return (
    <ChannelPrefsProvider channels={channels}>
      <Routes>
        <Route element={<Layout />}>
          <Route path="/" element={<HomePage channels={channels} />} />
          <Route path="/ch/:slug" element={<ChannelPage channels={channels} />} />
          <Route path="/bookmarks" element={<Suspense fallback={null}><BookmarksPage channels={channels} /></Suspense>} />
          <Route path="/profile" element={<Suspense fallback={null}><ProfilePage /></Suspense>} />
          <Route path="/admin" element={<Suspense fallback={null}><AdminPage /></Suspense>} />
          <Route path="/post/:id" element={<PostDetailPage channels={channels} />} />
        </Route>
        <Route path="/login" element={<Navigate to="/" replace />} />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </ChannelPrefsProvider>
  )
}

export default function App() {
  return (
    <ThemeProvider>
      <BrowserRouter basename="/bobtter">
        <AuthProvider>
          <AppRoutes />
          {/* 起動中・ログイン画面・ログイン後のどこでも同じ場所に段階を出す */}
          <LoadingToast />
        </AuthProvider>
      </BrowserRouter>
    </ThemeProvider>
  )
}
