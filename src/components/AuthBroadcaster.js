'use client'

import { useEffect } from 'react'
import { createClient } from '@/lib/supabase'

// This component broadcasts the Supabase session token to the
// Tab Timer Chrome extension via window.postMessage.
// The content script picks it up and forwards it to background.js.
export default function AuthBroadcaster() {
  const supabase = createClient()

  useEffect(() => {
    async function broadcast() {
      const { data: { session } } = await supabase.auth.getSession()
      if (!session) return
      window.postMessage({
        type:   'TABTIMER_AUTH',
        token:  session.access_token,
        userId: session.user.id,
        email:  session.user.email,
      }, '*')
    }
    broadcast()
    // Re-broadcast whenever the session refreshes
    const { data: { subscription } } = supabase.auth.onAuthStateChange((_event, session) => {
      if (!session) return
      window.postMessage({
        type:   'TABTIMER_AUTH',
        token:  session.access_token,
        userId: session.user.id,
        email:  session.user.email,
      }, '*')
    })
    return () => subscription.unsubscribe()
  }, [])

  return null
}
