import { useEffect, useState } from 'react'
import { Check, Clock3, History, LoaderCircle, UsersRound } from 'lucide-react'
import type { Approval } from '../../shared/social.ts'
import type { Version } from '../../shared/types.ts'
import { confirmAction } from '../ui.tsx'
import { publicDemo } from '../api.ts'
import { clock, displayDate, qualityName, statusText, type Review } from './common.tsx'
import { Initial } from './Discussion.tsx'

function Record({item}:{item:Approval}) {
  return <article className="rv-approval">
    <div className="rv-author"><strong>{item.creatorName}</strong> 发起<time>{displayDate(item.createdAt)}</time>
      <span className="rv-fill"/><span className={'rv-status '+item.status}>{statusText[item.status]}</span></div>
    {item.note && <p>{item.note}</p>}
    {item.reviewers.map(r=><div key={r.id} className="rv-reviewer">
      <div className="rv-author"><Initial name={r.name}/><strong>{r.name}</strong>
        {r.decidedAt && <time>{displayDate(r.decidedAt)}</time>}<span className="rv-fill"/>
        <span className={'rv-verdict '+r.decision}>{r.decision==='pending' ? (item.status==='pending'?'待审批':'未审批') : statusText[r.decision]}</span>
      </div>
      {r.note && <p>{r.note}</p>}
    </div>)}
  </article>
}

export function ApprovalPanel({review,dirty,pause}:{review:Review,dirty:(edited:boolean)=>void,pause:()=>void}) {
  const {data,busy,base,mutate} = review
  const [note,setNote] = useState('')
  const [chosen,setChosen] = useState<string[]>([])
  const [error,setError] = useState('')
  useEffect(()=>dirty(!!note.trim() || chosen.length>0),[note,chosen,dirty])
  if (!data) return null
  const [active,...history] = [...data.approvals].sort((a,b)=>b.createdAt-a.createdAt)
  const pending = active?.status==='pending'
  const submit = !pending && data.canSubmit
  async function start() {
    if (!chosen.length) {
      setError('请至少选择一位审批人')
      return
    }
    if (await mutate(base+'/approvals',{reviewerIds:chosen,note:note.trim()},'已发起审批')) reset()
  }
  function reset() {
    setError('')
    setChosen([])
    setNote('')
  }
  async function decide(decision:'approved'|'changes'|'cancelled') {
    if (decision==='cancelled' && !await confirmAction('将终止本轮审批，已有的审批意见会保留。','撤回审批？')) return
    if (decision==='changes' && !note.trim()) {
      setError('请填写需要修改的内容')
      return
    }
    if (await mutate('/api/approvals/'+active.id+'/decide',{decision,note:note.trim()},decision==='cancelled'?'审批已撤回':'已提交审批意见')) reset()
  }
  const canAct = pending && active.canDecide
  return <div className="rv-side-scroll">
    {active && <Record item={active}/>}
    {!active && !submit && !data.feedback.length && <div className="rv-empty"><Clock3 size={26}/>此版本还没有审批记录</div>}
    {submit && <div className="rv-approval-form">
      <h3><UsersRound size={17}/>{active?'重新发起审批':'选择审批人'}</h3>
      {data.reviewers.length ? <>
        <small>所有人通过后完成审批，任一人要求修改即退回。</small>
        <div className="rv-people">
          {data.reviewers.map(person=><button type="button" aria-label={person.name} aria-pressed={chosen.includes(person.id)} key={person.id} disabled={!!busy}
            onClick={()=>{
              setChosen(list=>list.includes(person.id) ? list.filter(id=>id!==person.id) : [...list,person.id])
              setError('')
            }}>
            <Initial name={person.name}/><b>{person.name}</b><span className="rv-fill"/>{chosen.includes(person.id) && <Check size={16}/>}
          </button>)}
        </div>
      </> : <p>{publicDemo()?'请先给内置成员分配项目审阅权限。':'没有可选成员，请先在团队中邀请审阅者。'}</p>}
    </div>}
    {(canAct || submit && data.reviewers.length>0) && <div className="rv-approval-form">
      <label>{submit?'送审说明（选填）':'审批意见'}
        <textarea value={note} rows={3} className="input" onFocus={pause} disabled={!!busy} maxLength={1000} placeholder={submit?'说明需要重点确认的内容':'如需修改，请填写具体意见'}
          onChange={e=>{setNote(e.target.value);setError('')}}/>
      </label>
      {note.length>900 && <small>{note.length}/1000</small>}
      {error && <p role="alert" className="rv-error">{error}</p>}
      <div className="rv-approval-buttons">
        {canAct && <button type="button" className="btn" disabled={!!busy} onClick={()=>void decide('changes')}>要求修改</button>}
        <button type="button" className="btn primary" disabled={!!busy} onClick={()=>void (submit ? start() : decide('approved'))}>
          {busy && <LoaderCircle size={15} className="rv-spin"/>}{submit?'发起审批':'通过审批'}
        </button>
      </div>
    </div>}
    {pending && active.canCancel && <button type="button" disabled={!!busy} className="btn rv-cancel" onClick={()=>void decide('cancelled')}>撤回审批</button>}
    {!!data.feedback.length && <><h3>外链审阅意见</h3>
      {data.feedback.map(item=><article className="rv-approval" key={item.id}>
        <div className="rv-author"><strong>{item.guestName}</strong><small>访客</small><time>{displayDate(item.createdAt)}</time>
          <span className="rv-fill"/><span className={'rv-status '+item.decision}>{statusText[item.decision]}</span>
        </div>
        {item.note && <p>{item.note}</p>}
      </article>)}
    </>}
    {history.length>0 && <><h3><History size={16}/>历史审批</h3>{history.map(item=><Record key={item.id} item={item}/>)}</>}
  </div>
}

