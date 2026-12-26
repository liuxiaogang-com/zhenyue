import {useEffect, useRef, useState, type FormEvent} from 'react'
import {
  ArrowRight, Check, ChevronRight, Clock3, Copy, FileCheck2, Files,
  FolderOpen, HardDrive, LoaderCircle, Play, RefreshCw, Share2,
} from 'lucide-react'
import type {DemoContext, DemoPage, DemoRole} from '../shared/demo.ts'
import {api, post} from './api.ts'
import {Logo, SourceLink, Modal, confirmAction} from './ui.tsx'
import {quotaSize as fmtSize} from './Usage.tsx'
import './demo.css'

export const roleNames: Record<DemoRole, string> = {
  owner: '管理员', editor: '内部剪辑', external: '外部客户', guest: '协作成员',
}
const workspace = (id: string) => '/?team=' + encodeURIComponent(id)
const errorText = (error: unknown) => error instanceof Error ? error.message : '连接失败，请稍后重试'

function CopyLink({token}: {token: string}) {
  const [state, setState] = useState<'idle'|'copying'|'copied'|'manual'>('idle')
  const address = location.origin + '/demo/' + encodeURIComponent(token)
  const copy = async () => {
    if (state === 'copying') return
    setState('copying')
    try {
      await navigator.clipboard.writeText(address)
      setState('copied')
    } catch {
      setState('manual')
    }
  }
  return <>
    <button className="btn primary demo-action" type="button" onClick={copy} disabled={state === 'copying'}>
      {state === 'copying' ? <LoaderCircle className="spinning" size={17}/> : state === 'copied' ? <Check size={17}/> : <Copy size={17}/>}
      <span aria-live="polite">{state === 'copied' ? '体验链接已复制' : '复制体验链接'}</span>
    </button>
    {state === 'manual' && <label className="field">
      <span role="alert">浏览器不支持自动复制，请手动复制链接</span>
      <input className="input" value={address} readOnly onFocus={e => e.target.select()} onClick={e => e.currentTarget.select()}/>
    </label>}
  </>
}

