import type { VirtualFile } from '../input/virtual-file'
import { HtmlVideoSource } from './html-video-source'
import { originalVideo } from './local-video'
import { VIDEO_INPUT_LIMITS, VideoInputError } from './model'
import type { HtmlAdmission, VideoSourceMetrics } from './model'
import { VideoSourceAdapter } from './worker-client'

export type ConditionalSource = VideoSourceAdapter | HtmlVideoSource
interface Observer {
  metrics(value: VideoSourceMetrics): void
  worker(kind: 'source', active: boolean): void
  sourceClosed?(cleanup: VideoSourceAdapter['cleanup'], metrics: VideoSourceMetrics): void
}
// Reuse only the decision for the exact, immutable File selection that passed
// the pixel probe. Never cache by name, browser, codec or file attributes.
const decisions = new WeakMap<VirtualFile, { admission: HtmlAdmission; native: VideoSourceMetrics }>()

export async function releaseSource(source: ConditionalSource, observer: Observer) {
  await source.close()
  if (source instanceof VideoSourceAdapter) observer.worker('source', false)
  observer.sourceClosed?.({ ...source.cleanup }, source.metrics)
}

export async function openSource(file: VirtualFile, signal: AbortSignal, observer: Observer, onHidden: () => void) {
  const deadline = performance.now() + VIDEO_INPUT_LIMITS.deadlineMs
  const original = originalVideo(file)
  let decision = decisions.get(file)
  if (!decision) {
    const worker = new VideoSourceAdapter(file, signal, observer.metrics)
    observer.worker('source', true)
    let ready = false
    try {
      const info = await worker.openOrFallback(!!original)
      if (!('trigger' in info)) {
        ready = true
        return { source: worker, info }
      }
      decision = { admission: info, native: worker.metrics }
    } finally {
      if (!ready) await releaseSource(worker, observer)
    }
    const m = worker.metrics
    if (!worker.cleanup.softClosed || worker.cleanup.hardTerminated || m.cleanupErrors || m.activeSamples
      || m.activeCanvases || m.activeImageData || m.ownedRgba || m.awaitingAck || m.samplesAcquired || m.capability.firstDecoded) {
      throw new VideoInputError('WORKER_FAILED')
    }
  }
  if (signal.aborted) throw new VideoInputError('CANCELLED')
  if (performance.now() >= deadline) throw new VideoInputError('VIDEO_JOB_DEADLINE')
  if (!original || !globalThis.isSecureContext || typeof document === 'undefined') throw new VideoInputError('VIDEO_DECODER_UNAVAILABLE')
  const source = new HtmlVideoSource(decision.admission, decision.native, signal, onHidden, deadline, observer.metrics)
  try {
    const info = await source.open(original)
    if (signal.aborted) throw new VideoInputError('CANCELLED')
    decisions.set(file, decision)
    return { source, info }
  } catch (error) {
    await releaseSource(source, observer)
    throw error
  }
}
