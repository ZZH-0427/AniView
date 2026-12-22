import type { AnimationFrameSource, CanonicalAnimationFrame } from '../conversion/model'
import { emptySourceMetrics, initialBackendMetrics, VIDEO_INPUT_LIMITS as limits, VideoInputError } from './model'
import type { HtmlAdmission, SamplingPlan, VideoInputCode, VideoSourceMetrics, VideoSourceOptions } from './model'
import { createSamplingPlan, frameTime, outputSize } from './sampling-plan'
import { htmlTarget, preferForward, type HtmlTarget } from './html-timeline'
import { captureVideo, describePixels, pixelObservation, recordFailure } from './html-pixel-diagnostics'

type Finish = (error?: VideoInputCode) => void

/** One paused DOM decoder and one canvas. A seek needs both a completed seek
 * and a fresh presentation, in either order. No playback clock drives output. */
export class HtmlVideoSource implements AnimationFrameSource {
  readonly metrics = emptySourceMetrics()
  readonly cleanup = { softClosed: false, hardTerminated: false }
  readonly inspection
  private readonly backend = initialBackendMetrics()
  private video?: HTMLVideoElement
  private url?: string
  private context?: CanvasRenderingContext2D
  private plan?: SamplingPlan
  private pending: Finish | undefined
  private target: HtmlTarget | undefined
  private highestPresented = 0
  private forward = false
  private lastSampleTime: number | undefined
  private callbacks = 0
  private readonly diagnose = typeof location !== 'undefined' && new URLSearchParams(location.search).get('debug') === '1'
  private playing = false
  private readonly onPlaying = () => { this.playing = true }
  private index = 0
  private held: ArrayBuffer | undefined
  private closed = false
  private readonly cancel = () => { void this.close() }
  private readonly visibility = (event: Event) => {
    if ((event.type === 'pagehide' || document.hidden) && !this.closed) {
      this.fail('CANCELLED')
      this.onHidden()
      this.cancel()
    }
  }
  constructor(private readonly admission: HtmlAdmission, native: VideoSourceMetrics,
    private readonly signal: AbortSignal, private readonly onHidden: () => void,
    private readonly deadline: number, private readonly observer?: (m: VideoSourceMetrics) => void) {
    this.inspection = { ...admission.inspection }
    this.metrics.capability = { ...native.capability }
    if (native.decoderFailure) this.metrics.decoderFailure = { ...native.decoderFailure }
    this.backend.decoderBackend = 'htmlvideo'
    this.backend.fallbackAttempted = true
    this.backend.fallbackTrigger = admission.trigger
    this.metrics.backend = this.backend
  }
  get metadata() {
    if (!this.plan) throw new VideoInputError('VIDEO_OUTPUT_PLAN_LIMIT')
    return this.plan
  }
  private publish() {
    try { this.observer?.(this.metrics) } catch { /* diagnostics do not own the job */ }
  }
  private fail(code: VideoInputCode) {
    this.backend.fallbackFailure ??= code
    this.backend.fallbackSucceeded = false
    return new VideoInputError(code)
  }
  private check() {
    if (performance.now() >= this.deadline) throw this.fail('VIDEO_JOB_DEADLINE')
    if (this.closed || this.signal.aborted || document.hidden) throw this.fail('CANCELLED')
  }
  private release(action: () => void) {
    try { action() } catch { this.metrics.cleanupErrors++ }
  }
  private wait(video: HTMLVideoElement, ms: number, timeout: () => VideoInputCode,
    register: (finish: Finish, releases: (() => void)[]) => void): Promise<void> {
    this.check()
    if (this.pending) throw this.fail('VIDEO_DECODE_FAILED')
    return new Promise((resolve, reject) => {
      const releases: (() => void)[] = []
      const finish: Finish = code => {
        if (this.pending !== finish) return
        this.pending = undefined
        for (const release of releases) this.release(release)
        if (code) reject(this.fail(code))
        else resolve()
      }
      this.pending = finish
      const error = () => finish('VIDEO_DECODE_FAILED')
      const timer = setTimeout(() => finish(performance.now() >= this.deadline ? 'VIDEO_JOB_DEADLINE' : timeout()),
        Math.min(ms, this.deadline - performance.now()))
      this.backend.activeVideoTimers++
      releases.push(() => { clearTimeout(timer); this.backend.activeVideoTimers-- },
        () => video.removeEventListener('error', error))
      video.addEventListener('error', error)
      try { register(finish, releases) } catch { finish('VIDEO_DECODE_FAILED') }
    })
  }
  async open(file: File) {
    const started = performance.now()
    this.publish()
    try {
      this.check()
      const v = this.video = document.createElement('video')
      this.backend.activeVideos = 1
      if (typeof v.requestVideoFrameCallback !== 'function' || typeof v.cancelVideoFrameCallback !== 'function') {
        throw this.fail('VIDEO_DECODER_UNAVAILABLE')
      }
      v.muted = true
      v.playsInline = true
      v.preload = 'auto'
      v.setAttribute('aria-hidden', 'true')
      v.style.cssText = 'position:fixed;top:0;left:0;width:2px;height:2px;opacity:0;pointer-events:none'
      document.body.append(v)
      if (this.diagnose) v.addEventListener('playing', this.onPlaying)
      this.signal.addEventListener('abort', this.cancel, { once: true })
      document.addEventListener('visibilitychange', this.visibility)
      globalThis.addEventListener?.('pagehide', this.visibility)
      const url = this.url = URL.createObjectURL(file)
      this.backend.activeVideoUrls++
      await this.wait(v, 8000, () => 'VIDEO_DECODE_FAILED', (finish, releases) => {
        const loaded = () => finish()
        releases.push(() => v.removeEventListener('loadeddata', loaded))
        v.addEventListener('loadeddata', loaded)
        v.src = url
        v.load()
      })
      this.check()
      v.pause()
      const info = this.inspection
      // An audio-only presentation may still dispatch loadeddata on an unsupported HEVC file.
      if (!v.videoWidth || !v.videoHeight) throw this.fail('VIDEO_DECODE_FAILED')
      if (v.videoWidth !== info.displayWidth || v.videoHeight !== info.displayHeight || !Number.isFinite(v.duration)
        || v.duration + 1 / info.timeResolution < info.visibleEndTicks / info.timeResolution) {
        throw this.fail('VIDEO_TIMELINE_UNSUPPORTED')
      }
      const ctx = document.createElement('canvas').getContext('2d', { willReadFrequently: true, colorSpace: 'srgb' })
      if (!ctx) throw this.fail('VIDEO_DRAW_FAILED')
      this.context = ctx
      this.metrics.activeCanvases = this.metrics.peakCanvases = 1
      this.metrics.openMs = performance.now() - started
      this.metrics.phase = 'probing'
      const probe = performance.now()
      // Move away from the initial presentation so loadeddata cannot satisfy the probe.
      const second = this.admission.frames[1]
      const offset = second ? Math.round((second.start - info.visibleStartTicks) * 1e6 / info.timeResolution) : 0
      await this.seek(offset < info.durationUs ? offset : 0, 'probe')
      info.decoderInitialized = info.firstDecoded = true
      this.draw(outputSize(info.displayWidth, info.displayHeight, 320))
      this.check()
      info.firstDraw = true
      this.metrics.probeMs = performance.now() - probe
      this.backend.fallbackSucceeded = true
      this.publish()
      return info
    } catch (error) {
      throw this.fail(error instanceof VideoInputError ? error.videoCode : 'VIDEO_DECODE_FAILED')
    }
  }
  private observe(v: HTMLVideoElement, presented: number) {
    const observed = Math.max(++this.callbacks, presented, v.getVideoPlaybackQuality?.().totalVideoFrames ?? 0)
    const m = this.metrics
    m.observedSourceSamples = Math.max(m.observedSourceSamples, observed)
    m.observedSourcePixels = m.observedSourceSamples * this.inspection.codedWidth * this.inspection.codedHeight
    return Number.isSafeInteger(observed) && observed <= limits.maxObservedSamples && m.observedSourcePixels <= limits.maxObservedSourcePixels
  }
  private async seek(requestedUs: number, stage: 'probe' | 'sample') {
    const point = htmlTarget(this.admission, requestedUs)
    this.check()
    const v = this.video!, b = this.backend, info = this.inspection
    const trace = this.diagnose ? pixelObservation(point, requestedUs, stage) : undefined
    if (trace && stage === 'sample') trace.sampleIndex = this.index
    b.pixelProbe = trace
    const previous = this.target
    if (previous?.index === point.index) {
      // Multiple grid positions may deliberately select the same VFR sample.
      // The element stays paused and no decoded RGBA copy is cached.
      if (trace) {
        captureVideo(trace, v, this.playing)
        trace.requestedTimestamp = null
        trace.reused = true
        trace.actualFrameMediaTime = b.actualMediaTime
        trace.callbackSequence = this.callbacks
        trace.presentedFrames = this.highestPresented
      }
      if (v.seeking || !v.paused || !Number.isFinite(v.currentTime) || v.currentTime >= point.until
        || b.actualMediaTime === null || Math.abs(b.actualMediaTime - point.expected) > point.tolerance) {
        recordFailure(trace, 'reuse', 'TIMESTAMP_MISMATCH')
        throw this.fail('VIDEO_TIMELINE_UNSUPPORTED')
      }
      if (trace) trace.matched = true
      b.repeatedSourceFrames++
      return
    }
    // For expensive long-GOP selections, advance only between adjacent
    // targets, stopping the clock for each readback and the whole ACK wait.
    const advance = this.forward && this.index > 0 && previous !== undefined
      && point.index > previous.index && point.expected - previous.expected <= 0.5
    if (advance && trace) trace.requestedTimestamp = null
    const started = performance.now()
    let seeked = advance, matched = false
    const before = this.highestPresented
    await this.wait(v, 3000, () => {
      if (!seeked) b.seekTimeout++
      if (!matched) b.frameCallbackTimeout++
      if (trace) {
        captureVideo(trace, v, this.playing)
        recordFailure(trace, 'waitForFrame', !seeked ? 'SEEK_TIMEOUT'
          : !trace.callbackSequence ? 'FRAME_CALLBACK_TIMEOUT' : !trace.freshCallback ? 'STALE_PRESENTATION'
            : !matched ? 'TIMESTAMP_MISMATCH' : 'VIDEO_NOT_READY')
      }
      return 'VIDEO_TIMELINE_UNSUPPORTED'
    }, (finish, releases) => {
      let handle: number | undefined
      const ready = () => {
        if (matched && seeked && !v.seeking && v.readyState >= 2) finish()
      }
      const after = () => { seeked = true; ready() }
      const watch = () => {
        handle = v.requestVideoFrameCallback((_, meta) => {
          if (this.pending !== finish) return
          handle = undefined
          b.activeFrameCallbacks--
          try {
            const { mediaTime, presentedFrames, width, height } = meta
            if (!this.observe(v, presentedFrames)) return finish('VIDEO_SOURCE_LIMIT')
            if (trace) {
              trace.callbackSequence = this.callbacks
              trace.presentedFrames = presentedFrames
              trace.actualFrameMediaTime = mediaTime
              trace.freshCallback = presentedFrames > this.highestPresented
            }
            const rotated = info.rotation === 90 || info.rotation === 270
            const geometry = (width === info.codedWidth && height === info.codedHeight)
              || (rotated && width === info.codedHeight && height === info.codedWidth)
            if (!geometry || !Number.isFinite(mediaTime) || !Number.isSafeInteger(presentedFrames)) {
              recordFailure(trace, 'frameCallback', !geometry ? 'INVALID_IMAGE_DIMENSIONS' : 'TIMESTAMP_MISMATCH')
              return finish('VIDEO_TIMELINE_UNSUPPORTED')
            }
            const error = Math.abs(mediaTime - point.expected)
            if (advance && mediaTime < point.expected - point.tolerance) {
              this.highestPresented = Math.max(this.highestPresented, presentedFrames)
              watch()
              return
            }
            matched = presentedFrames > before && presentedFrames > this.highestPresented && error <= point.tolerance
              && (this.lastSampleTime === undefined || mediaTime > this.lastSampleTime)
            if (trace) trace.matched = matched
            this.highestPresented = Math.max(this.highestPresented, presentedFrames)
            b.actualMediaTime = mediaTime
            if (matched) b.maxTimestampErrorUs = Math.max(b.maxTimestampErrorUs, Math.round(error * 1e6))
            else b.samplingMismatch++
            if (advance) {
              v.pause()
              if (!matched) {
                recordFailure(trace, 'advance', trace?.freshCallback ? 'TIMESTAMP_MISMATCH' : 'STALE_PRESENTATION')
                return finish('VIDEO_TIMELINE_UNSUPPORTED')
              }
            }
            ready()
            if (this.pending === finish) watch()
          } catch { finish('VIDEO_DECODE_FAILED') }
        })
        b.activeFrameCallbacks++
      }
      releases.push(() => {
        if (handle !== undefined) { v.cancelVideoFrameCallback(handle); b.activeFrameCallbacks-- }
      })
      watch()
      if (advance) {
        v.playbackRate = 0.5
        void v.play().catch(() => finish('VIDEO_DECODE_FAILED'))
      } else {
        releases.push(() => v.removeEventListener('seeked', after))
        v.addEventListener('seeked', after)
        v.currentTime = point.seek
      }
    })
    this.check()
    // A playing rVFC may be delivered one display refresh ahead of the audio
    // clock. The submitted frame's mediaTime above remains authoritative.
    if (!v.paused || !Number.isFinite(v.currentTime) || (!advance && v.currentTime < point.expected) || v.currentTime >= point.until) {
      if (trace) captureVideo(trace, v, this.playing)
      recordFailure(trace, 'currentTime', 'TIMESTAMP_MISMATCH')
      throw this.fail('VIDEO_TIMELINE_UNSUPPORTED')
    }
    this.target = point
    this.metrics.prerollSeconds = Math.max(this.metrics.prerollSeconds, point.preroll)
    if (advance) {
      b.forwardSteps++
      b.maxForwardMs = Math.max(b.maxForwardMs, performance.now() - started)
    } else {
      b.sampledSeeks++
      b.maxSeekMs = Math.max(b.maxSeekMs, performance.now() - started)
    }
  }
  private draw(size: { width: number; height: number }) {
    this.check()
    const ctx = this.context!, v = this.video!, m = this.metrics
    const trace = this.backend.pixelProbe
    if (trace) captureVideo(trace, v, this.playing)
    if (v.readyState < 2 || v.seeking || v.error || v.videoWidth !== this.inspection.displayWidth
      || v.videoHeight !== this.inspection.displayHeight) {
      recordFailure(trace, 'beforeDraw', v.readyState < 2 || v.seeking || v.error ? 'VIDEO_NOT_READY' : 'INVALID_IMAGE_DIMENSIONS')
      throw this.fail('VIDEO_DECODE_FAILED')
    }
    const started = performance.now()
    const { width, height } = size
    m.phase = 'drawing'
    let operation = 'resize'
    try {
      if (ctx.canvas.width !== width || ctx.canvas.height !== height) {
        ctx.canvas.width = width
        ctx.canvas.height = height
      }
      // High-quality scaling can yield transparent HEVC frames. Resizing resets the context state.
      ctx.imageSmoothingQuality = 'low'
      if (trace) {
        trace.imageSmoothingQuality = ctx.imageSmoothingQuality ?? null
        trace.canvasWidth = ctx.canvas.width
        trace.canvasHeight = ctx.canvas.height
      }
      operation = 'clearRect'
      ctx.clearRect(0, 0, width, height)
      operation = 'drawImage'
      ctx.drawImage(v, 0, 0, width, height)
      if (trace) trace.drawCompleted = true
    } catch (cause) {
      recordFailure(trace, operation, 'CANVAS_DRAW_EXCEPTION', cause)
      throw this.fail('VIDEO_DRAW_FAILED')
    }
    const read = performance.now()
    m.drawMs += read - started
    m.phase = 'readback'
    m.activeImageData = m.peakImageData = 1
    try {
      operation = 'getImageData'
      const image = ctx.getImageData(0, 0, width, height)
      operation = 'validateBuffer'
      if (trace) {
        trace.readbackMs = performance.now() - read
        trace.canvasReadbackSucceeded = true
        trace.imageWidth = image.width
        trace.imageHeight = image.height
        trace.dimensionsMatch = image.width === width && image.height === height
          && trace.canvasWidth === width && trace.canvasHeight === height
        trace.rgbaLength = image.data.byteLength
        trace.lengthMatches = image.data.byteLength === width * height * 4
      }
      const data = image.data
      if (image.width !== width || image.height !== height || ctx.canvas.width !== width || ctx.canvas.height !== height
        || !(data.buffer instanceof ArrayBuffer) || data.byteOffset !== 0 || data.byteLength !== width * height * 4
        || data.buffer.byteLength !== data.byteLength) {
        recordFailure(trace, operation, trace?.dimensionsMatch === false ? 'INVALID_IMAGE_DIMENSIONS'
          : data.byteLength !== width * height * 4 ? 'INVALID_RGBA_LENGTH' : 'INVALID_RGBA_BUFFER')
        throw this.fail('VIDEO_RGBA_FAILED')
      }
      // Bounded sentinel scan. A successful read of a blank/green decode
      // surface is not evidence of a usable video frame.
      let visible = false
      const stride = Math.max(1, Math.ceil(width * height / 4096)) * 4
      operation = 'validatePixels'
      if (trace) describePixels(trace, data, stride)
      for (let i = 0; i < data.length; i += stride) {
        const r = data[i]!, g = data[i + 1]!, b = data[i + 2]!
        if (data[i + 3] !== 255) {
          recordFailure(trace, 'alpha', trace?.alphaMax === 0 ? 'RGBA_ALL_TRANSPARENT' : 'RGBA_ALPHA_INVALID')
          throw this.fail('VIDEO_RGBA_FAILED')
        }
        if (Math.max(r, g, b) > 3 && !(g > 100 && r < 5 && b < 5)) visible = true
      }
      if (!visible) {
        recordFailure(trace, 'visibility', (trace?.rgbMax ?? 0) <= 3 ? 'RGBA_DARK_OR_BLACK' : 'RGBA_UNEXPECTED_CONTENT')
        throw this.fail('VIDEO_RGBA_FAILED')
      }
      m.peakFrameBytes = Math.max(m.peakFrameBytes, data.byteLength)
      m.peakOwnedRgba = 1
      return data.buffer
    } catch (cause) {
      if (trace && operation === 'getImageData') trace.readbackMs = performance.now() - read
      recordFailure(trace, operation, operation === 'getImageData' ? 'CANVAS_READBACK_EXCEPTION' : 'UNKNOWN', cause)
      throw this.fail('VIDEO_RGBA_FAILED')
    }
    finally {
      m.activeImageData = 0
      m.readbackMs += performance.now() - read
      this.backend.maxCanvasMs = Math.max(this.backend.maxCanvasMs, performance.now() - started)
    }
  }
  configure(options: VideoSourceOptions) {
    this.check()
    if (this.plan || !this.inspection.firstDraw) throw this.fail('VIDEO_OUTPUT_PLAN_LIMIT')
    this.plan = createSamplingPlan(this.inspection, options)
    try { this.forward = preferForward(this.admission, this.plan) }
    catch (error) { throw this.fail(error instanceof VideoInputError ? error.videoCode : 'VIDEO_TIMELINE_UNSUPPORTED') }
    this.backend.fallbackSucceeded = false
    return this.plan
  }
  async next(): Promise<CanonicalAnimationFrame | null> {
    this.check()
    if (this.held || this.pending) throw this.fail('VIDEO_DECODE_FAILED')
    if (this.index === this.metadata.frameCount) return null
    const m = this.metrics, timing = frameTime(this.metadata, this.index)
    m.phase = 'sampling'
    const started = performance.now()
    try {
      await this.seek(timing.timeUs, 'sample')
      this.lastSampleTime = this.backend.actualMediaTime!
      m.sampleMs += performance.now() - started
      const rgba = this.draw(this.metadata)
      this.check()
      m.decodeMs = m.probeMs + m.sampleMs + m.drawMs + m.readbackMs
      this.held = rgba
      m.ownedRgba = m.awaitingAck = 1
      m.phase = 'waiting-encoder'
      this.publish()
      return { index: this.index++, durationMs: timing.durationMs, rgba }
    } catch (error) {
      throw this.fail(error instanceof VideoInputError ? error.videoCode : 'VIDEO_DECODE_FAILED')
    }
  }
  acknowledgeFrame() {
    this.check()
    if (!this.held || this.held.byteLength !== 0) throw this.fail('VIDEO_DECODE_FAILED')
    this.held = undefined
    this.metrics.ownedRgba = this.metrics.awaitingAck = 0
    if (this.index === this.metadata.frameCount) this.backend.fallbackSucceeded = true
  }
  async reset() {
    this.check()
    if (this.held || this.pending || !this.plan) throw this.fail('VIDEO_DECODE_FAILED')
    this.index = 0
    this.lastSampleTime = undefined
    this.backend.fallbackSucceeded = false
  }
  async close() {
    if (this.closed) return
    this.closed = true
    const m = this.metrics, b = this.backend
    m.stoppedAt = m.phase
    if (this.signal.aborted) this.fail(performance.now() >= this.deadline ? 'VIDEO_JOB_DEADLINE' : 'CANCELLED')
    this.pending?.('CANCELLED')
    this.signal.removeEventListener('abort', this.cancel)
    document.removeEventListener('visibilitychange', this.visibility)
    globalThis.removeEventListener?.('pagehide', this.visibility)
    const video = this.video
    if (video) {
      if (this.diagnose) this.release(() => video.removeEventListener('playing', this.onPlaying))
      this.release(() => video.pause())
      this.release(() => video.removeAttribute('src'))
      this.release(() => video.load())
      this.release(() => video.remove())
      delete this.video
      b.activeVideos = 0
    }
    if (this.context) {
      this.release(() => { this.context!.canvas.width = this.context!.canvas.height = 0 })
      delete this.context
      m.activeCanvases = 0
    }
    if (this.url) {
      this.release(() => { URL.revokeObjectURL(this.url!); b.activeVideoUrls-- })
      delete this.url
    }
    this.held = undefined
    m.ownedRgba = m.awaitingAck = 0
    m.phase = 'closed'
    this.cleanup.softClosed = m.cleanupErrors === 0
    this.publish()
  }
}
