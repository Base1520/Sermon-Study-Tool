import { useState } from 'react'
import { Capacitor } from '@capacitor/core'
import { Browser } from '@capacitor/browser'
import videos from '../../electron/help-videos.json'
import { allowedHelpVideoUrl } from '../../electron/help-video-url.cjs'

export async function openHelpVideo(url: string) {
  if (!allowedHelpVideoUrl(url)) throw new Error('That help video link is not allowed.')
  const desktop = (window as unknown as { electronAPI?: { openHelpVideo(url: string): Promise<void> } }).electronAPI
  if (Capacitor.isNativePlatform() || !desktop) await Browser.open({ url })
  else await desktop.openHelpVideo(url)
}
export function HelpVideo({ feature, tour = false }: { feature?: string; tour?: boolean }) {
  const [error, setError] = useState(false)
  const id = videos.features[feature as keyof typeof videos.features]
  if (!tour && !id) return null
  const url = tour ? `https://www.youtube.com/playlist?list=${videos.playlist}` : `https://www.youtube.com/watch?v=${id}`
  return <span className="nodrag nopan" style={{ fontSize: 11, letterSpacing: 'normal' }}>
    <a href={url} onClick={event => { event.preventDefault(); event.stopPropagation(); void openHelpVideo(url).then(() => setError(false), () => setError(true)) }}
      style={{ color: 'inherit', whiteSpace: 'nowrap' }}>{tour ? 'Feature Tour' : '▶ How it works'}</a>
    {error && <span role="alert"> Could not open video.</span>}
  </span>
}
