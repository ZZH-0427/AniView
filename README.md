# AniView

A browser application for viewing, creating and converting animated media.
Images, videos and archive entries are processed **locally on your device**.

**[Open AniView](https://zzh-0427.github.io/AniView/)** ·
[Releases](https://github.com/ZZH-0427/AniView/releases) ·
[V0.4.0 release notes](docs/releases/v0.4.0-release-notes.md)

This README describes the **v0.4.0 feature set**.

## Supported workflows

| Input | View / preview | Create or convert |
| --- | --- | --- |
| JPEG/JPG, PNG, static WebP | Static Canvas viewer | Create animation input: generate GIF, Animated WebP or APNG |
| GIF, Animated WebP, APNG | Application-controlled Canvas animation | Convert to either other animated-image format, or MP4/H.264 |
| MP4/H.264 | Native source preview, when supported | GIF, Animated WebP or APNG |
| MP4/HEVC (H.265), subject to browser and file compatibility | Native source preview, when supported | GIF, Animated WebP or APNG |
| WebM/VP9 profile 0 | Native source preview, when supported | GIF, Animated WebP or APNG |
| ZIP, including ZipCrypto and WinZIP AES-128/192/256 | Browse supported image entries | Open an entry in the normal viewer/conversion workflow |
| Single-file RAR4, RAR5, 7z | Bounded, read-only image browsing | Existing viewer/conversion workflow after selected-entry verification |

Format detection inspects file signatures and container metadata. A system picker
showing other file types does not make them supported. APNG commonly uses `.png`.

## View images and archives

Choose images from the device picker, or drag images onto the desktop app. Multiple
selection creates a temporary list with Previous/Next File, append, remove and
clear controls. The mobile picker and its gallery, albums, directories and Camera
entry depend on the browser and OS.

Animations open paused. Play/Pause, Replay and Previous/Next Frame provide
playback and frame inspection; static images omit animation controls. Use Fit,
1:1, zoom, pan, pinch and double-tap, plus fullscreen where supported. Frame changes
preserve the view; changing files restores Fit. The player uses bounded frame
retention rather than retaining every decoded frame.

Open an archive to browse without extracting it manually. Metadata is read first
and the selected entry is extracted on demand. Ordinary ZIP, traditional ZipCrypto
and WinZIP AES-128/192/256 continue to use zip.js 2.23.0. RAR/7z use a separate,
lazy-loaded bounded SevenZip Worker. A password may be needed before an encrypted
directory can be listed or before a selected encrypted image can be opened.
Passwords stay in the current archive session and are dropped on close or
replacement. Some encrypted failures cannot distinguish an incorrect password
from damaged data; the error states that uncertainty.

RAR/7z solid archives are processed within resource limits; later entries may
require decoding earlier data. There is no constant-time random-access promise.
Only one verified plaintext entry is cached. Cancel terminates the extended
Worker and reopens the source for a later retry. Multi-volume archives, SFX
compatibility guarantees, nested expansion and archive writing are excluded.
Other archive formats are rejected. Removing an item never deletes the source.

## Create animation

Add **2–200 static JPEG/PNG/WebP images**, reorder or remove them, set a shared
frame duration and loop count, choose GIF, Animated WebP or APNG, then generate.
Preview uses the shared viewer;
returning from Preview preserves the list, settings and result. Download saves a
local file with a distinct name for each download request.

All three targets consume the same bounded **canonical RGBA frame stream**.
Animated WebP and APNG are generated directly from the static sources, without a
GIF intermediate. GIF has a 256-color palette, binary transparency, no dithering
and centisecond timing; converting it later cannot recover colors or alpha
discarded during GIF creation.

## Convert animation and video

From an animated image, choose **More → Convert animation**. GIF, Animated WebP
and APNG can convert to either of the other two formats. Results have Preview,
Back and Download controls; returning to the source preserves file/ZIP navigation.

MP4 export uses browser-provided H.264 encoding in a secure context. It exports
**one animation cycle, without audio**, composites transparency onto white, and
uses lossy video compression. Odd dimensions receive white padding to even
dimensions, without cropping or stretching.

**Convert video** accepts MP4/H.264, WebM/VP9 profile 0 and compatible
MP4/HEVC (H.265) files. Video must be opaque, 8-bit SDR. Audio is ignored.
Choose the interval, an FPS and size preset, and GIF, Animated WebP or APNG.
Preview the result before downloading. Output is never upscaled and is
limited to 150 samples, 30 seconds and a 720-pixel long side. Additional
workload limits apply. Identical WebP frames may merge.

**HEVC compatibility.** Only Main profile, 8-bit 4:2:0 SDR in MP4
(`hvc1` or `hev1`) is eligible. AniView tries WebCodecs first. If the
configuration is unsupported, certain startup checks fail or no frames
arrive, a file with one video track may qualify for automatic fallback
to the browser's HTML video element. Keep the page in the foreground.
Fallback requires accurate frame callbacks and readable Canvas pixels.
A video that plays on your device can still fail conversion.

Cancel releases the active job and permits another attempt. Lists, selected files
and generated results are temporary memory state: a full page reload returns to
Home and does not restore media or results. Downloads are managed by the browser;
some Android browsers save to Downloads without adding the file to the gallery.

## Language and privacy

The interface supports **English / 简体中文**. A saved language choice takes
priority; otherwise browser language selects the initial locale, with English as
fallback. Browser-native pickers, video controls and downloads follow browser/OS
language. Switching the app language preserves the active workspace.

AniView has no media-upload backend, account system, analytics or diagnostic
upload. Application assets are downloaded from the hosting site. Selected file
bytes, decoded frames, ZIP contents and output media remain local. Only the UI
language preference is saved in local storage; media is not persisted there.
Optional `?debug=1` diagnostics are local and initially collapsed. They do not
relax resource limits; ordinary pages omit diagnostics.

## Browser requirements and validation

The viewer requires local File/Blob APIs, Canvas 2D, Pointer Events,
ResizeObserver, AbortController and animation-frame scheduling. Animation/ZIP
processing uses module Web Workers. Animated WebP requires WebAssembly; static
images and APNG need relevant ImageBitmap/OffscreenCanvas support. APNG encoding
requires Worker-side `CompressionStream('deflate')`. Fullscreen is optional.

Video conversion additionally requires a **secure context** (HTTPS or trusted
localhost), usable Worker WebCodecs and browser/OS codec support. Source preview
and output encoding support are detected separately; API presence alone does not
guarantee a particular file is supported. Unsupported capabilities receive a
compatibility message.

On the tested Android device, Edge converted HEVC through WebCodecs
and Quark used HTML video fallback. The tested Windows Edge setup could
not decode the HEVC sample. Other files, devices and browser versions
can behave differently. See the [HEVC test record](docs/milestones/hevc-native-input.md)
and the [earlier Android RC checks](docs/milestones/milestone-m10e-android-rc-validation.md).
Application counters do not measure all browser, native or GPU memory.

## Processing limits

| Workflow | Principal limits |
| --- | --- |
| Image viewing | 64 MiB encoded image; static images up to 4,194,304 pixels and 16,384 pixels per edge |
| Display Canvas | 8,192 pixels per edge; 16,777,216 backing pixels |
| Viewing list / ZIP | 1,000 images; ZIP 512 MiB encoded, 10,000 entries, 64 MiB per uncompressed entry |
| RAR / 7z | 15 MiB archive; 4 MiB selected output; recognized dictionaries up to 4 MiB; 1,000 entries; 1,024 UTF-16 code units per path / 131,072 total; 15-second operation deadline |
| Static images → GIF / Animated WebP / APNG | 2–200 images; 16 MiB combined source; 2,048 pixels per side, 4,194,304 pixels per frame; 15,360,000 total frame-pixels; 64 MiB encoded output |
| Animation conversion / MP4 | Up to 200 frames; 2,048 pixels per side, 4,194,304 pixels per frame; 15,360,000 total frame-pixels; source/output each 64 MiB; MP4 duration up to 30 seconds |
| Video → animation | Source/output each 64 MiB; coded side up to 2,048 and coded pixels up to 2,073,600; output long side up to 720; 150 sampled frames; 30 seconds selected; 15,360,000 output frame-pixels |

Archive ratios, observed video decode work, deadlines and decoder memory have
additional guards. Supported files can still exceed a device's available memory.
RAR/7z use an initial 16 MiB WASM linear memory with a compiled 64 MiB maximum;
this bounds that linear memory, not the whole browser tab. Header/dictionary
preflight is incomplete for some inputs; hard runtime bounds remain the fallback.
Viewer/archive details remain in the [viewer limit reference](docs/releases/v0.1.0-limits.md);
the [video source model](src/video-source/model.ts) defines video input limits.

## Development

Use **Node.js 24 LTS** and **npm**. `.nvmrc`, package engines and Actions agree.

```sh
npm ci
npm run dev
```

Open the Vite URL, normally `http://localhost:5173/AniView/`. Keep the
development server on loopback. Never expose it over a network or tunnel.

```sh
npm run lint
npm run typecheck
npm run test
npm run build
npm run test:browser
npm run test:release-ui
npm run preview
```

Browser checks use installed Edge on Windows or Chrome on Linux; `BROWSER_PATH`
selects an installed executable. The harness downloads no browser. `test:watch`,
`test:stress` and `test:soak` are also available. Generated media stays outside
the production artifact. Vite development uses HMR and may reload after a mobile
background WebSocket disconnect; use a production build/preview for lifecycle
acceptance.

Vite base is **`/AniView/`**. GitHub Actions validates clean installation, lint,
types, tests, build and browser regressions. Pushes to `main`, or manual workflow
runs on `main`, deploy through official Pages actions. Pull requests validate
only; release branches and tags do not automatically deploy. `dist/` is generated
and not committed. Architecture and working rules: [PLAN.md](PLAN.md),
[AGENTS.md](AGENTS.md).

## Licensing

AniView's own code remains **UNLICENSED**, with `private: true` and no root
LICENSE granting reuse, modification or redistribution rights. Third-party
licenses apply to their respective components and do not license AniView itself.

Components include libwebp/Emscripten, apng-js, omggif, gifenc, zip.js, React,
React DOM and unmodified **Mediabunny 1.65.0 (MPL-2.0)**. See
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md),
[retained license texts](third_party/licenses/) and the
[deployed notice collection](https://zzh-0427.github.io/AniView/third-party-notices.txt).
Corresponding MPL source is linked there. Browser/OS H.264 or HEVC codec availability
does not constitute a patent license grant from AniView.
The bounded SevenZip component uses 7-Zip 26.05 with selected 26.06 RAR3/InBuffer
security fixes and RAR4 raw-filename validation, built with Emscripten 6.0.13.
It has separate LGPL/unRAR and runtime notices,
exact source/build materials and replacement instructions under
[`public/vendor/sevenzip/`](public/vendor/sevenzip/). This is an engineering
redistribution assessment, not legal clearance or an AniView license grant.

## Deferred work

Multi-volume archives, SFX compatibility guarantees, archive creation, automatic
recursive archive browsing, advanced animation editing, further free-form
FPS/resolution controls and additional languages are deferred. Existing video
trim/FPS/resolution presets remain available. No release date is promised for
these enhancements.