export function InfoPanel({version:v,download,share,retry}:{version:Version,download:boolean,share?:string,retry?:()=>void}) {
  const size = (v.size / (1024*1024)).toFixed(2)
  const status = {ready:'就绪',queued:'等待处理',processing:'处理中',failed:'处理失败'}
  return <div className="rv-side-scroll">
    <h3>文件信息</h3>
    <dl className="rv-meta">
      <dt>文件名</dt><dd>{v.name}</dd>
      <dt>版本</dt><dd>V{v.number}</dd>
      <dt>文件大小</dt><dd>{size} MB</dd>
      <dt>格式</dt><dd>{v.mime || '未知'}</dd>
      {!share && <><dt>上传者</dt><dd>{v.uploaderName || '访客'}</dd></>}
      <dt>上传时间</dt><dd>{new Date(v.createdAt).toLocaleString('zh-CN',{hour12:false})}</dd>
      {v.width>0 && <><dt>尺寸</dt><dd>{v.width} × {v.height}</dd></>}
      {v.fps>0 && v.kind==='video' && <><dt>帧率</dt><dd>{Number(v.fps.toFixed(3))} fps</dd></>}
      {v.duration>0 && <><dt>时长</dt><dd>{clock(v.duration)}</dd></>}
      <dt>处理状态</dt><dd>{status[v.status]}</dd>
      {v.qualities.length>0 && <><dt>预览</dt><dd>{v.qualities.map(qualityName).join(' · ')}</dd></>}
      <dt>原件下载</dt><dd>{download?'允许':'未授权'}</dd>
    </dl>
    {v.status==='failed' && retry && <button type="button" className="btn" onClick={retry}>重试转码</button>}
  </div>
}

interface FeedbackProps {
  review:Review
  version:Version
  name:string
  setName:(value:string)=>void
  dirty:(edited:boolean)=>void
  pause:()=>void
}

export function GuestPanel({review,version,name,setName,dirty,pause}:FeedbackProps) {
  const existing = review.data?.feedback[0]
  const [choice,setChoice] = useState<'approved'|'changes'>()
  const [note,setNote] = useState<string>()
  const [error,setError] = useState('')
  const [editing,setEditing] = useState(false)
  const decision = choice ?? existing?.decision
  const message = note ?? existing?.note ?? ''
  const edited = !!choice || note!==undefined
  useEffect(()=>dirty(edited),[dirty,edited])
  function reset() {
    setNote(undefined)
    setChoice(undefined)
    setEditing(false)
    setError('')
  }
  async function submit() {
    if (!name.trim()) {setError('请填写署名');return}
    if (!decision) {setError('请选择审阅结果');return}
    if (decision==='changes' && !message.trim()) {setError('请说明需要修改的内容');return}
    if (await review.mutate(review.base+'/feedback',{guestName:name.trim(),decision,note:message.trim()},
      existing?'已更新审阅结果':'已提交审阅结果')) reset()
  }
  return <div className="rv-side-scroll rv-approval-form">
    <h3>V{version.number} · 你的审阅结果</h3>
    {existing && !editing ? <>
      <article className="rv-approval">
        <div className="rv-author"><strong>{existing.guestName}</strong><time>{displayDate(existing.createdAt)}</time>
          <span className="rv-fill"/><span className={'rv-status '+existing.decision}>{statusText[existing.decision]}</span>
        </div>
        {existing.note && <p>{existing.note}</p>}
      </article>
      <button type="button" className="btn" onClick={()=>{setName(existing.guestName);setEditing(true)}}>修改审阅结果</button>
    </> : <>
      <small>{existing?'提交后将替换上一次的结果。':'结果将发给项目团队，其他访客不可见。'}</small>
      <label>署名<input className="input" value={name} onFocus={pause} maxLength={40} placeholder="你的名字" disabled={!!review.busy}
        onChange={e=>{setName(e.target.value);setError('')}}/></label>
      <div className="rv-decisions" role="group" aria-label="审阅结果">
        {(['approved','changes'] as const).map(id=><button key={id} type="button" className={id} aria-pressed={decision===id}
          disabled={!!review.busy} onClick={()=>{setChoice(id);setError('')}}>
          {id===decision && <Check size={14}/>}{id==='approved'?'通过':'需要修改'}
        </button>)}
      </div>
      <label>审阅说明{decision==='changes'?'（必填）':'（选填）'}
        <textarea className="input" rows={3} maxLength={1000} value={message} disabled={!!review.busy} onFocus={pause}
          onChange={e=>{setNote(e.target.value);setError('')}}/>
      </label>
      {message.length>900 && <small>{message.length}/1000</small>}
      {error && <p className="rv-error" role="alert">{error}</p>}
      <div className="rv-approval-buttons">
        {existing && <button type="button" className="btn" disabled={!!review.busy} onClick={reset}>取消</button>}
        <button type="button" className="btn primary" onClick={()=>void submit()} disabled={!!review.busy}>
          {review.busy && <LoaderCircle size={15} className="rv-spin"/>}{existing?'更新审阅结果':'提交审阅结果'}
        </button>
      </div>
    </>}
  </div>
}
