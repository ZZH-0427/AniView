import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { convertFrameSource } from '../conversion/convert'
import { ConversionError } from '../conversion/model'
import { openSource, releaseSource } from './conditional-source'
import { fallbackTrigger } from './html-admission'
import { htmlTarget, preferForward } from './html-timeline'
import { createSamplingPlan } from './sampling-plan'
import { HtmlVideoSource } from './html-video-source'
import { localVideo } from './local-video'
import { emptySourceMetrics, VideoInputError, type HtmlAdmission, type VideoInputCode } from './model'
import type { SourceRequest, SourceResponse } from './protocol'

const inspection: HtmlAdmission['inspection'] = {
  container: 'mp4', codec: 'hevc', codecString: 'hev1.1.6.L30.90', codedWidth: 4, codedHeight: 2,
  displayWidth: 4, displayHeight: 2, squarePixelWidth: 4, squarePixelHeight: 2, rotation: 0, flip: false,
  firstPacketTimestamp: 0, timeResolution: 90000, visibleStartTicks: 0, visibleEndTicks: 90000, durationUs: 1_000_000,
  secureContext: true, apiPresent: true, configSupported: true, decoderInitialized: false, firstDecoded: false,
  firstDraw: false, nativeMemoryBytes: null, colorPolicy: 'SDR8-browser-to-sRGB', alpha: false,
  audio: 'ignored', trackSelection: 'primary',
}
const admission: HtmlAdmission = {
  inspection, trigger: 'VIDEO_NO_FRAMES',
  frames: [0, 0.1, 0.3, 0.4, 0.6, 0.7, 0.8, 0.9].map((t, i, times) =>
    ({ start: Math.round(t * 90000), end: Math.round((times[i + 1] ?? 1) * 90000), key: !i })),
}
const file = new File(['private bytes'], 'private.mp4')
const settings = { startUs: 0, endUs: 500000, fps: 10, longSide: 320 } as const
const native = () => {
  const m = emptySourceMetrics()
  m.phase = 'probing'
  Object.assign(m.capability, { apiPresent: true, secureContext: true, containerReadable: true,
    videoTrack: true, codec: 'hevc', configSupported: true })
  return m
}

describe('HEVC probe boundary', () => {
  it.each<VideoInputCode>(['VIDEO_CONFIG_QUERY_FAILED', 'VIDEO_DECODE_FAILED', 'CANCELLED', 'VIDEO_SOURCE_LIMIT',
    'VIDEO_JOB_DEADLINE', 'VIDEO_HEVC_UNSUPPORTED', 'VIDEO_CONTAINER_UNSUPPORTED', 'WORKER_FAILED'])(
    'never retries %s', code => expect(fallbackTrigger(new VideoInputError(code), native())).toBeUndefined())
  it.each(['SecurityError', 'Error', 'DataError', 'EncodingError', 'AbortError'])('rejects %s at startup', name => {
    const m = native()
    m.decoderFailure = { stage: 'start', name, decoderEventListener: false }
    expect(fallbackTrigger(new VideoInputError('VIDEO_DECODER_INIT_FAILED'), m)).toBeUndefined()
  })
  it.each([{ codec: 'avc' }, { codec: 'vp9' }, { containerReadable: false }, { secureContext: false },
    { firstDecoded: true }])('does not switch on %o', fields => {
    const m = native()
    Object.assign(m.capability, fields)
    expect(fallbackTrigger(new VideoInputError('VIDEO_NO_FRAMES'), m)).toBeUndefined()
  })
  it('rejects late output, unsafe cleanup and an unconfirmed query', () => {
    const m = native()
    expect(fallbackTrigger(new VideoInputError('VIDEO_CONFIG_UNSUPPORTED'), m)).toBeUndefined()
    for (const fields of [{ phase: 'sampling' }, { activeSamples: 1 }, { cleanupErrors: 1 }, { samplesAcquired: 1 }]) {
      expect(fallbackTrigger(new VideoInputError('VIDEO_NO_FRAMES'), Object.assign(native(), fields))).toBeUndefined()
    }
  })
})