export function DemoEntry({token}: {token: string}) {
  const [info, setInfo] = useState<DemoPage>()
  const [name, setName] = useState('')
  const [request, setRequest] = useState(0)
  const [loading, setLoading] = useState(true)
  const [starting, setStarting] = useState(false)
  const [error, setError] = useState('')
  const [poster, setPoster] = useState(true)
  const submitting = useRef(false)
  const path = '/api/demo/info/' + encodeURIComponent(token)

  useEffect(() => {
    const controller = new AbortController()
    setLoading(true)
    void api<DemoPage>(path, {signal: controller.signal})
      .then(result => { if (!controller.signal.aborted) setInfo(result) })
      .catch(error => { if (!controller.signal.aborted) setError(errorText(error)) })
      .finally(() => { if (!controller.signal.aborted) setLoading(false) })
    return () => controller.abort()
  }, [path, request])

  const state = !info ? 'unknown' : !info.available ? 'closed' : info.canResume ? 'resume'
    : info.signedIn ? 'signed' : info.full ? 'full' : 'ready'
  const retry = () => {
    if (loading || submitting.current) return
    setError('')
    setLoading(true)
    setRequest(n => n + 1)
  }
  const start = async (event: FormEvent) => {
    event.preventDefault()
    if (submitting.current || loading || (state !== 'ready' && state !== 'resume')) return
    submitting.current = true
    setStarting(true)
    setError('')
    try {
      const result = await post<{teamId: string}>('/api/demo/start', {token, name: state === 'ready' ? name.trim() : ''})
      location.replace(workspace(result.teamId))
    } catch (error) {
      setError(errorText(error))
      submitting.current = false
      setStarting(false)
      setRequest(n => n + 1)
    }
  }
  const retryButton = <button type="button" className="btn demo-action" disabled={loading} onClick={retry}>
    {loading ? <LoaderCircle className="spinning" size={17}/> : <RefreshCw size={16}/>}
    {loading ? '正在检查…' : '重新检查'}
  </button>

  return <main className="demo-entry">
    <div className="demo-hero">
      {poster && <img className="demo-poster" src="/api/demo/poster" alt="" fetchPriority="high" referrerPolicy="no-referrer" onError={() => setPoster(false)}/>}
      <Logo/>
      {poster && <div className="demo-caption">
        <strong>黑沙滩上的冰</strong>
        <span>冰岛海岸 · 示例素材</span>
      </div>}
    </div>
    <div className="demo-body">
      <div className="demo-content">
        {state === 'unknown' && (loading ?
          <div className="demo-skeleton" aria-busy="true" aria-label="正在检查体验链接"><i/><i/><i/></div> :
          <><h1>无法打开体验链接</h1>{retryButton}</>)}
        {state === 'closed' && <>
          <h1>体验链接已停用</h1>
          <p>请联系分享者确认体验时间或获取新链接。</p>
          {retryButton}
        </>}
        {state === 'full' && <>
          <h1>体验名额暂时已满</h1>
          <p>有空余名额后就能开始体验，请稍后再试。</p>
          {retryButton}
        </>}
        {state === 'signed' && <>
          <h1>此浏览器已登录帧阅</h1>
          <p>复制体验链接，在其他浏览器或无痕窗口打开，即可保留当前账号的登录状态。</p>
          <CopyLink token={token}/>
          <a className="demo-return" href="/">返回我的工作区<ArrowRight size={15}/></a>
        </>}
        {state === 'resume' && <>
          <h1>继续上次的体验</h1>
          <p>这个浏览器已加入体验空间，可以回到原来的团队继续审片。</p>
        </>}
        {state === 'ready' && info && <>
          <header>
            <h1>体验帧阅工作区</h1>
            <p>无需注册。试试收集素材、整理项目和对比版本，再切换到客户视角，给出反馈、审批作品。</p>
          </header>
          <dl className="demo-limits">
            <div><dt><Clock3 size={15}/>体验时间</dt><dd>{info.lifetimeHours} 小时</dd></div>
            <div><dt><HardDrive size={15}/>上传容量</dt><dd>{fmtSize(info.limitBytes)}</dd></div>
            <div><dt><Files size={15}/>文件上限</dt><dd>{info.maxFiles} 个</dd></div>
          </dl>
        </>}
        {(state === 'ready' || state === 'resume') && info && <form onSubmit={start}
          onKeyDown={e => { if (e.key === 'Enter' && e.nativeEvent.isComposing) e.preventDefault() }}>
          {state === 'ready' && <label className="field">
            <span className="demo-field-label">昵称（选填）<small>{name.length} / 24</small></span>
            <input type="text" className="input" placeholder="用于评论和审批署名" maxLength={24} value={name}
              disabled={starting} autoComplete="nickname" onChange={e => setName(e.target.value)}/>
          </label>}
          <button className="btn primary demo-action" type="submit" disabled={starting || loading}>
            {starting && <LoaderCircle className="spinning" size={18}/>}
            {starting ? state === 'resume' ? '正在进入…' : '正在准备项目…' : state === 'resume' ? '继续体验' : '开始体验'}
            {!starting && <ArrowRight size={18}/>}
          </button>
          <small>单个文件不超过 {fmtSize(info.maxFileBytes)}。体验到期后自动清理，请勿上传敏感内容或文件的唯一副本。</small>
        </form>}
        {error && <p role="alert" className="demo-error">{error}</p>}
        <SourceLink/>
      </div>
    </div>
  </main>
}

function remaining(milliseconds: number) {
  if (milliseconds <= 0) return '体验已到期'
  const minutes = Math.ceil(milliseconds / 60000)
  if (minutes <= 1) return '剩余 ' + Math.ceil(milliseconds / 1000) + ' 秒'
  if (minutes < 60) return '剩余 ' + minutes + ' 分钟'
  return '剩余 ' + Math.floor(minutes / 60) + ' 小时' + (minutes % 60 ? ' ' + minutes % 60 + ' 分钟' : '')
}

interface PanelProps {
  context: DemoContext
  onClose: () => void
  onOpen: (assetId: string) => void
  onVisit: (page: string, projectId?: string) => void
}

