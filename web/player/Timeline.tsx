import { useEffect, useMemo, useRef, useState } from 'react'
import type { ReviewComment } from '../../shared/social.ts'
import { Menu } from '../ui.tsx'
import { clock, timestamp, Tip } from './common.tsx'

interface TimelineProps {
  time:number
  duration:number
  fps:number
  comments:ReviewComment[]
  start:number|null
  end:number|null
  seek:(n:number)=>void
  select:(c:ReviewComment)=>void
}
export function Timeline({time,duration,fps,comments,start,end,seek,select}:TimelineProps) {
  const [hint,setHint] = useState<number|null>(null)
  const marks = useRef<HTMLDivElement>(null)
  const [spacing,setSpacing] = useState(0)
  useEffect(()=>{
    const observer = new ResizeObserver(([entry])=>{
      const {width}=entry.contentRect
      if (width) setSpacing((window.innerWidth<768?44:20)/width)
    })
    if (marks.current) observer.observe(marks.current)
    return ()=>observer.disconnect()
  },[])
  const groups = useMemo(()=>{
    const clusters:{time:number,items:ReviewComment[]}[]=[]
    for (const c of comments.filter(c=>!c.parentId && c.time!==null).sort((a,b)=>(a.time??0)-(b.time??0))) {
      const time = c.time??0
      const previous = clusters.at(-1)
      if (previous && time-previous.time<spacing*duration) previous.items.push(c)
      else clusters.push({time,items:[c]})
    }
    return clusters
  },[comments,duration,spacing])
  const pct = (n:number) => (duration > 0 ? Math.max(0,Math.min(100,n*100/duration)) : 0)+'%'
  return <div className="rv-timeline">
    <div className="rv-marks" ref={marks}>
      {groups.map(({time,items})=>{
        const c = items[0]
        const style = {left:pct(time)}
        if (items.length>1) return <Menu key={c.id} trigger={
          <button type="button" aria-label={clock(time,fps)+' 附近的 '+items.length+' 条评论'} style={style}><b>{items.length}</b></button>}
          items={items.map(item=>({label:timestamp(item,fps)+' · '+item.authorName+' '+item.text,onClick:()=>select(item)}))}/>
        return <Tip key={c.id} label={timestamp(c,fps) + ' · ' + c.authorName + ' ' + c.text.slice(0,40)}>
          <button type="button" aria-label={'定位 '+ c.authorName + ' 的评论 '+ timestamp(c,fps)} className={c.resolved ? 'resolved' : ''}
            style={style} onClick={()=>select(c)}><i/></button>
        </Tip>
      })}
    </div>
    <div className="rv-track">
      <div className="rv-rail"><i style={{width:pct(time)}}/></div>
      {start!==null && <div className="rv-range" style={{left:pct(start),width:pct(Math.max(0,(end??time)-start))}}/>}
      <div className="rv-thumb" style={{left:pct(time)}}/>
      <input aria-label="播放进度" type="range" min={0} max={duration || 1} step="any" disabled={!duration}
        aria-valuetext={clock(time,fps)} value={Math.min(duration,time)} onChange={e=>seek(e.currentTarget.valueAsNumber)}
        onPointerMove={e=>{
          const r = e.currentTarget.getBoundingClientRect()
          const t = (e.clientX-r.left)/r.width
          setHint(Math.min(1,Math.max(0,t))*duration)
        }} onPointerLeave={()=>setHint(null)} onPointerUp={e=>{if (e.pointerType==='touch') setHint(null)}}
        onKeyDown={e=>{
          if (e.key==='ArrowLeft' || e.key==='ArrowRight') {
            e.preventDefault()
            seek(time + (e.key==='ArrowRight' ? 1 : -1)/(fps || 1))
          }
        }}/>
      {hint!==null && <span className="rv-clock-hint" style={{left:'clamp(40px,'+pct(hint)+',100% - 40px)'}}>{clock(hint,fps)}</span>}
    </div>
  </div>
}
