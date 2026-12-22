import { browserFile } from '../../src/input/browser-file'
import { prepare } from '../../src/video-conversion/runtime'
import { videoProductError } from '../../src/video-conversion/errors'
import type { VideoSourceMetrics } from '../../src/video-source/model'
import type { HevcTrace } from '../../src/spikes/video-source/hevc-trace'

const choose = document.querySelector<HTMLButtonElement>('#choose')!
const input = document.querySelector<HTMLInputElement>('#file')!
const cancel = document.querySelector<HTMLButtonElement>('#cancel')!
const status = document.querySelector<HTMLParagraphElement>('#status')!
const report = document.querySelector<HTMLElement>('#report')!
const summary = document.querySelector<HTMLTextAreaElement>('#summary')!
const copy = document.querySelector<HTMLButtonElement>('#copy')!
const env = { build: 'prepare-trace-3', secureContext: isSecureContext, hmr: !!import.meta.hot }
document.querySelector('#env')!.textContent = 'HTTPS 安全上下文 ' + (isSecureContext ? '已启用' : '不可用') + ' · HMR ' + env.hmr
choose.disabled = !isSecureContext || env.hmr
let active: AbortController | undefined
choose.onclick = () => input.click()
cancel.onclick = () => active?.abort()
window.addEventListener('pagehide', () => active?.abort())
copy.onclick = async () => {
  try {
    await navigator.clipboard.writeText(summary.value)
    copy.textContent = '已复制'
  } catch {
    summary.focus()
    summary.select()
    copy.textContent = '请长按下方文字复制'
  }
}

type Observed = VideoSourceMetrics & { hevcTrace?: ReturnType<HevcTrace['snapshot']> }

input.onchange = async () => {
  const file = input.files?.[0]
  input.value = ''
  if (!file || active) return
  const controller = active = new AbortController()
  choose.disabled = true
  cancel.hidden = false
  report.hidden = true
  summary.value = ''
  copy.textContent = '复制诊断 JSON'
  status.textContent = '正在准备视频，请保持前台…'
  const observation: { last?: Observed } = {}
  const workers = { source: 0, encoder: 0 }
  const disposition = { softClosed: false, hardTerminated: false }
  let error: string | null = null
  try {
    await prepare(browserFile(file), controller.signal, {
      worker: (kind, running) => { workers[kind] += running ? 1 : -1 },
      metrics: value => { observation.last = value },
      sourceClosed: cleanup => Object.assign(disposition, cleanup),
    })
  } catch (cause) {
    error = videoProductError(cause)
  } finally {
    const m = observation.last
    const trace = m?.hevcTrace
    const result = { ...env, status: error ? 'error' : 'prepared', error,
      capability: m?.capability ?? null, ...trace,
      cleanup: { workers, ...disposition, acquired: m?.samplesAcquired, closed: m?.samplesClosed,
        activeSamples: m?.activeSamples, canvases: m?.activeCanvases, imageData: m?.activeImageData,
        rgba: m?.ownedRgba, ack: m?.awaitingAck, cleanupErrors: m?.cleanupErrors } }
    summary.value = JSON.stringify(result)
    status.textContent = (error ? '准备已停止 · ' + error : '准备成功 · ' + m?.capability.codec) + '。请复制下方诊断。'
    report.hidden = false
    cancel.hidden = true
    active = undefined
    choose.disabled = false
  }
}
