import { useEffect, useImperativeHandle, useRef, useState, type Ref } from 'react'
import { Tabs } from 'radix-ui'
import {
  ArrowLeftRight, AudioLines, ChevronDown, ChevronsLeftRight, Download, Ellipsis, File, Focus, Layers, LoaderCircle,
  Maximize2, MessageSquareText, Minimize2, Pause, Pencil, Play, Repeat, StepBack, StepForward, Volume2, VolumeX, X, ZoomIn, ZoomOut,
} from 'lucide-react'
import type { Version } from '../../shared/types.ts'
import type { ReviewComment, Stroke } from '../../shared/social.ts'
import { Menu, toast, useMobile } from '../ui.tsx'
import {report,track} from '../diagnostics.ts'
import { bestVariant, clock, mediaSrc, qualityName, Tip } from './common.tsx'
import { Markup, PenTools, type Tool } from './Markup.tsx'
import { Timeline } from './Timeline.tsx'

export interface TransportHandle {
  pause:()=>number
  go:(seconds:number)=>void
}

interface Props {
  ref:Ref<TransportHandle>
  version:Version
  peer?:Version
  share?:string
  download:boolean
  comments:ReviewComment[]
  selected?:ReviewComment
  select:(c:ReviewComment)=>void
  drawing:Stroke[]
  draw:(s:Stroke[])=>void
  editing:boolean
  toggleEdit?:()=>void
  mark?:(out:boolean)=>void
  focus?:()=>void
  start:number|null
  end:number|null
  cursor:(n:number)=>void
  retry?:()=>void
  fullscreen:boolean
  toggleFull:()=>void
  startAt:number
  watermark:string
  shortcuts:()=>void
  next:()=>void
  previous:()=>void
  togglePeer:()=>void
  swapPeer?:()=>void
  panelVisible:boolean
  togglePanel:()=>void
}

