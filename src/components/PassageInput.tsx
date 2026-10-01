import { normalizeReference } from '../../electron/plainread/bible-reference.mjs'
import { useState, useEffect } from 'react'
import { BASE, FONT } from '../theme'
import { formatReference } from '../lib/reference'
import { friendlyApiErrorText } from '../lib/apiErrors'
import { TRANSLATIONS, isNewTestament, availableTranslation } from '../lib/translations'

interface Props {
  onAnalyze: (text: string, reference: string) => void
  loading: boolean
  prefillRef?: string | null
  onPrefillUsed?: () => void
  onExpandPassage?: (text: string, reference: string) => void
  esvKey?: string
  mode?: 'plain' | 'pulpit'
}


const EXAMPLES = [
  { ref: 'Ephesians 2:8-10' },
  { ref: 'Romans 8:1' },
  { ref: 'John 1:1-5' },
]

const EXAMPLE_TEXTS: Record<string, string> = {
  'Ephesians 2:8-10': 'For by grace you have been saved through faith. And this is not your own doing; it is the gift of God, not a result of works, so that no one may boast. For we are his workmanship, created in Christ Jesus for good works, which God prepared beforehand, that we should walk in them.',
  'Romans 8:1': 'There is therefore now no condemnation for those who are in Christ Jesus.',
  'John 1:1-5': 'In the beginning was the Word, and the Word was with God, and the Word was God. He was in the beginning with God. All things were made through him, and without him was not any thing made that was made. In him was life, and the life was the light of men. The light shines in the darkness, and the darkness has not overcome it.',
}



/* `mode` stays on Props — App.tsx passes it and it costs nothing to keep the
   channel open — but it is deliberately NOT read here. The button says SEND IT
   in both modes, so there is nothing left in this component that branches on
   who is reading. Destructuring it just to ignore it is a compile error. */
