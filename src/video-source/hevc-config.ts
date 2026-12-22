interface Bounds { maxCodedSide: number; maxCodedPixels: number; maxReadChunk: number }

/** Read only parameter-set fields needed for admission, never image data. */
class ParameterBits {
  private offset = 0
  private readonly rbsp: Uint8Array
  constructor(nal: Uint8Array) {
    // Each hvcC NAL has a 16-bit length. Strip the header and emulation-prevention bytes.
    const bytes = new Uint8Array(nal.length - 2)
    let length = 0
    for (let i = 2; i < nal.length; i++) {
      if (nal[i] === 3 && nal[i - 1] === 0 && nal[i - 2] === 0) {
        if (i + 1 === nal.length || nal[i + 1]! > 3) throw new RangeError()
        continue
      }
      bytes[length++] = nal[i]!
    }
    this.rbsp = bytes.subarray(0, length)
  }
  read(count: number) {
    if (this.offset + count > this.rbsp.length * 8) throw new RangeError()
    let result = 0
    for (let i = 0; i < count; i++) {
      const bit = this.offset++
      result = result * 2 + ((this.rbsp[bit >> 3]! >> (7 - (bit & 7))) & 1)
    }
    return result
  }
  ue() {
    let zeros = 0
    while (!this.read(1)) if (++zeros > 16) throw new RangeError()
    return 2 ** zeros - 1 + this.read(zeros)
  }
}

// Walk the bounded reference tables to reach VUI. Unrecognized syntax must not
// allow an MP4 colr box to hide contradictory HDR or bit-depth information.
function skipReferences(bits: ParameterBits) {
  const count = bits.ue()
  if (count > 64) throw new RangeError()
  let previous = 0
  for (let i = 0; i < count; i++) {
    if (i && bits.read(1)) {
      bits.read(1); bits.ue()
      let next = 0
      for (let j = 0; j <= previous; j++) if (bits.read(1) || bits.read(1)) next++
      previous = next
    } else {
      previous = bits.ue() + bits.ue()
      if (previous > 16) throw new RangeError()
      for (let j = 0; j < previous; j++) { bits.ue(); bits.read(1) }
    }
    if (previous > 16) throw new RangeError()
  }
}

const yuv: Readonly<Record<number, string>> = { 1: 'bt709', 5: 'bt470bg', 6: 'smpte170m' }
const sdr: Readonly<Record<number, string>> = { 1: 'bt709', 6: 'smpte170m', 13: 'iec61966-2-1' }

function readProfile(bits: ParameterBits, header: Uint8Array, vps: boolean) {
  if (vps) {
    bits.read(2) // base layer flags
    if (bits.read(6) !== 0) throw new RangeError() // multilayer video is outside P1
  }
  const layers = bits.read(3)
  if (layers > 6 || (!bits.read(1) && !layers)) throw new RangeError()
  if (vps && bits.read(16) !== 0xffff) throw new RangeError()
  // P1 accepts a single consistent profile/tier/level across the configuration.
  for (let i = 1; i <= 12; i++) if (bits.read(8) !== header[i]) throw new RangeError()
  const flags = Array.from({ length: layers }, () => bits.read(2))
  if (layers) bits.read((8 - layers) * 2)
  for (const flag of flags) {
    if (flag & 2) for (let i = 1; i <= 11; i++) if (bits.read(8) !== header[i]) throw new RangeError()
    if (flag & 1) bits.read(8)
  }
  return layers
}

function matchesSps(bits: ParameterBits, config: VideoDecoderConfig, bounds: Bounds, layers: number) {
  if (bits.ue() !== 1) return false // 4:2:0
  const width = bits.ue(), height = bits.ue()
  if (Math.max(width, height) > bounds.maxCodedSide || width * height > bounds.maxCodedPixels) return false
  let cropX = 0, cropY = 0
  if (bits.read(1)) {
    cropX = 2 * (bits.ue() + bits.ue())
    cropY = 2 * (bits.ue() + bits.ue())
  }
  if (width - cropX !== config.codedWidth || height - cropY !== config.codedHeight
    || bits.ue() !== 0 || bits.ue() !== 0) return false // luma/chroma depth minus 8
  const pocBits = 4 + bits.ue()
  if (pocBits > 16) return false
  for (let i = bits.read(1) ? 0 : layers; i <= layers; i++) {
    bits.ue(); bits.ue(); bits.ue()
  }
  for (let i = 0; i < 6; i++) bits.ue() // block and transform sizes
  if (bits.read(1) && bits.read(1)) return false // custom scaling lists outside P1
  bits.read(2)
  if (bits.read(1)) { bits.read(8); bits.ue(); bits.ue(); bits.read(1) }
  skipReferences(bits)
  if (bits.read(1)) {
    const count = bits.ue()
    if (count > 32) return false
    for (let i = 0; i < count; i++) bits.read(pocBits + 1)
  }
  bits.read(2)
  if (!bits.read(1)) return true // no VUI, require explicit container color below
  if (bits.read(1) && bits.read(8) === 255) bits.read(32)
  if (bits.read(1)) bits.read(1)
  if (!bits.read(1)) return true
  bits.read(3)
  if (!!bits.read(1) !== config.colorSpace?.fullRange) return false
  return !bits.read(1) || (yuv[bits.read(8)] === config.colorSpace.primaries
    && sdr[bits.read(8)] === config.colorSpace.transfer && yuv[bits.read(8)] === config.colorSpace.matrix)
}

