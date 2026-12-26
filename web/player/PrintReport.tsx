import { useEffect, useMemo, useState } from 'react'
import { LoaderCircle, Printer } from 'lucide-react'
import type { Version } from '../../shared/types.ts'
import type { ReviewComment } from '../../shared/social.ts'
import { Modal } from '../ui.tsx'
import { audience, bestVariant, mediaSrc, timestamp } from './common.tsx'
import { Markup } from './Markup.tsx'

function waitFor(video:HTMLVideoElement, event:'loadeddata'|'seeked', signal:AbortSignal) {
  return new Promise<void>((resolve,reject)=>{
    function finish(error?:string) {
      clearTimeout(timer)
      video.removeEventListener(event,ready)
      video.removeEventListener('error',failed)
      signal.removeEventListener('abort',failed)
      if (error) reject(new Error(error))
      else resolve()
    }
    const ready = ()=>finish()
    const failed = ()=>finish('未能读取预览')
    const timer = setTimeout(()=>finish('提取画面超时'),12000)
    video.addEventListener(event,ready)
    video.addEventListener('error',failed)
    signal.addEventListener('abort',failed)
  })
}

// Decode one preview stream sequentially; printing never opens the original in a new tab.
async function thumbnails(src:string,times:number[],signal:AbortSignal,progress:(n:number)=>void) {
  const video = document.createElement('video')
  video.muted=true
  video.playsInline=true
  const canvas = document.createElement('canvas')
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('浏览器无法生成截图')
  const frames = new Map<number,string>()
  try {
    video.src=src
    await waitFor(video,'loadeddata',signal)
    const scale = Math.min(640/Math.max(video.videoWidth,video.videoHeight),1)
    canvas.width=Math.round(video.videoWidth*scale)
    canvas.height=Math.round(video.videoHeight*scale)
    for (const time of times) {
      if (signal.aborted) break
      // Explicitly seek even at t=0. Some decoders expose loadeddata before
      // a detached video has a drawable first frame.
      video.currentTime=Math.min(Math.max(0,video.duration-0.001),Math.max(0.001,time))
      await waitFor(video,'seeked',signal)
      ctx.drawImage(video,0,0,canvas.width,canvas.height)
      frames.set(time,canvas.toDataURL('image/jpeg',0.86))
      progress(frames.size)
    }
    return frames
  } finally {
    video.removeAttribute('src')
    video.load()
  }
}

export function PrintReport({version,comments,onClose}:{version:Version,comments:ReviewComment[],onClose:()=>void}) {
  const {roots,children,times} = useMemo(()=>{
    const roots = comments.filter(c=>!c.parentId)
    const children = new Map<string,ReviewComment[]>()
    for (const reply of comments) if (reply.parentId) {
      const records = children.get(reply.parentId)||[]
      records.push(reply)
      children.set(reply.parentId,records)
    }
    const times = Array.from(new Set(roots.map(c=>c.time??0))).sort((a,b)=>a-b)
    return {roots,children,times}
  },[comments])
  const [frames,setFrames] = useState<Map<number,string>>()
  const [completed,setCompleted] = useState(0)
  const [error,setError] = useState('')
  const [attempt,setAttempt] = useState(0)
  const visual = version.kind==='video' || version.kind==='image'
  const src = mediaSrc(version.id,bestVariant(version,true))
  const working = visual && !frames && !error
  useEffect(()=>{
    if (!visual) return
    const controller = new AbortController()
    const {signal} = controller
    async function prepare() {
      if (version.kind==='image') {
      const image = new Image()
        image.src=src
        await image.decode()
        return new Map([[0,src]])
      }
      return thumbnails(src,times,signal,setCompleted)
    }
    void prepare().then(result=>{
      if (!signal.aborted) setFrames(result)
    }).catch(()=>{
      if (!signal.aborted) setError('取帧失败，可重试或仅打印文字意见')
    })
    return ()=>controller.abort()
  },[src,times,attempt,visual,version.kind])
  return <Modal title="审阅意见" width={800} onClose={onClose}
    footer={<><button type="button" className="btn" onClick={onClose}>关闭</button>
      {error && <button type="button" className="btn" onClick={()=>{setError('');setCompleted(0);setAttempt(v=>v+1)}}>重试</button>}
      <button type="button" className="btn primary" disabled={working} onClick={()=>window.print()}>
        {working ? <><LoaderCircle size={16} className="rv-spin"/>取帧 {completed} / {times.length}</> : <><Printer size={16}/>{error?'仅打印文字':'打印 / 保存为 PDF'}</>}
      </button></>}>
    {error && <p role="alert">{error}</p>}
    <div className="rv-report">
      <h2>{version.name}</h2>
      <p>V{version.number} · {roots.length} 条讨论 · {comments.length-roots.length} 条回复</p>
      {roots.map(c=>{
        const frame = frames?.get(c.time??0)
        return <article key={c.id}>
          {frame && <figure>
            <img src={frame} alt={'审阅画面 '+timestamp(c)}/>
            {c.drawing.length>0 && <Markup strokes={c.drawing} tool={null} ratio={version.width/version.height||1}/>}
          </figure>}
          <div>
            <h3>{timestamp(c,version.kind==='video'?version.fps:0)} · {c.authorName} · {c.resolved?'已解决':'未解决'}</h3>
            <small>{audience[c.visibility]} · {new Date(c.createdAt).toLocaleString('zh-CN')}</small>
            <p>{c.text || '画面标注'}</p>
            {children.get(c.id)?.map(r=><p className="rv-print-reply" key={r.id}><strong>{r.authorName} </strong>{r.text}</p>)}
          </div>
        </article>
      })}
    </div>
  </Modal>
}
