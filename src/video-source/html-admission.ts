import { EncodedPacketSink, type InputVideoTrack } from 'mediabunny'
import { VIDEO_INPUT_LIMITS as limits, VideoInputError } from './model'
import type { FallbackTrigger, HtmlAdmission, VideoInspection, VideoSourceMetrics } from './model'

/** Called only after gateCodec, the MP4 edit/geometry guards and a verified probe key. */
export function fallbackTrigger(error: unknown, m: VideoSourceMetrics): FallbackTrigger | undefined {
  const c = m.capability
  if (!(error instanceof VideoInputError) || m.phase !== 'probing' || c.codec !== 'hevc'
    || !c.secureContext || !c.apiPresent || !c.videoTrack || !c.containerReadable
    || c.firstDecoded || m.samplesAcquired || m.activeSamples || m.cleanupErrors) return
  const code = error.videoCode
  if (code === 'VIDEO_CONFIG_UNSUPPORTED' && c.configSupported === false) return code
  if (!c.configSupported) return
  if (code === 'VIDEO_NO_FRAMES' && !m.decoderFailure) return code
  if (code === 'VIDEO_DECODER_INIT_FAILED' && m.decoderFailure?.stage === 'start'
    && ['TypeError', 'NotSupportedError'].includes(m.decoderFailure.name)) return code
}

// Both backends must reject in-band parameter changes. Check each packet
// before native submission, or the complete bounded track before DOM access.
export function packetValidator(config: VideoDecoderConfig) {
  const description = config.description!
  const data = ArrayBuffer.isView(description)
    ? new Uint8Array(description.buffer, description.byteOffset, description.byteLength)
    : new Uint8Array(description)
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength)
  const width = (data[21]! & 3) + 1
  const sets: Uint8Array[] = []
  let pos = 23
  for (let i = 0; i < data[22]!; i++) {
    const type = data[pos++]! & 63
    const count = view.getUint16(pos)
    pos += 2
    for (let j = 0; j < count; j++) {
      const size = view.getUint16(pos)
      pos += 2
      if (type <= 34) {
        if (sets.length >= 128) throw new VideoInputError('VIDEO_SOURCE_LIMIT')
        sets.push(data.subarray(pos, pos + size))
      }
      pos += size
    }
  }
  return (packet: Uint8Array) => {
    let slice = false
    for (let at = 0; at < packet.length;) {
      let size = 0
      for (let i = 0; i < width; i++) size = size * 256 + packet[at++]!
      if (!Number.isInteger(size) || size < 3 || at + size > packet.length
        || (packet[at]! & 129) || (packet[at + 1]! >> 3) || !(packet[at + 1]! & 7)) {
        throw new VideoInputError('VIDEO_DECODE_FAILED')
      }
      const type = packet[at]! >> 1
      if (type <= 31) slice = true
      if (type >= 32 && type <= 34 && !sets.some(set =>
        set.length === size && set.every((value, index) => value === packet[at + index]))) {
        throw new VideoInputError('VIDEO_HEVC_UNSUPPORTED')
      }
      at += size
    }
    if (!slice) throw new VideoInputError('VIDEO_DECODE_FAILED')
  }
}

export async function admitHtmlVideo(track: InputVideoTrack, config: VideoDecoderConfig,
  trigger: FallbackTrigger, inspection: VideoInspection, fileSize: number, check: () => void): Promise<HtmlAdmission> {
  const { codedWidth, codedHeight, timeResolution, visibleStartTicks, visibleEndTicks, rotation, flip } = inspection
  // Reject transforms whose application by the browser cannot be checked by
  // comparing oriented dimensions, and negative/preroll edits with an ambiguous DOM origin.
  if (flip || ![0, 90, 270].includes(rotation) || (rotation && codedWidth === codedHeight)
    || inspection.firstPacketTimestamp < 0) throw new VideoInputError('VIDEO_TIMELINE_UNSUPPORTED')
  const sink = new EncodedPacketSink(track)
  const frames: HtmlAdmission['frames'] = []
  let bytes = 0
  // Bound allocations before asking for payloads. No prefetch of packet bodies.
  const meta = { metadataOnly: true }
  for (let p = await sink.getFirstPacket(meta); p; p = await sink.getNextPacket(p, meta)) {
    check()
    bytes += p.byteLength
    if (!Number.isSafeInteger(p.byteLength) || p.byteLength < 1 || bytes > fileSize
      || p.byteLength > limits.maxReadChunk || frames.length >= limits.maxObservedSamples
      || (frames.length + 1) * codedWidth * codedHeight > limits.maxObservedSourcePixels) {
      throw new VideoInputError('VIDEO_SOURCE_LIMIT')
    }
    const start = Math.round(p.timestamp * timeResolution)
    const end = start + Math.round(p.duration * timeResolution)
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end <= start) {
      throw new VideoInputError('VIDEO_TIMELINE_UNSUPPORTED')
    }
    frames.push({ start, end, key: false })
  }
  const verify = packetValidator(config)
  const full = { verifyKeyPackets: true }
  let index = 0
  for (let p = await sink.getFirstPacket(full); p; p = await sink.getNextPacket(p, full)) {
    check()
    const frame = frames[index++]
    if (!frame || frame.start !== Math.round(p.timestamp * timeResolution) || p.data.length !== p.byteLength) {
      throw new VideoInputError('VIDEO_DECODE_FAILED')
    }
    verify(p.data)
    frame.key = p.type === 'key'
  }
  frames.sort((a, b) => a.start - b.start)
  if (index !== frames.length || frames[0]?.start !== visibleStartTicks || !frames[0].key
    || frames.at(-1)!.end < visibleEndTicks || frames.some((f, i) => i && frames[i - 1]!.start >= f.start)) {
    throw new VideoInputError('VIDEO_TIMELINE_UNSUPPORTED')
  }
  return { trigger, inspection, frames }
}
