'use client'

import { useEffect, useState, useCallback, useRef } from 'react'
import { createClient } from '@/lib/supabase'
import { useRouter } from 'next/navigation'
import styles from './dashboard.module.css'
import AuthBroadcaster from '@/components/AuthBroadcaster'

// ── Utilities ────────────────────────────────────────────────────
const pad = n => String(n).padStart(2, '0')

function fmtMs(ms) {
  const s = Math.floor(ms / 1000)
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60
  if (h > 0) return `${h}h ${pad(m)}m`
  if (m > 0) return `${m}m ${pad(sec)}s`
  return `${sec}s`
}

function fmtMsFull(ms) {
  const s = Math.floor(ms / 1000)
  return `${pad(Math.floor(s / 3600))}h ${pad(Math.floor((s % 3600) / 60))}m ${pad(s % 60)}s`
}

function timeAgo(isoStr) {
  const diff = Date.now() - new Date(isoStr).getTime()
  const m = Math.floor(diff / 60000)
  if (m < 1) return 'just now'
  if (m < 60) return `${m}m ago`
  const h = Math.floor(m / 60)
  if (h < 24) return `${h}h ago`
  return `${Math.floor(h / 24)}d ago`
}

function formatHour(h) {
  if (h === 0) return '12a'; if (h < 12) return `${h}a`
  if (h === 12) return '12p'; return `${h - 12}p`
}

