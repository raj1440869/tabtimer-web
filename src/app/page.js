import { redirect } from 'next/navigation'
import { createClient } from '@/lib/supabase'

export default async function RootPage() {
  const supabase = createClient()
  const { data: { session } } = await supabase.auth.getSession()
  if (session) redirect('/dashboard')
  else redirect('/login')
}
