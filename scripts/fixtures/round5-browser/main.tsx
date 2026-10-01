import React, { useState } from 'react'
import { SeriesPanel } from '../../../src/components/SeriesPanel'
import { createRoot } from 'react-dom/client'
import { ReactFlow, useNodesState } from '@xyflow/react'
import '@xyflow/react/dist/style.css'
import { WorshipStructureNode } from '../../../src/components/WorshipStructure'
import { HistoryPanel } from '../../../src/components/HistoryPanel'
window.electronAPI = { historyList: async () => [{ id: 'fixture', analysis: { reference: 'John 3:16' }, savedAt: '2026-09-29T00:00:00Z' }] }
window.electronAPI.seriesList = async () => [{ id: 'series', name: 'Fixture series', description: '', passages: [{ reference: 'John 1', biblicalThemes: [] }, { reference: 'John 2', biblicalThemes: [] }] }]
window.seriesCalls = 0
window.electronAPI.seriesSynthesize = async () => { window.seriesCalls++; throw new Error(window.seriesFailure || 'offline') }
window.loadedHistory = false
document.body.dataset.loadedHistory = 'false'
const nodeTypes = { temple: WorshipStructureNode }
function Fixture() {
  const [seriesOpen, setSeriesOpen] = useState(false)
  const [nodes, , onNodesChange] = useNodesState([{ id: 'temple', type: 'temple', position: { x: 40, y: 40 }, data: { width: 620, height: 600 } }])
  return <><header style={{ height: 47, position: 'relative', zIndex: 60, backdropFilter: 'blur(24px)' }}>
    <HistoryPanel onLoad={() => { window.loadedHistory = true; document.body.dataset.loadedHistory = 'true' }} />
  </header><button id="series-test" onClick={() => setSeriesOpen(true)}>Series test</button><SeriesPanel isOpen={seriesOpen} onClose={() => setSeriesOpen(false)} currentAnalysis={null} apiKey="" /><div style={{ width: 1000, height: 750 }}><ReactFlow nodes={nodes} edges={[]} onNodesChange={onNodesChange} nodeTypes={nodeTypes} /></div></>
}
createRoot(document.getElementById('root')!).render(<Fixture />)
