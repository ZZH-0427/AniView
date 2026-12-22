import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { VideoSample } from 'mediabunny'
import movie from '../../tests/fixtures/video/hevc-main.mp4?inline'
import { VideoSource } from './video-source'

// Real demuxer, packet order, VideoSampleSink, sampler and source. Only the
// native WebCodecs and canvas boundary is simulated. This cannot prove device support.
const bytes = Uint8Array.from(atob(movie.split(',')[1]!), c => c.charCodeAt(0))
const trim = { startUs: 200_000, endUs: 1_200_000, fps: 10, longSide: 360, evidence: true } as const
const source = () => new VideoSource(async (a, b) => bytes.slice(a, b), bytes.length)
const decoders: NativeDecoder[] = []
const noEvents: QueueDecoder[] = []
const frames: Frame[] = []
const support = vi.fn(async (config: VideoDecoderConfig) => ({ supported: true, config }))
let behavior: 'ok' | 'throw' | 'empty' | 'interrupt' | 'short' | 'bad-size' | 'no-time' | 'no-rgba' | 'I422' | 'I420P10'

class Frame {
  codedWidth = 64
  codedHeight = 48
  displayWidth = behavior === 'bad-size' ? 32 : 64
  displayHeight = 48
  format = behavior === 'I422' || behavior === 'I420P10' ? behavior : 'I420'
  colorSpace = { primaries: 'bt709', transfer: 'bt709', matrix: 'bt709', fullRange: false }
  duration = behavior === 'no-time' ? 0 : 100_000
  close = vi.fn()
  constructor(readonly timestamp: number) { frames.push(this) }
}
class NativeDecoder extends EventTarget {
  static isConfigSupported = support
  decodeQueueSize = 0
  timestamps: number[] = []
  configure = vi.fn()
  close = vi.fn()
  constructor(private init: {output(frame: Frame): void}) {
    super()
    if (behavior === 'throw') throw new TypeError('private details must not appear in diagnostics')
    decoders.push(this)
  }
  decode(chunk: EncodedVideoChunk) { this.timestamps.push(chunk.timestamp) }
  async flush() {
    if (behavior === 'empty') return
    for (const pts of [...this.timestamps].sort((a, b) => a - b)) {
      if (pts > 0 && behavior === 'short') return
      if (pts >= 400_000 && behavior === 'interrupt') throw new DOMException('bad data', 'EncodingError')
      this.init.output(new Frame(pts))
    }
  }
}

// Real sink, no EventTarget. No outputs until flush, so only an actual queue
// drain can unblock the sink once four packets have been submitted.
class QueueDecoder {
  static isConfigSupported = support
  state: CodecState = 'unconfigured'
  decodeQueueSize = 0
  peak = 0
  timestamps: number[] = []
  constructor(readonly init: {output(frame: Frame): void; error(cause: Error): void}) { noEvents.push(this) }
  configure = vi.fn((config: VideoDecoderConfig) => {
    expect(config.codec).toMatch(/^hev1\./)
    if (behavior === 'throw') throw new TypeError('configure failed')
    this.state = 'configured'
  })
  decode(chunk: EncodedVideoChunk) {
    this.timestamps.push(chunk.timestamp)
    this.peak = Math.max(this.peak, ++this.decodeQueueSize)
    if (behavior !== 'interrupt') setTimeout(() => this.decodeQueueSize--, 1)
  }
  async flush() {
    if (behavior !== 'empty') for (const pts of [...this.timestamps].sort((a, b) => a - b)) this.init.output(new Frame(pts))
  }
  close = vi.fn(() => { this.state = 'closed' })
}
let drawTime = 0
beforeEach(() => {
  behavior = 'ok'
  support.mockClear()
  decoders.length = frames.length = noEvents.length = 0
  vi.stubGlobal('isSecureContext', true)
  vi.stubGlobal('VideoDecoder', NativeDecoder)
  vi.stubGlobal('VideoFrame', Frame)
  vi.stubGlobal('EncodedVideoChunk', class {
    constructor(chunk: EncodedVideoChunkInit) { Object.assign(this, chunk) }
  })
  vi.spyOn(VideoSample.prototype, 'draw').mockImplementation(function (this: VideoSample) {
    drawTime = this.timestamp
  })
  vi.stubGlobal('OffscreenCanvas', class {
    getContext() {
      return { getImageData: (_x: number, _y: number, width: number, height: number) =>
        ({ data: new Uint8ClampedArray(behavior === 'no-rgba' ? 0 : width * height * 4).fill(Math.round(drawTime * 10)) }) }
    }
  })
})
afterEach(async () => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  await Promise.resolve()
  for (const frame of frames) expect(frame.close).toHaveBeenCalledTimes(1)
  for (const decoder of decoders) expect(decoder.close).toHaveBeenCalledTimes(1)
  for (const decoder of noEvents) expect(decoder.close).toHaveBeenCalledTimes(1)
})

