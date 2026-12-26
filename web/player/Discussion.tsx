import { useEffect, useMemo, useRef, useState, type RefObject } from 'react'
import {
  ArrowDownToLine, ArrowUp, Brackets, Check, ChevronDown, CircleCheck, CircleDashed, Clock3, Ellipsis, ListFilter, LoaderCircle,
  Link2, LockKeyhole, MessageSquareText, Pencil, Printer, Reply, Search, Trash2, UsersRound, X,
} from 'lucide-react'
import type { Version } from '../../shared/types.ts'
import type { ReviewComment, Stroke } from '../../shared/social.ts'
import { confirmAction, Menu, toast } from '../ui.tsx'
import { audience, clock, displayDate, exportComments, timestamp, Tip, type Review } from './common.tsx'
import { PrintReport } from './PrintReport.tsx'

type Filter = 'all'|'open'|'resolved'|'drawn'|ReviewComment['visibility']
const filters:Record<Filter,string> = {all:'全部评论',open:'未解决',resolved:'已解决',drawn:'带标注', ...audience}
const scopeIcons = {internal:LockKeyhole,project:UsersRound,link:Link2}
export function Initial({name}:{name:string}) {
  const hue = ((name.codePointAt(0) || 1)*79) % 360
  return <span aria-hidden="true" className="rv-initial" style={{backgroundColor:'hsl('+hue+' 30% 30%)',color:'hsl('+hue+' 60% 88%)'}}>{Array.from(name)[0]}</span>
}

interface ListProps {
  review:Review
  version:Version
  selected?:ReviewComment
  select:(c:ReviewComment)=>void
  reply?:(c:ReviewComment)=>void
  share?:string
  allowExport:boolean
  locate:number
  sent:number
}