// ── Data processing (identical logic to stats.js) ─────────────
function processData(sessions, switchCache = {}) {
  if (!sessions.length) return null

  const domainMap = {}
  sessions.forEach(s => {
    if (!domainMap[s.domain]) {
      domainMap[s.domain] = { domain: s.domain, totalMs: 0, sessionCount: 0, visitCount: 0, bounces: 0 }
    }
    const d = domainMap[s.domain]
    d.totalMs += s.total_ms
    d.sessionCount++
    d.visitCount += (s.visits || []).length
    if (s.total_ms < 10000) d.bounces++
  })

  const domains = Object.values(domainMap).sort((a, b) => b.totalMs - a.totalMs)
  domains.forEach(d => {
    d.avgDwell = d.totalMs / Math.max(d.visitCount, 1)
    d.attentionScore = Math.round(d.visitCount * Math.sqrt(d.avgDwell / 1000))
    d.depth = d.visitCount / d.sessionCount
    d.bounceRate = Math.round((d.bounces / d.sessionCount) * 100)
  })

  const hourly = new Array(24).fill(0)
  sessions.forEach(s => { hourly[new Date(s.timestamp).getHours()] += s.total_ms })

  const totalMs = sessions.reduce((sum, s) => sum + s.total_ms, 0)
  const totalVisits = sessions.reduce((sum, s) => sum + (s.visits || []).length, 0)
  const peakHour = hourly.indexOf(Math.max(...hourly))

  const refEnd = new Date()
  const daily = {}
  for (let i = 6; i >= 0; i--) {
    const d = new Date(refEnd); d.setDate(d.getDate() - i)
    daily[d.toLocaleDateString('en-US', { weekday: 'short' })] = 0
  }
  sessions.forEach(s => {
    const d = new Date(s.timestamp)
    const diff = Math.floor((refEnd - d) / 86400000)
    if (diff >= 0 && diff < 7) {
      const key = d.toLocaleDateString('en-US', { weekday: 'short' })
      if (key in daily) daily[key] += s.total_ms
    }
  })

  // Switch chain analysis
  const sorted = [...sessions].sort((a, b) => new Date(a.timestamp) - new Date(b.timestamp))
  const rapidMs = 30000, deepMs = 300000
  const switches = []

  for (let i = 1; i < sorted.length; i++) {
    const prev = sorted[i - 1], cur = sorted[i]
    if (prev.domain !== cur.domain) {
      const fromLabel = (prev.visits || []).slice(-1)[0]?.label || ''
      const toLabel = (cur.visits || [])[0]?.label || ''
      const cacheKey = `${prev.domain}|${fromLabel.slice(0, 80)}||${cur.domain}|${toLabel.slice(0, 80)}`
      const cached = switchCache[cacheKey]
      switches.push({
        from: prev.domain, to: cur.domain,
        afterMs: prev.total_ms, timestamp: prev.timestamp,
        isRapid: prev.total_ms < rapidMs,
        aiLogical: cached ? cached.logical : null,
        aiReason: cached ? cached.reason : '',
        fromLabel, toLabel, cacheKey,
        countsAgainst: cached ? !cached.logical : true,
      })
    }
  }

  const penalizedSwitches = switches.filter(s => s.countsAgainst)
  const logicalSwitches = switches.filter(s => s.aiLogical === true)
  const illogicalSwitches = switches.filter(s => s.aiLogical === false)
  const aiAnalyzed = logicalSwitches.length + illogicalSwitches.length
  const rapidSwitches = penalizedSwitches.filter(s => s.isRapid).length
  const rapidPct = penalizedSwitches.length > 0 ? Math.round((rapidSwitches / penalizedSwitches.length) * 100) : 0
  const totalHours = totalMs / 3600000
  const switchRate = totalHours > 0 ? penalizedSwitches.length / totalHours : 0
  const avgFocusMs = totalMs / sorted.length
  const focusBlocks = sorted.filter(s => s.total_ms >= deepMs)
  const focusBlockTime = focusBlocks.reduce((s, x) => s + x.total_ms, 0)
  const focusPct = Math.round((focusBlockTime / Math.max(totalMs, 1)) * 100)

  // Context storms
  const storms = []
  const penSwitches = switches.filter(s => s.countsAgainst)
  for (let i = 0; i < penSwitches.length; i++) {
    const windowStart = new Date(penSwitches[i].timestamp).getTime()
    const windowEnd = windowStart + 300000
    const inWindow = [penSwitches[i]]
    for (let j = i + 1; j < penSwitches.length; j++) {
      if (new Date(penSwitches[j].timestamp).getTime() <= windowEnd) inWindow.push(penSwitches[j])
      else break
    }
    if (inWindow.length >= 3) {
      const domains2 = [inWindow[0].from, ...inWindow.map(s => s.to)]
      storms.push({ count: inWindow.length, domains: [...new Set(domains2)].slice(0, 6), timestamp: penSwitches[i].timestamp, durationMs: new Date(inWindow[inWindow.length - 1].timestamp).getTime() - windowStart })
      i += inWindow.length - 1
    }
  }

  // Distractors
  const distractMap = {}
  sorted.forEach(s => {
    if (!distractMap[s.domain]) distractMap[s.domain] = { domain: s.domain, visits: 0, rapidExits: 0, totalMs: 0 }
    distractMap[s.domain].visits++
    distractMap[s.domain].totalMs += s.total_ms
    if (s.total_ms < rapidMs) distractMap[s.domain].rapidExits++
  })
  const distractors = Object.values(distractMap)
    .filter(d => d.visits >= 2 && (d.rapidExits / d.visits) > 0.5)
    .sort((a, b) => (b.rapidExits / b.visits) - (a.rapidExits / a.visits))
    .slice(0, 6)

  // Score
  let score = 60
  if (avgFocusMs >= 1200000) score += 20
  else if (avgFocusMs >= 600000) score += 14
  else if (avgFocusMs >= 300000) score += 8
  else if (avgFocusMs >= 120000) score += 3
  else if (avgFocusMs < 30000) score -= 20
  else if (avgFocusMs < 60000) score -= 12
  if (switchRate <= 2) score += 12
  else if (switchRate <= 5) score += 6
  else if (switchRate <= 10) score += 0
  else if (switchRate <= 20) score -= 8
  else score -= 18
  if (rapidPct >= 60) score -= 15
  else if (rapidPct >= 40) score -= 8
  else if (rapidPct >= 20) score -= 3
  else if (rapidPct <= 10) score += 5
  if (focusPct >= 60) score += 8
  else if (focusPct >= 40) score += 4
  else if (focusPct >= 20) score += 2
  if (storms.length >= 5) score -= 12
  else if (storms.length >= 2) score -= 6
  score = Math.max(0, Math.min(100, Math.round(score)))

  const grade = score >= 90 ? 'A+' : score >= 80 ? 'A' : score >= 70 ? 'B' : score >= 60 ? 'C' : score >= 50 ? 'D' : 'F'
  const gradeLabel = score >= 80 ? 'Laser Focus' : score >= 65 ? 'Good Attention' : score >= 50 ? 'Average' : score >= 35 ? 'Scattered' : 'Chaos Mode'
  const gradeColor = score >= 80 ? 'var(--teal)' : score >= 65 ? 'var(--blue)' : score >= 50 ? 'var(--amber)' : score >= 35 ? 'var(--amber2)' : 'var(--red)'

  const longestSession = sorted.reduce((b, s) => s.total_ms > (b?.total_ms || 0) ? s : b, null)
  const attentionRanked = [...domains].sort((a, b) => b.attentionScore - a.attentionScore).slice(0, 8)
  const depthRanked = [...domains].filter(d => d.sessionCount >= 2).sort((a, b) => b.depth - a.depth).slice(0, 6)
  const flowSessions = sorted.slice(-30)

  return {
    domains, totalMs, totalVisits, peakHour, hourly, daily,
    longestSession, attentionRanked, depthRanked,
    switches: switches.slice(-50), flowSessions, storms, distractors,
    score, grade, gradeLabel, gradeColor,
    switchRate, rapidPct, avgFocusMs, focusPct,
    focusBlockCount: focusBlocks.length,
    logicalSwitches: logicalSwitches.length,
    illogicalSwitches: illogicalSwitches.length,
    aiAnalyzed, totalSwitches: switches.length,
    allSessions: sessions,
  }
}

