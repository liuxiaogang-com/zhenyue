import { useEffect, useRef, useState } from 'react'
import { Dialog, Tabs, Tooltip } from 'radix-ui'
import {
  ArrowLeft, Check, ChevronDown, ChevronLeft, ChevronRight, Columns2, Download, FileCheck2, GalleryHorizontalEnd, Info, Keyboard, LoaderCircle,
  MessageSquareText, PanelRightClose, PanelRightOpen, Plus, Share2,
} from 'lucide-react'
import { defaultAccess, noAccess, type Access, type Asset, type Team, type User, type Version } from '../shared/types.ts'
import type { PublicShare, ReviewComment } from '../shared/social.ts'
import { Menu, Modal, useMobile, confirmAction, toast } from './ui.tsx'
import { Tip, displayDate, mediaSrc, statusText, useReview } from './player/common.tsx'
import { Transport, type TransportHandle } from './player/Transport.tsx'
import { Discussion, Composer, blank, type Draft } from './player/Discussion.tsx'
import { ApprovalPanel, GuestPanel, InfoPanel } from './player/Approval.tsx'
import './player.css'
import {track} from './diagnostics.ts'

type Tab = 'comments'|'approval'|'feedback'|'info'
type Adjacent = {name:string,open:()=>void}
interface Props {
  asset:Asset
  team?:Team
  user?:User
  share?:string
  publicShare?:PublicShare
  navigation?:{previous?:Adjacent,next?:Adjacent}
  guest?:string
  onGuestChange?:(name:string)=>void
  versionId?:string
  initialTab?:Tab
  canComment?:boolean
  canDownload?:boolean
  onClose:()=>void
  onChange:()=>void
  onShare?:(versionId?:string)=>void
  onVersion?:()=>void
}

export default function Player(props:Props) {
  const {team,asset,share,publicShare} = props
  const access = share ? noAccess() : asset.access ?? (team ? defaultAccess(team.role,team.external) : noAccess())
  const historyAllowed = share ? publicShare?.allVersions : access.history
  const versions = historyAllowed ? asset.versions : asset.versions.slice(0,1)
  const newest = versions[0]?.id
  const [selection,setSelection] = useState({id:props.versionId || newest,compare:'',time:0})
  const [dirty,setDirty] = useState(false)
  const [guest,setGuest] = useState(props.guest || '')
  const latest = useRef(newest)
  const current = versions.find(v=>v.id===selection.id) || versions[0]
  function choose(id:string,compare='',time=0) {
    setSelection({id,compare,time})
    if (!share) {
      const url=new URL(location.href)
      if (url.searchParams.get('asset')!==asset.id) return
      url.searchParams.set('version',id)
      history.replaceState(history.state,'',url)
    }
  }
  useEffect(()=>{
    if (latest.current===newest) return
    latest.current=newest
    if (dirty) toast('新版本已上传，可从顶部切换版本','info')
    else choose(newest)
  },[newest,dirty])
  if (!current) return null
  return <Edition key={current.id+':'+Boolean(team?.external)} {...props} asset={{...asset,versions}} access={access}
    version={current} choose={choose} setDirty={setDirty} initialPeer={selection.compare} initialTime={selection.time}
    guest={guest} setGuest={name=>{setGuest(name);props.onGuestChange?.(name)}}/>
}

interface EditionProps extends Props {
  version:Version
  access:Access
  guest:string
  setGuest:(name:string)=>void
  initialTime:number
  initialPeer:string
  choose:(id:string,compare?:string,time?:number)=>void
  setDirty:(d:boolean)=>void
}