export function Discussion({review,version,selected,select,reply,share,allowExport,locate,sent}:ListProps) {
  const [filter,setFilter] = useState<Filter>('all')
  const [timeOrder,setTimeOrder] = useState(false)
  const [search,setSearch] = useState(false)
  const [query,setQuery] = useState('')
  const [composing,setComposing] = useState(false)
  const [term,setTerm] = useState('')
  const [print,setPrint] = useState<ReviewComment[]>()
  const list = useRef<HTMLDivElement>(null)
  const comments = review.data?.comments || []
  const fps = version.kind==='video' ? version.fps : 0
  const replies = useMemo(()=>{
    const groups = new Map<string,ReviewComment[]>()
    for (const c of comments) {
      if (!c.parentId) continue
      const group = groups.get(c.parentId) || []
      group.push(c)
      groups.set(c.parentId,group)
    }
    return groups
  },[comments])
  useEffect(()=>{
    if (composing) return
    const timer = window.setTimeout(()=>setTerm(query.trim().toLocaleLowerCase()),250)
    return ()=>clearTimeout(timer)
  },[query,composing])
  const matches = (c:ReviewComment)=>!term || [c.text,c.authorName,timestamp(c,fps)].some(field=>field.toLocaleLowerCase().includes(term))
  const visible = comments.filter(c=>!c.parentId && (filter==='all' || filter==='drawn' && c.drawing.length>0 ||
    c.visibility===filter || filter==='open' && !c.resolved || filter==='resolved' && c.resolved)
    && (matches(c) || replies.get(c.id)?.some(matches)))
    .sort((a,b)=>timeOrder ? (a.time??Infinity)-(b.time??Infinity) : a.createdAt-b.createdAt)
  const chosenComments = ()=>visible.flatMap(c=>[c,...(replies.get(c.id) || [])])
  function resetFilters() {
    setFilter('all')
    setQuery('')
    setTerm('')
    setSearch(false)
  }
  useEffect(()=>{
    if (!locate || !selected) return
    if (!visible.some(c=>c.id===selected.id)) resetFilters()
    requestAnimationFrame(()=>{
      document.getElementById('thread-'+selected.id)?.scrollIntoView({block:'nearest'})
    })
  },[locate])
  useEffect(()=>{
    if (!sent) return
    resetFilters()
    setTimeOrder(false)
    requestAnimationFrame(()=>list.current?.scrollTo({top:list.current.scrollHeight}))
  },[sent])
  async function remove(c:ReviewComment) {
    const hasChildren = replies.has(c.id)
    if (await confirmAction(hasChildren ? '所有回复也将被删除，且无法恢复。' : '删除后无法恢复。', c.parentId?'删除回复？':'删除这条评论？')) {
      await review.mutate('/api/comments/'+c.id,null,c.parentId?'已删除回复':'已删除评论','DELETE')
    }
  }
  function actions(c:ReviewComment) {
    const root = !c.parentId
    const items = []
    if (root && reply) items.push({label:'回复',icon:<Reply size={15}/>,onClick:()=>reply(c)})
    if (c.canResolve && root) items.push({label:c.resolved?'重新打开':'标记已解决',icon:<CircleCheck size={15}/>,onClick:()=>resolve(c)})
    if (c.canDelete) items.push({label:c.parentId?'删除回复':'删除评论',icon:<Trash2 size={15}/>,onClick:()=>remove(c),danger:true})
    return items.length>0 && <Menu trigger={<button type="button" aria-label="更多评论操作" disabled={!!review.busy} className="rv-icon"><Ellipsis size={17}/></button>} items={items}/>
  }
  function resolve(c:ReviewComment) {
    return review.mutate('/api/comments/'+c.id,{resolved:!c.resolved},c.resolved?'评论已重新打开':'已标记解决','PATCH')
  }
  return <>
    {search ? <div className="rv-filter rv-search">
      <Search size={15}/>
      <input autoFocus type="search" aria-label="搜索评论" placeholder="搜索意见、作者或时间码" value={query}
        onCompositionStart={()=>setComposing(true)} onCompositionEnd={()=>setComposing(false)}
        onKeyDown={e=>{if(e.key==='Escape' && !composing){e.stopPropagation();setQuery('');setSearch(false)}}}
        onChange={e=>setQuery(e.target.value)}/>
      <button type="button" aria-label="关闭搜索" onClick={()=>{setSearch(false);setQuery('');setTerm('')}}><X size={16}/></button>
    </div> : <div className="rv-filter">
      <Menu trigger={<button type="button" aria-label="筛选评论"><ListFilter size={15}/>{filters[filter]}<ChevronDown size={13}/></button>}
        items={(Object.keys(filters) as Filter[]).filter(key=>!(key in audience) || comments.some(c=>c.visibility===key))
          .map(key=>({label:filters[key],icon:filter===key?<Check size={15}/>:undefined,onClick:()=>setFilter(key)}))}/>
      <div className="rv-fill"/>
      <Menu trigger={<button type="button" aria-label="评论排序">{timeOrder?'按时间码':'按发表时间'}<ChevronDown size={13}/></button>}
        items={[{label:'按发表时间',onClick:()=>setTimeOrder(false)},{label:'按时间码',onClick:()=>setTimeOrder(true)}]}/>
      {comments.length>0 && <Tip label="搜索评论"><button type="button" aria-label="搜索评论" className="rv-icon" onClick={()=>setSearch(true)}><Search size={15}/></button></Tip>}
      {allowExport && visible.length>0 && exportMenu()}
    </div>}
    {search && <div className="rv-search-results"><span>{filters[filter]} · {visible.length} 条讨论</span>{allowExport && visible.length>0 && exportMenu()}</div>}
    <div className="rv-thread-list" ref={list}>
      {!visible.length && <div className="rv-empty">
        <MessageSquareText size={29} strokeWidth={1.5}/>
        {comments.length ? <>没有符合条件的评论<button type="button" className="btn" onClick={resetFilters}>查看全部</button></> :
          <>{review.data?.canComment?'还没有评论，留下第一条意见吧':'还没有评论'}</>}
      </div>}
      {visible.map(c=><article key={c.id} id={'thread-'+c.id} className={'rv-thread'+(selected?.id===c.id?' selected':'')+(c.resolved?' resolved':'')}>
        <div className="rv-author">
          <Initial name={c.authorName}/>
          <strong>{c.authorName}</strong>
          {c.guest && <small>访客</small>}
          <time>{displayDate(c.createdAt)}</time>
          <span className="rv-fill"/>
          {c.canResolve ? <Tip label={c.resolved?'重新打开':'标记已解决'}>
            <button type="button" aria-label={c.resolved?'重新打开':'标记已解决'} aria-pressed={c.resolved} className="rv-icon rv-resolve" disabled={!!review.busy} onClick={()=>resolve(c)}>
              {review.busy==='/api/comments/'+c.id ? <LoaderCircle className="rv-spin" size={15}/> : c.resolved?<CircleCheck size={17}/>:<CircleDashed size={17}/>}
            </button>
          </Tip>:c.resolved && <CircleCheck size={16} color="var(--accent)" aria-label="已解决"/>}
          {actions(c)}
        </div>
        <button type="button" className="rv-message" onClick={()=>select(c)}>
          {(c.time!==null || c.drawing.length>0) && <span className="rv-stamp">
            {c.drawing.length>0 && <Pencil size={11}/>}{timestamp(c,fps)}
          </span>}{c.text || '画面标注'}
        </button>
        {!share && <Scope value={c.visibility}/>}
        {replies.get(c.id)?.map(r=><div className="rv-response" key={r.id}>
          <div className="rv-author"><strong>{r.authorName}</strong>{r.guest && <small>访客</small>}<time>{displayDate(r.createdAt)}</time>
            <span className="rv-fill"/>{actions(r)}</div>
          <p>{r.text}</p>
        </div>)}
        {reply && <button type="button" className="rv-reply" onClick={()=>reply(c)}><Reply size={13}/>回复</button>}
      </article>)}
    </div>
    {print && <PrintReport version={version} comments={print} onClose={()=>setPrint(undefined)}/>}
  </>
  function exportMenu() {
    return <Menu trigger={<button aria-label="导出筛选结果" type="button" className="rv-icon"><ArrowDownToLine size={16}/></button>}
      items={[
        {label:'导出 CSV · '+visible.length+' 条讨论',icon:<ArrowDownToLine size={15}/>,onClick:()=>exportComments(chosenComments(),version)},
        ...(!share ? [{label:'打印图文意见 / 保存 PDF',icon:<Printer size={15}/>,onClick:()=>setPrint(chosenComments())}] : []),
      ]}/>
  }
}