// ── Ollama analysis ───────────────────────────────────────────
async function callOllama(prompt) {
  const res = await fetch('http://localhost:11434/api/generate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'llama3', prompt, stream: false }),
  })
  if (!res.ok) throw new Error(`Ollama HTTP ${res.status}`)
  const data = await res.json()
  return data.response ?? ''
}

// ── Main Dashboard Component ──────────────────────────────────
export default function DashboardPage() {
  const router = useRouter()
  const supabase = createClient()
  const [user, setUser] = useState(null)
  const [sessions, setSessions] = useState([])
  const [switchCache, setSwitchCache] = useState({})
  const [loading, setLoading] = useState(true)
  const [aiStatus, setAiStatus] = useState('')
  const [aiStatusType, setAiStatusType] = useState('ok')
  const [analyzing, setAnalyzing] = useState(false)
  const [dateFilter, setDateFilter] = useState('all')

  // Load user + data
  useEffect(() => {
    async function load() {
      const { data: { session } } = await supabase.auth.getSession()
      if (!session) { router.push('/login'); return }
      setUser(session.user)

      // Load sessions
      const { data: rows } = await supabase
        .from('sessions')
        .select('*')
        .order('timestamp', { ascending: false })
        .limit(500)
      setSessions(rows || [])

      // Load switch cache
      const { data: cacheRows } = await supabase.from('switch_cache').select('*')
      const cache = {}
      ;(cacheRows || []).forEach(r => { cache[r.cache_key] = { logical: r.logical, reason: r.reason } })
      setSwitchCache(cache)
      setLoading(false)
      setAiStatus('✓ Ollama (llama3) · local · no key needed')
      setAiStatusType('ok')
    }
    load()
  }, [])

  const filteredSessions = (() => {
    if (dateFilter === 'all') return sessions
    const now = new Date()
    const cutoffs = { today: 0, yesterday: 1, '7d': 6, '30d': 29 }
    const days = cutoffs[dateFilter] ?? 0
    const from = new Date(now); from.setDate(from.getDate() - days); from.setHours(0, 0, 0, 0)
    const to = dateFilter === 'yesterday' ? new Date(from.getTime() + 86399999) : now
    return sessions.filter(s => {
      const t = new Date(s.timestamp).getTime()
      return t >= from.getTime() && t <= to.getTime()
    })
  })()

  const data = processData(filteredSessions, switchCache)

  async function handleAnalyze() {
    if (analyzing) return
    setAnalyzing(true)
    setAiStatus('⏳ Analyzing switches…')
    setAiStatusType('run')

    const uncached = (data?.switches || []).filter(sw => !(sw.cacheKey in switchCache))
    if (!uncached.length) {
      setAiStatus('✓ All switches already cached')
      setAiStatusType('ok')
      setAnalyzing(false)
      return
    }

    const BATCH = 15
    const newCache = { ...switchCache }

    for (let i = 0; i < uncached.length; i += BATCH) {
      const batch = uncached.slice(i, i + BATCH)
      const items = batch.map((sw, idx) => ({
        id: idx,
        from: `[${sw.from}] ${sw.fromLabel || '(no title)'}`,
        to: `[${sw.to}] ${sw.toLabel || '(no title)'}`,
      }))

      const prompt = `You analyze browser tab switches. For each switch decide if it is REASONABLE or a DISTRACTION.

Return ONLY a JSON array — no other text, no markdown:
[{"id":0,"reasonable":true,"reason":"one short sentence why"},...]

Guidelines:
- reasonable: true = same topic, natural follow-up, or related task
- reasonable: false = unrelated jump, likely impulsive distraction
- reason must be a single sentence under 12 words

Switches:
${JSON.stringify(items, null, 2)}`

      try {
        const text = await callOllama(prompt)
        const clean = text.replace(/\`\`\`json|\`\`\`/g, '').trim()
        const results = JSON.parse(clean)
        for (const r of results) {
          if (r == null || typeof r.id !== 'number' || !batch[r.id]) continue
          const sw = batch[r.id]
          const entry = { logical: r.reasonable === true, reason: typeof r.reason === 'string' ? r.reason.trim() : '' }
          newCache[sw.cacheKey] = entry
          // Persist to Supabase
          await supabase.from('switch_cache').upsert({
            user_id: user.id,
            cache_key: sw.cacheKey,
            logical: entry.logical,
            reason: entry.reason,
          }, { onConflict: 'user_id,cache_key' })
        }
        setAiStatus(`⏳ Batch ${Math.ceil((i + BATCH) / BATCH)}/${Math.ceil(uncached.length / BATCH)} done…`)
      } catch (err) {
        const msg = err?.message?.includes('Failed to fetch') || err?.message?.includes('ERR_CONNECTION_REFUSED')
          ? 'Cannot reach Ollama. Run: OLLAMA_ORIGINS=chrome-extension://* ollama serve'
          : err?.message || String(err)
        setAiStatus('✗ ' + msg)
        setAiStatusType('err')
        setAnalyzing(false)
        return
      }
      if (i + BATCH < uncached.length) await new Promise(r => setTimeout(r, 250))
    }

    setSwitchCache(newCache)
    setAiStatus(`✓ ${Object.keys(newCache).length} switches analyzed`)
    setAiStatusType('ok')
    setAnalyzing(false)
  }

  async function handleSignOut() {
    await supabase.auth.signOut()
    router.push('/login')
  }

  if (loading) return <LoadingScreen />

  return (
    <div className={styles.page}>
      <AuthBroadcaster />
      <header className={styles.siteHeader}>
        <div className={styles.headerLeft}>
          <div className={styles.logoMark}>⏱</div>
          <div>
            <div className={styles.siteSubtitle}>Tab Timer</div>
            <div className={styles.siteTitle}>Browsing Stats</div>
          </div>
        </div>
        <div className={styles.headerRight}>
          <div className={styles.headerMeta}>
            {data ? <><strong>{filteredSessions.length}</strong> sessions · <strong>{data.domains.length}</strong> sites</> : 'No data yet'}
          </div>
          <button className={styles.signOutBtn} onClick={handleSignOut}>Sign out</button>
        </div>
      </header>

      {/* AI Bar */}
      <div className={styles.aiBar}>
        <span className={styles.filterLabel}>🤖 AI</span>
        <span className={styles.aiBarDesc}>
          Uses local Ollama · <code>llama3</code> · no API key needed
        </span>
        <span className={`${styles.aiStatus} ${styles[aiStatusType]}`}>{aiStatus}</span>
      </div>

      {/* Date filter */}
      <div className={styles.filterBar}>
        <span className={styles.filterLabel}>Filter</span>
        {['all', 'today', 'yesterday', '7d', '30d'].map(p => (
          <button
            key={p}
            className={`${styles.chip} ${dateFilter === p ? styles.active : ''}`}
            onClick={() => setDateFilter(p)}
          >
            {p === 'all' ? 'All time' : p === 'today' ? 'Today' : p === 'yesterday' ? 'Yesterday' : p === '7d' ? 'Last 7 days' : 'Last 30 days'}
          </button>
        ))}
      </div>

      {/* Content */}
      <div className={styles.mainContent}>
        {!data ? (
          <EmptyState />
        ) : (
          <StatsContent
            data={data}
            analyzing={analyzing}
            onAnalyze={handleAnalyze}
          />
        )}
      </div>
    </div>
  )
}

// ── Sub-components ────────────────────────────────────────────

function LoadingScreen() {
  return (
    <div style={{ minHeight: '100vh', display: 'flex', alignItems: 'center', justifyContent: 'center', color: 'var(--muted)' }}>
      <div style={{ textAlign: 'center' }}>
        <div style={{ fontSize: 32, marginBottom: 12 }}>⏱</div>
        <div>Loading your data…</div>
      </div>
    </div>
  )
}

function EmptyState() {
  return (
    <div style={{ textAlign: 'center', padding: '80px 24px', color: 'var(--muted)' }}>
      <div style={{ fontSize: 40, marginBottom: 16 }}>📊</div>
      <h2 style={{ fontFamily: 'var(--font-head)', fontSize: 22, marginBottom: 8, color: 'var(--sub)' }}>No data yet</h2>
      <p style={{ fontSize: 12 }}>Install the Chrome extension and browse a few sites to start tracking.</p>
    </div>
  )
}

function BarRow({ label, displayVal, pct, colorClass }) {
  return (
    <div className={styles.barRow}>
      <div className={styles.barMeta}>
        <span className={styles.barLabel} title={label}>{label}</span>
        <span className={styles.barVal}>{displayVal}</span>
      </div>
      <div className={styles.barTrack}>
        <div className={`${styles.barFill} ${styles[colorClass] || ''}`} style={{ width: `${pct}%` }} />
      </div>
    </div>
  )
}

function StatsContent({ data, analyzing, onAnalyze }) {
  const {
    domains, totalMs, totalVisits, peakHour, hourly, daily,
    longestSession, attentionRanked, depthRanked,
    switches, flowSessions, storms, distractors,
    score, grade, gradeLabel, gradeColor,
    switchRate, rapidPct, avgFocusMs, focusPct, focusBlockCount,
    logicalSwitches, illogicalSwitches, aiAnalyzed, totalSwitches,
    allSessions,
  } = data

  const maxDomainMs = domains[0]?.totalMs || 1
  const maxHourlyMs = Math.max(...hourly) || 1
  const maxDailyMs = Math.max(...Object.values(daily)) || 1
  const maxAttention = attentionRanked[0]?.attentionScore || 1
  const peakLabel = peakHour >= 0 ? `${peakHour % 12 || 12}${peakHour < 12 ? 'am' : 'pm'}` : '—'
  const circumference = 408
  const offset = circumference - (score / 100) * circumference

  // Top focus sessions
  const topFocusSessions = [...allSessions]
    .filter(s => s.total_ms >= 300000)
    .sort((a, b) => b.total_ms - a.total_ms)
    .slice(0, 6)

  // Daily rates for sparkline
  const maxRate = Math.max(...switches.reduce((acc, sw) => {
    const d = new Date(sw.timestamp).toLocaleDateString('en-US', { weekday: 'short' })
    acc[d] = (acc[d] || 0) + 1; return acc
  }, {}), 1)

  return (
    <>
      {/* KPIs */}
      <div className={styles.kpiRow}>
        <KPI label="Total Time" value={fmtMs(totalMs)} sub={`${allSessions.length} sessions`} color="amber" />
        <KPI label="Sites Visited" value={domains.length} sub={`${totalVisits} page visits`} color="teal" />
        <KPI label="Top Site" value={domains[0]?.domain || '—'} sub={domains[0] ? fmtMs(domains[0].totalMs) + ' spent' : ''} color="blue" />
        <KPI label="Peak Hour" value={peakLabel} sub="most active time" color="amber" />
      </div>

      {/* Attention Span */}
      <div className={styles.section}>
        <div className={styles.sectionHead}>
          <div>
            <span className={styles.sectionTitle}>Attention Span</span>
            <span className={styles.sectionDesc}>
              {aiAnalyzed > 0 ? `${logicalSwitches} logical skipped, ${illogicalSwitches} penalized` : `${totalSwitches} raw switches`}
            </span>
          </div>
          <button className={`${styles.aiAnalyzeBtn} ${analyzing ? styles.running : ''}`} onClick={onAnalyze} disabled={analyzing}>
            {analyzing ? '⏳ Analyzing…' : aiAnalyzed > 0 ? '✓ Re-analyze with AI' : '🤖 Analyze with AI'}
          </button>
        </div>

        <div className={styles.attnHero}>
          <div className={styles.scoreRingWrap}>
            <div className={styles.scoreRingContainer}>
              <svg width="140" height="140" viewBox="0 0 140 140" className={styles.scoreRingSvg}>
                <circle className={styles.scoreRingBg} cx="70" cy="70" r="65" />
                <circle className={styles.scoreRingFg} cx="70" cy="70" r="65"
                  style={{ stroke: gradeColor, strokeDashoffset: offset }} />
              </svg>
              <div className={styles.scoreCenter}>
                <div className={styles.scoreNumber} style={{ color: gradeColor }}>{score}</div>
                <div className={styles.scoreLabel}>/ 100</div>
              </div>
            </div>
            <div className={styles.gradeBadge} style={{ color: gradeColor }}>{grade} · {gradeLabel}</div>
            <div className={styles.scoreAiNote} style={{ color: aiAnalyzed > 0 ? 'var(--sub)' : 'var(--muted)' }}>
              {aiAnalyzed > 0 ? `AI-adjusted · ${logicalSwitches} logical switch${logicalSwitches !== 1 ? 'es' : ''} excused` : 'Click "Analyze with AI" to evaluate switches'}
            </div>
          </div>

          <div className={styles.attnKpis}>
            <AttnKpi label="Switch Rate" value={`${switchRate.toFixed(1)}`} unit="/hr" color={switchRate > 15 ? 'var(--red)' : switchRate > 7 ? 'var(--amber)' : 'var(--teal)'} sub={`${totalSwitches} total switches`} />
            <AttnKpi label="Avg Focus Duration" value={fmtMs(avgFocusMs)} color="var(--amber)" sub="per session" />
            <AttnKpi label="Rapid Switches" value={`${rapidPct}`} unit="%" color={rapidPct > 40 ? 'var(--red)' : 'var(--sub)'} sub="exited in <30s" />
            <AttnKpi label="Deep Focus Time" value={`${focusPct}`} unit="%" color="var(--teal)" sub={`${focusBlockCount} sessions ≥5 min`} />
          </div>
        </div>

        {/* Switch flow */}
        <div className={styles.card} style={{ marginTop: 16 }}>
          <div className={styles.cardTitle}>Switch Flow — last {flowSessions.length} sessions</div>
          <div className={styles.switchFlow}>
            {flowSessions.map((s, i) => {
              const cls = s.total_ms >= 300000 ? 'long' : s.total_ms >= 60000 ? 'medium' : 'short'
              const inSw = switches.find(sw => sw.to === s.domain && i > 0)
              const dotVerdict = inSw?.aiLogical === true ? 'logical' : inSw?.aiLogical === false ? 'illogical' : ''
              return (
                <div key={i} className={styles.sfGroup}>
                  <div className={styles.sfNode}>
                    <div className={`${styles.sfDot} ${styles[cls] || ''} ${styles[dotVerdict] || ''}`} title={`${s.domain}\n${fmtMs(s.total_ms)}`} />
                    <span className={styles.sfLabel}>{s.domain.replace('www.', '')}</span>
                  </div>
                  {i < flowSessions.length - 1 && (
                    <span className={`${styles.sfArrow} ${switches[i]?.aiLogical === true ? styles.logical : switches[i]?.aiLogical === false ? styles.illogical : ''}`}>›</span>
                  )}
                </div>
              )
            })}
          </div>
        </div>

        {/* Distractors + Focus blocks + Storms */}
        <div className={styles.grid3} style={{ marginTop: 16 }}>
          <div className={styles.card}>
            <div className={styles.cardTitle}>Distraction Traps</div>
            {distractors.length ? distractors.map(d => (
              <div key={d.domain} className={styles.distractRow}>
                <span className={styles.distractDomain}>{d.domain}</span>
                <span className={styles.distractSub}>{d.visits} visits</span>
                <span className={styles.distractStat}>{Math.round((d.rapidExits / d.visits) * 100)}% rapid exits</span>
              </div>
            )) : <div style={{ color: 'var(--muted)', fontSize: 11, padding: '10px 0' }}>No distraction patterns — nice!</div>}
          </div>
          <div className={styles.card}>
            <div className={styles.cardTitle}>Longest Focus Blocks</div>
            {topFocusSessions.length ? topFocusSessions.map((s, i) => (
              <div key={i} className={styles.focusBlockRow}>
                <span className={styles.fbRank}>{i + 1}</span>
                <span className={styles.fbDomain}>{s.domain}</span>
                <span className={styles.fbTime}>{fmtMs(s.total_ms)}</span>
              </div>
            )) : <div style={{ color: 'var(--muted)', fontSize: 11, padding: '10px 0' }}>No deep focus sessions yet.</div>}
          </div>
          <div className={styles.card}>
            <div className={styles.cardTitle}>Context Storms</div>
            {storms.length ? storms.slice(0, 4).map((st, i) => (
              <div key={i} className={styles.stormRow}>
                <strong>{st.count} switches</strong> in {fmtMs(st.durationMs)} · {st.domains.join(' → ')}
                <span style={{ color: 'var(--muted)' }}> · {timeAgo(st.timestamp)}</span>
              </div>
            )) : <div style={{ color: 'var(--muted)', fontSize: 11, padding: '10px 0' }}>No context storms. Great discipline!</div>}
          </div>
        </div>
      </div>

      {/* Time Spent */}
      <div className={styles.section}>
        <div className={styles.sectionHead}>
          <span className={styles.sectionTitle}>Time Spent</span>
          <span className={styles.sectionDesc}>Total tracked time per website</span>
        </div>
        <div className={styles.grid2}>
          <div className={styles.card}>
            <div className={styles.cardTitle}>By Domain</div>
            <div className={styles.barList}>
              {domains.slice(0, 10).map(d => (
                <BarRow key={d.domain} label={d.domain} displayVal={fmtMs(d.totalMs)} pct={Math.round((d.totalMs / maxDomainMs) * 100)} colorClass="amber" />
              ))}
            </div>
          </div>
          <div className={styles.card}>
            <div className={styles.cardTitle}>Daily Activity — Last 7 Days</div>
            <div className={styles.barList}>
              {Object.entries(daily).map(([day, ms]) => (
                <BarRow key={day} label={day} displayVal={ms > 0 ? fmtMs(ms) : '—'} pct={Math.round((ms / maxDailyMs) * 100)} colorClass="teal" />
              ))}
            </div>
          </div>
        </div>
      </div>

      {/* Attention Analysis */}
      <div className={styles.section}>
        <div className={styles.sectionHead}>
          <span className={styles.sectionTitle}>Attention Analysis</span>
          <span className={styles.sectionDesc}>What captures your focus most</span>
        </div>
        <div className={styles.grid2}>
          <div className={styles.card}>
            <div className={styles.cardTitle}>Attention Score — visits × dwell time</div>
            <div className={styles.leaderboard}>
              {attentionRanked.map((d, i) => (
                <div key={d.domain} className={styles.lbRow}>
                  <span className={`${styles.lbRank} ${i === 0 ? styles.gold : i === 1 ? styles.silver : i === 2 ? styles.bronze : ''}`}>{i + 1}</span>
                  <span className={styles.lbDomain}>{d.domain}</span>
                  <div className={styles.lbBarWrap}>
                    <div className={styles.barTrack}>
                      <div className={`${styles.barFill} ${styles.amber2}`} style={{ width: `${Math.round((d.attentionScore / maxAttention) * 100)}%` }} />
                    </div>
                  </div>
                  <span className={styles.lbScore}>{d.attentionScore}</span>
                </div>
              ))}
            </div>
          </div>
          <div className={styles.card}>
            <div className={styles.cardTitle}>Avg Pages Per Session</div>
            <div className={styles.barList}>
              {depthRanked.length
                ? depthRanked.map(d => <BarRow key={d.domain} label={d.domain} displayVal={`${d.depth.toFixed(1)} pages/session`} pct={Math.round((d.depth / (depthRanked[0]?.depth || 1)) * 100)} colorClass="blue" />)
                : <div style={{ color: 'var(--muted)', fontSize: 11, padding: '12px 0' }}>Not enough multi-session data yet.</div>}
            </div>
          </div>
        </div>
      </div>

      {/* Heatmap */}
      <div className={styles.section}>
        <div className={styles.sectionHead}>
          <span className={styles.sectionTitle}>Activity Heatmap</span>
          <span className={styles.sectionDesc}>When you browse throughout the day</span>
        </div>
        <div className={styles.card}>
          <div className={styles.cardTitle}>Browsing Time by Hour</div>
          <div className={styles.heatmap}>
            {hourly.map((ms, h) => {
              const heightPct = Math.round((ms / maxHourlyMs) * 120)
              const t = ms / maxHourlyMs
              const r = Math.round(245 * t + 30 * (1 - t)), g = Math.round(166 * t + 30 * (1 - t)), b = Math.round(35 * t + 30 * (1 - t))
              const color = ms > 0 ? `rgb(${r},${g},${b})` : 'var(--border2)'
              return (
                <div key={h} className={styles.heatCol}>
                  <div className={styles.heatBar} style={{ height: Math.max(heightPct, 4), background: color }} title={`${formatHour(h)}: ${fmtMs(ms)}`} />
                  <span className={styles.heatLabel}>{h % 3 === 0 ? formatHour(h) : ''}</span>
                </div>
              )
            })}
          </div>
        </div>
      </div>

      {/* Switch Chain */}
      {switches.length > 0 && (
        <div className={styles.section}>
          <div className={styles.sectionHead}>
            <span className={styles.sectionTitle}>Switch Chain</span>
            <span className={styles.sectionDesc}>Every tab switch — logical or distraction</span>
          </div>
          <div className={styles.card}>
            <div className={styles.chainList}>
              {switches.slice(-20).map((sw, i) => (
                <div key={i} className={`${styles.chainItem} ${sw.aiLogical === true ? styles.reasonable : sw.aiLogical === false ? styles.unreasonable : styles.unanalyzed}`}>
                  <span className={styles.ciFrom}>{sw.from.replace('www.', '')}</span>
                  <span className={`${styles.ciArrow} ${sw.aiLogical === true ? styles.reasonable : sw.aiLogical === false ? styles.unreasonable : ''}`}>›</span>
                  <span className={styles.ciTo}>{sw.to.replace('www.', '')}</span>
                  <span className={`${styles.ciVerdict} ${sw.aiLogical === true ? styles.reasonable : sw.aiLogical === false ? styles.unreasonable : styles.unanalyzed}`}>
                    {sw.aiLogical === true ? '✓ Logical' : sw.aiLogical === false ? '✗ Distraction' : '— Not analyzed'}
                  </span>
                  {sw.aiReason && <span className={styles.ciReason}>{sw.aiReason}</span>}
                </div>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* Longest Session */}
      {longestSession && (
        <div className={styles.section}>
          <div className={styles.card} style={{ borderColor: 'var(--amber)', background: 'rgba(245,166,35,0.04)' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 16 }}>
              <div style={{ fontSize: 28 }}>🏆</div>
              <div>
                <div style={{ fontSize: 10, color: 'var(--sub)', letterSpacing: '.12em', textTransform: 'uppercase', marginBottom: 5 }}>Longest Single Session</div>
                <div style={{ fontFamily: 'var(--font-head)', fontSize: 20, fontWeight: 700, color: 'var(--amber)' }}>{longestSession.domain}</div>
                <div style={{ fontSize: 11, color: 'var(--sub)', marginTop: 3 }}>{fmtMsFull(longestSession.total_ms)} · {timeAgo(longestSession.timestamp)}</div>
              </div>
            </div>
          </div>
        </div>
      )}
    </>
  )
}

function KPI({ label, value, sub, color }) {
  return (
    <div className={styles.kpi}>
      <div className={styles.kpiLabel}>{label}</div>
      <div className={`${styles.kpiValue} ${styles[color] || ''}`} style={{ fontSize: String(value).length > 10 ? 17 : 24 }}>{value}</div>
      <div className={styles.kpiSub}>{sub}</div>
    </div>
  )
}

function AttnKpi({ label, value, unit, color, sub }) {
  return (
    <div className={styles.attnKpi}>
      <div className={styles.attnKpiLabel}>{label}</div>
      <div className={styles.attnKpiVal} style={{ color }}>
        {value}{unit && <span style={{ fontSize: 13, fontWeight: 400, color: 'var(--sub)' }}>{unit}</span>}
      </div>
      <div className={styles.attnKpiSub}>{sub}</div>
    </div>
  )
}
