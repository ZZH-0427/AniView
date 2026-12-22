import { afterEach, describe, expect, it, vi } from 'vitest'
import { exceptionDetails, HevcTrace } from './hevc-trace'

const makeConfig = (): VideoDecoderConfig => ({
  codec: 'hev1.1.6.L30.90', codedWidth: 64, codedHeight: 48,
  description: Uint8Array.of(41, 63, 71, 81).subarray(1, 3),
  colorSpace: { primaries: 'bt709', transfer: 'bt709', matrix: 'bt709', fullRange: false },
})
const query = async (value = makeConfig()) => {
  vi.stubGlobal('VideoDecoder', class {
    static isConfigSupported = async (config: VideoDecoderConfig) => ({ supported: true, config })
  })
  const trace = new HevcTrace()
  await trace.query('query', value)
  return trace
}
afterEach(() => vi.unstubAllGlobals())

describe('isolated HEVC preparation trace', () => {
  it('preserves the original synchronous throw through a later iterator rejection', async () => {
    const trace = await query()
    const cause = new TypeError('this.decoder.addEventListener is not a function')
    cause.stack = 'TypeError: this.decoder.addEventListener is not a function\n    at new Decoder (https://sample.invalid/AniView/assets/source.worker-XYZ.js:42:12)'
    await expect(trace.wait('iterator.next', async () => {
      trace.call('VideoDecoder.addEventListener(dequeue)', () => { throw cause })
    })).rejects.toBe(cause)
    const snapshot = structuredClone(trace.snapshot())
    expect(snapshot?.failure).toMatchObject({ operation: 'VideoDecoder.addEventListener(dequeue)',
      name: 'TypeError', message: cause.message, origin: 'sync-throw', stage: 'start' })
    expect(snapshot?.failure?.stack).toContain('source.worker-XYZ.js:42:12')
    expect(snapshot?.failure?.stack).not.toContain('sample.invalid')
    expect(snapshot?.failure?.configSummary.configure).toBeUndefined()
  })
  it('retains a callback exception before the library replaces its stack', async () => {
    const trace = await query()
    const cause = new Error('Decoder failed')
    const stack = cause.stack
    trace.capture('VideoDecoder.error', 'decoder-error-callback', cause)
    cause.stack = 'later stack'
    await expect(trace.wait('iterator.next', () => Promise.reject(cause))).rejects.toBe(cause)
    expect(trace.snapshot()?.failure).toMatchObject({ origin: 'decoder-error-callback', operation: 'VideoDecoder.error' })
    expect(trace.snapshot()?.failure?.stack).not.toContain('later stack')
    expect(stack).toBeDefined()
  })
  it('distinguishes a rejected promise without inventing missing stack data', async () => {
    const trace = await query()
    const cause = { name: 'NotSupportedError', message: 'test' }
    await expect(trace.wait('VideoDecoder.flush', () => Promise.reject(cause))).rejects.toBe(cause)
    expect(trace.snapshot()?.failure).toMatchObject({ name: cause.name, stack: null, origin: 'promise-rejection' })
  })
  it('compares only the exact view, reports content changes and never publishes bytes', async () => {
    const trace = await query()
    const config = makeConfig()
    await trace.query('sinkQuery', { ...config, description: Uint8Array.of(63, 71) })
    const equal = trace.snapshot()?.configSummary?.sinkQuery
    expect(equal).toMatchObject({ bytesEqual: true, fieldsEqual: true, description: { type: 'Uint8Array', bytes: 2, detached: false } })
    await trace.query('sinkQuery', { ...config, codedWidth: 65, description: Uint8Array.of(63, 72) })
    expect(trace.snapshot()?.configSummary?.sinkQuery).toMatchObject({ fieldsEqual: false, bytesEqual: false })
    expect(JSON.stringify(trace.snapshot())).not.toMatch(/63,7[12]|"0":63/)
  })
  it('distinguishes a detached buffer from an attached empty view', async () => {
    const trace = await query()
    const buffer = new ArrayBuffer(2)
    const description = new DataView(buffer)
    structuredClone(buffer, { transfer: [buffer] })
    await trace.query('sinkQuery', { ...makeConfig(), description })
    expect(trace.snapshot()?.configSummary?.sinkQuery).toMatchObject({ bytesEqual: null, description: { type: 'DataView', detached: true, bytes: null } })
    await trace.query('sinkQuery', { ...makeConfig(), description: new ArrayBuffer(0) })
    expect(trace.snapshot()?.configSummary?.sinkQuery?.description).toMatchObject({ bytes: 0, detached: false })
  })
  it('bounds unusual error fields and strips path, filename and byte-like content', () => {
    for (const message of ['C:\\Users\\user\\Secret.a', '/storage/emulated/0/a', 'content://private', 'private.mp4',
      'data:video/mp4,private', '01 02 03 04 05 06 07', 'f'.repeat(120)]) {
      expect(exceptionDetails({ name: 'TypeError', message }).message).toBe('[redacted]')
    }
    expect(exceptionDetails({ message: 'word '.repeat(1000) }).message?.length).toBeLessThanOrEqual(240)
    expect(exceptionDetails({ stack: 'sample\n'.repeat(2000) }).stack?.length).toBeLessThanOrEqual(800)
    expect(exceptionDetails({ get stack() { throw new Error() } }).stack).toBeNull()
  })
  it('leaves non-HEVC diagnostics off', async () => {
    const trace = await query({ codec: 'avc1.64000d' })
    expect(trace.snapshot()).toBeNull()
  })
})
