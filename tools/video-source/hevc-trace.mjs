// Developer-only preparation trace. Each run has its own ignored directory. The ordinary Vite config never imports this plugin.
// Instrument call sites in the Worker bundle, not the device's API/prototypes.
import { build } from 'vite'
import { readFile, writeFile, mkdir, mkdtemp } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { resolve } from 'node:path'
import assert from 'node:assert/strict'

const root = resolve('.tools/hevc-trace')
await mkdir(root, { recursive: true })
const run = await mkdtemp(resolve(root, 'run-'))
const output = resolve(run, 'preview')
const source = resolve(run, 'local-source')
const helper = resolve('src/spikes/video-source/hevc-trace.ts')
const media = 'node_modules/mediabunny/dist/modules/src/'
const upstream = new Map([
  ['media-sink.js', '69e7fd25ef7fc583b2289a74d0f94d275c9f079d1ec2971ebc4931028173fa47'],
  ['input-track.js', 'a0c4e5371e9621a311207575631610439aeef235447ad3c34e4bbb18c1839c6e'],
])
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const copies = new Map()
const hooked = new Set()
const wrapper = "import { trace as avTrace } from 'aniview-hevc-trace'\n"

function instrumentation() {
  return {
    name: 'hevc-prepare-only',
    enforce: 'pre',
    resolveId(id) { if (id === 'aniview-hevc-trace') return helper },
    transform(code, id) {
      const path = id.replaceAll('\\', '/').split('?')[0]
      const file = path.split('/').at(-1)
      // Match each site exactly once. The published modules are pinned below.
      function replace(before, after) {
        assert.equal(code.split(before).length, 2, 'Unexpected trace site: ' + before)
        code = code.replace(before, () => after)
      }
      if (path.endsWith('/src/video-source/video-source.ts')) {
        replace('await VideoDecoder.isConfigSupported(config)', "await avTrace.query('query',config)")
        replace('const sink=new VideoSampleSink(track)', "const sink=avTrace.call('new VideoSampleSink',()=>new VideoSampleSink(track))")
        replace('iterator=sink.samples(start,end)', "iterator=avTrace.call('VideoSampleSink.samples',()=>sink.samples(start,end))")
        replace('try{result=await iterator.next()}', "try{result=await avTrace.wait('iterator.next',()=>iterator.next())}")
      } else if (path.endsWith('/src/video-source/hevc-dequeue.ts')) {
        replace('const adapter = withDequeue(decoder, onCloseError)', 'avTrace.adapted(decoder);const adapter = withDequeue(decoder, onCloseError)')
        replace("if (decoder.state !== 'closed') decoder.close()", "if (decoder.state !== 'closed') {decoder.close();avTrace.closed(true)}")
        replace('pending = queueSize()', 'pending = queueSize();avTrace.queue(pending)')
        replace('if (size < pending) notify?.()', 'if (size < pending) {avTrace.woke();notify?.()}')
      } else if (path.endsWith('/src/video-source/source.worker.ts')) {
        replace('return {...metrics,evidence:', 'return {...metrics,hevcTrace:avTrace.snapshot(),evidence:')
      } else if (path.endsWith('/' + media + 'input-track.js')) {
        replace('await VideoDecoder.isConfigSupported(decoderConfig)', "await avTrace.query('sinkQuery', decoderConfig)")
      } else if (path.endsWith('/' + media + 'media-sink.js')) {
        // Capture the original callback exception before the upstream stack assignment.
        replace('this.decoder = new VideoDecoder({', 'this.decoder = avTrace.construct(this.decoderConfig, () => new VideoDecoder({')
        replace('colorHandler(this.copyFrameIfNeeded(frame));', 'avTrace.output(); colorHandler(this.copyFrameIfNeeded(frame));')
        const start = code.indexOf('this.decoder = avTrace.construct')
        const end = code.indexOf('this.decoder.configure(this.decoderConfig);', start)
        assert(start >= 0 && end > start)
        const setup = code.slice(start, end)
        const observed = setup
          .replace('this.onError(error);', "avTrace.capture('VideoDecoder.output', 'output-callback', error); this.onError(error);")
          .replace('error.stack = stack;', "avTrace.capture('VideoDecoder.error', 'decoder-error-callback', error); error.stack = stack;")
          .replace(/}\);\s+this\.decoder\.addEventListener\('dequeue',/, "}));\n            avTrace.call('VideoDecoder.addEventListener(dequeue)', () => this.decoder.addEventListener('dequeue',")
          .replace(/}\);\s*$/, '}));\n            ')
        assert(observed.includes('decoder-error-callback') && observed.includes('output-callback') && observed.includes('addEventListener(dequeue)'))
        replace(setup, observed)
        replace('this.decoder.configure(this.decoderConfig);', 'avTrace.configure(this.decoder, this.decoderConfig);')
        replace('this.decoder.decode(packet.toEncodedVideoChunk());',
          "const chunk = avTrace.call('toEncodedVideoChunk', () => packet.toEncodedVideoChunk()); avTrace.call('VideoDecoder.decode', () => this.decoder.decode(chunk)); avTrace.submitted();")
        replace('this.decoder.flush(),', "avTrace.wait('VideoDecoder.flush', () => this.decoder.flush()),")
        replace('this.decoder.close();\n            }\n            if (this.alphaDecoder',
          "avTrace.call('VideoDecoder.close', () => this.decoder.close()); avTrace.closed();\n            }\n            if (this.alphaDecoder")
        replace('return new VideoDecoderWrapper(onSample, onError, codec, decoderConfig, rotation, flip, timeResolution);',
          "return avTrace.call('new VideoDecoderWrapper', () => new VideoDecoderWrapper(onSample, onError, codec, decoderConfig, rotation, flip, timeResolution));")
        replace('let decoderConfig = await this._track.getDecoderConfig();',
          "let decoderConfig = await avTrace.wait('track.getDecoderConfig', () => this._track.getDecoderConfig());")
      } else return
      hooked.add(file)
      if (upstream.has(file)) copies.set(file, wrapper + code)
      return { code: wrapper + code, map: null }
    },
  }
}