describe('HEVC Worker with a native queue but no dequeue events', () => {
  beforeEach(() => {
    vi.stubGlobal('importScripts', vi.fn())
    vi.stubGlobal('VideoDecoder', QueueDecoder)
  })
  it('preserves the config, drains full queues without outputs and reopens for timed sampling', async () => {
    const input = source()
    try {
      expect(await input.open()).toMatchObject({ firstDecoded: true, firstDraw: true })
      expect(input.metrics.capability.firstReadback).toBe(true)
      expect(VideoDecoder).toBe(QueueDecoder)
      await input.configure(trim)
      for (let index = 0; index < 10; index++) {
        const frame = (await input.next())!
        expect(new Uint8Array(frame.rgba)[0]).toBe(index + 2)
        input.transferred()
        input.acknowledge()
      }
      expect(noEvents).toHaveLength(2)
      for (const decoder of noEvents) {
        expect(decoder.peak).toBe(4)
        expect(decoder.timestamps.length).toBeGreaterThan(4)
        expect(decoder.configure).toHaveBeenCalledWith(expect.objectContaining(support.mock.calls[0]![0]))
        expect('addEventListener' in decoder).toBe(false)
      }
      expect(input.metrics.peakOwnedRgba).toBe(1)
    } finally { await closed(input) }
    expect(VideoDecoder).toBe(QueueDecoder)
  })

  it.each([['throw', 'VIDEO_DECODER_INIT_FAILED'], ['empty', 'VIDEO_NO_FRAMES']] as const)(
    'closes and rejects %s without publishing readiness', async (mode, videoCode) => {
      behavior = mode
      const input = source()
      await expect(input.open()).rejects.toMatchObject({ videoCode })
      expect(input.inspection).toBeUndefined()
      expect(noEvents).toHaveLength(1)
      expect(VideoDecoder).toBe(QueueDecoder)
      await closed(input)
    })

  it('retains backpressure while the queue is full and cancels without leaving a poll', async () => {
    behavior = 'interrupt'
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const input = source()
    const open = expect(input.open()).rejects.toMatchObject({ videoCode: 'CANCELLED' })
    await vi.waitFor(() => expect(noEvents[0]?.decodeQueueSize).toBe(4))
    await vi.advanceTimersByTimeAsync(120)
    expect(noEvents[0]?.timestamps).toHaveLength(4)
    expect(vi.getTimerCount()).toBe(1)
    await closed(input)
    await open
    expect(vi.getTimerCount()).toBe(0)
    expect(VideoDecoder).toBe(QueueDecoder)
  })

  it('restores the Worker constructor if the sink recheck fails before construction', async () => {
    support.mockImplementationOnce(async config => ({ supported: true, config }))
    support.mockImplementationOnce(async config => ({ supported: false, config }))
    const input = source()
    await expect(input.open()).rejects.toMatchObject({ videoCode: 'VIDEO_DECODER_INIT_FAILED' })
    await closed(input)
    expect(noEvents).toHaveLength(0)
    expect(VideoDecoder).toBe(QueueDecoder)
  })

  it('propagates asynchronous native failures and stops watching the queue', async () => {
    vi.spyOn(QueueDecoder.prototype, 'decode').mockImplementationOnce(function (this: QueueDecoder) {
      queueMicrotask(() => this.init.error(new DOMException('test', 'EncodingError')))
    })
    const input = source()
    await expect(input.open()).rejects.toMatchObject({ videoCode: 'VIDEO_DECODE_FAILED' })
    expect(input.inspection).toBeUndefined()
    await closed(input)
    expect(VideoDecoder).toBe(QueueDecoder)
  })

  it('rejects an inaccessible queue before feeding any packets', async () => {
    vi.stubGlobal('VideoDecoder', class extends QueueDecoder { override decodeQueueSize = NaN })
    const input = source()
    await expect(input.open(true)).rejects.toMatchObject({ videoCode: 'VIDEO_DECODE_FAILED' })
    expect(input.metrics.capability.decoderInitialized).toBe(true)
    expect(noEvents[0]?.timestamps).toHaveLength(0)
    await closed(input)
  })

  it('leaves an event-capable constructor untouched throughout startup', async () => {
    vi.stubGlobal('VideoDecoder', NativeDecoder)
    const input = source()
    const constructors: (typeof VideoDecoder)[] = []
    support.mockImplementation(async config => {
      constructors.push(globalThis.VideoDecoder)
      return { supported: true, config }
    })
    try {
      await input.open()
      expect(constructors).toEqual([NativeDecoder, NativeDecoder])
      expect(noEvents).toHaveLength(0)
    } finally {
      support.mockImplementation(async config => ({ supported: true, config }))
      await closed(input)
    }
  })

  it('restores the original constructor after a native constructor error', async () => {
    class Unavailable {
      static isConfigSupported = support
      constructor() { throw new TypeError('test') }
    }
    vi.stubGlobal('VideoDecoder', Unavailable)
    const input = source()
    await expect(input.open()).rejects.toMatchObject({ videoCode: 'VIDEO_DECODER_INIT_FAILED' })
    expect(VideoDecoder).toBe(Unavailable)
    await closed(input)
  })
})