export function PassageInput({ onAnalyze, loading, prefillRef, onPrefillUsed, onExpandPassage, esvKey }: Props) {
  const [reference, setReference]     = useState('')
  const [text, setText]               = useState('')
  const [translation, setTranslation] = useState(esvKey ? 'esv' : 'kjv')
  const [fetching, setFetching]       = useState(false)
  const [fetchError, setFetchError]   = useState<string | null>(null)
  const [refFocused, setRefFocused]   = useState(false)
  const [textFocused, setTextFocused] = useState(false)
  const [fetchedFor, setFetchedFor]   = useState<string | null>(null)



  const canAnalyze = !loading && !fetching && !!reference.trim()
  const canFetch   = reference.trim().length > 0 && !fetching && !loading

  useEffect(() => {
    if (prefillRef) {
      setReference(prefillRef)
      setText('')
      setFetchedFor(null)
      setFetchError(null)
      onPrefillUsed?.()
    }
  }, [prefillRef])

  useEffect(() => {
    if (!esvKey && translation === 'esv') setTranslation('kjv')
  }, [esvKey, translation])

  async function handleFetch(): Promise<string | null> {
    if (!canFetch) return null
    const selectedTranslation = availableTranslation(translation, reference)
    setTranslation(selectedTranslation)
    setFetching(true); setFetchError(null)
    try {
      const result = await (window as any).electronAPI.fetchBible({ reference: reference.trim(), translation: selectedTranslation, esvKey: esvKey ?? '' })
      setText(result)
      setFetchedFor(normalizeReference(reference))
      return result
    } catch (e: any) {
      /* Never the raw IPC string. Offline, this printed an Electron internals
         message at a pastor on the very first step of the app. */
      setFetchError(friendlyApiErrorText(e))
      return null
    } finally { setFetching(false) }
  }

  async function handleStudy() {
    if (!canAnalyze) return
    const passage = text.trim() || (await handleFetch())?.trim() || ''
    // Canonicalised HERE rather than at each display site, so the header, the
    // document title, history and search all get the same tidy form and the
    // stored reference is clean. A man typing "romans 1:16" was seeing his own
    // lowercase typing echoed back at him everywhere.
    if (passage) onAnalyze(passage, formatReference(reference))
  }

  const label = (text: string, active?: boolean) => (
    <div style={{
      fontFamily: FONT.display, fontSize: 12, letterSpacing: '0.14em',
      color: active ? BASE.gold : BASE.steel,
      marginBottom: 6, display: 'flex', alignItems: 'center', gap: 6,
      transition: 'color 0.2s',
    }}>
      <span style={{ color: active ? BASE.gold : BASE.moss, opacity: active ? 1 : 0.6 }}>[ </span>
      {text}
      <span style={{ color: active ? BASE.gold : BASE.moss, opacity: active ? 1 : 0.6 }}> ]</span>
    </div>
  )

  const inputStyle = (focused: boolean): React.CSSProperties => ({
    flex: 1, width: '100%',
    background: focused ? `${BASE.olive}44` : `${BASE.olive}22`,
    borderTop: `1px solid ${focused ? BASE.moss : BASE.borderDim}`,
    borderRight: `1px solid ${focused ? BASE.moss : BASE.borderDim}`,
    borderBottom: `1px solid ${focused ? BASE.moss : BASE.borderDim}`,
    borderLeft: `1px solid ${focused ? BASE.moss : BASE.borderDim}`,
    borderRadius: 0, padding: '9px 12px',
    fontSize: 13, color: BASE.bone,
    fontFamily: 'Crimson Pro, serif',
    outline: 'none', transition: 'all 0.2s',
    boxShadow: focused ? `0 0 0 1px ${BASE.border}` : 'none',
  })

  return (
    <div style={{
      padding: '18px 16px 14px',
      borderBottom: `1px solid ${BASE.borderDim}`,
      display: 'flex', flexDirection: 'column', gap: 0,
    }}>
      <style>{`
        @keyframes spin { to { transform: rotate(360deg); } }
        @keyframes blink { 0%,100%{opacity:1} 50%{opacity:0} }
        .hud-input::placeholder { color: ${BASE.steel}; opacity: 0.5; }
        .hud-btn-analyze { transition: all 0.2s; }
        .hud-btn-analyze:hover:not(:disabled) {
          background: ${BASE.goldMid} !important;
          border-color: ${BASE.borderGold} !important;
          box-shadow: 0 0 24px ${BASE.gold}22 !important;
        }
        .trans-btn { transition: all 0.15s; }
        .trans-btn:hover { border-color: ${BASE.moss} !important; color: ${BASE.gold} !important; }
      `}</style>

      {/* Section header */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 14 }}>
        <div style={{
          width: 3, height: 14, background: BASE.gold, flexShrink: 0,
          boxShadow: `0 0 6px ${BASE.gold}80`,
        }} />
        <span style={{
          fontFamily: FONT.display, fontSize: 14, letterSpacing: '0.12em',
          color: BASE.gold, opacity: 0.9, lineHeight: 1,
        }}>MISSION INTEL</span>
        <div style={{ flex: 1, height: 1, background: BASE.borderDim }} />
        <div style={{
          width: 5, height: 5, borderRadius: '50%',
          background: loading ? BASE.gold : BASE.moss,
          boxShadow: loading ? `0 0 8px ${BASE.gold}` : 'none',
          animation: loading ? 'blink 1s ease infinite' : 'none',
        }} />
      </div>

      {/* Reference + translation selector */}
      {label('TARGET REFERENCE', refFocused)}
      <div style={{ display: 'flex', gap: 0, marginBottom: 8, alignItems: 'stretch' }}>
        <input
          className="selectable hud-input"
          value={reference}
          onChange={e => {
            const next = e.target.value
            if (fetchedFor && normalizeReference(next) !== fetchedFor) {
              setText('')
              setFetchedFor(null)
            }
            setReference(next)
            setFetchError(null)
          }}
          onKeyDown={e => e.key === 'Enter' && void handleFetch()}
          onFocus={() => setRefFocused(true)}
          onBlur={() => setRefFocused(false)}
          placeholder="e.g. Romans 8:1"
          style={{ ...inputStyle(refFocused), borderRight: 'none', fontFamily: FONT.type, fontSize: 12, letterSpacing: '0.02em' }}
        />
        <button
          onClick={handleFetch}
          disabled={!canFetch}
          title={`Fetch ${translation.toUpperCase()}`}
          style={{
            padding: '0 12px',
            background: canFetch ? `${BASE.olive}55` : `${BASE.olive}22`,
            borderTop: `1px solid ${canFetch ? BASE.moss : BASE.borderDim}`,
            borderRight: `1px solid ${canFetch ? BASE.moss : BASE.borderDim}`,
            borderBottom: `1px solid ${canFetch ? BASE.moss : BASE.borderDim}`,
            borderLeft: 'none',
            borderRadius: 0,
            cursor: canFetch ? 'pointer' : 'not-allowed',
            color: canFetch ? BASE.gold : BASE.steel,
            fontFamily: 'JetBrains Mono', fontSize: 8, letterSpacing: '0.08em',
            display: 'flex', alignItems: 'center', gap: 5,
            whiteSpace: 'nowrap',
          }}
        >
          {fetching ? (
            <span style={{
              display: 'inline-block', width: 8, height: 8,
              border: `1.5px solid ${BASE.moss}`, borderTopColor: BASE.gold,
              borderRadius: '50%', animation: 'spin 0.8s linear infinite',
            }} />
          ) : <span style={{ fontSize: 9 }}>↓</span>}
          {translation.toUpperCase()}
        </button>
      </div>

      {/* Translation selector */}
      <div style={{ display: 'flex', gap: 3, marginBottom: 14, alignItems: 'center' }}>
        {TRANSLATIONS.map(t => {
          const unavailable = !!t.ntOnly && !isNewTestament(reference)
          const locked = (t.requiresKey && !esvKey) || unavailable
          const active = translation === t.id
          return (
            <button
              key={t.id}
              className="trans-btn"
              onClick={() => { if (!locked) setTranslation(t.id) }}
              disabled={locked}
              title={unavailable ? 'New Testament only' : locked ? 'Add your ESV key in Settings (⚙) to unlock' : t.label}
              style={{
                fontFamily: 'JetBrains Mono', fontSize: 7, letterSpacing: '0.1em',
                padding: '2px 7px',
                background: active ? `${BASE.gold}18` : 'transparent',
                border: `1px solid ${active ? BASE.gold : BASE.borderDim}`,
                color: locked ? `${BASE.steel}55` : active ? BASE.gold : BASE.steel,
                cursor: locked ? 'not-allowed' : 'pointer', borderRadius: 0,
                opacity: locked ? 0.6 : 1,
              }}
            >
              {t.label}{unavailable ? ' (NT only)' : locked ? ' 🔑' : ''}
            </button>
          )
        })}
      </div>

      {fetchError && (
        <div style={{
          fontFamily: 'JetBrains Mono', fontSize: 7.5, color: BASE.red,
          marginBottom: 10, letterSpacing: '0.08em', padding: '4px 8px',
          border: `1px solid ${BASE.red}33`, background: `${BASE.red}11`,
        }}>
          ⚠ {fetchError}
        </div>
      )}

      {/* Passage text */}
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 6 }}>
        {label('PASSAGE FEED', textFocused)}
        {text && onExpandPassage && (
          <button
            onClick={() => onExpandPassage(text, reference)}
            title="View full passage"
            style={{
              background: 'none', border: `1px solid ${BASE.borderDim}`, borderRadius: 0,
              color: BASE.steel, cursor: 'pointer', padding: '1px 6px',
              fontFamily: 'JetBrains Mono', fontSize: 8, letterSpacing: '0.08em',
              transition: 'all 0.15s',
            }}
            onMouseEnter={e => { (e.currentTarget as HTMLElement).style.color = BASE.gold; (e.currentTarget as HTMLElement).style.borderColor = BASE.moss }}
            onMouseLeave={e => { (e.currentTarget as HTMLElement).style.color = BASE.steel; (e.currentTarget as HTMLElement).style.borderColor = BASE.borderDim }}
          >
            ⤢
          </button>
        )}
      </div>
      <textarea
        className="selectable hud-input"
        value={text}
        onChange={e => { setText(e.target.value); setFetchedFor(null) }}
        onFocus={() => setTextFocused(true)}
        onBlur={() => setTextFocused(false)}
        placeholder="Enter reference above and ↓ to fetch, or paste text here…"
        style={{
          ...inputStyle(textFocused),
          resize: 'none', lineHeight: 1.65,
          minHeight: 80,
          height: text ? Math.min(Math.max(Math.ceil(text.length / 38) * 20, 80), 200) : 80,
          transition: 'height 0.2s ease',
        }}
      />

      {/* Initiate Analysis */}
      <button
        className="hud-btn-analyze"
        onClick={() => void handleStudy()}
        disabled={!canAnalyze}
        style={{
          marginTop: 12, width: '100%', padding: '10px 0',
          background: canAnalyze ? BASE.gold : `${BASE.olive}22`,
          border: `1px solid ${canAnalyze ? BASE.gold : BASE.borderDim}`,
          borderRadius: 0,
          cursor: canAnalyze ? 'pointer' : 'not-allowed',
          color: canAnalyze ? BASE.bg : BASE.steel,
          fontFamily: FONT.display,
          fontSize: 15, letterSpacing: '0.12em', lineHeight: 1,
          display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 10,
          position: 'relative', overflow: 'hidden',
        }}
      >
        {loading ? (
          <>
            <span style={{
              display: 'inline-block', width: 10, height: 10,
              border: `1.5px solid ${BASE.moss}`, borderTopColor: BASE.gold,
              borderRadius: '50%', animation: 'spin 0.8s linear infinite',
            }} />
            ANALYZING…
          </>
        ) : (
          <>
            <span style={{ color: canAnalyze ? BASE.bg : BASE.steel, fontSize: 11 }}>◈</span>
            {/* SEND IT in both modes. This is Cole's phrase and it is the
                register of the whole product — short, spoken, operator. A
                mode-conditional swap to "STUDY THIS PASSAGE" replaced his voice
                with a form label on the theory that a new reader needs the
                button explained to him. He does not, and that instinct is the
                condescension failure showing up one word at a time. The button
                does the same thing in both modes, so it says the same thing. */}
            {text.trim()
              ? 'SEND IT'
              : `LOAD ${translation.toUpperCase()} & SEND IT`}
          </>
        )}
      </button>

      {/* Example passages */}
      <div style={{ marginTop: 16 }}>
        <div style={{
          fontFamily: FONT.display, fontSize: 12, color: BASE.steel,
          letterSpacing: '0.14em', marginBottom: 8, display: 'flex', alignItems: 'center', gap: 6,
        }}>
          <span style={{ color: BASE.moss, opacity: 0.6 }}>[ </span>SAMPLE TARGETS<span style={{ color: BASE.moss, opacity: 0.6 }}> ]</span>
        </div>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 1 }}>
          {EXAMPLES.map(ex => (
            <button key={ex.ref}
              onClick={() => {
                setReference(ex.ref)
                setText(EXAMPLE_TEXTS[ex.ref] ?? '')
                setFetchedFor(null)
                setFetchError(null)
              }}
              style={{
                textAlign: 'left', background: 'none', border: 'none', cursor: 'pointer',
                fontFamily: 'Crimson Pro, serif', fontSize: 13,
                color: BASE.steel, padding: '4px 0',
                display: 'flex', alignItems: 'center', gap: 7,
                transition: 'color 0.15s',
              }}
              onMouseEnter={e => {
                (e.currentTarget.style.color = BASE.boneMid)
                const dot = e.currentTarget.querySelector('.ref-dot') as HTMLElement
                if (dot) dot.style.background = BASE.gold
              }}
              onMouseLeave={e => {
                (e.currentTarget.style.color = BASE.steel)
                const dot = e.currentTarget.querySelector('.ref-dot') as HTMLElement
                if (dot) dot.style.background = BASE.moss
              }}
            >
              <span className="ref-dot" style={{
                width: 4, height: 4, borderRadius: '50%', background: BASE.moss,
                flexShrink: 0, transition: 'background 0.15s',
              }} />
              {ex.ref}
            </button>
          ))}
        </div>
      </div>
    </div>
  )
}