describe('MP4 presentation clock', () => {
  it('avoids replaying a long GOP 50 times while keeping the ten-frame plan on bounded seeks', () => {
    const track = { ...admission, inspection: { ...inspection, codedWidth: 720, codedHeight: 928,
      displayWidth: 720, displayHeight: 928, visibleEndTicks: 630000, durationUs: 7_000_000 },
      frames: Array.from({ length: 210 }, (_, i) => ({ start: i * 3000, end: (i + 1) * 3000, key: i % 90 === 0 })) }
    const short = createSamplingPlan(track.inspection, { ...settings, startUs: 200000, endUs: 1200000 })
    const long = createSamplingPlan(track.inspection, { ...settings, endUs: 5000000, longSide: 480 })
    expect(short).toMatchObject({ width: 248, height: 320, frameCount: 10 })
    expect(long).toMatchObject({ width: 372, height: 480, frameCount: 50 })
    expect(preferForward(track, short)).toBe(false)
    expect(preferForward(track, long)).toBe(true)
    expect(htmlTarget(track, 200000).tolerance).toBe(0.000012)
  })
  it('handles non-integer rates, sub-µs boundaries and VFR holds without snapping to nearest', () => {
    const grid = { ...admission, frames: [{ start: 0, end: 3003, key: true }, { start: 3003, end: 90000, key: false }] }
    expect(htmlTarget(grid, 33366).index).toBe(0)
    expect(htmlTarget(grid, 33367).index).toBe(1)
    expect(htmlTarget(grid, 33367).tolerance).toBeLessThan(0.00002)
    expect(htmlTarget(admission, 299999).expected).toBe(0.1)
    expect(htmlTarget(admission, 300000).expected).toBe(0.3)
  })
  it('rejects gaps and excessive preroll', () => {
    const gap = structuredClone(admission)
    gap.frames[0]!.end = 5
    expect(() => htmlTarget(gap, 10000)).toThrow()
    const long = { ...admission, inspection: { ...inspection, visibleEndTicks: 900000 },
      frames: [{ start: 0, end: 540000, key: true }, { start: 540000, end: 900000, key: false }] }
    expect(() => htmlTarget(long, 6000000)).toThrow(expect.objectContaining({ videoCode: 'VIDEO_PREROLL_LIMIT' }))
  })
})

class Media extends EventTarget {
  style = {}
  videoWidth = 4
  videoHeight = 2
  duration = 1
  readyState = 2
  muted = false
  playsInline = false
  paused = true
  src = ''
  seeking = false
  position = 0
  frames = 0
  callbacks = new Map<number, VideoFrameRequestCallback>()
  serial = 0
  early = false
  omitSeeked = false
  omitCallback = false
  wrongTime = false
  stale = false
  setAttribute = vi.fn()
  removeAttribute = vi.fn(() => { this.src = '' })
  remove = vi.fn()
  pause = vi.fn(() => { this.paused = true })
  play = vi.fn(async () => { this.paused = false })
  load() { if (this.src) queueMicrotask(() => this.dispatchEvent(new Event('loadeddata'))) }
  get currentTime() { return this.position }
  set currentTime(t: number) {
    this.position = t
    this.seeking = true
    const seeked = () => {
      this.seeking = false
      if (!this.omitSeeked) this.dispatchEvent(new Event('seeked'))
    }
    const show = () => {
      if (this.omitCallback) return
      const pts = admission.frames.find(f => f.start <= t * 90000 && f.end > t * 90000)!.start
      for (const [id, fn] of [...this.callbacks]) {
        this.callbacks.delete(id)
        fn(performance.now(), {
          mediaTime: this.wrongTime ? 0.8 : pts / 90000 + 0.000001,
          presentedFrames: this.stale ? this.frames : ++this.frames, width: this.videoWidth, height: this.videoHeight,
          presentationTime: 0, expectedDisplayTime: 0,
        })
      }
    }
    queueMicrotask(this.early ? show : seeked)
    queueMicrotask(this.early ? seeked : show)
  }
  requestVideoFrameCallback(fn: VideoFrameRequestCallback) {
    this.callbacks.set(++this.serial, fn)
    return this.serial
  }
  cancelVideoFrameCallback(id: number) { this.callbacks.delete(id) }
}

