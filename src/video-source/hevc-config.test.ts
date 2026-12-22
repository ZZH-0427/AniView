import { beforeAll, describe, expect, it } from 'vitest'
import { BufferSource, Input, MP4 } from 'mediabunny'
import movie from '../../tests/fixtures/video/hevc-main.mp4?inline'
import { gateCodec } from './model'

// Synthetic 64x48 testsrc2, 12 frames at 10 fps, x265 Main with B frames,
// BT.709 VUI and hvc1 sample entry. No user's file is used by the tests.
let config: VideoDecoderConfig
let record: Uint8Array
beforeAll(async () => {
  const source = new BufferSource(Uint8Array.from(atob(movie.split(',')[1]!), c => c.charCodeAt(0)))
  const input = new Input({ source, formats: [MP4] })
  try {
    const track = await input.getPrimaryVideoTrack()
    expect(await track!.getInternalCodecId()).toBe('hvc1')
    config = (await track!.getDecoderConfig())!
    const data = config.description!
    record = ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : new Uint8Array(data)
  } finally { input.dispose() }
})

const admit = (candidate: VideoDecoderConfig, entry = 'hvc1') => gateCodec('mp4', 'hevc', candidate, false, false, entry)
const rejected = (candidate: VideoDecoderConfig) =>
  expect(() => admit(candidate)).toThrow(expect.objectContaining({ videoCode: 'VIDEO_HEVC_UNSUPPORTED' }))

describe('HEVC MP4 admission', () => {
  it('keeps the actual hev1 decoder configuration of an hvc1 entry, including a sliced description', () => {
    expect(config.codec).toBe('hev1.1.6.L30.90')
    expect(admit(config)).toBe('hevc')
    const padded = new Uint8Array(record.length + 4)
    padded.set(record, 2)
    expect(admit({ ...config, description: padded.subarray(2, -2) }, 'hev1')).toBe('hevc')
    expect(admit({ ...config, codec: 'hvc1.1.6.L30.90', description: record.slice().buffer })).toBe('hevc')
  })
  it('requires MP4, HEVC sample entry, opaque video and explicit SDR color', () => {
    expect(() => gateCodec('webm', 'hevc', config, false, false, 'hvc1')).toThrow()
    expect(() => gateCodec('mp4', 'hevc', config, false, false)).toThrow()
    expect(() => gateCodec('mp4', 'hevc', config, true, false, 'hvc1')).toThrow()
    expect(() => gateCodec('mp4', 'hevc', config, false, true, 'hev1')).toThrow()
    expect(() => admit(config, 'dvhe')).toThrow()
    rejected({ codec: config.codec })
    rejected({ ...config, colorSpace: {} })
    rejected({ ...config, colorSpace: { ...config.colorSpace, fullRange: true } })
    rejected({ ...config, colorSpace: { ...config.colorSpace, matrix: 'bt470bg' } })
    rejected({ ...config, codedWidth: 128 })
  })
  it.each(['pq', 'hlg', 'linear', null] as const)('denies transfer %s', transfer => {
    // A runtime can expose values beyond the installed DOM declarations.
    const candidate = structuredClone(config)
    Reflect.set(candidate.colorSpace!, 'transfer', transfer)
    rejected(candidate)
  })
  it.each(['hev1.2.6.L30.90', 'hvc1', 'hev1.1.6.H30.90', 'hev1.1.6.L120.90', 'hev1.1.6.L30', 'hev1.1.4.L30.90', 'avc1.64001f'])(
    'denies contradictory codec %s', codec => rejected({ ...config, codec }))
  it.each([
    ['version', 0, 0], ['profile space', 1, 65], ['Main 10', 1, 2], ['4:2:2', 16, 254],
    ['10-bit luma', 17, 250], ['10-bit chroma', 18, 250], ['NAL length', 21, 14],
    ['no arrays', 22, 0], ['truncated NAL', 26, 255], ['invalid NAL header', 28, 0],
    ['VPS Main 10 despite Main record', 34, 2], ['SPS referencing absent VPS', 59, 17],
    ['SPS Main 10 despite Main record', 60, 2], ['SPS geometry', 76, 0], ['PQ in VUI', 87, 32],
    ['PPS referencing absent SPS', 108, 0xa1],
  ] as const)('denies invalid hvcC or SPS (%s)', (_, offset, value) => {
    const description = record.slice()
    description[offset] = value
    rejected({ ...config, description })
  })
  it('rejects missing or incomplete description and leftover bytes', () => {
    const { description, ...rest } = config
    expect(description).toBeDefined()
    rejected(rest)
    for (const length of [0, 22, 23, 55, 101, record.length - 1]) rejected({ ...config, description: record.slice(0, length) })
    rejected({ ...config, description: new Uint8Array([...record, 0]) })
  })
})
