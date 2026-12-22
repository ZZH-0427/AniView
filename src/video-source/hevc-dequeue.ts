import type { EncodedPacket, VideoSampleSink } from 'mediabunny'
import { VideoInputError } from './model'

// Mediabunny 1.65 checks sampleQueue.length + decodeQueueSize before each
// submission. Its pump can block before the first reordered frame arrives.
// On decoders without events, only wake that pump on a real queue decrease.
// The sink still decides whether there is space. Never buffer packets here.
function withDequeue(decoder: VideoDecoder, onCloseError: () => void) {
  let pending = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  let notify: (() => void) | undefined
  let stopped = false
  let invalid = false

  function queueSize() {
    const size = decoder.decodeQueueSize
    if (invalid || !Number.isSafeInteger(size) || size < 0) throw new TypeError('Invalid native decoder queue')
    return size
  }
  function close() {
    if (stopped) return
    stopped = true
    if (timer !== undefined) clearTimeout(timer)
    notify = undefined
    try {
      if (decoder.state !== 'closed') decoder.close()
    } catch { onCloseError() }
  }
  function checkQueue() {
    timer = undefined
    if (stopped) return
    let size: number
    try { size = queueSize() } catch {
      // Let the pump observe the invalid queue in its normal error path.
      invalid = true
      notify?.()
      return
    }
    if (size < pending) notify?.()
    else if (size > 0) timer = setTimeout(checkQueue, 8)
  }

  // Private to the pinned sink. Do not change the native instance or its prototype.
  return {
    get state() { return stopped ? 'closed' : decoder.state },
    get decodeQueueSize() {
      pending = queueSize()
      if (pending > 0 && !stopped && timer === undefined) timer = setTimeout(checkQueue, 8)
      return pending
    },
    addEventListener(type: string, listener: () => void) {
      if (type !== 'dequeue' || typeof listener !== 'function' || notify) throw new TypeError('Unexpected decoder listener')
      notify = listener
    },
    configure(config: VideoDecoderConfig) { decoder.configure(config) },
    decode(chunk: EncodedVideoChunk) { decoder.decode(chunk) },
    flush() { return decoder.flush() },
    close,
  }
}

// VideoSampleSink exposes only the sample iterator. Its first next() includes
// setup, packet reads, decode and sometimes flush. Separate these at the
// pinned 1.65.0 factory boundary. Only this sink and its private wrapper are
// decorated. No prototype or browser decoder methods are replaced.
export function guardHevcSink(sink: VideoSampleSink, verify: (data: Uint8Array) => void, ready: () => void) {
  if (!('_createDecoder' in sink) || typeof sink._createDecoder !== 'function') {
    throw new VideoInputError('WORKER_FAILED')
  }
  const create = sink._createDecoder.bind(sink)
  sink._createDecoder = async (...args: unknown[]) => {
    const wrapper: unknown = await create(...args)
    if (!wrapper || typeof wrapper !== 'object' || !('decode' in wrapper) || typeof wrapper.decode !== 'function') {
      throw new VideoInputError('WORKER_FAILED')
    }
    const decode = wrapper.decode.bind(wrapper)
    wrapper.decode = (packet: EncodedPacket) => {
      verify(packet.data)
      return decode(packet)
    }
    ready()
    return wrapper
  }
}

// Each source Worker owns just one input. The sink doesn't accept a decoder
// factory, so scope a one-shot constructor proxy to its asynchronous startup.
// Restore before native construction, including when construction throws.
export function watchHevcDecoder(onCloseError: () => void) {
  const Native = globalThis.VideoDecoder
  if (!('importScripts' in globalThis) || 'document' in globalThis
      || typeof Native.prototype?.addEventListener === 'function') return
  let close: (() => void) | undefined
  const factory = new Proxy(Native, {
    get(target, key) {
      return key === 'isConfigSupported' ? target.isConfigSupported.bind(target) : Reflect.get(target, key)
    },
    construct(target, [init]: [VideoDecoderInit]) {
      restore()
      const decoder = new target(init)
      if (typeof decoder.addEventListener === 'function') return decoder
      const adapter = withDequeue(decoder, onCloseError)
      close = adapter.close
      return adapter
    },
  })
  function restore() {
    if (globalThis.VideoDecoder === factory) globalThis.VideoDecoder = Native
  }
  globalThis.VideoDecoder = factory
  return () => {
    restore()
    close?.()
  }
}
