import type { HtmlTarget } from './html-timeline'

type Failure = 'CANVAS_DRAW_EXCEPTION' | 'CANVAS_READBACK_EXCEPTION' | 'INVALID_IMAGE_DIMENSIONS'
  | 'INVALID_RGBA_LENGTH' | 'INVALID_RGBA_BUFFER' | 'RGBA_ALPHA_INVALID' | 'RGBA_ALL_TRANSPARENT'
  | 'RGBA_DARK_OR_BLACK' | 'RGBA_UNEXPECTED_CONTENT' | 'STALE_PRESENTATION' | 'TIMESTAMP_MISMATCH'
  | 'VIDEO_NOT_READY' | 'FRAME_CALLBACK_TIMEOUT' | 'SEEK_TIMEOUT' | 'UNKNOWN'

// One replaceable observation. Never retain a frame, the media element, URLs or exception text.
export function pixelObservation(point: HtmlTarget, requestedUs: number, stage: 'probe' | 'sample') {
  return {
    version: 'p4r3-1', operationStage: stage, requestedUs,
    sampleIndex: null as number | null, imageSmoothingQuality: null as ImageSmoothingQuality | null,
    requestedTimestamp: point.seek as number | null, targetMediaTime: point.expected,
    actualFrameMediaTime: null as number | null, matchingToleranceUs: point.tolerance * 1e6,
    callbackSequence: 0, presentedFrames: null as number | null, freshCallback: false,
    matched: false, reused: false, playingObserved: false,
    videoReadyState: 0, videoPaused: false, videoSeeking: false, videoCurrentTime: 0,
    videoWidth: 0, videoHeight: 0, canvasWidth: 0, canvasHeight: 0,
    imageWidth: null as number | null, imageHeight: null as number | null,
    dimensionsMatch: null as boolean | null,
    drawCompleted: false, canvasReadbackSucceeded: false, readbackMs: null as number | null,
    rgbaLength: null as number | null, lengthMatches: null as boolean | null,
    checked: 0, alphaMin: null as number | null, alphaMax: null as number | null,
    alphaZeroCount: 0, alphaNonOpaqueCount: 0, rgbMin: null as number | null, rgbMax: null as number | null,
    failureOperation: null as string | null, failureCondition: null as Failure | null,
    exceptionName: null as string | null,
  }
}
export type PixelObservation = ReturnType<typeof pixelObservation>

export function captureVideo(probe: PixelObservation, video: HTMLVideoElement, playing: boolean) {
  probe.videoReadyState = video.readyState
  probe.videoPaused = video.paused
  probe.videoSeeking = video.seeking
  probe.videoCurrentTime = video.currentTime
  probe.videoWidth = video.videoWidth
  probe.videoHeight = video.videoHeight
  probe.playingObserved = playing
}

export function recordFailure(probe: PixelObservation | undefined, operation: string, reason: Failure, cause?: unknown) {
  if (!probe || probe.failureCondition) return
  probe.failureOperation = operation
  probe.failureCondition = reason
  if (cause !== undefined) {
    const name = cause instanceof Error || cause instanceof DOMException ? cause.name : ''
    probe.exceptionName = ['SecurityError', 'IndexSizeError', 'InvalidStateError', 'NotSupportedError',
      'TypeError', 'RangeError', 'AbortError', 'OperationError'].includes(name) ? name : 'Other'
  }
}

// Report the same <= 4096 sentinel positions the original guard considers.
// A dark observation describes the sampled surface, not the cause or validity of the source.
export function describePixels(probe: PixelObservation, data: Uint8ClampedArray, stride: number) {
  let lo = 255, hi = 0, min = 255, max = 0
  for (let i = 0; i < data.length; i += stride) {
    const r = data[i]!, g = data[i + 1]!, b = data[i + 2]!, a = data[i + 3]!
    lo = Math.min(lo, a)
    hi = Math.max(hi, a)
    min = Math.min(min, r, g, b)
    max = Math.max(max, r, g, b)
    if (a === 0) probe.alphaZeroCount++
    if (a !== 255) probe.alphaNonOpaqueCount++
    probe.checked++
  }
  probe.alphaMin = lo
  probe.alphaMax = hi
  probe.rgbMin = min
  probe.rgbMax = max
}
