import {renderToStaticMarkup} from 'react-dom/server'
import {describe,expect,it} from 'vitest'
import {App} from '../app/App'
import ConvertVideo from './ConvertVideo'
import {VideoConversionSession,videoPreviewKey} from './video-conversion-session'
import type {VideoProductError} from './errors'
import {videoErrorMessage} from './errors'
describe('video conversion product surface',()=>{
 it('exposes a separate lazy Home entry without replacing Viewer or GIF creation',()=>{
  const html=renderToStaticMarkup(<App/>);expect(html).toContain('data-testid="convert-video-entry"')
  expect(html).toContain('Create animation');expect(html).toContain('Choose Images');expect(html).toContain('Open archive')
  expect(html).not.toContain('video-conversion-page')
 })
 it('renders accessible single-file selection, trim/settings and a disabled initial conversion',()=>{
  const session=new VideoConversionSession(),html=renderToStaticMarkup(<ConvertVideo session={session} snapshot={session.getSnapshot()} onBack={()=>{}} onPreview={()=>{}}/>)
  for(const text of['Convert video','Set Start','Set End','Estimated result','Original','Loop forever','Sampled frames']){
   if(text!=='Sampled frames')expect(html).toContain(text)
  }
  expect(html).toContain('accept=".mp4,.webm,video/mp4,video/webm"');expect(html).not.toContain('multiple=');expect(html).not.toContain('capture=')
  expect(html).toMatch(/data-testid="video-convert" disabled=""/);expect(html).not.toContain('trackParFallbackSamples')
  expect(html).not.toContain('Summary JSON')
 })
 it('invalidates the trim cursor only when the native preview is replaced',()=>{
  const snapshot={...new VideoConversionSession().getSnapshot(),previewUrl:'blob:source',jobId:1}
  const html={...snapshot,diagnostics:{...snapshot.diagnostics,decoderBackend:'htmlvideo' as const}}
  expect(videoPreviewKey({...html,jobId:2})).not.toBe(videoPreviewKey(html))
  expect(videoPreviewKey({...snapshot,jobId:2})).toBe(videoPreviewKey(snapshot))
  expect(videoPreviewKey({...snapshot,previewUrl:'blob:other'})).not.toBe(videoPreviewKey(snapshot))
 })
 it.each(['VIDEO_CONTAINER_UNSUPPORTED','VIDEO_CODEC_UNSUPPORTED','VIDEO_DECODER_UNAVAILABLE','VIDEO_CONFIG_UNSUPPORTED','VIDEO_TIMELINE_UNSUPPORTED',
  'VIDEO_SOURCE_LIMIT','VIDEO_OUTPUT_PLAN_LIMIT','VIDEO_PREROLL_LIMIT','VIDEO_JOB_DEADLINE','VIDEO_DRAW_FAILED','VIDEO_RGBA_FAILED','TARGET_ENCODER_UNSUPPORTED','TARGET_ENCODE_FAILED','WORKER_FAILED','CANCELLED'] as VideoProductError[])(
  'maps%s to a stable recoverable user message',code=>{expect(videoErrorMessage(code).length).toBeGreaterThan(20);expect(videoErrorMessage(code)).not.toContain(code)})
 it.each(['en','zh-CN'] as const)('distinguishes HEVC admission, native startup, output and job failures in %s',locale=>{
  const codes:VideoProductError[]=['VIDEO_HEVC_UNSUPPORTED','VIDEO_CONFIG_UNSUPPORTED','VIDEO_CONFIG_QUERY_FAILED',
   'VIDEO_DECODER_INIT_FAILED','VIDEO_NO_FRAMES','VIDEO_DECODE_FAILED','VIDEO_JOB_DEADLINE','VIDEO_SOURCE_LIMIT']
  const messages=codes.map(code=>videoErrorMessage(code,locale))
  expect(new Set(messages).size).toBe(codes.length)
  for(const message of messages)expect(/[\u4e00-\u9fff]/.test(message)).toBe(locale==='zh-CN')
 })
})
