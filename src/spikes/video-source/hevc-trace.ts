// Imported only by tools/video-source/hevc-trace.mjs into its isolated Worker.
// One Worker per prepare, no logs, storage, decoder shims or extra decode attempts.
type Origin = 'sync-throw' | 'promise-rejection' | 'decoder-error-callback' | 'output-callback'
type ConfigPoint = 'query' | 'sinkQuery' | 'prepared' | 'configure'
type Stage = 'config-query' | 'start' | 'decode'

function safeRead<T>(read: () => T): T | null {
  try { return read() } catch { return null }
}

// A native message can contain a filename, an entire URL or a dump of bytes.
// Omit the whole sensitive field rather than trying to guess where a path ends.
function text(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const part = value.slice(0, 320)
  if (/[\\/]|\b(?:blob|data|file|content):|\.(?:mp4|mov|webm|m4v)\b|%2f|%5c|[a-z\d+=_-]{48}|(?:\b(?:0x)?[\da-f]{1,3}\b[\s,;:]*){6}/i.test(part)) {
    return '[redacted]'
  }
  return part.replace(/\p{Cc}/gu, ' ').slice(0, 240)
}

export function exceptionDetails(error: unknown) {
  const value = error && typeof error === 'object' ? error : null
  const field = (key: string) => safeRead(() => value && Reflect.get(value, key))
  const name = text(field('name'))?.slice(0, 48) ?? null
  const message = text(typeof error === 'string' ? error : field('message'))
  const original: unknown = field('stack')
  // Keep real Worker offsets. Never synthesize a stack from the catch site.
  const stack = typeof original === 'string' ? original.slice(0, 4096).split(/\r?\n/).slice(0, 8)
    .map(line => text(line.replace(/https?:\/\/[^\s()]*\/(source\.worker-[\w-]+\.js:\d+:\d+)/g, '$1'))?.slice(0, 128))
    .join('\n').slice(0, 800) || null : null
  return { name, message, stack }
}

function description(value: VideoDecoderConfig['description']) {
  if (!value) return { type: null, bytes: null, detached: null }
  const buffer = ArrayBuffer.isView(value) ? value.buffer : value
  // A zero-length buffer can still be attached. Reading a detached DataView's
  // length throws, even though reading its backing buffer is allowed.
  const detached = safeRead(() => new Uint8Array(buffer, 0, 0)) === null
  return { type: Object.prototype.toString.call(value).slice(8, -1).slice(0, 32),
    bytes: safeRead(() => value.byteLength), detached }
}

function fields(config: VideoDecoderConfig) {
  const color = config.colorSpace
  const number = (n: unknown) => typeof n === 'number' && Number.isFinite(n) ? n : null
  const token = (s: unknown) => typeof s === 'string' && /^[a-z0-9.-]{1,64}$/i.test(s) ? s : null
  return {
    codec: token(config.codec), codedWidth: number(config.codedWidth), codedHeight: number(config.codedHeight),
    displayAspectWidth: number(config.displayAspectWidth), displayAspectHeight: number(config.displayAspectHeight),
    colorSpace: { primaries: token(color?.primaries), transfer: token(color?.transfer), matrix: token(color?.matrix),
      fullRange: typeof color?.fullRange === 'boolean' ? color.fullRange : null },
    hardwareAcceleration: token(config.hardwareAcceleration),
    optimizeForLatency: typeof config.optimizeForLatency === 'boolean' ? config.optimizeForLatency : null,
  }
}

function view(value: VideoDecoderConfig['description']) {
  if (!value || !value.byteLength || value.byteLength > 4096) return null
  return ArrayBuffer.isView(value)
    ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
    : new Uint8Array(value)
}

type Comparison = {
  description: ReturnType<typeof description>
  fieldsEqual: boolean
  bytesEqual: boolean | null
  changedFields?: ReturnType<typeof fields>
}
type ConfigSummary = {
  query?: ReturnType<typeof fields> & { description: ReturnType<typeof description> }
  queryAfter?: ReturnType<typeof description>
  sinkQuery?: Comparison
  prepared?: Comparison
  configure?: Comparison
  configureAfter?: ReturnType<typeof description>
}

export class HevcTrace {
  private enabled = false
  private readonly configSummary: ConfigSummary = {}
  private queryFields = ''
  // Local comparison only, never part of the DTO. Larger records are explicitly
  // incomparable. The copy is dropped on configure, failure or Worker teardown.
  private reference: Uint8Array | null = null
  private failure: (ReturnType<typeof exceptionDetails> & {
    stage: Stage; operation: string; origin: Origin; configSummary: ConfigSummary
  }) | null = null
  private readonly calls: string[] = []
  private readonly native = {
    created: 0, configured: 0, submitted: 0, outputs: 0, closeReturned: 0,
    queueAdapter: false, queuePeak: 0, queueWakeups: 0,
    instanceListener: null as string | null, prototypeListener: null as string | null,
    ondequeue: null as boolean | null, eventTarget: null as boolean | null,
    stateBeforeConfigure: null as string | null, stateAfterConfigure: null as string | null,
  }
  private readonly supported = { query: null as boolean | null, sinkQuery: null as boolean | null }