function Edition(props:EditionProps) {
  const {asset,share,version:v,onClose,onChange,onVersion,onShare,guest,setGuest,navigation,access,publicShare} = props
  const review = useReview(v.id,share,onChange)
  const comments = review.data?.comments || []
  const mobile = useMobile()
  const feedback = !!share && (review.data?.canFeedback ?? !!publicShare?.allowFeedback)
  const approval = !share && (access.approve || access.submit || !!review.data?.approvals.length || !!review.data?.feedback.length)
  const showDiscussion = !share || (review.data?.canComment ?? publicShare?.allowComment ?? props.canComment ?? false)
  const initial = showDiscussion ? 'comments' : feedback ? 'feedback' : 'info'
  const [draft,setDraft] = useState<Draft>(blank)
  const [approvalDraft,setApprovalDraft] = useState(false)
  const [page,setTab] = useState<Tab>(share ? initial : props.initialTab || initial)
  const tab = (page==='comments' && !showDiscussion || page==='feedback' && !feedback || page==='approval' && !approval) ? initial : page
  const [collapsed,setCollapsed] = useState(false)
  const [compareId,setCompareId] = useState(props.initialPeer)
  const [help,setHelp] = useState(false)
  const [editing,setEditing] = useState(false)
  const [currentTime,setCurrentTime] = useState(0)
  const [selectedId,setSelectedId] = useState('')
  const [locate,setLocate] = useState(0)
  const [sent,setSent] = useState(0)
  const [full,setFull] = useState(false)
  const [fullPanel,setFullPanel] = useState(false)
  const [failedFullscreen,setFailedFullscreen] = useState(false)
  const transport = useRef<TransportHandle>(null)
  const player = useRef<HTMLDivElement>(null)
  const textField = useRef<HTMLTextAreaElement>(null)
  const selected = comments.find(c=>c.id===selectedId)
  const download = share ? !!(publicShare?.allowDownload ?? props.canDownload) : access.download
  const commentable = !!review.data?.canComment && (share ? props.canComment!==false : access.comment)
  const watermark = share ? (review.data?.watermarkText ?? publicShare?.watermarkText ?? '') : ''
  const candidates = asset.versions.filter(item=>item.kind===v.kind && item.id!==v.id && item.kind!=='file')
  const peer = candidates.find(item=>item.id===compareId)
  const pending = v.status==='queued' || v.status==='processing'
  const timed = v.kind==='video' || v.kind==='audio'
  const visibleApproval = review.data && !share
    ? review.data.approvals.find(a=>a.status!=='cancelled')?.status || 'none' : 'none'
  const dirty = approvalDraft || !!draft.text.trim() || !!draft.drawing.length
  useEffect(()=>{track('打开审阅')},[asset.id])
  useEffect(()=>{if(peer)track('对比版本')},[peer?.id])

  useEffect(()=>{
    const viewport = window.visualViewport
    const element = player.current
    if (!mobile || !viewport || !element) return
    const fit = ()=>{
      if (viewport.height<window.innerHeight-110 && element.contains(document.activeElement)) {
        element.style.setProperty('--rv-visible',viewport.height+'px')
        element.dataset.keyboard='open'
      } else {
        element.style.removeProperty('--rv-visible')
        delete element.dataset.keyboard
      }
    }
    viewport.addEventListener('resize',fit)
    return ()=>{
      viewport.removeEventListener('resize',fit)
      element.style.removeProperty('--rv-visible')
      delete element.dataset.keyboard
    }
  },[mobile])

  useEffect(()=>{
    if (share && !guest && review.data?.feedback[0]?.guestName) setGuest(review.data.feedback[0].guestName)
  },[share,review.data?.feedback[0]?.guestName])
  useEffect(()=>{
    props.setDirty(dirty)
    if (!dirty) return
    const warn = (e:BeforeUnloadEvent)=>{e.preventDefault();e.returnValue=true}
    window.addEventListener('beforeunload',warn)
    return ()=>window.removeEventListener('beforeunload',warn)
  },[dirty,props.setDirty])
  useEffect(()=>{
    const change = ()=>{if (!document.fullscreenElement) setFull(false)}
    document.addEventListener('fullscreenchange',change)
    return ()=>{
      document.removeEventListener('fullscreenchange',change)
      if (document.fullscreenElement===document.documentElement) void document.exitFullscreen()
    }
  },[])
  async function toggleFull() {
    if (full) {
      setFull(false)
      if (document.fullscreenElement) await document.exitFullscreen()
      return
    }
    setEditing(false)
    setFullPanel(false)
    setFull(true)
    if (document.fullscreenEnabled && !failedFullscreen) {
      try { await document.documentElement.requestFullscreen() }
      catch { setFailedFullscreen(true) }
    }
  }
  async function leave(action:()=>void) {
    if (review.busy) {
      toast('请等待当前操作完成','info')
      return
    }
    if (dirty && !await confirmAction('尚未提交的评论、标注和审批意见将丢失。','放弃未提交的内容？')) return
    if (full) await toggleFull()
    action()
  }
  function openTab(t:Tab) {
    if (full) setFullPanel(true)
    setCollapsed(false)
    setTab(t)
    if (t!=='comments') setEditing(false)
  }
  function pause() {
    return transport.current?.pause() ?? currentTime
  }
  function focus() {
    pause()
    openTab('comments')
    requestAnimationFrame(()=>textField.current?.focus())
  }
  function select(c:ReviewComment,scroll=false) {
    setEditing(false)
    setSelectedId(c.id)
    pause()
    if (c.time!==null) transport.current?.go(c.time)
    openTab('comments')
    if (scroll) setLocate(n=>n+1)
  }
  function mark(out:boolean) {
    const n=pause()
    openTab('comments')
    if (draft.reply) { toast('回复时不能设置时间区间','info');return }
    if (out && draft.start===null) { toast('请先设置区间起点','info');return }
    if (out && draft.start!==null && draft.start>=n) { toast('请将播放进度移到起点之后','info');return }
    setDraft({...draft,timed:true,start:out?draft.start:n,end:out?n:null})
  }
  function toggleEdit() {
    if (editing) {setEditing(false);return}
    if (draft.reply) { toast('请先结束回复，再添加画面标注','info');return }
    const n = pause()
    if (timed && draft.start!==null) transport.current?.go(draft.start)
    else if (timed) setDraft({...draft,start:n,timed:true})
    openTab('comments')
    setSelectedId('')
    setEditing(true)
  }
  function reply(c:ReviewComment) {
    if (draft.drawing.length || draft.text.trim() && draft.reply?.id!==c.id) {
      toast('请先发送或清空正在填写的评论','info')
      return
    }
    select(c)
    setDraft({...blank,reply:c})
    focus()
  }
  function submitted() {
    if (draft.reply) {
      setSelectedId(draft.reply.id)
      setLocate(n=>n+1)
    } else {
      setSent(n=>n+1)
      setSelectedId('')
    }
    setDraft(blank)
    setEditing(false)
  }
  function retry() {
    void review.mutate('/api/media/'+v.id+'/retry',{},'已重新加入转码队列')
  }
  function move(item?:Adjacent) {
    if (item) void leave(item.open)
  }
  function showKeys() {
    pause()
    setHelp(true)
  }
  const steps = [
    {item:navigation?.previous,Icon:ChevronLeft,label:'上一条素材',key:'['},
    {item:navigation?.next,Icon:ChevronRight,label:'下一条素材',key:']'},
  ]
  const hasSteps = !!(navigation?.next || navigation?.previous)
  const drawEnabled = commentable && (v.kind==='image' || v.kind==='video') && (v.qualities.length>0 || download)
  const canDraw = drawEnabled && !review.busy
  const hasKeys = !mobile && (timed || hasSteps || commentable)
  const versions = asset.versions.map(item=>({
    label:'V'+item.number+' · '+displayDate(item.createdAt),
    icon:item.id===v.id?<Check size={15}/>:undefined,
    onClick:()=>{if (item.id!==v.id) void leave(()=>props.choose(item.id,'',pause()))},
  }))
  if (onVersion && access.version) versions.push({label:'上传新版本',icon:<Plus size={16}/>,onClick:()=>{pause();onVersion()}})
  const compareItems = candidates.map(item=>({
    label:'对比 V'+item.number+' · '+displayDate(item.createdAt),
    icon:item.id===peer?.id?<Check size={15}/>:undefined,onClick:()=>setCompareId(item.id),
  }))
  if (peer) compareItems.unshift({label:'退出对比',icon:undefined,onClick:()=>setCompareId('')})
  return <Dialog.Root open onOpenChange={open=>{if (!open) void leave(onClose)}}>
    <Dialog.Portal>
      <Dialog.Content ref={player} className={'rv-root'+(collapsed?' side-hidden':'')+(full && !fullPanel?' fullscreen':'')} aria-describedby={undefined}
        onOpenAutoFocus={e=>{e.preventDefault();(e.currentTarget as HTMLElement)?.focus()}}
        onEscapeKeyDown={e=>{
          if (e.target instanceof HTMLInputElement && e.target.type==='search') e.preventDefault()
          else if (full) {e.preventDefault();void toggleFull()}
          else if (editing) {e.preventDefault();setEditing(false)}
        }}>
        <Tooltip.Provider delayDuration={320}>
          <header className="rv-header">
            <Tip label="返回 · Esc"><button type="button" className="rv-icon" aria-label="返回" onClick={()=>void leave(onClose)}><ArrowLeft size={20}/></button></Tip>
            {hasSteps && (mobile ? <Menu trigger={<button type="button" className="rv-icon" aria-label="切换素材"><GalleryHorizontalEnd size={16}/></button>}
              items={steps.flatMap(({item,Icon,label})=>item?[{label:label+' · '+item.name,icon:<Icon/>,onClick:()=>move(item)}]:[])}/>
              : <div className="rv-adjacent">{steps.map(({item,Icon,label,key})=><Tip key={key} label={item ? label+' · '+key+'  '+item.name : '没有'+label}>
                <button type="button" disabled={!item} aria-label={label} onClick={()=>move(item)}><Icon size={15}/></button>
              </Tip>)}</div>)}
            <Dialog.Title className="rv-title" title={asset.name}>{asset.name}</Dialog.Title>
            {versions.length>1 ? <Menu trigger={<button type="button" className="rv-version" aria-label="选择版本">V{v.number}<ChevronDown size={14}/></button>} items={versions}/> :
              <span className="rv-current-version">V{v.number}</span>}
            {pending && <span className="rv-process"><LoaderCircle className="rv-spin" size={14}/>转码中</span>}
            {approval && visibleApproval!=='none' && visibleApproval!=='cancelled' &&
              <button type="button" className={'rv-status '+visibleApproval} onClick={()=>openTab('approval')}>{statusText[visibleApproval]}</button>}
            <div className="rv-fill"/>
            {hasKeys && <Tip label="快捷键 · ?"><button type="button" className="rv-icon rv-help" aria-label="快捷键" onClick={showKeys}><Keyboard size={17}/></button></Tip>}
            {candidates.length>0 && <Menu trigger={<button type="button" className="rv-compare-btn" aria-label="版本对比" aria-pressed={!!peer}>
              <Columns2 size={16}/><span>{peer?'对比 V'+peer.number:'版本对比'}</span><ChevronDown size={13}/></button>} items={compareItems}/>}
            {download && <Tip label="下载此版本原件"><a href={mediaSrc(v.id,'original',share,true)} download aria-label="下载原件" className="rv-icon"><Download size={17}/></a></Tip>}
            {onShare && (access.share || props.team?.readOnly) && <button type="button" className="rv-share" aria-label="分享" onClick={()=>{pause();onShare(v.id===asset.versions[0].id?undefined:v.id)}}><Share2 size={15}/><span>分享</span></button>}
            <Tip label={collapsed?'打开侧栏':'收起侧栏'}><button type="button" aria-label={collapsed?'打开侧栏':'收起侧栏'} className="rv-icon rv-collapse"
              onClick={()=>setCollapsed(!collapsed)}>{collapsed?<PanelRightOpen size={18}/>:<PanelRightClose size={18}/>}</button></Tip>
          </header>
          <Transport ref={transport} version={v} peer={peer} share={share} download={download} comments={comments} selected={selected}
            startAt={props.initialTime} watermark={watermark} shortcuts={showKeys}
            next={()=>move(navigation?.next)} previous={()=>move(navigation?.previous)}
            togglePeer={()=>setCompareId(peer?'':candidates[0]?.id || '')}
            swapPeer={peer ? ()=>void leave(()=>props.choose(peer.id,v.id,pause())) : undefined}
            select={c=>select(c,true)} drawing={draft.drawing} draw={drawing=>setDraft({...draft,drawing})}
            editing={editing} toggleEdit={canDraw?toggleEdit:undefined} mark={commentable?mark:undefined}
            focus={commentable?focus:undefined} start={draft.start} end={draft.end} cursor={setCurrentTime}
            retry={access.edit?retry:undefined} fullscreen={full} toggleFull={()=>void toggleFull()}
            panelVisible={fullPanel} togglePanel={()=>{setCollapsed(false);setFullPanel(!fullPanel)}}/>
          <Tabs.Root className="rv-sidebar" value={tab} onValueChange={value=>openTab(value as Tab)}>
            <Tabs.List className="rv-tabs" aria-label="审阅面板">
              {showDiscussion && <Tabs.Trigger value="comments"><MessageSquareText size={15}/>评论{comments.length>0 && <span>{comments.length}</span>}</Tabs.Trigger>}
              {approval && <Tabs.Trigger value="approval"><FileCheck2 size={16}/>审批{!!review.data?.feedback.length && <span>{review.data.feedback.length}</span>}</Tabs.Trigger>}
              {feedback && <Tabs.Trigger value="feedback"><FileCheck2 size={16}/>审阅结果</Tabs.Trigger>}
              <Tabs.Trigger value="info"><Info size={16}/>信息</Tabs.Trigger>
            </Tabs.List>
            {review.error && tab!=='info' && <div className="rv-reload" role="alert">{review.error}
              <button type="button" onClick={()=>void review.refresh()}>重试</button></div>}
            {!review.data && !review.error && tab!=='info' && <div className="rv-empty"><LoaderCircle className="rv-spin" size={22}/>正在加载审阅记录</div>}
            {showDiscussion && <Tabs.Content forceMount value="comments" className="rv-tab-body">
              {review.data && <Discussion version={v} review={review} selected={selected} select={c=>select(c)}
                reply={commentable?reply:undefined} share={share} allowExport={download} locate={locate} sent={sent}/>}
              {commentable && <Composer version={v} review={review} draft={draft} update={setDraft} at={currentTime} pause={pause}
                mark={mark} sent={submitted} share={share} name={guest} setName={setGuest} inputRef={textField}
                edit={canDraw?toggleEdit:undefined} editing={editing}/>}
              {review.data && !commentable && <p className="rv-readonly">仅可查看，未开放评论权限</p>}
            </Tabs.Content>}
            {approval && <Tabs.Content forceMount value="approval" className="rv-tab-body">
              <ApprovalPanel review={review} dirty={setApprovalDraft} pause={pause}/>
            </Tabs.Content>}
            {feedback && <Tabs.Content forceMount value="feedback" className="rv-tab-body">
              {review.data && <GuestPanel review={review} version={v} dirty={setApprovalDraft} name={guest} setName={setGuest} pause={pause}/>}
            </Tabs.Content>}
            <Tabs.Content value="info" className="rv-tab-body">
              <InfoPanel version={v} share={share} download={download} retry={access.edit?retry:undefined}/>
            </Tabs.Content>
          </Tabs.Root>
          {help && <Modal title="审阅快捷键" onClose={()=>setHelp(false)} width={460}>
            <dl className="rv-meta rv-keyboard">
              {timed && <>
                <dt>播放 / 暂停</dt><dd>Space 或 K</dd>
                <dt>{v.kind==='audio'?'前后 1 秒':'前后逐帧'}</dt><dd>← / →</dd>
                <dt>{v.kind==='audio'?'前后 10 秒':'前后十帧'}</dt><dd>Shift + ← / →</dd>
                <dt>静音</dt><dd>M</dd><dt>循环播放</dt><dd>R</dd>
                {commentable && <><dt>标记区间起止</dt><dd>I / O</dd></>}
              </>}
              {commentable && <><dt>添加评论</dt><dd>C</dd><dt>发送 / 换行</dt><dd>Enter / Shift + Enter</dd></>}
              {drawEnabled && <><dt>开始标注</dt><dd>P</dd></>}
              {hasSteps && <><dt>上一条 / 下一条</dt><dd>[ / ]</dd></>}
              {candidates.length>0 && <><dt>版本对比</dt><dd>S</dd></>}
              <dt>全屏</dt><dd>F</dd><dt>快捷键</dt><dd>?</dd>
            </dl>
          </Modal>}
        </Tooltip.Provider>
      </Dialog.Content>
    </Dialog.Portal>
  </Dialog.Root>
}
