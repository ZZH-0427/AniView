import { VIDEO_INPUT_LIMITS as limits, VideoInputError, type HtmlAdmission, type SamplingPlan } from './model'
import { presentationUs } from './presentation-sampler'
import { frameTime } from './sampling-plan'

/** Use the same rounded µs comparison as PresentationSampler. Seek inside the
 * selected frame, but match rVFC to its PTS, not the requested grid time. */
export function htmlTarget({ inspection: info, frames }: HtmlAdmission, timeUs: number) {
  const resolution = info.timeResolution, origin = BigInt(info.visibleStartTicks)
  const query = BigInt(timeUs)
  let lo = 0, hi = frames.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (presentationUs(BigInt(frames[mid]!.start), origin, resolution) <= query) lo = mid + 1
    else hi = mid
  }
  const index = lo - 1, frame = frames[index]
  if (!frame) throw new VideoInputError('VIDEO_TIMELINE_UNSUPPORTED')
  const end = Math.min(frames[lo]?.start ?? Infinity, frame.end, info.visibleEndTicks)
  if (end <= frame.start || presentationUs(BigInt(end), origin, resolution) <= query) {
    throw new VideoInputError('VIDEO_TIMELINE_UNSUPPORTED')
  }
  let key = index
  while (key > 0 && !frames[key]!.key) key--
  const expected = frame.start / resolution, until = end / resolution
  const seek = (expected + until) / 2
  const preroll = seek - frames[key]!.start / resolution
  if (!frames[key]!.key || preroll > limits.maxPrerollSeconds) throw new VideoInputError('VIDEO_PREROLL_LIMIT')
  // Allow rounding to a clock tick or a microsecond, strictly below half
  // the distance to either neighbour. Ambiguous callbacks fail closed.
  const gap = Math.min(end - frame.start, frame.start - (frames[index - 1]?.start ?? -Infinity))
  const tolerance = Math.min(Math.max(1, Math.ceil(1e6 / resolution)) / 1e6, gap / resolution / 3)
  return { index, seek, expected, until, tolerance, preroll, distance: index - key + 1 }
}
export type HtmlTarget = ReturnType<typeof htmlTarget>

/** A separate seek for every output can repeatedly decode the same GOP.
 * Estimate that cost before starting the encoder. Actual observed work is
 * independently capped in both modes. */
export function preferForward(admission: HtmlAdmission, plan: SamplingPlan) {
  let cost = 0, previous = -1
  for (let i = 0; i < plan.frameCount; i++) {
    const point = htmlTarget(admission, frameTime(plan, i).timeUs)
    if (point.index !== previous) cost += point.distance
    previous = point.index
  }
  const { codedWidth, codedHeight } = admission.inspection
  return cost > limits.maxObservedSamples || cost * codedWidth * codedHeight > limits.maxObservedSourcePixels
}