  private note(operation: string) {
    if (this.enabled && this.calls.length < 18 && !this.calls.includes(operation)) this.calls.push(operation.slice(0, 64))
  }
  private config(point: ConfigPoint, config: VideoDecoderConfig) {
    if (!this.enabled) return
    safeRead(() => {
      const summary = fields(config)
      const desc = description(config.description)
      const data = safeRead(() => view(config.description))
      if (point === 'query') {
        this.queryFields = JSON.stringify(summary)
        this.configSummary.query = { ...summary, description: desc }
        this.reference = data?.slice() ?? null
      } else {
        const fieldsEqual = JSON.stringify(summary) === this.queryFields
        const bytesEqual = data && this.reference
          ? data.length === this.reference.length && data.every((b, i) => b === this.reference![i]) : null
        this.configSummary[point] = { description: desc, fieldsEqual, bytesEqual,
          ...(!fieldsEqual ? { changedFields: summary } : {}) }
      }
    })
  }
  capture(operation: string, origin: Origin, error: unknown) {
    if (!this.enabled || this.failure) return
    const stage = operation.startsWith('query') || operation.startsWith('sinkQuery') ? 'config-query'
      : this.native.configured ? 'decode' : 'start'
    this.failure = { ...exceptionDetails(error), operation: operation.slice(0, 64), stage, origin, configSummary: this.configSummary }
    this.reference = null
  }
  call<T>(operation: string, run: () => T): T {
    this.note(operation)
    try { return run() } catch (error) {
      this.capture(operation, 'sync-throw', error)
      throw error
    }
  }
  async wait<T>(operation: string, run: () => Promise<T>): Promise<T> {
    try { return await this.call(operation, run) } catch (error) {
      this.capture(operation, 'promise-rejection', error)
      throw error
    }
  }
  async query(point: 'query' | 'sinkQuery', config: VideoDecoderConfig) {
    if (point === 'query') this.enabled = /^(hev1|hvc1)\./.test(config.codec)
    this.config(point, config)
    try {
      const result = await this.wait(point + '.isConfigSupported', () => VideoDecoder.isConfigSupported(config))
      this.supported[point] = result.supported ?? null
      return result
    } finally {
      if (this.enabled && point === 'query') safeRead(() => { this.configSummary.queryAfter = description(config.description) })
    }
  }
  construct(config: VideoDecoderConfig, create: () => VideoDecoder) {
    this.config('prepared', config)
    const decoder = this.call('new VideoDecoder', create)
    this.native.created++
    if (!this.native.queueAdapter) this.instance(decoder)
    return decoder
  }
  adapted(decoder: VideoDecoder) {
    this.native.queueAdapter = true
    this.instance(decoder)
  }
  queue(size: number) { this.native.queuePeak = Math.max(this.native.queuePeak, size) }
  woke() { this.native.queueWakeups++ }
  private instance(decoder: VideoDecoder) {
    this.native.instanceListener = safeRead(() => typeof decoder.addEventListener)
    this.native.prototypeListener = safeRead(() => typeof VideoDecoder.prototype.addEventListener)
    this.native.ondequeue = safeRead(() => 'ondequeue' in decoder)
    this.native.eventTarget = safeRead(() => decoder instanceof EventTarget)
    this.native.stateBeforeConfigure = safeRead(() => text(decoder.state))
  }
  configure(decoder: VideoDecoder, config: VideoDecoderConfig) {
    this.config('configure', config)
    try {
      this.call('VideoDecoder.configure', () => decoder.configure(config))
      this.native.configured++
    } finally {
      this.native.stateAfterConfigure = safeRead(() => text(decoder.state))
      safeRead(() => { this.configSummary.configureAfter = description(config.description) })
      this.reference = null
    }
  }
  submitted() { this.native.submitted++ }
  output() { this.native.outputs++ }
  closed(insideAdapter = false) {
    if (insideAdapter === this.native.queueAdapter) this.native.closeReturned++
  }
  snapshot() {
    if (!this.enabled) return null
    return { calls: [...this.calls], native: { ...this.native }, supported: { ...this.supported },
      failure: this.failure, ...(!this.failure ? { configSummary: this.configSummary } : {}) }
  }
}

export const trace = new HevcTrace()