async function closed(input: VideoSource) {
  await input.close()
  expect(input.metrics).toMatchObject({ activeSamples: 0, activeCanvases: 0, activeImageData: 0,
    ownedRgba: 0, awaitingAck: 0, cleanupErrors: 0, samplesAcquired: input.metrics.samplesClosed })
}

describe('HEVC in the shared Worker source', () => {
  it('prefers native frames even with DOM fallback enabled', async () => {
    const input = source()
    try {
      expect(await input.open(true)).toMatchObject({ codec: 'hevc', firstDecoded: true, firstDraw: true })
      expect(input.inspection).toBeDefined()
    } finally { await closed(input) }
  })

  it.each([['unsupported', 'VIDEO_CONFIG_UNSUPPORTED'], ['throw', 'VIDEO_DECODER_INIT_FAILED'],
    ['empty', 'VIDEO_NO_FRAMES']] as const)('admits a bounded presentation index only on %s', async (mode, trigger) => {
    if (mode === 'unsupported') support.mockImplementationOnce(async config => ({ supported: false, config }))
    else behavior = mode
    const input = source()
    try {
      const result = await input.open(true)
      if (!('trigger' in result)) throw new Error('missing admission')
      expect(result.trigger).toBe(trigger)
      expect(result.frames.map(f => f.start / result.inspection.timeResolution)).toEqual(Array.from({ length: 12 }, (_, i) => i / 10))
      expect(result.frames[0]!.key).toBe(true)
      expect(input.inspection).toBeUndefined()
      expect(input.metrics.samplesAcquired).toBe(0)
    } finally { await closed(input) }
  })

  it.each(['bad-size', 'no-rgba', 'I420P10', 'no-time'] as const)('never switches after native output (%s)', async mode => {
    behavior = mode
    const input = source()
    try {
      await expect(input.open(true)).rejects.toBeDefined()
      expect(input.metrics.samplesAcquired).toBeGreaterThan(0)
    } finally { await closed(input) }
  })

  it.each(['decode', 'flush'] as const)('never treats a pre-output %s TypeError as startup failure', async method => {
    vi.spyOn(NativeDecoder.prototype, method).mockImplementationOnce(() => { throw new TypeError('private') })
    const input = source()
    try {
      await expect(input.open(true)).rejects.toMatchObject({ videoCode: 'VIDEO_DECODE_FAILED' })
      expect(input.metrics.decoderFailure).toMatchObject({ stage: 'decode', name: 'TypeError' })
      expect(input.metrics.capability).toMatchObject({ decoderInitialized: true, firstDecoded: false })
    } finally { await closed(input) }
  })

  it('rejects multiple sample descriptions before probing either backend', async () => {
    // Insert a second complete, same-size description. Keep chunk offsets and
    // enclosing box lengths correct so a demux failure cannot mask the guard.
    const text = new TextDecoder('latin1').decode(bytes)
    const start = text.indexOf('hvc1') - 4
    const length = new DataView(bytes.buffer).getUint32(start)
    const variant = new Uint8Array(bytes.length + length)
    variant.set(bytes.subarray(0, start + length))
    variant.set(bytes.subarray(start), start + length)
    const view = new DataView(variant.buffer)
    for (const name of ['moov', 'trak', 'mdia', 'minf', 'stbl', 'stsd']) {
      const at = text.indexOf(name) - 4
      view.setUint32(at, view.getUint32(at) + length)
    }
    view.setUint32(text.indexOf('stsd') + 8, 2)
    const offset = text.indexOf('stco') + length + 12
    view.setUint32(offset, view.getUint32(offset) + length)
    variant.set(new TextEncoder().encode('hev1'), start + 4)
    const input = new VideoSource(async (a, b) => variant.slice(a, b), variant.length)
    try {
      await expect(input.open(true)).rejects.toMatchObject({ videoCode: 'VIDEO_HEVC_UNSUPPORTED' })
      expect(decoders).toHaveLength(0)
    } finally { await closed(input) }
  })

  it('checks in-band HEVC parameter sets before native submission too', async () => {
    const variant = bytes.slice()
    const mdat = new TextDecoder('latin1').decode(variant).indexOf('mdat')
    expect(mdat).toBeGreaterThan(0)
    const second = mdat + 8 + new DataView(variant.buffer).getUint32(mdat + 4)
    variant[second + 4] = 33 << 1 // undeclared SPS in place of the second packet's slice
    const input = new VideoSource(async (a, b) => variant.slice(a, b), variant.length)
    try {
      await expect(input.open(true)).rejects.toMatchObject({ videoCode: 'VIDEO_HEVC_UNSUPPORTED' })
      expect(decoders[0]?.timestamps).toHaveLength(1)
    } finally { await closed(input) }
  })

  it('rejects corrupted packet lengths even after a negative capability query', async () => {
    const invalid = bytes.slice()
    const mdat = new TextDecoder('latin1').decode(invalid).indexOf('mdat')
    expect(mdat).toBeGreaterThan(0)
    invalid.fill(255, mdat + 4, mdat + 8)
    support.mockImplementationOnce(async config => ({ supported: false, config }))
    const input = new VideoSource(async (a, b) => invalid.slice(a, b), invalid.length)
    try { await expect(input.open(true)).rejects.toBeDefined() } finally { await closed(input) }
  })
  it('admits an hev1 sample entry using the configuration returned by the demuxer', async () => {
    const variant = bytes.slice()
    const entry = new TextDecoder('latin1').decode(variant).indexOf('hvc1')
    expect(entry).toBeGreaterThan(0)
    variant.set(new TextEncoder().encode('hev1'), entry)
    const input = new VideoSource(async (a, b) => variant.slice(a, b), variant.length)
    try {
      expect(await input.open()).toMatchObject({ codec: 'hevc', firstDecoded: true })
      expect(decoders[0]!.configure).toHaveBeenCalledWith(expect.objectContaining(support.mock.calls[0]![0]))
    } finally { await closed(input) }
  })

  it('passes the original configuration through, reorders B frames and samples exactly [start,end) with ACK', async () => {
    const input = source()
    try {
      expect(await input.open()).toMatchObject({ codec: 'hevc', codecString: 'hev1.1.6.L30.90',
        configSupported: true, firstDecoded: true, decoderInitialized: true, firstDraw: true })
      const queried = support.mock.calls[0]![0]
      expect(queried.description?.byteLength).toBeGreaterThan(23)
      expect(decoders[0]!.configure).toHaveBeenCalledWith(expect.objectContaining(queried))
      expect(await input.configure(trim)).toMatchObject({ width: 64, height: 48, frameCount: 10, durationUs: 1_000_000 })
      for (let i = 0; i < 10; i++) {
        const frame = (await input.next())!
        expect(frame).toMatchObject({ index: i, durationMs: 100 })
        expect(frame.rgba.byteLength).toBe(64 * 48 * 4)
        expect(new Uint8Array(frame.rgba)[0]).toBe(i + 2)
        if (i === 0) await expect(input.next()).rejects.toMatchObject({ videoCode: 'VIDEO_DECODE_FAILED' })
        structuredClone(frame.rgba, { transfer: [frame.rgba] })
        input.transferred()
        input.acknowledge()
      }
      expect(await input.next()).toBeNull()
      expect(decoders).toHaveLength(2) // existing first-frame probe, then trimmed sampling
      expect(decoders[1]!.timestamps.some((pts, i, list) => i && pts < list[i - 1]!)).toBe(true)
      expect(input.metrics.evidence.map(x => x.sourceTimestamp)).toEqual(Array.from({ length: 10 }, (_, i) => (i + 2) / 10))
      expect(input.metrics).toMatchObject({ peakOwnedRgba: 1, peakSamples: 2, capability: { firstReadback: true } })
    } finally { await closed(input) }
  })

  it.each(['unsupported', 'throw'] as const)('does not start a decoder for a %s capability result', async outcome => {
    if (outcome === 'throw') support.mockRejectedValueOnce(new TypeError())
    else support.mockImplementationOnce(async config => ({ supported: false, config }))
    const input = source()
    await expect(input.open()).rejects.toMatchObject({ videoCode: outcome === 'throw' ? 'VIDEO_CONFIG_QUERY_FAILED' : 'VIDEO_CONFIG_UNSUPPORTED' })
    expect(input.inspection).toBeUndefined()
    expect(support).toHaveBeenCalledTimes(1)
    expect(decoders).toHaveLength(0)
    await closed(input)
  })

  it.each([
    ['throw', 'VIDEO_DECODER_INIT_FAILED'], ['empty', 'VIDEO_NO_FRAMES'],
    ['I422', 'VIDEO_HEVC_UNSUPPORTED'], ['I420P10', 'VIDEO_HEVC_UNSUPPORTED'],
    ['bad-size', 'VIDEO_SOURCE_LIMIT'], ['no-time', 'VIDEO_TIMELINE_UNSUPPORTED'], ['no-rgba', 'VIDEO_RGBA_FAILED'],
  ] as const)('does not publish readiness after supported=true followed by %s', async (mode, videoCode) => {
    behavior = mode
    const input = source()
    await expect(input.open()).rejects.toMatchObject({ videoCode })
    expect(input.inspection).toBeUndefined()
    expect(input.metrics.capability.configSupported).toBe(true)
    if (mode === 'throw') expect(input.metrics.decoderFailure).toEqual({ stage: 'start', name: 'TypeError', decoderEventListener: true })
    if (mode === 'empty') expect(input.metrics.capability.firstDecoded).toBe(false)
    expect(JSON.stringify(input.metrics)).not.toContain('private')
    await closed(input)
  })

  it.each([
    ['throw', 'VIDEO_DECODER_INIT_FAILED'], ['empty', 'VIDEO_NO_FRAMES'],
    ['interrupt', 'VIDEO_DECODE_FAILED'], ['short', 'VIDEO_DECODE_FAILED'], ['no-rgba', 'VIDEO_RGBA_FAILED'],
  ] as const)('fails closed on %s after a successful first-frame probe', async (mode, videoCode) => {
    const input = source()
    try {
      await input.open()
      behavior = mode
      await input.configure(trim)
      await expect(input.next()).rejects.toMatchObject({ videoCode })
      expect(input.metrics.evidence).toHaveLength(0)
    } finally { await closed(input) }
  })

  it('releases borrowed frames and outstanding RGBA on close before ACK', async () => {
    const input = source()
    await input.open()
    await input.configure(trim)
    await input.next()
    expect(input.metrics.awaitingAck).toBe(1)
    await closed(input)
    await expect(input.next()).rejects.toMatchObject({ videoCode: 'CANCELLED' })
  })

  it('unblocks a pending first sample on cancellation without waiting for a stuck flush', async () => {
    let resume!: () => void, entered!: () => void
    const started = new Promise<void>(resolve => { entered = resolve })
    const flush = new Promise<void>(resolve => { resume = resolve })
    vi.spyOn(NativeDecoder.prototype, 'flush').mockImplementationOnce(() => { entered(); return flush })
    const input = source()
    const pending = expect(input.open()).rejects.toMatchObject({ videoCode: 'CANCELLED' })
    await started
    try {
      await closed(input)
      await pending
      expect(input.inspection).toBeUndefined()
    } finally {
      resume()
      await vi.waitFor(() => expect(decoders[0]!.close).toHaveBeenCalledTimes(1))
    }
  })
})