function environment(track = admission) {
  const video = new Media(), controller = new AbortController()
  video.videoWidth = track.inspection.displayWidth
  video.videoHeight = track.inspection.displayHeight
  const ctx = {
    canvas: { width: 300, height: 150 }, imageSmoothingEnabled: true,
    imageSmoothingQuality: 'high' as ImageSmoothingQuality, clearRect: vi.fn(), drawImage: vi.fn(),
    getImageData: vi.fn((): { width: number; height: number; data: Uint8ClampedArray } =>
      ({ ...ctx.canvas, data: new Uint8ClampedArray(ctx.canvas.width * ctx.canvas.height * 4).fill(255) })),
  }
  const doc = Object.assign(new EventTarget(), {
    hidden: false, body: { append: vi.fn() },
    createElement: vi.fn((tag: string) => tag === 'video' ? video : { getContext: () => ctx }),
  })
  const create = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:test')
  const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
  const added = vi.spyOn(video, 'addEventListener'), removed = vi.spyOn(video, 'removeEventListener')
  const detach = vi.spyOn(doc, 'removeEventListener')
  vi.stubGlobal('document', doc)
  vi.stubGlobal('isSecureContext', true)
  const hidden = vi.fn(() => controller.abort())
  const source = new HtmlVideoSource(track, native(), controller.signal, hidden, performance.now() + 120000)
  const cleaned = async () => {
    await source.close()
    await source.close()
    expect(source.metrics).toMatchObject({ activeCanvases: 0, activeImageData: 0, ownedRgba: 0, awaitingAck: 0,
      cleanupErrors: 0, phase: 'closed', backend: { activeVideoUrls: 0, activeVideos: 0, activeVideoTimers: 0, activeFrameCallbacks: 0 } })
    expect(removed.mock.calls.length).toBe(added.mock.calls.length)
    expect(detach).toHaveBeenCalledWith('visibilitychange', expect.any(Function))
    expect(revoke).toHaveBeenCalledExactlyOnceWith('blob:test')
    expect(video.callbacks.size).toBe(0)
    expect(video.src).toBe('')
    expect(video.remove).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
  }
  return { video, ctx, controller, hidden, doc, create, revoke, source, cleaned }
}