function matchesRecord(bytes: Uint8Array, config: VideoDecoderConfig, bounds: Bounds) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  // The high bits of chromaFormat / bitDepthMinus8 are reserved ones.
  if (bytes.length < 23 || bytes[0] !== 1 || (bytes[1]! & 0xdf) !== 1 || !bytes[12]
    || (bytes[13]! & 0xf0) !== 0xf0 || (bytes[15]! & 0xfc) !== 0xfc
    || bytes[16] !== 0xfd || bytes[17] !== 0xf8 || bytes[18] !== 0xf8 || (bytes[21]! & 3) === 2) return false

  // Mediabunny 1.65 can report an hev1 codec string for an hvc1 entry.
  // Check the fields against hvcC, never rewrite the decoder configuration.
  const [tag, profile, compatibility, level, ...constraints] = config.codec.split('.')
  const flags = view.getUint32(2)
  let reversed = 0
  for (let i = 0; i < 32; i++) reversed = 2 * reversed + ((flags >>> i) & 1)
  if ((tag !== 'hvc1' && tag !== 'hev1') || profile !== '1' || !/^[\da-f]{1,8}$/i.test(compatibility ?? '')
    || Number.parseInt(compatibility!, 16) !== reversed || level !== ((bytes[1]! & 32) ? 'H' : 'L') + bytes[12]
    || constraints.length > 6 || constraints.some(x => !/^[\da-f]{1,2}$/i.test(x))) return false
  for (let i = 0; i < 6; i++) if (Number.parseInt(constraints[i] ?? '0', 16) !== bytes[6 + i]) return false

  let at = 23
  // Repeated parameter sets are common. Check every declared reference, even
  // when more than one sequence is present, without retaining copies of NALs.
  const vpsIds = new Set<number>(), spsIds = new Set<number>()
  const requiredVps = new Set<number>(), requiredSps = new Set<number>()
  for (let i = 0; i < bytes[22]!; i++) {
    const array = view.getUint8(at++), type = array & 63
    const count = view.getUint16(at); at += 2
    if (!count || (array & 64) || ![32, 33, 34, 39, 40].includes(type)) return false
    for (let j = 0; j < count; j++) {
      const size = view.getUint16(at); at += 2
      if (size < 3 || at + size > bytes.length || bytes[at] !== type * 2 || bytes[at + 1] !== 1) return false
      if (type === 32 || type === 33) {
        const bits = new ParameterBits(bytes.subarray(at, at + size))
        const vpsId = bits.read(4)
        const layers = readProfile(bits, bytes, type === 32)
        if (type === 32) vpsIds.add(vpsId)
        else {
          const spsId = bits.ue()
          if (spsId > 15 || !matchesSps(bits, config, bounds, layers)) return false
          spsIds.add(spsId)
          requiredVps.add(vpsId)
        }
      } else if (type === 34) {
        const bits = new ParameterBits(bytes.subarray(at, at + size))
        if (bits.ue() > 63) return false
        const spsId = bits.ue()
        if (spsId > 15) return false
        requiredSps.add(spsId)
      }
      at += size
    }
  }
  return at === bytes.length && requiredSps.size > 0 && [...requiredSps].every(id => spsIds.has(id))
    && [...requiredVps].every(id => vpsIds.has(id))
}

export function supportsHevcInput(entry: unknown, config: VideoDecoderConfig, bounds: Bounds) {
  const { description, colorSpace: color } = config
  if ((entry !== 'hvc1' && entry !== 'hev1') || !description || description.byteLength > bounds.maxReadChunk
    || !config.codedWidth || !config.codedHeight
    || !color?.primaries || !Object.values(yuv).includes(color.primaries)
    || !color.matrix || !Object.values(yuv).includes(color.matrix)
    || !color.transfer || !Object.values(sdr).includes(color.transfer) || typeof color.fullRange !== 'boolean') return false
  try {
    return matchesRecord(ArrayBuffer.isView(description)
      ? new Uint8Array(description.buffer, description.byteOffset, description.byteLength)
      : new Uint8Array(description), config, bounds)
  } catch (error) {
    if (!(error instanceof RangeError || error instanceof TypeError)) throw error
    return false // truncated arrays, invalid lengths or unreadable SPS
  }
}
