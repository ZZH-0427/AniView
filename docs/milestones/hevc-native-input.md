# Conditional HEVC input for video conversion

**Development branch, unreleased.** The published v0.3.0 video inputs remain
MP4/H.264 and WebM/VP9 profile 0. This work adds limited MP4/H.265 input for
GIF, Animated WebP and APNG. Audio is ignored. Files and frames stay local.

## Routing and limits

- Require a secure context and Worker WebCodecs. Check the selected MP4
  description (`hvc1` or `hev1`), hvcC, parameter sets, geometry and color.
  Only opaque Main 8-bit 4:2:0 SDR is in scope. Use the decoder configuration
  returned by Mediabunny, even when its codec prefix differs from the MP4 tag.
- Try WebCodecs first. On a local file with one video track, an unsupported
  configuration, specific startup failures or zero output may qualify for
  HTML video. Query exceptions, decode errors, cancellation, deadlines,
  resource limits and failure after usable output do not qualify.
  The source Worker must shut down cleanly first. Only the same file selection
  can reuse a successful admission. No software HEVC decoder was added.
- HTML video needs matching presentation callbacks and readable Canvas pixels.
  P4R3 uses low smoothing after resize because high smoothing returned fully
  transparent pixels on the tested Quark device. Dark or green frames can
  trigger conservative rejection. Timing, transform and native playback
  restrictions can also rule out an otherwise playable file.
- Both paths use the same sampling grid and one transferred RGBA frame per
  encoder acknowledgement. The result is decoded and checked before preview
  and download. Identical WebP frames may merge. Limits remain in
  [the source model](../../src/video-source/model.ts). DOM fallback also
  bounds the whole track to 1,800 samples, 622,080,000 source pixels and
  1 MiB per packet. Application counters cannot measure all native or GPU work.

## Evidence by build

**P4R3 and P4 device closeout, passed for the original scope.** The original
development manifest SHA-256 was
`467ef81c12930567fbcde80474d5642ddc02c3075b32251f0747fa98dccae2c3`.
The user tested the same seven-second HEVC source on Android.

| Browser and route | Output | Clip and FPS | Sampled / read back | Size and duration |
| --- | --- | --- | --- | --- |
| Quark, HTML video | WebP (P4R3) | 0.2–1.2 s at 10 | 10 / 10 | 248×320, 1,000 ms |
| Quark, HTML video | GIF | 0.2–1.2 s at 10 | 10 / 10 | 248×320, 1,000 ms |
| Quark, HTML video | APNG | 0–5 s at 15 | 75 / 75 | 372×480, 4,999.975 ms |
| Edge, WebCodecs | WebP | 0–5 s at 15 | 75 / 75 | 372×480, 5,000 ms |

The user accepted both 75-frame runs in place of the proposed 50-frame runs.
The exact 10 FPS, five-second grid was not tested. Quark used two seeks and
74 forward steps for the long clip. The user cancelled during processing and
reran with unchanged settings. Edge used the native route with 151 samples
acquired and closed. Preview, download and reopening were confirmed. The two
long-run Home snapshots each reported 10 Workers started and terminated,
zero applicable active counts and zero cleanup errors. Pixel checks were
sampled. The original baseline had 1,332 passing tests in 99 files.

**Review build, 2026-12-22.** The review tightened MP4 description checks,
in-band parameter-set matching on submitted packets, startup versus decode
errors and Canvas dimensions. Replacing a source clears stale counts, and
recreating an HTML preview invalidates the old trim cursor. ESLint,
TypeScript, 1,339 tests in 99 files, the production build and 22 desktop
video checks passed. Controlled decoder and AVC-backed Canvas tests covered
both routes and all three outputs. The installed Windows Edge failed to decode
the synthetic HEVC clip and recovered on H.264. No new Android run was made.

Before release, recheck a Quark fallback with cancel, retry and the trim cursor,
and an Edge native conversion on the reviewed build. Confirm output and Home
cleanup. The earlier device results apply to the earlier assets. Other devices
and HEVC variants remain unverified.

## Maintenance

[The HEVC adapter](../../src/video-source/hevc-dequeue.ts) relies on the
internal `VideoSampleSink._createDecoder` boundary in Mediabunny 1.65.0.
Recheck the factory, packet submission, queue and error paths on any upgrade.
The optional `node tools/video-source/hevc-trace.mjs` builds a separate
preparation trace under a fresh ignored directory. Its instrumented modules
and local diagnostics are excluded from the application build.

The [synthetic fixture](../../tests/fixtures/video/hevc-main.mp4) contains
12 generated frames and no personal media. FFmpeg 7.1 (Gyan essentials,
libx265) reproduced all 3,173 bytes locally, SHA-256
`3e7901b5bd4142597004bd1a7a66508505a3560c886190b528a76212992d75e0`.
Run the following in a scratch directory. Other encoder builds can differ.

```sh
ffmpeg -v error -f lavfi -i testsrc2=size=64x48:rate=10:duration=1.2 -an \
  -c:v libx265 -preset medium -crf 28 -pix_fmt yuv420p \
  -x265-params log-level=error:info=0:keyint=10:bframes=2:pools=none:frame-threads=1:colorprim=bt709:transfer=bt709:colormatrix=bt709 \
  -color_primaries bt709 -color_trc bt709 -colorspace bt709 -color_range tv \
  -tag:v hvc1 -video_track_timescale 90000 -movflags +faststart -n hevc-main.mp4
```