export function TrialPanel({context, onClose, onOpen, onVisit}: PanelProps) {
  const [now, setNow] = useState(Date.now)
  const [switching, setSwitching] = useState('')
  const [error, setError] = useState('')
  const lock = useRef(false)
  const {slot, teamId, projectId, assetId, roles, expiresAt, bytes, reserved, files, pendingFiles} = context
  const guest = slot === 'guest'
  const internal = slot === 'owner' || slot === 'editor'
  const expired = now >= expiresAt
  const busy = !!switching
  useEffect(() => {
    if (expired) return
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [expired])
  const changeRole = async (userId: string) => {
    if (lock.current || expired || guest) return
    lock.current = true
    if (pendingFiles && !await confirmAction('切换身份会重新加载页面，当前传输将中断。', '切换身份？')) {
      lock.current = false
      return
    }
    setSwitching(userId)
    setError('')
    try {
      await post('/api/demo/role', {userId})
      location.replace(workspace(teamId))
    } catch (error) {
      setError(errorText(error))
      setSwitching('')
      lock.current = false
    }
  }
  const visit = (action: () => void) => {
    if (lock.current || expired) return
    onClose()
    action()
  }
  const steps = [
    {Icon: FolderOpen, title: projectId && !guest ? '浏览样片项目' : '浏览素材库', detail: internal ? '在文件夹中整理拍摄素材与交付文件' : '查看已获授权的项目和文件',
      open: () => projectId && !guest ? onVisit('project', projectId) : onVisit('all')},
    ...(!guest ? [{Icon: FileCheck2, title: '审批中心', detail: slot === 'editor' ? '在「我发起的」查看送审版本和处理记录' : '查看分配给你的版本，选择通过或退回修改',
      open: () => onVisit('approvals')}] : []),
    ...(internal ? [{Icon: Share2, title: '分享与收集', detail: context.publicDemo
      ? '仅限本体验空间内预览审阅与收集流程' : '查看分享链接、访客反馈与收集记录',
      open: () => onVisit('shares')}] : []),
  ]
  return <Modal title="体验空间" width={510} onClose={() => { if (!busy) onClose() }}
    footer={<>
      <button type="button" className="btn" onClick={onClose} disabled={busy}>关闭</button>
      {!guest && assetId && !expired &&
        <button type="button" className="btn primary" disabled={busy} onClick={() => visit(() => onOpen(assetId))}>
          <Play size={15} fill="currentColor"/>打开主样片
        </button>}
    </>}>
    <div className="demo-panel">
      <div className="demo-meter">
        {context.phoneMasked&&<small>已验证 {context.phoneMasked} · 切换身份后的操作仍关联此号码</small>}
        <div><Clock3 size={16}/><strong>{remaining(expiresAt - now)}</strong>
          <small>{new Date(expiresAt).toLocaleString('zh-CN',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit',hour12:false})} 到期</small>
        </div>
        <label>
          <span>上传容量</span>
          <span>{fmtSize(bytes + reserved)} / {fmtSize(context.limitBytes)}</span>
          <progress value={bytes + reserved} max={context.limitBytes}/>
        </label>
        <small>文件 {files + pendingFiles} / {context.maxFiles} 个 · 单个不超过 {fmtSize(context.maxFileBytes)}</small>
        <small>历史版本和回收站计入额度，示例素材不占用额度。</small>
        {pendingFiles > 0 && <small>含 {pendingFiles} 个传输中的文件，已预留 {fmtSize(reserved)}。{!guest && '切换身份会中断传输。'}</small>}
      </div>
      {expired ? <p className="demo-error" role="alert">体验时间已结束，请返回体验链接查看可用名额。</p> : <>
        {!guest && roles.length > 1 && <section>
          <h3>切换体验身份</h3>
          <div className="demo-roles" role="group" aria-label="体验身份">
            {roles.map(role => <button type="button" key={role.userId}
              aria-pressed={slot === role.slot} aria-busy={switching === role.userId}
              disabled={busy} onClick={() => { if (slot !== role.slot) void changeRole(role.userId) }}>
              <span>{switching === role.userId ? <LoaderCircle className="spinning" size={14}/> :
                slot === role.slot && <Check size={14}/>}{roleNames[role.slot]}</span>
              <small>{role.name}</small>
            </button>)}
          </div>
        </section>}
        {error && <p className="demo-error" role="alert">{error}</p>}
        <section>
          <h3>{guest ? '可访问的内容' : '试试这些操作'}</h3>
          {!guest && assetId && <p>打开主样片，暂停后在画面上标注修改位置。
            {internal ? '试试对比两版的色彩，或在审批面板查看送审意见。' : '再到审批中心查看候选海报。'}</p>}
          <div className="demo-steps">
            {steps.map(({Icon, title, detail, open}) =>
              <button key={title} type="button" disabled={busy} onClick={() => visit(open)}>
                <Icon size={18}/><span>{title}<small>{detail}</small></span><ChevronRight size={16}/>
              </button>)}
          </div>
        </section>
      </>}
    </div>
  </Modal>
}