assert.equal(JSON.parse(await readFile('node_modules/mediabunny/package.json')).version, '1.65.0')
for (const [file, digest] of upstream) assert.equal(hash(await readFile(media + file)), digest)
const built = await build({
  root: resolve('experiments/hevc-prepare'), configFile: false, base: '/AniView/', publicDir: false,
  worker: { plugins: () => [instrumentation()] },
  build: { target: 'es2022', minify: true, outDir: output, emptyOutDir: false, sourcemap: false },
})
assert.deepEqual([...hooked].sort(), ['hevc-dequeue.ts', 'input-track.js', 'media-sink.js', 'source.worker.ts', 'video-source.ts'])
const assets = (Array.isArray(built) ? built : [built]).flatMap(result => result.output.map(item => item.fileName))
// Keep the corresponding diagnostic modules in the operator's local checkout,
// outside the preview. Do not serve sources, source maps, test inputs or logs.
await mkdir(source, { recursive: true })
for (const [name, content] of copies) await writeFile(resolve(source, name), content)
await writeFile(resolve(source, 'hevc-trace.ts'), await readFile(helper))
const notices = await readFile('public/third-party-notices.txt', 'utf8')
await writeFile(resolve(output, 'third-party-notices.txt'), notices.replace('Mediabunny 1.65.0 — unmodified upstream MPL-2.0 source.',
  'Mediabunny 1.65.0 — MPL-2.0. This temporary preview instruments two Worker modules for diagnostics.').replace(
  'AniView does not modify upstream covered files.', 'For the developer running this private test, the corresponding instrumented MPL-2.0 modules (input-track.js and media-sink.js) and the diagnostic helper (hevc-trace.ts) are supplied in the local-source directory next to this private preview.'
).replace('Upstream source remains unmodified.', 'The installed package is unchanged.'))
console.log('Local run directory:', run)
console.log('Trace sites verified:', [...hooked].join(', '))
const allowed = [...assets, 'third-party-notices.txt']
const files = await Promise.all(allowed.sort().map(async path => {
  assert(/^(?:index\.html|third-party-notices\.txt|assets\/[\w.-]+\.(?:js|wasm|css))$/.test(path))
  const bytes = await readFile(resolve(output, path))
  return { path, bytes: bytes.length, sha256: hash(bytes) }
}))
assert(assets.includes('index.html') && files.some(file => file.path.startsWith('assets/source.worker-')))
await writeFile(resolve(output, '../preview-manifest.json'), JSON.stringify(files, null, 2) + '\n')