function Scope({value}:{value:ReviewComment['visibility']}) {
  const Icon=scopeIcons[value]
  return <small className={'rv-visibility '+value}><Icon size={12}/>{audience[value]}</small>
}

export interface Draft {
  text:string
  drawing:Stroke[]
  reply?:ReviewComment
  timed:boolean
  start:number|null
  end:number|null
  visibility:'internal'|'project'
}
export const blank:Draft = {text:'',drawing:[],timed:true,start:null,end:null,visibility:'internal'}

interface ComposerProps {
  version:Version
  review:Review
  share?:string
  name:string
  setName:(s:string)=>void
  draft:Draft
  update:(d:Draft)=>void
  at:number
  pause:()=>number
  mark:(out:boolean)=>void
  sent:()=>void
  inputRef:RefObject<HTMLTextAreaElement|null>
  edit?:()=>void
  editing:boolean
}

export function Composer({version,review,share,name,setName,draft,update,at,pause,mark,sent,inputRef,edit,editing}:ComposerProps) {
  const [error,setError] = useState('')
  const guestField = useRef<HTMLInputElement>(null)
  const {reply,timed,drawing,text,start,end,visibility} = draft
  const media = version.kind==='audio' || version.kind==='video'
  const fps = version.kind==='video' ? version.fps : 0
  const url = review.base+'/comments'
  const posting = review.busy===url
  const canSend = !!text.trim() || drawing.length>0
  async function send() {
    if (!canSend || review.busy) return
    if (share && !name.trim()) {
      setError('请先填写访客署名')
      guestField.current?.focus()
      return
    }
    if (reply && !review.data?.comments.some(c=>c.id===reply.id)) {
      toast('原评论已删除，请取消回复后重新发送','error')
      return
    }
    const payload = {text:text.trim(), guestName:share?name.trim():undefined,
      ...(reply? {parentId:reply.id} : {
        visibility:review.data?.canChooseVisibility ? visibility : undefined,
        drawing, time:media && timed ? start??at : null, endTime:media && timed ? end : null,
      })}
    if (await review.mutate(url,payload,reply?'回复已发送':'评论已发送')) sent()
  }
  const attachTime = timed && media && !reply
  return <section className="rv-compose" aria-label={reply?'回复评论':'发表评论'}>
    {share && <label className="rv-guest">署名
      <input ref={guestField} value={name} placeholder="你的名字" maxLength={40} aria-invalid={!!error}
        onChange={e=>{setName(e.target.value);setError('')}} disabled={posting}/>
    </label>}
    {error && <p role="alert" className="rv-error">{error}</p>}
    {reply && <div className="rv-reply-target"><span>回复 {reply.authorName} · {audience[reply.visibility]}可见</span>
      <button type="button" aria-label="取消回复" onClick={()=>update({...draft,reply:undefined})}><X size={14}/></button></div>}
    {!share && !reply && <div className="rv-scope">
      {review.data?.canChooseVisibility ? <Menu trigger={<button type="button" disabled={posting} aria-label="评论可见范围">
        <Scope value={visibility}/><ChevronDown size={13}/></button>} items={[
          {label:'仅内部成员可见',icon:<LockKeyhole size={15}/>,onClick:()=>update({...draft,visibility:'internal'})},
          {label:'项目全员，含外部成员',icon:<UsersRound size={15}/>,onClick:()=>update({...draft,visibility:'project'})},
        ]}/> : <Scope value="project"/>}
      {visibility==='project' && review.data?.canChooseVisibility && <small>外部项目成员可见</small>}
    </div>}
    <div className="rv-box">
      <textarea ref={inputRef} placeholder={reply?'写下回复…':'写下审阅意见…'} aria-label={reply?'回复内容':'审阅意见'} maxLength={3000} value={text}
        onFocus={()=>{const n=pause();if(attachTime && start===null) update({...draft,start:n})}}
        onChange={e=>update({...draft,text:e.target.value})} disabled={posting}
        onKeyDown={e=>{
          if (e.key==='Enter' && !e.shiftKey && !e.nativeEvent.isComposing && e.nativeEvent.keyCode!==229 && window.matchMedia('(min-width: 768px)').matches) {
            e.preventDefault()
            void send()
          }
        }}/>
      {text.length>2600 && <small>{text.length}/3000</small>}
      <div className="rv-compose-actions">
        {media && !reply && <>
          <Tip label={timed?'改为整体评论':'关联当前时间'}>
            <button type="button" aria-label={timed?'改为整体评论':'关联当前时间'} aria-pressed={timed} className="rv-clock" onClick={()=>{
              const n=pause()
              update({...draft,timed:!timed,start:timed?null:n,end:null})
            }}>
              <Clock3 size={13}/>{timed?clock(start??at,fps):'整体'}{timed && end!==null && ' – '+clock(end,fps)}
            </button>
          </Tip>
          <Menu trigger={<button type="button" aria-label="设置时间区间"><Brackets size={16}/></button>}
            items={[
              {label:'设为起点 · I',onClick:()=>mark(false)},
              {label:'设为终点 · O',onClick:()=>mark(true)},
              {label:'使用当前时间点',onClick:()=>update({...draft,start:pause(),end:null,timed:true})},
            ]}/>
        </>}
        {!reply && edit && <Tip label="画面标注 · P"><button type="button" aria-label="添加画面标注" aria-pressed={editing} onClick={edit}>
          <Pencil size={15}/>{drawing.length>0 && drawing.length}
        </button></Tip>}
        <div className="rv-fill"/>
        <Tip label="发送 · Enter，换行 · Shift + Enter">
          <button type="button" className="rv-send" aria-label="发送评论" disabled={!canSend || !!review.busy} onClick={()=>void send()}>
            {posting ? <LoaderCircle size={16} className="rv-spin"/> : <ArrowUp size={18} strokeWidth={2.5}/>}
          </button>
        </Tip>
      </div>
    </div>
  </section>
}
