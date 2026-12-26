import { useRef, useState, type PointerEvent } from 'react'
import { ArrowUpRight, Check, Circle, Pencil, Square, Undo2, X } from 'lucide-react'
import type { Stroke } from '../../shared/social.ts'
import { Menu, toast, useMobile } from '../ui.tsx'
import { Tip } from './common.tsx'

export type Tool = NonNullable<Stroke['tool']>
type Point = [number, number]
const tools = [
  ['pen','画笔',Pencil],['rect','矩形',Square],['ellipse','椭圆',Circle],['arrow','箭头',ArrowUpRight]
] as const
const palette = [['#ff565c','红'],['#ffd247','黄'],['#bafb64','绿'],['#55b5ff','蓝'],['#ffffff','白']]

export function PenTools({tool,choose,color,paint,undo,done}:{
  tool:Tool, choose:(t:Tool)=>void,color:string,paint:(c:string)=>void,undo?:()=>void,done:()=>void
}) {
  const mobile = useMobile()
  return <div className="rv-pen-tools">
    {tools.map(([id,label,Icon])=><Tip key={id} label={label}>
      <button type="button" aria-label={label} aria-pressed={id === tool} onClick={()=>choose(id)}><Icon size={17}/></button>
    </Tip>)}
    <span className="rv-spacer"/>
    {mobile ? <Menu trigger={<button type="button" aria-label="选择画笔颜色" className="rv-swatch"><i style={{backgroundColor:color}}/></button>}
      items={palette.map(([c,label])=>({label:label+'色',icon:<Circle size={16} color={c} fill={c}/>,onClick:()=>paint(c)}))}/>
    : palette.map(([c,label])=><button key={c} type="button" aria-label={label + '色'} className="rv-swatch" onClick={()=>paint(c)} aria-pressed={c===color}>
      <i style={{ backgroundColor:c }}>{c===color && <Check size={13}/>}</i>
    </button>)}
    <span className="rv-spacer"/>
    <Tip label="撤销上一笔"><button type="button" aria-label="撤销上一笔" disabled={!undo} onClick={undo}><Undo2 size={17}/></button></Tip>
    <Tip label="收起标注工具"><button type="button" aria-label="收起标注工具" onClick={done}><X size={17}/></button></Tip>
  </div>
}

function Shape({stroke}:{stroke:Stroke}) {
  const points = stroke.points.map(([x,y])=>[x*1000,y*1000])
  const [x,y] = points[0]
  const [ex,ey] = points[points.length-1]
  const dx = ex-x
  const dy = ey-y
  const attrs = {stroke:stroke.color, vectorEffect:'non-scaling-stroke'}
  if (!dx && !dy && points.length <= 2) return <path {...attrs} d={'M'+x+' '+y+' l0.1 0.1'}/>
  if (stroke.tool === 'rect') return <rect {...attrs} x={Math.min(x,ex)} y={Math.min(y,ey)} width={Math.abs(dx)} height={Math.abs(dy)}/>
  if (stroke.tool === 'ellipse') return <ellipse {...attrs} cx={x+dx/2} cy={y+dy/2} rx={Math.abs(dx)/2} ry={Math.abs(dy)/2}/>
  if (stroke.tool === 'arrow') {
    const angle = Math.atan2(dy,dx)
    const len = Math.min(Math.hypot(dx,dy)*0.38,30)
    const wing = (rad:number) => [ex-len*Math.cos(angle+rad),ey-len*Math.sin(angle+rad)]
    return <polyline {...attrs} points={[[x,y],[ex,ey],wing(0.55),[ex,ey],wing(-0.55)].join(' ')}/>
  }
  return <polyline {...attrs} points={points.join(' ')}/>
}

function relativePoint(e:PointerEvent<SVGSVGElement>):Point {
  const {left,top,width,height} = e.currentTarget.getBoundingClientRect()
  const clamp = (n:number) => Math.round(Math.max(0,Math.min(1,n))*10000)/10000
  return [clamp((e.clientX-left)/width),clamp((e.clientY-top)/height)]
}

export function Markup({strokes,tool,color,add,ratio}:{
  strokes:Stroke[], tool:Tool|null, color?:string, add?:(s:Stroke)=>void, ratio:number
}) {
  const [current,setCurrent] = useState<Stroke>()
  const pointer = useRef<number|null>(null)
  const count = strokes.reduce((sum,s)=>sum+s.points.length,0)
  function start(e:PointerEvent<SVGSVGElement>) {
    if (!tool || !color || !add || e.button !== 0 || pointer.current !== null) return
    if (strokes.length >= 100 || count >= 9999) {
      toast('这条评论的标注已满，请先发送或撤销部分笔画','info')
      return
    }
    e.currentTarget.setPointerCapture(e.pointerId)
    pointer.current = e.pointerId
    setCurrent({tool,color,points:[relativePoint(e)]})
  }
  function update(e:PointerEvent<SVGSVGElement>,finish=false) {
    if (!current || pointer.current !== e.pointerId) return
    const point = relativePoint(e)
    const points = current.tool === 'pen' ? [...current.points,point].slice(0,10000-count) : [current.points[0],point]
    const next = {...current,points}
    if (finish) {
      pointer.current = null
      setCurrent(undefined)
      add?.(next)
    } else setCurrent(next)
  }
  return <svg className={'rv-markup' + (tool ? ' drawing' : '')} style={{width:'min(100cqw, '+100*ratio+'cqh)',height:'min(100cqh, '+100/ratio+'cqw)'}}
    viewBox="0 0 1000 1000" preserveAspectRatio="none" fill="none" strokeWidth={3} strokeLinecap="round" strokeLinejoin="round"
    onPointerDown={start} onPointerMove={e=>update(e)} onPointerUp={e=>update(e,true)}
    onPointerCancel={()=>{pointer.current=null;setCurrent(undefined)}}>
    {strokes.map((s,i)=>s.points.length>0 && <Shape key={i} stroke={s}/>)}
    {current && <Shape stroke={current}/>}
  </svg>
}