describe('bounded HTML video reads and release', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers() })

  it.each([300, 640])('uses low smoothing at probe and sample time for a %dpx source', async width => {
    const track = { ...admission, inspection: { ...inspection, codedWidth: width, codedHeight: width / 2,
      displayWidth: width, displayHeight: width / 2 } }
    const { source, ctx, cleaned } = environment(track)
    const draws: [number, number, ImageSmoothingQuality, boolean][] = []
    ctx.drawImage.mockImplementation(() => {
      draws.push([ctx.canvas.width, ctx.canvas.height, ctx.imageSmoothingQuality, ctx.imageSmoothingEnabled])
    })
    await source.open(file)
    const probeWidth = Math.min(width, 320)
    expect(draws).toEqual([[probeWidth, probeWidth / 2, 'low', true]])
    source.configure({ ...settings, longSide: 480 })
    const sampleWidth = Math.min(width, 480)
    for (let i = 0; i < 2; i++) {
      // Exercise both resizing and reuse after context state changes.
      ctx.imageSmoothingQuality = 'high'
      const frame = (await source.next())!
      expect(draws[i + 1]).toEqual([sampleWidth, sampleWidth / 2, 'low', true])
      expect(frame.rgba.byteLength).toBe(sampleWidth * (sampleWidth / 2) * 4)
      structuredClone(frame.rgba, { transfer: [frame.rgba] })
      source.acknowledgeFrame()
    }
    await cleaned()
  })

  it.each(['transparent', 'read', 'encoder'] as const)('releases the HTML video source on %s failure', async mode => {
    vi.stubGlobal('location', { search: '?debug=1' })
    const { source, ctx, cleaned } = environment()
    await source.open(file)
    expect(source.metrics.backend?.pixelProbe).toMatchObject({ imageSmoothingQuality: 'low', sampleIndex: null })
    source.configure(settings)
    if (mode === 'transparent') ctx.getImageData.mockReturnValueOnce({ ...ctx.canvas, data: new Uint8ClampedArray(32) })
    if (mode === 'read') ctx.getImageData.mockImplementationOnce(() => { throw new DOMException('', 'SecurityError') })
    const encoder = { capabilities: { deflate: true }, open: vi.fn(), finish: vi.fn(), dispose: vi.fn(),
      addFrame: vi.fn().mockRejectedValue(new ConversionError('TARGET_ENCODE_FAILED')) }
    const job = convertFrameSource(localVideo(file), 'webp', {}, { source: async () => source, encoder: () => encoder })
    await expect(job).rejects.toMatchObject(mode === 'encoder'
      ? { code: 'TARGET_ENCODE_FAILED' } : { videoCode: 'VIDEO_RGBA_FAILED' })
    expect(encoder.addFrame).toHaveBeenCalledTimes(mode === 'encoder' ? 1 : 0)
    expect(encoder.finish).not.toHaveBeenCalled()
    expect(encoder.dispose).toHaveBeenCalledOnce()
    expect(source.metrics.backend?.pixelProbe).toMatchObject({ operationStage: 'sample', sampleIndex: 0,
      imageSmoothingQuality: 'low', failureCondition: { transparent: 'RGBA_ALL_TRANSPARENT',
        read: 'CANVAS_READBACK_EXCEPTION', encoder: null }[mode] })
    expect(source.metrics.phase).toBe('closed')
    await cleaned()
  })

  it.each([true, false])('requires both events, callback before seeked = %s, and transfers VFR holds after ACK', async early => {
    const { video, source, cleaned, ctx } = environment()
    video.early = early
    const info = await source.open(file)
    expect(info).toMatchObject({ firstDecoded: true, firstDraw: true })
    expect(video).toMatchObject({ muted: true, playsInline: true })
    source.configure(settings)
    for (let i = 0; i < 5; i++) {
      const frame = (await source.next())!
      expect(frame).toMatchObject({ index: i, durationMs: 100 })
      expect(source.metrics.awaitingAck).toBe(1)
      structuredClone(frame.rgba, { transfer: [frame.rgba] })
      source.acknowledgeFrame()
    }
    expect(await source.next()).toBeNull()
    expect(ctx.drawImage).toHaveBeenCalledTimes(6)
    expect(source.metrics.backend).toMatchObject({ fallbackSucceeded: true, repeatedSourceFrames: 1,
      sampledSeeks: 5, maxTimestampErrorUs: 1, samplingMismatch: 0 })
    expect(source.metrics.peakOwnedRgba).toBe(1)
    await cleaned()
  })

  it.each(['omitSeeked', 'omitCallback', 'stale', 'wrongTime'] as const)('never reads pixels on %s', async mode => {
    vi.stubGlobal('location', { search: '?debug=1' })
    const { video, source, cleaned, ctx } = environment()
    await source.open(file)
    source.configure(settings)
    video[mode] = true
    const failed = expect(source.next()).rejects.toMatchObject({ videoCode: 'VIDEO_TIMELINE_UNSUPPORTED' })
    await vi.advanceTimersByTimeAsync(3001)
    await failed
    expect(ctx.drawImage).toHaveBeenCalledTimes(1)
    expect(source.metrics.backend?.pixelProbe).toMatchObject({
      operationStage: 'sample', drawCompleted: false, canvasReadbackSucceeded: false,
      failureCondition: { omitSeeked: 'SEEK_TIMEOUT', omitCallback: 'FRAME_CALLBACK_TIMEOUT',
        stale: 'STALE_PRESENTATION', wrongTime: 'TIMESTAMP_MISMATCH' }[mode],
    })
    expect(source.metrics.backend).toMatchObject(mode === 'omitSeeked' ? { seekTimeout: 1 } :
      { frameCallbackTimeout: 1, samplingMismatch: mode === 'omitCallback' ? 0 : 1 })
    await cleaned()
  })

  it('waits through a stale callback and delayed presentation rather than drawing on seeked', async () => {
    const { video, source, ctx, cleaned } = environment()
    video.wrongTime = true
    const opening = source.open(file)
    await vi.advanceTimersByTimeAsync(500)
    expect(ctx.drawImage).not.toHaveBeenCalled()
    video.wrongTime = false
    video.currentTime = 0.2
    await opening
    expect(source.metrics.backend?.samplingMismatch).toBe(1)
    await cleaned()
  })

  it.each(['black', 'transparent', 'green', 'read', 'draw', 'malformed', 'swapped'] as const)('fails safely on %s', async mode => {
    vi.stubGlobal('location', { search: '?debug=1' })
    const { ctx, source, cleaned } = environment()
    if (mode === 'draw') ctx.drawImage.mockImplementation(() => { throw new Error() })
    else ctx.getImageData.mockImplementation(() => {
      if (mode === 'read') throw new DOMException('private details', 'SecurityError')
      if (mode === 'swapped') return { width: 2, height: 4, data: new Uint8ClampedArray(32).fill(255) }
      const data = new Uint8ClampedArray(mode === 'malformed' ? 4 : 32)
      for (let i = 0; i < data.length; i += 4) {
        data[i + 1] = mode === 'green' ? 255 : 0
        data[i + 3] = mode === 'transparent' ? 0 : 255
      }
      return { ...ctx.canvas, data }
    })
    await expect(source.open(file)).rejects.toMatchObject({ videoCode: mode === 'draw' ? 'VIDEO_DRAW_FAILED' : 'VIDEO_RGBA_FAILED' })
    const trace = source.metrics.backend?.pixelProbe
    expect(trace).toMatchObject({
      failureCondition: { black: 'RGBA_DARK_OR_BLACK', transparent: 'RGBA_ALL_TRANSPARENT',
        green: 'RGBA_UNEXPECTED_CONTENT', read: 'CANVAS_READBACK_EXCEPTION',
        draw: 'CANVAS_DRAW_EXCEPTION', malformed: 'INVALID_RGBA_LENGTH', swapped: 'INVALID_IMAGE_DIMENSIONS' }[mode],
      operationStage: 'probe', matched: true, freshCallback: true, callbackSequence: 1,
      drawCompleted: mode !== 'draw', canvasReadbackSucceeded: mode !== 'read' && mode !== 'draw',
      videoPaused: true, videoSeeking: false, playingObserved: false, videoReadyState: 2,
    })
    if (mode === 'read') expect(trace).toMatchObject({ exceptionName: 'SecurityError', failureOperation: 'getImageData' })
    if (mode === 'black') expect(trace).toMatchObject({ alphaMin: 255, alphaMax: 255, rgbMax: 0, lengthMatches: true })
    if (mode === 'transparent') expect(trace).toMatchObject({ alphaZeroCount: 8, alphaNonOpaqueCount: 8 })
    expect(JSON.stringify(source.metrics)).not.toContain('private')
    await cleaned()
  })

  it('keeps the original 255 guard and counts partial alpha even after the first rejected pixel', async () => {
    vi.stubGlobal('location', { search: '?debug=1' })
    const { ctx, source, cleaned } = environment()
    const data = new Uint8ClampedArray(32).fill(255)
    data[3] = 254
    data[31] = 1
    ctx.getImageData.mockReturnValue({ data, width: 4, height: 2 })
    await expect(source.open(file)).rejects.toMatchObject({ videoCode: 'VIDEO_RGBA_FAILED' })
    expect(source.metrics.backend?.pixelProbe).toMatchObject({ failureCondition: 'RGBA_ALPHA_INVALID',
      alphaMin: 1, alphaMax: 255, checked: 8, alphaZeroCount: 0, alphaNonOpaqueCount: 2 })
    expect(data[3]).toBe(254)
    await cleaned()
  })

  it('distinguishes the second presentation probe from the first 0.2s output without logging pixels', async () => {
    vi.stubGlobal('location', { search: '?debug=1' })
    const track = { ...admission, frames: Array.from({ length: 30 }, (_, i) =>
      ({ start: i * 3000, end: (i + 1) * 3000, key: i === 0 })),
      inspection: { ...inspection, codedWidth: 720, codedHeight: 928, displayWidth: 720, displayHeight: 928 } }
    const { video, source, cleaned } = environment(track)
    video.omitCallback = true
    const present = async (mediaTime: number) => {
      await vi.advanceTimersByTimeAsync(1)
      const [id, callback] = [...video.callbacks][0]!
      video.callbacks.delete(id)
      callback(0, { mediaTime, presentedFrames: ++video.frames, width: 720, height: 928, presentationTime: 0, expectedDisplayTime: 0 })
    }
    const open = source.open(file)
    await present(0.033333)
    await open
    expect(source.metrics.backend?.pixelProbe).toMatchObject({ operationStage: 'probe', requestedUs: 33333,
      matchingToleranceUs: 12, requestedTimestamp: 0.05, targetMediaTime: 1 / 30, actualFrameMediaTime: 0.033333,
      callbackSequence: 1, matched: true, checked: 3968, rgbaLength: 317440, canvasWidth: 248, canvasHeight: 320 })
    expect(source.metrics.backend?.maxTimestampErrorUs).toBe(0)
    source.configure({ ...settings, startUs: 200000 })
    const next = source.next()
    await present(0.2)
    await next
    expect(source.metrics.backend?.pixelProbe).toMatchObject({ operationStage: 'sample', requestedUs: 200000,
      targetMediaTime: 0.2, actualFrameMediaTime: 0.2, callbackSequence: 2, matched: true })
    expect(JSON.stringify(source.metrics.backend?.pixelProbe).length).toBeLessThan(1200)
    await cleaned()
  })

  it('keeps diagnostics inactive outside debug mode', async () => {
    const { source, cleaned } = environment()
    await source.open(file)
    expect(source.metrics.backend?.pixelProbe).toBeUndefined()
    await cleaned()
  })

  it('does not draw an unready video even if a callback arrived', async () => {
    vi.stubGlobal('location', { search: '?debug=1' })
    const { source, video, ctx, cleaned } = environment()
    video.readyState = 1
    const failed = expect(source.open(file)).rejects.toMatchObject({ videoCode: 'VIDEO_TIMELINE_UNSUPPORTED' })
    await vi.advanceTimersByTimeAsync(3001)
    await failed
    expect(source.metrics.backend?.pixelProbe).toMatchObject({ failureCondition: 'VIDEO_NOT_READY', matched: true })
    expect(ctx.drawImage).not.toHaveBeenCalled()
    await cleaned()
  })

  it.each(['hidden', 'abort', 'deadline'] as const)('cancels an outstanding callback on %s', async reason => {
    const { video, source, controller, doc, cleaned } = environment()
    await source.open(file)
    source.configure(settings)
    if (reason === 'deadline') await vi.advanceTimersByTimeAsync(120000 - 50)
    video.omitCallback = true
    const result = expect(source.next()).rejects.toMatchObject({ videoCode: reason === 'deadline' ? 'VIDEO_JOB_DEADLINE' : 'CANCELLED' })
    if (reason !== 'deadline') await vi.advanceTimersByTimeAsync(50)
    if (reason === 'hidden') { doc.hidden = true; doc.dispatchEvent(new Event('visibilitychange')) }
    else if (reason === 'abort') controller.abort()
    else await vi.advanceTimersByTimeAsync(51)
    await result
    await cleaned()
  })

  it('refuses a second frame before transfer and drops ACK on abort', async () => {
    const { source, controller, cleaned } = environment()
    await source.open(file)
    source.configure(settings)
    await source.next()
    expect(() => source.acknowledgeFrame()).toThrow()
    await expect(source.next()).rejects.toThrow()
    controller.abort()
    await cleaned()
  })

  it.each(['ok', 'missed', 'denied', 'over-budget'] as const)('bounds silent forward steps and pauses for encoder ACK on %s', async mode => {
    const track = { ...admission, frames: Array.from({ length: 100 }, (_, i) =>
      ({ start: i * 900, end: (i + 1) * 900, key: i === 0 })),
      inspection: { ...inspection, displayWidth: 1920, displayHeight: 1080, codedWidth: 1920, codedHeight: 1080 } }
    const { video, source, cleaned, ctx } = environment(track)
    // This test uses a 100 Hz track, independent from the fake's default VFR grid.
    video.omitCallback = true
    const frame = (pts: number) => {
      const [id, callback] = [...video.callbacks][0]!
      video.callbacks.delete(id)
      callback(0, { mediaTime: pts, presentedFrames: ++video.frames, width: 1920, height: 1080,
        presentationTime: 0, expectedDisplayTime: 0 })
    }
    const open = source.open(file)
    await vi.advanceTimersByTimeAsync(1)
    frame(0.01)
    await open
    source.configure({ ...settings, endUs: 1000000 })
    const first = source.next()
    await vi.advanceTimersByTimeAsync(1)
    frame(0)
    const rgba = (await first)!.rgba
    expect(video.play).not.toHaveBeenCalled()
    structuredClone(rgba, { transfer: [rgba] })
    source.acknowledgeFrame()
    if (mode === 'denied') video.play.mockRejectedValueOnce(new DOMException('gesture', 'NotAllowedError'))
    if (mode === 'over-budget') Object.assign(video, { getVideoPlaybackQuality: () => ({ totalVideoFrames: 301 }) })
    const second = source.next()
    expect(video.play).toHaveBeenCalledTimes(1)
    if (mode !== 'denied') {
      frame(0.03)
      if (mode !== 'over-budget') {
        video.position = 0.092
        frame(mode === 'ok' ? 0.1 : 0.11)
      }
    }
    if (mode === 'ok') {
      expect((await second)!.index).toBe(1)
      expect(video.paused).toBe(true)
      expect(source.metrics.backend).toMatchObject({ forwardSteps: 1, actualMediaTime: 0.1, samplingMismatch: 0 })
      expect(source.metrics.awaitingAck).toBe(1)
    } else {
      await expect(second).rejects.toMatchObject({ videoCode: mode === 'over-budget' ? 'VIDEO_SOURCE_LIMIT'
        : mode === 'missed' ? 'VIDEO_TIMELINE_UNSUPPORTED' : 'VIDEO_DECODE_FAILED' })
      expect(ctx.drawImage).toHaveBeenCalledTimes(2)
    }
    await cleaned()
  })

  it.each(['clean', 'late abort', 'hard termination', 'unclean'] as const)('requires complete Worker shutdown before a DOM probe (%s)', async mode => {
    const { controller, create, hidden, doc, revoke } = environment()
    const events: string[] = []
    const worker = { worker: vi.fn(), metrics: vi.fn() }
    vi.stubGlobal('Worker', class {
      onmessage?: (e: MessageEvent<SourceResponse>) => void
      terminate() { events.push('terminated'); if (mode === 'late abort') controller.abort() }
      postMessage(r: SourceRequest) {
        if (r.type !== 'open' && r.type !== 'close') throw new Error()
        if (r.type === 'close' && mode === 'hard termination') return
        const metrics = native()
        if (r.type === 'close' && mode === 'unclean') metrics.cleanupErrors++
        const data: SourceResponse = r.type === 'open'
          ? { type: 'fallback', admission, id: r.id, metrics } : { type: 'closed', id: r.id, metrics }
        queueMicrotask(() => this.onmessage?.(new MessageEvent('message', { data })))
      }
    })
    doc.body.append.mockImplementation(() => events.push('video'))
    const input = localVideo(file)
    const result = openSource(input, controller.signal, worker, hidden)
    if (mode === 'clean') {
      const opened = await result
      expect(events).toEqual(['terminated', 'video'])
      await releaseSource(opened.source, worker)
      expect(revoke).toHaveBeenCalledOnce()
    } else {
      const failure = expect(result).rejects.toMatchObject({ videoCode: mode === 'late abort' ? 'CANCELLED' : 'WORKER_FAILED' })
      await vi.advanceTimersByTimeAsync(1001)
      await failure
      expect(create).not.toHaveBeenCalled()
    }
    expect(worker.worker.mock.calls).toEqual([['source', true], ['source', false]])
    expect(vi.getTimerCount()).toBe(0)
  })
})