export function Transport(props:Props) {
  const {version:v,peer,share,download,drawing,editing,selected,toggleEdit,fullscreen,toggleFull} = props
  const mobile = useMobile()
  const main = useRef<HTMLVideoElement>(null)
  const comparison = useRef<HTMLVideoElement>(null)
  const isVideo = v.kind==='video'
  const timed = isVideo || v.kind==='audio'
  const visual = isVideo || v.kind==='image'
  const fps = isVideo ? (v.fps || 25) : 0
  const [variant,setVariant] = useState(()=>bestVariant(v,download))
  const current = variant && (variant==='original' ? download : v.qualities.includes(variant)) ? variant : bestVariant(v,download)
  const alternate = peer && bestVariant(peer,download)
  const [time,setTime] = useState(0)
  const [duration,setDuration] = useState(v.duration)
  const [playing,setPlaying] = useState(false)
  const [waiting,setWaiting] = useState(false)
  const [failure,setFailure] = useState('')
  const [reload,setReload] = useState(0)
  const [speed,setSpeed] = useState(1)
  const [volume,setVolume] = useState(1)
  const [muted,setMuted] = useState(false)
  const [loop,setLoop] = useState(false)
  const [compareMode,setCompareMode] = useState('split')
  const [wipe,setWipe] = useState(50)
  const [showInk,setShowInk] = useState(false)
  const hasDrawings = props.comments.some(c=>c.drawing.length>0)
  const mode = visual && !editing ? compareMode : 'split'
  const overlaid = !!peer && mode!=='split'
  const left = props.start ?? selected?.time
  const right = props.start!==null ? props.end : selected?.endTime
  const ranged = left!=null && right!=null && left<right
  const [zoom,setZoom] = useState(false)
  const [color,setColor] = useState('#ff565c')
  const [tool,setTool] = useState<Tool>('pen')
  const [ratio,setRatio] = useState(0)
  const [listenPeer,setListenPeer] = useState(false)
  const [peerError,setPeerError] = useState('')
  const restore = useRef<{at:number,play:boolean}|null>(null)
  const initialTime = useRef(props.startAt)
  const source = current ? mediaSrc(v.id,current,share) : ''
  const otherSrc = peer && alternate ? mediaSrc(peer.id,alternate,share) : ''
  const hasError = Boolean(source && source===failure)
  const reviewingAudio = Boolean(otherSrc && listenPeer && otherSrc!==peerError)
  const canPlay = Boolean(source && timed && !hasError)
  const mediaDuration = duration || v.duration
  const downloadFile = <a className="rv-download" href={mediaSrc(v.id,'original',share,true)} download><Download size={16}/>下载原件</a>
  const selectedInk = selected?.drawing.length && (selected.time==null ||
    (time >= selected.time-0.01 && time <= (selected.endTime??selected.time)+1/(fps||25))) ? selected.drawing : []
  const showDraft = drawing.length>0 && (props.start==null || Math.abs(time-props.start)<1/(fps||25))
  const allInk = showInk && !playing ? props.comments.flatMap(c=>c.time===null ||
    time>=c.time-0.01 && time <= (c.endTime??c.time)+1/(fps||25) ? c.drawing : []) : []
  const ink = editing || showDraft ? drawing : showInk ? allInk : selectedInk
  const pending = v.status==='queued' || v.status==='processing'

  function pause() {
    const el = main.current
    el?.pause()
    comparison.current?.pause()
    const at = el?.currentTime || 0
    props.cursor(at)
    return at
  }
  function sync(force=false) {
    const el = main.current
    const other = comparison.current
    if (!el || !other || !other.readyState || !other.duration) return
    const target = Math.min(el.currentTime,other.duration)
    if (force || Math.abs(other.currentTime-target)>0.085) other.currentTime = target
    if (el.paused || el.ended || target>=other.duration) {
      if (!other.paused) other.pause()
    } else if (other.paused && peerError!==otherSrc) {
      void other.play().catch((e:unknown)=>{
        if (!(e instanceof DOMException && e.name==='AbortError')) setPeerError(otherSrc)
      })
    }
  }
  function seek(n:number, stop=false) {
    const el = main.current
    if (!el || !Number.isFinite(n)) return
    if (stop) pause()
    const t = Math.max(0,Math.min(n,mediaDuration||n))
    el.currentTime=t
    setTime(t)
    props.cursor(t)
    sync(true)
  }
  function step(dir:number) {
    const n = main.current?.currentTime ?? time
    seek(fps ? (Math.floor(n*fps+0.001)+dir)/fps : n+dir,true)
  }
  function play() {
    const el = main.current
    if (!el || !canPlay) return
    if (editing) toggleEdit?.()
    if (loop && ranged && (el.currentTime<left || el.currentTime>=right)) seek(left)
    else if (el.ended) seek(0)
    void el.play().catch((e:unknown)=>{
      if (!(e instanceof DOMException && e.name==='AbortError')) toast('未能开始播放，请切换清晰度或重试','error')
    })
  }
  function toggle() {
    if (main.current?.paused) play()
    else pause()
  }
  function chooseQuality(q:string) {
    if (q===current && !hasError) return
    restore.current={at:time,play:playing}
    setFailure('')
    setVariant(q)
  }
  useImperativeHandle(props.ref,()=>({pause,go:n=>seek(n,true)}))

  useEffect(()=>{
    if (!peer) {setCompareMode('split');setListenPeer(false)}
    else setZoom(false)
  },[peer?.id])
  useEffect(()=>{
    if (selected?.drawing.length) setCompareMode('split')
  },[selected?.id])
  useEffect(()=>{
    if (playing || current!=='original') return
    const proxy = bestVariant(v,false)
    if (proxy && (time===0 || hasError)) chooseQuality(proxy)
  },[v.qualities,hasError])
  useEffect(()=>{
    for (const node of [main.current,comparison.current]) if (node) {
      node.playbackRate=speed
      node.volume=volume
    }
  },[speed,volume,source,otherSrc])
  useEffect(()=>{
    if (!playing) return
    const el = main.current
    if (!el) return
    let id = 0
    let prev = 0
    const tick = (now:number)=>{
      if (now-prev>32 && !el.seeking) {
        if (loop && ranged && el.currentTime>=right) el.currentTime=left
        setTime(el.currentTime)
        sync()
        prev=now
      }
      id=requestAnimationFrame(tick)
    }
    id=requestAnimationFrame(tick)
    return ()=>cancelAnimationFrame(id)
  },[playing,otherSrc,peerError,loop,ranged,left,right])
  useEffect(()=>{
    function hotkey(e:KeyboardEvent) {
      if (e.defaultPrevented || e.isComposing || e.altKey || e.ctrlKey || e.metaKey || document.querySelector('[role="dialog"]:not(.rv-root),[role="alertdialog"],[role="menu"],[role="listbox"]')) return
      if (e.target instanceof HTMLElement && e.target.closest('textarea,input,select,[contenteditable=true],[role=tab]')) return
      if (e.code==='Space' && e.target instanceof HTMLElement && e.target.closest('button:focus-visible,a:focus-visible')) return
      switch (e.code) {
        case 'KeyK': case 'Space': if (canPlay && !e.repeat) toggle(); break
        case 'ArrowLeft': if (canPlay) step(e.shiftKey?-10:-1); break
        case 'ArrowRight': if (canPlay) step(e.shiftKey?10:1); break
        case 'KeyM': setMuted(m=>!m); break
        case 'KeyF': toggleFull(); break
        case 'KeyP': if (visual) toggleEdit?.(); break
        case 'KeyI': if (canPlay) props.mark?.(false); break
        case 'KeyO': if (canPlay) props.mark?.(true); break
        case 'KeyC': props.focus?.(); break
        case 'KeyS': props.togglePeer(); break
        case 'KeyR': if (canPlay) setLoop(active=>!active); break
        case 'BracketLeft': if (!e.repeat) props.previous(); break
        case 'BracketRight': if (!e.repeat) props.next(); break
        case 'Slash': if (e.shiftKey) props.shortcuts(); break
        default:return
      }
      e.preventDefault()
    }
    window.addEventListener('keydown',hotkey)
    return ()=>window.removeEventListener('keydown',hotkey)
  })
  const qualities = [...v.qualities].reverse().concat(download ? ['original'] : [])
  function mediaReady(el:HTMLVideoElement) {
    if (Number.isFinite(el.duration)) setDuration(el.duration)
    if (el.videoHeight) setRatio(el.videoWidth/el.videoHeight)
    el.playbackRate=speed
    el.volume=volume
    if (restore.current) {
      el.currentTime=restore.current.at
      if (restore.current.play) play()
      restore.current=null
    } else if (initialTime.current && el.duration) {
      const time = Math.min(initialTime.current,el.duration)
      initialTime.current=0
      el.currentTime=time
      props.cursor(time)
    }
    sync(true)
  }
  function wave(item:Version) {
    const src = mediaSrc(item.id,'wave',share)
    return <div className="rv-wave">
      <AudioLines size={36}/>
      {item.status==='ready' && <div className="rv-waveform">
        <img src={src} alt="音频波形"/>
        <img src={src} alt="" style={{clipPath:'inset(0 '+ Math.max(0,100-time/(item.duration||mediaDuration||1)*100)+'% 0 0)'}}/>
      </div>}
      <span>{item.name}</span>
    </div>
  }
  function previous(item:Version) {
    const audio = item.kind==='audio'
    return <div className="rv-frame rv-compare" style={mode==='wipe'?{clipPath:'inset(0 0 0 '+wipe+'%)'}:undefined}>
      {otherSrc && (item.kind==='image' ? <img className="rv-image" src={otherSrc} alt={item.name} onError={()=>setPeerError(otherSrc)}/> :
        <video className={audio?'rv-sound':''} ref={comparison} playsInline preload="auto" disablePictureInPicture={!!props.watermark}
          src={otherSrc} muted={muted || !reviewingAudio} onLoadedMetadata={()=>sync(true)}
          onError={()=>setPeerError(otherSrc)}/>)}
      {audio && wave(item)}
      {(!otherSrc || peerError===otherSrc) && <div className="rv-media-state">{otherSrc?'对比版本播放失败':'对比版本尚无预览'}</div>}
      {!overlaid && <span className="rv-side-label">对比 · V{item.number}</span>}
    </div>
  }
  return <div className="rv-transport">
    {peer && !editing && <div className="rv-compare-tools">
      {visual && <Tabs.Root className="rv-comparison-mode" value={mode} onValueChange={setCompareMode}>
        <Tabs.List aria-label="对比模式">
          <Tabs.Trigger value="split">并排</Tabs.Trigger>
          <Tabs.Trigger value="wipe" disabled={!otherSrc}>擦除</Tabs.Trigger>
          <Tabs.Trigger value="difference" disabled={!otherSrc}>差异</Tabs.Trigger>
        </Tabs.List>
      </Tabs.Root>}
      <span className="rv-fill"/>
      {timed && otherSrc && <Tip label="切换监听版本">
        <button type="button" aria-pressed={reviewingAudio} className="rv-switch-sound" onClick={()=>setListenPeer(!reviewingAudio)}>
          <Volume2 size={15}/>V{reviewingAudio?peer.number:v.number}</button>
      </Tip>}
      <Tip label="切换主版本，同步保留时间位置"><button type="button" onClick={props.swapPeer} aria-label="交换版本">
        <ArrowLeftRight size={15}/><span>交换版本</span>
      </button></Tip>
      <Tip label="退出对比 · S"><button type="button" aria-label="退出对比" onClick={props.togglePeer}><X size={16}/></button></Tip>
    </div>}
    {editing && <PenTools tool={tool} choose={setTool} color={color} paint={setColor}
      undo={drawing.length ? ()=>props.draw(drawing.slice(0,-1)) : undefined} done={()=>toggleEdit?.()}/>}
    <div className={'rv-screen'+(peer?' '+mode:'')}>
      <div className={'rv-pane'+(zoom?' zoomed':'')}>
        <div className="rv-frame">
          {source && timed && <video key={source} className={isVideo?'':'rv-sound'} ref={main} playsInline preload="auto" src={source}
            muted={muted || reviewingAudio} loop={loop} disablePictureInPicture={!!props.watermark}
            onLoadedMetadata={e=>mediaReady(e.currentTarget)} onWaiting={()=>setWaiting(true)}
            onPlay={()=>track('播放媒体')} onCanPlay={()=>setWaiting(false)} onPlaying={()=>{setPlaying(true);setWaiting(false);sync(true)}}
            onPause={e=>{setPlaying(false);setTime(e.currentTarget.currentTime);props.cursor(e.currentTarget.currentTime);sync(true)}}
            onSeeked={e=>{setWaiting(false);setTime(e.currentTarget.currentTime);sync(true)}}
            onError={e=>{report('播放失败','MEDIA_'+(e.currentTarget.error?.code??0));setFailure(source);setPlaying(false);setWaiting(false)}}/>}
          {source && v.kind==='audio' && wave(v)}
          {source && v.kind==='image' && <img key={reload} className="rv-image" src={source} alt={v.name}
            onLoad={e=>setRatio(e.currentTarget.naturalWidth/e.currentTarget.naturalHeight)} onError={()=>setFailure(source)}/>}
          {v.kind==='file' ? <div className="rv-media-state">
            <File size={42}/><strong>{v.name}</strong>此格式不支持在线预览{download && downloadFile}
          </div> : hasError || !source ? <div className="rv-media-state" role="status">
            {pending ? <><LoaderCircle className="rv-spin" size={30}/>正在生成预览</> : <>
              <strong>{hasError ? '暂时无法播放此格式' : '暂无可用预览'}</strong>
              {hasError && <button type="button" className="btn" onClick={()=>{setFailure('');main.current?.load();setReload(n=>n+1)}}>重新加载</button>}
              {v.status==='failed' && props.retry && <button type="button" className="btn" onClick={props.retry}>重试转码</button>}
              {download && downloadFile}
            </>}
          </div> : <>{timed && !editing && <button type="button" className="rv-surface" aria-label={playing?'暂停':'播放'} onClick={toggle}>
              {waiting?<LoaderCircle className="rv-spin" size={30}/>:!playing && time===0 && !ink.length && <span><Play fill="currentColor" size={25}/></span>}
            </button>}
            {visual && (editing || ink.length>0) && <Markup strokes={ink} add={s=>props.draw([...drawing,s])} tool={editing?tool:null}
              color={color} ratio={ratio || v.width/v.height || 16/9}/>}
          </>}
          {peer && !overlaid && <span className="rv-side-label">当前 · V{v.number}</span>}
        </div>
      </div>
      {peer && previous(peer)}
      {overlaid && <span className="rv-side-label">V{v.number} {mode==='wipe'?' / ':' − '} V{peer.number}</span>}
      {overlaid && mode==='wipe' && <div className="rv-wipe">
        <input aria-label="擦除位置" type="range" min={0} max={100} step={0.1} value={wipe}
          onChange={e=>setWipe(e.currentTarget.valueAsNumber)}/>
        <span style={{left:wipe+'%'}}><ChevronsLeftRight size={22}/></span>
      </div>}
      {props.watermark && <div className="rv-watermark" aria-hidden="true"><span>{props.watermark}</span></div>}
    </div>
    <div className="rv-controls">
      {timed && <Timeline time={time} duration={mediaDuration} comments={props.comments} fps={fps} seek={n=>seek(n)} select={props.select}
        start={props.start} end={props.end}/>}
      <div className="rv-control-row" onKeyDownCapture={e=>{
        // Radix restores focus to the quality/speed trigger after a selection.
        // Keep Space for playback here; Enter and ArrowDown still open the menu.
        if (e.code==='Space' && !e.nativeEvent.isComposing && e.target instanceof HTMLElement &&
          e.target.closest('[aria-haspopup="menu"][data-state="closed"]')) {
          e.preventDefault()
          e.stopPropagation()
          if (!e.repeat && canPlay) toggle()
        }
      }}>
        {timed && <>
          <Tip label={playing?'暂停 · Space':'播放 · Space'}><button type="button" aria-label={playing?'暂停':'播放'} onClick={toggle} disabled={!canPlay}>
            {playing?<Pause fill="currentColor" size={19}/>:<Play fill="currentColor" size={19}/>}</button></Tip>
          <Tip label={isVideo?'上一帧 · ←':'后退 1 秒 · ←'}><button type="button" aria-label={isVideo?'上一帧':'后退 1 秒'} className="rv-on-wide" disabled={!canPlay} onClick={()=>step(-1)}><StepBack size={16}/></button></Tip>
          <Tip label={isVideo?'下一帧 · →':'前进 1 秒 · →'}><button type="button" aria-label={isVideo?'下一帧':'前进 1 秒'} className="rv-on-wide" disabled={!canPlay} onClick={()=>step(1)}><StepForward size={16}/></button></Tip>
          <div className="rv-time"><b>{clock(time,fps)}</b><span>{clock(mediaDuration,fps)}</span></div>
          <div className="rv-fill"/>
          <Tip label={ranged?'循环选中区间 · R':'循环播放 · R'}><button type="button" className="rv-on-wide" aria-label="循环播放" aria-pressed={loop} onClick={()=>setLoop(!loop)}><Repeat size={17}/>{ranged && '区间'}</button></Tip>
          <Tip label="静音 · M"><button type="button" aria-label={muted?'取消静音':'静音'} onClick={()=>setMuted(!muted)}>{muted||!volume?<VolumeX size={18}/>:<Volume2 size={18}/>}</button></Tip>
          <input className="rv-volume" aria-label="音量" type="range" min="0" max="1" step="0.05" value={muted?0:volume}
            onChange={e=>{setVolume(e.currentTarget.valueAsNumber);setMuted(false)}}/>
          <Menu trigger={<button type="button" aria-label="播放速度">{speed}×</button>}
            items={[0.25,0.5,0.75,1,1.25,1.5,2].map(rate=>({label:(rate===speed?'✓  ':'')+rate+'×',onClick:()=>setSpeed(rate)}))}/>
          {isVideo && qualities.length>0 && <Menu trigger={<button type="button" aria-label="清晰度">{qualityName(current)}<ChevronDown size={13}/></button>}
            items={qualities.map(q=>({label:(q===current?'✓  ':'')+qualityName(q),onClick:()=>chooseQuality(q)}))}/>}
        </>}
        {!timed && <><span className="rv-filename">{v.name}</span><div className="rv-fill"/></>}
        {v.kind==='image' && !peer && <Tip label={zoom?'适应窗口':'放大至两倍'}><button type="button" aria-label={zoom?'适应窗口':'放大至两倍'}
          onClick={()=>setZoom(!zoom)}>{zoom?<ZoomOut size={18}/>:<ZoomIn size={18}/>}</button></Tip>}
        {visual && toggleEdit && !fullscreen && !mobile && <Tip label="画面标注 · P"><button type="button" aria-label="画面标注" aria-pressed={editing} disabled={!source || hasError}
          onClick={toggleEdit}><Pencil size={17}/></button></Tip>}
        {!mobile && visual && hasDrawings && <Tip label="暂停时显示当前画面的所有标注">
          <button type="button" aria-label="显示全部标注" aria-pressed={showInk} onClick={()=>setShowInk(!showInk)}><Layers size={17}/></button>
        </Tip>}
        {mobile && (timed || toggleEdit || visual && hasDrawings || fullscreen) && <Menu trigger={<button type="button" aria-label="更多播放操作"><Ellipsis size={17}/></button>} items={[
          ...(timed?[
            {label:isVideo?'上一帧':'后退 1 秒',icon:<StepBack/>,onClick:()=>step(-1)},
            {label:isVideo?'下一帧':'前进 1 秒',icon:<StepForward/>,onClick:()=>step(1)},
            {label:loop?'取消循环':ranged?'循环选中区间':'循环播放',icon:<Repeat/>,onClick:()=>setLoop(!loop)},
            {label:muted?'恢复声音':'静音',icon:<Volume2/>,onClick:()=>setMuted(!muted)},
          ]:[]),
          ...(toggleEdit?[{label:editing?'收起标注工具':'画面标注',icon:<Pencil/>,onClick:toggleEdit}]:[]),
          ...(visual && hasDrawings?[{label:showInk?'仅显示选中标注':'显示全部标注',onClick:()=>setShowInk(!showInk)}]:[]),
          ...(fullscreen ? [{label:props.panelVisible?'隐藏审阅面板':'显示审阅面板',onClick:props.togglePanel}]:[]),
        ]}/>}
        {!mobile && fullscreen && <Tip label="切换审阅面板">
          <button type="button" aria-label="切换审阅面板" aria-pressed={props.panelVisible} onClick={props.togglePanel}><MessageSquareText size={16}/></button>
        </Tip>}
        <Tip label={fullscreen?'退出全屏 · F':'全屏 · F'}><button type="button" aria-label={fullscreen?'退出全屏':'全屏'} onClick={toggleFull}>
          {fullscreen?<Minimize2 size={17}/>:document.fullscreenEnabled?<Maximize2 size={17}/>:<Focus size={17}/>}</button></Tip>
      </div>
    </div>
  </div>
}
