import { CustomSource, EncodedPacketSink, Input, MP4, WEBM, VideoSampleSink } from 'mediabunny'
import type { InputVideoTrack, VideoSample } from 'mediabunny'
import type { CanonicalAnimationFrame } from '../conversion/model'
import { emptySourceMetrics, gateCodec, validateCodedSize, validateVideoMatrix, validateSampleColor, VIDEO_INPUT_LIMITS, VideoInputError } from './model'
import type { FrameEvidence, SamplingPlan, SourcePhase, VideoInspection, VideoSourceMetrics, VideoSourceOptions } from './model'
import { createSamplingPlan, frameTime, normalizeTimeline } from './sampling-plan'
import { PresentationSampler } from './presentation-sampler'
import { mp4EditedEnd } from './mp4-timeline-guard'
import {validateSampleGeometry} from './sample-geometry'
import type {TrackSampleGeometry} from './sample-geometry'
import { guardHevcSink, watchHevcDecoder } from './hevc-dequeue'
import { admitHtmlVideo, fallbackTrigger, packetValidator } from './html-admission'
import type { HtmlAdmission } from './model'

export type RangeReader=(start:number,end:number)=>Promise<Uint8Array>
export class VideoSource {
  readonly metrics=emptySourceMetrics()
  inspection:VideoInspection|undefined
  plan:SamplingPlan|undefined
  private input:Input<CustomSource>|undefined
  private track:InputVideoTrack|undefined
  private probeIterator:AsyncIterator<VideoSample>|undefined
  private sampler:PresentationSampler<VideoSample>|undefined
  private canvas:OffscreenCanvas|undefined
  private context:OffscreenCanvasRenderingContext2D|undefined
  private index=0
  private closed=false
  private evidence=false
  private firstQuery=0
  private decodeStarted=0
  private codedArea=0
  private verifyHevcPacket?: ReturnType<typeof packetValidator>
  private expectedGeometry:TrackSampleGeometry|undefined
  constructor(private readonly read:RangeReader,private readonly size:number,private readonly publish:(metrics:VideoSourceMetrics)=>void=()=>{}){}
  private check(){if(this.closed)throw new VideoInputError('CANCELLED')}
  private phase(phase:SourcePhase){this.metrics.phase=phase;this.publish(this.metrics)}
  private decoderError(stage:'config-query'|'start'|'decode',error:unknown):never{
    this.check()
    if(error instanceof VideoInputError)throw error
    // Only report a fixed exception class and stage. A native message or stack can contain private data.
    const name=error instanceof Error&&['TypeError','NotSupportedError','InvalidStateError','EncodingError','DataError','AbortError','OperationError'].includes(error.name)
      ?error.name:'Error'
    this.metrics.decoderFailure={stage,name,decoderEventListener:typeof VideoDecoder.prototype?.addEventListener==='function'}
    throw new VideoInputError(stage==='config-query'?'VIDEO_CONFIG_QUERY_FAILED':stage==='start'?'VIDEO_DECODER_INIT_FAILED':'VIDEO_DECODE_FAILED')
  }
  private samples(track:InputVideoTrack,start:number,end?:number):AsyncIterator<VideoSample>{
    if(this.metrics.capability.codec!=='hevc')return new VideoSampleSink(track).samples(start,end)
    // The sink initializes asynchronously. Observe its actual output, including
    // when conversion reopens the track. No backend switch is allowed here.
    let iterator:ReturnType<VideoSampleSink['samples']>
    let dispose:ReturnType<typeof watchHevcDecoder>
    let configured=false
    try{
      dispose=watchHevcDecoder(()=>{this.metrics.cleanupErrors++})
      const sink=new VideoSampleSink(track)
      if(!this.verifyHevcPacket)throw new VideoInputError('WORKER_FAILED')
      guardHevcSink(sink,this.verifyHevcPacket,()=>{
        configured=true
        this.metrics.capability.decoderInitialized=true
      })
      iterator=sink.samples(start,end)
    }catch(error){dispose?.();return this.decoderError('start',error)}
    let received=false
    return {
      next:async()=>{
        let result
        try{result=await iterator.next()}
        catch(error){
          dispose?.()
          const decodeError=error instanceof Error&&['EncodingError','DataError','OperationError'].includes(error.name)
          return this.decoderError(configured||received||decodeError?'decode':'start',error)
        }
        if(result.done)dispose?.()
        if(result.done&&!received){this.check();throw new VideoInputError('VIDEO_NO_FRAMES')}
        received=true
        return result
      },
      return:async()=>{try{return await iterator.return()}finally{dispose?.()}},
    }
  }
  private async closeProbe(){
    const iterator=this.probeIterator
    this.probeIterator=undefined
    try{await iterator?.return?.()}catch{this.metrics.cleanupErrors++}
  }
  private acquire=(sample:VideoSample)=>{
    this.metrics.samplesAcquired++;this.metrics.activeSamples++;this.metrics.peakSamples=Math.max(this.metrics.peakSamples,this.metrics.activeSamples)
    this.metrics.observedSourceSamples++
    this.metrics.observedSourcePixels+=this.codedArea
    if(this.metrics.capability.codec==='hevc'){
      if(!Number.isFinite(sample.timestamp)||!Number.isFinite(sample.duration)||sample.duration<=0)
        throw new VideoInputError('VIDEO_TIMELINE_UNSUPPORTED')
      // The browser may expose RGB after conversion or opaque hardware frames.
      // Reject explicit YUV/depth contradictions even after a valid hvcC.
      if(sample.format&&/^(I422|I444|I420A)|P10|P12|F16/.test(sample.format))
        throw new VideoInputError('VIDEO_HEVC_UNSUPPORTED')
    }
    validateSampleColor(sample.colorSpace)
    validateCodedSize(Math.ceil(sample.displayWidth),Math.ceil(sample.displayHeight))
    if(sample.format&&/P10|P12|F16/.test(sample.format))throw new VideoInputError('VIDEO_CODEC_UNSUPPORTED')
    if(this.expectedGeometry&&validateSampleGeometry(this.expectedGeometry,sample))this.metrics.trackParFallbackSamples++
    if(this.plan&&sample.timestamp<this.firstQuery)this.metrics.observablePrerollSamples++
    if(this.metrics.observablePrerollSamples===1&&this.metrics.phase==='preroll')this.publish(this.metrics)
    if(this.metrics.observedSourceSamples>VIDEO_INPUT_LIMITS.maxObservedSamples
      ||this.metrics.observedSourcePixels>VIDEO_INPUT_LIMITS.maxObservedSourcePixels)throw new VideoInputError('VIDEO_SOURCE_LIMIT')
  }
  private release=(failed=false)=>{this.metrics.samplesClosed++;this.metrics.activeSamples--;if(failed)this.metrics.cleanupErrors++}
  private async bytes(start:number,end:number){
    this.check()
    if(!Number.isSafeInteger(start)||!Number.isSafeInteger(end)||start<0||end<start||end>this.size)throw new VideoInputError('VIDEO_DECODE_FAILED')
    const bytes=await this.read(start,end);this.check()
    if(bytes.byteLength!==end-start)throw new VideoInputError('VIDEO_DECODE_FAILED')
    this.metrics.readBytes+=bytes.byteLength;return bytes
  }
  async open():Promise<VideoInspection>
  async open(allowFallback:boolean):Promise<VideoInspection|HtmlAdmission>
  async open(allowFallback=false){
    const started=performance.now()
    if(!Number.isSafeInteger(this.size)||this.size<1||this.size>VIDEO_INPUT_LIMITS.maxSourceBytes)throw new VideoInputError('VIDEO_SOURCE_LIMIT')
    this.metrics.capability.apiPresent=typeof VideoDecoder==='function'&&typeof VideoDecoder.isConfigSupported==='function';this.metrics.capability.secureContext=globalThis.isSecureContext
    if(!globalThis.isSecureContext||!this.metrics.capability.apiPresent)throw new VideoInputError('VIDEO_DECODER_UNAVAILABLE')
    this.phase('opening')
    const source=new CustomSource({getSize:()=>this.size,maxCacheSize:VIDEO_INPUT_LIMITS.maxCacheBytes,prefetchProfile:'none',
      read:(start,end)=>new ReadableStream<Uint8Array>({pull:async controller=>{
        try{if(start>=end){controller.close();return}const next=Math.min(end,start+VIDEO_INPUT_LIMITS.maxReadChunk);controller.enqueue(await this.bytes(start,next));start=next}
        catch(error){controller.error(error)}
      }})})
    this.input=new Input({source,formats:[MP4,WEBM]})
    this.metrics.capability.containerReadable=await this.input.canRead()
    if(!this.metrics.capability.containerReadable)throw new VideoInputError('VIDEO_CONTAINER_UNSUPPORTED')
    const format=await this.input.getFormat(),container=format===MP4?'mp4':format===WEBM?'webm':null
    if(!container)throw new VideoInputError('VIDEO_CONTAINER_UNSUPPORTED')
    const track=await this.input.getPrimaryVideoTrack()
    this.metrics.capability.videoTrack=!!track
    if(!track)throw new VideoInputError('NO_VIDEO_TRACK')
    this.track=track
    const family=await track.getCodec()
    this.metrics.capability.codec=family
    const config=await track.getDecoderConfig().catch((error:unknown)=>{
      if(family==='hevc'&&!(error instanceof VideoInputError))throw new VideoInputError('VIDEO_HEVC_UNSUPPORTED')
      throw error
    })
    if(!config)throw new VideoInputError(family==='hevc'?'VIDEO_HEVC_UNSUPPORTED':'VIDEO_CONFIG_UNSUPPORTED')
    const codedWidth=await track.getCodedWidth(),codedHeight=await track.getCodedHeight()
    validateCodedSize(codedWidth,codedHeight)
    if(family==='hevc'&&(config.codedWidth!==codedWidth||config.codedHeight!==codedHeight))throw new VideoInputError('VIDEO_HEVC_UNSUPPORTED')
    const entry=family==='hevc'?await track.getInternalCodecId():undefined
    const codec=gateCodec(container,family,config,await track.hasHighDynamicRange(),await track.canBeTransparent(),entry)
    if(codec==='hevc')this.verifyHevcPacket=packetValidator(config)
    this.codedArea=codedWidth*codedHeight
    const matrix=await track.getTransformationMatrix()
    validateVideoMatrix(matrix)
    this.check()
    try{
      const support=await VideoDecoder.isConfigSupported(config)
      if(typeof support.supported!=='boolean')throw new VideoInputError('VIDEO_CONFIG_QUERY_FAILED')
      this.metrics.capability.configSupported=support.supported
    }catch(error){this.decoderError('config-query',error)}
    const maySwitch=allowFallback&&container==='mp4'&&codec==='hevc'
    if(!this.metrics.capability.configSupported&&!maySwitch)throw new VideoInputError('VIDEO_CONFIG_UNSUPPORTED')
    const editedEnd=container==='mp4'?await mp4EditedEnd((a,b)=>this.bytes(a,b),this.size,track.id,codec==='hevc'?String(entry):undefined):undefined
    const end=await track.computeDuration(),resolution=await track.getTimeResolution()
    const firstPacketTimestamp=await track.getFirstTimestamp()
    const geometry={displayWidth:await track.getDisplayWidth(),displayHeight:await track.getDisplayHeight(),
      squarePixelWidth:await track.getSquarePixelWidth(),squarePixelHeight:await track.getSquarePixelHeight(),
      rotation:await track.getRotation(),flip:await track.getFlip()}
    // The Android library copy can use display-sized surfaces; pathological PAR
    // must not bypass the source-allocation guard through a tiny coded image.
    validateCodedSize(Math.ceil(geometry.displayWidth),Math.ceil(geometry.displayHeight))
    this.expectedGeometry={codedWidth,codedHeight,...geometry}
    this.check()
    this.metrics.openMs=performance.now()-started;this.phase('probing')
    const probeStart=performance.now(),probeTime=Math.max(0,firstPacketTimestamp)
    const probeKey=await new EncodedPacketSink(track).getKeyPacket(probeTime,{verifyKeyPackets:true})
    if(!probeKey||probeTime-probeKey.timestamp>VIDEO_INPUT_LIMITS.maxPrerollSeconds)throw new VideoInputError('VIDEO_PREROLL_LIMIT')
    this.check()
    let first:VideoSample|undefined
    try{
      if(!this.metrics.capability.configSupported)throw new VideoInputError('VIDEO_CONFIG_UNSUPPORTED')
      const iterator=this.samples(track,probeTime)
      this.probeIterator=iterator
      for(let n=0;n<150;n++){
        const result=await iterator.next()
        if(result.done)throw new VideoInputError('VIDEO_DECODE_FAILED')
        first=result.value
        this.metrics.capability.decoderInitialized=true;this.metrics.capability.firstDecoded=true
        this.acquire(first)
        this.check()
        if(first.timestamp+first.duration>0)break
        first.close();this.release();first=undefined
      }
      if(!first)throw new VideoInputError('VIDEO_TIMELINE_UNSUPPORTED')
      const timeline=normalizeTimeline(first.timestamp,editedEnd===undefined?end:Math.min(end,editedEnd),resolution)
      this.canvas=new OffscreenCanvas(1,1);this.metrics.activeCanvases=1;this.metrics.peakCanvases=1
      const context=this.canvas.getContext('2d',{colorSpace:'srgb',willReadFrequently:true,alpha:false})
      if(!context)throw new VideoInputError('VIDEO_DRAW_FAILED')
      this.context=context
      try{first.draw(context,0,0,1,1);this.metrics.capability.firstDraw=true}catch{throw new VideoInputError('VIDEO_DRAW_FAILED')}
      this.metrics.activeImageData=1;this.metrics.peakImageData=1
      try{
        if(context.getImageData(0,0,1,1).data.byteLength!==4)throw new VideoInputError('VIDEO_RGBA_FAILED')
        this.metrics.capability.firstReadback=true
      }
      catch{throw new VideoInputError('VIDEO_RGBA_FAILED')}finally{this.metrics.activeImageData=0}
      this.inspection={container,codec,codecString:config.codec,codedWidth,codedHeight,
        ...geometry,timeResolution:resolution,...timeline,firstPacketTimestamp,
        secureContext:globalThis.isSecureContext,apiPresent:true,configSupported:true,decoderInitialized:true,firstDecoded:true,firstDraw:true,
        nativeMemoryBytes:null,colorPolicy:'SDR8-browser-to-sRGB',alpha:false,audio:'ignored',trackSelection:'primary'}
      this.metrics.probeMs=performance.now()-probeStart
      return this.inspection
    }catch(error){
      this.check()
      const trigger=maySwitch&&fallbackTrigger(error,this.metrics)
      if(!trigger)throw error
      await this.closeProbe()
      this.check()
      if(this.metrics.cleanupErrors||!this.input||(await this.input.getVideoTracks()).length!==1)throw error
      const timeline=normalizeTimeline(firstPacketTimestamp,editedEnd===undefined?end:Math.min(end,editedEnd),resolution)
      const admission=await admitHtmlVideo(track,config,trigger,{
        container:'mp4',codec:'hevc',codecString:config.codec,codedWidth,codedHeight,
        ...geometry,timeResolution:resolution,...timeline,firstPacketTimestamp,
        secureContext:true,apiPresent:true,configSupported:this.metrics.capability.configSupported,
        decoderInitialized:false,firstDecoded:false,firstDraw:false,
        nativeMemoryBytes:null,colorPolicy:'SDR8-browser-to-sRGB',alpha:false,audio:'ignored',trackSelection:'primary',
      },this.size,()=>this.check())
      this.check()
      return admission
    }finally{
      if(first){let failed=false;try{first.close()}catch{failed=true}finally{this.release(failed)}}
      await this.closeProbe()
    }
  }
  async configure(options:VideoSourceOptions){
    this.check()
    if(!this.track||!this.inspection||!this.canvas||!this.context||this.plan)throw new VideoInputError('VIDEO_OUTPUT_PLAN_LIMIT')
    const plan=createSamplingPlan(this.inspection,options)
    this.firstQuery=this.inspection.visibleStartTicks/this.inspection.timeResolution+plan.startUs/1e6
    this.phase('preroll')
    const before=performance.now(),sink=new EncodedPacketSink(this.track)
    const key=await sink.getKeyPacket(this.firstQuery,{verifyKeyPackets:true})
    this.check()
    if(!key||key.timestamp>this.firstQuery+1e-9)throw new VideoInputError('VIDEO_TIMELINE_UNSUPPORTED')
    const preroll=this.firstQuery-key.timestamp
    if(preroll>VIDEO_INPUT_LIMITS.maxPrerollSeconds)throw new VideoInputError('VIDEO_PREROLL_LIMIT')
    this.metrics.prerollSeconds=preroll
    const end=this.inspection.visibleStartTicks/this.inspection.timeResolution+plan.endUs/1e6
    this.sampler=new PresentationSampler(this.samples(this.track,key.timestamp,end),this.inspection.timeResolution,this.acquire,this.release)
    this.plan=plan;this.evidence=!!options.evidence;this.canvas.width=plan.width;this.canvas.height=plan.height
    this.context.imageSmoothingEnabled=true;this.context.imageSmoothingQuality='high'
    this.metrics.seekPrerollMs+=performance.now()-before;this.decodeStarted=performance.now()
    return plan
  }
  async next():Promise<CanonicalAnimationFrame|null>{
    this.check()
    const plan=this.plan,info=this.inspection
    if(!plan||!info||!this.sampler||!this.context||this.metrics.awaitingAck)throw new VideoInputError('VIDEO_DECODE_FAILED')
    if(this.index===plan.frameCount)return null
    this.phase(this.index===0?'preroll':'sampling')
    const timing=frameTime(plan,this.index),before=performance.now()
    const sample=await this.sampler.select(timing.timeUs,info.visibleStartTicks);this.check()
    // Don't turn a prematurely drained HEVC decoder into a successful frozen animation.
    if(info.codec==='hevc'){
      const query=info.visibleStartTicks/info.timeResolution+timing.timeUs/1e6
      const tolerance=Math.max(1/info.timeResolution,1e-6)
      if(sample.timestamp>query+tolerance||sample.timestamp+sample.duration<=query-tolerance)throw new VideoInputError('VIDEO_DECODE_FAILED')
    }
    this.phase('sampling')
    this.metrics.sampleMs+=performance.now()-before;this.metrics.decodeMs=this.metrics.probeMs+this.metrics.sampleMs
    if(this.index===0)this.metrics.seekPrerollMs+=performance.now()-this.decodeStarted
    this.phase('drawing')
    // Let cancellation posted by the broker run before synchronous draw/readback.
    await new Promise<void>(resolve=>setTimeout(resolve,0));this.check()
    const draw=performance.now()
    try{sample.draw(this.context,0,0,plan.width,plan.height)}catch{throw new VideoInputError('VIDEO_DRAW_FAILED')}
    this.metrics.drawMs+=performance.now()-draw;this.phase('readback')
    let image:ImageData
    const read=performance.now()
    try{image=this.context.getImageData(0,0,plan.width,plan.height)}catch{throw new VideoInputError('VIDEO_RGBA_FAILED')}
    this.metrics.readbackMs+=performance.now()-read;this.metrics.activeImageData=1;this.metrics.peakImageData=1
    try{
      if(image.data.byteOffset!==0||image.data.byteLength!==plan.width*plan.height*4||!(image.data.buffer instanceof ArrayBuffer))throw new VideoInputError('VIDEO_RGBA_FAILED')
      if(this.evidence)this.metrics.evidence.push(this.fingerprint(image.data,timing.timeUs,timing.durationMs,sample.timestamp))
      this.metrics.ownedRgba=1;this.metrics.peakOwnedRgba=1;this.metrics.peakFrameBytes=image.data.byteLength
      this.metrics.awaitingAck=1;this.phase('waiting-encoder')
      return{index:this.index++,durationMs:timing.durationMs,rgba:image.data.buffer}
    }finally{this.metrics.activeImageData=0}
  }
  private fingerprint(pixels:Uint8ClampedArray,requestedUs:number,durationMs:number,sourceTimestamp:number):FrameEvidence{
    const samples:number[]=[],count=pixels.length/4
    for(let i=0;i<64;i++){const at=Math.floor(i*count/64)*4;for(let c=0;c<4;c++)samples.push(pixels[at+c]!)}
    let hash:number|null=null
    if(count<=16_384){hash=2166136261;for(const p of pixels)hash=Math.imul(hash^p,16777619);hash>>>=0}
    return{index:this.index,durationMs,requestedUs,sourceTimestamp,rgbaHash:hash,samples}
  }
  transferred(){this.metrics.ownedRgba=0}
  acknowledge(){this.check();if(this.metrics.awaitingAck!==1)throw new VideoInputError('VIDEO_DECODE_FAILED');this.metrics.awaitingAck=0}
  async close(){
    if(this.closed)return
    this.closed=true
    this.metrics.stoppedAt=this.metrics.phase
    await this.closeProbe()
    try{this.input?.dispose()}catch{this.metrics.cleanupErrors++}
    try{await this.sampler?.close()}catch{this.metrics.cleanupErrors++}
    this.sampler=undefined;this.input=undefined;this.track=undefined;delete this.verifyHevcPacket
    if(this.canvas){this.canvas.width=0;this.canvas.height=0}
    this.canvas=undefined;this.context=undefined
    this.metrics.activeCanvases=0;this.metrics.ownedRgba=0;this.metrics.awaitingAck=0;this.metrics.activeImageData=0;this.phase('closed')
  }
}
