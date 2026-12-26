import { useCallback, useEffect, useRef, useState, type FormEvent, type PointerEvent } from 'react'
import { ArrowRight, ChevronsRight, LoaderCircle, RefreshCw, X } from 'lucide-react'
import { api, ApiError, post } from './api.ts'
import { Logo, SourceLink, Tip } from './ui.tsx'
import { quotaSize } from './Usage.tsx'
import './demoAccess.css'

type Access = {
  preview?: {username: string; password: string}
  enabled: boolean
  smsReady: boolean
  full: boolean
  lifetimeHours: number
  limitBytes: number
  maxFileBytes: number
  maxFiles: number
}
type Challenge = { id: string; background: string; piece: string }
type Delivery = { requestId: string; retryAfter: number; expiresIn: number }
type Sent = { phone: string; requestId: string; retryAt: number; expiresAt: number }

const pictureWidth = 320
const pieceWidth = 52
const maxOffset = pictureWidth - pieceWidth

function failure(error: unknown, action: 'send' | 'login' | 'puzzle') {
  if (error instanceof ApiError) {
    if (error.code === 'DEMO_PUZZLE') return '拼图未对齐或已失效，请重新滑动'
    if (error.code === 'DEMO_SMS_EXPIRED') return '验证码已失效，请重新完成拼图并获取验证码'
    if (error.code === 'DEMO_SMS_LIMIT') return '已达到短信发送上限，请稍后再试'
    if (error.status === 429) return '操作过于频繁，请稍后再试'
    if (error.status === 409) return '演示名额暂满，请稍后再试'
    if (error.status === 410) return '演示已暂停，请稍后重新打开'
    if (!error.status) return '连接中断，操作结果未确认，请检查网络后重试'
    if (action === 'login' && [400, 401, 403].includes(error.status)) return '验证码有误，请核对后再试'
  }
  if (action === 'puzzle') return '拼图加载失败，请换一张'
  return action === 'send' ? '短信发送失败，请稍后重试' : '暂时无法登录，请稍后重试'
}

const validPhone = (value: string) => /^1[3-9]\d{9}$/.test(value)
const masked = (phone: string) => phone.slice(0, 3) + ' **** ' + phone.slice(-4)

type PuzzleProps = {
  challenge: Challenge
  value: number
  disabled: boolean
  error?: string
  onChange: (value: number) => void
  onImageError: () => void
}

function Puzzle({ challenge, value, disabled, error, onChange, onImageError }: PuzzleProps) {
  const stage = useRef<HTMLDivElement>(null)
  const range = useRef<HTMLInputElement>(null)
  const drag = useRef<{ pointer: number; grab: number } | null>(null)
  const position = (clientX: number) => {
    const bounds = stage.current!.getBoundingClientRect()
    return (clientX - bounds.left) * pictureWidth / bounds.width
  }
  const move = (event: PointerEvent) => {
    if (disabled || drag.current?.pointer !== event.pointerId) return
    const next = Math.round(position(event.clientX) - drag.current.grab)
    onChange(Math.max(0, Math.min(maxOffset, next)))
  }
  function grab(event: PointerEvent) {
    if (disabled || !event.isPrimary || event.button !== 0) return
    event.preventDefault()
    range.current?.focus({ preventScroll: true })
    event.currentTarget.setPointerCapture(event.pointerId)
    const distance = position(event.clientX) - value
    drag.current = { pointer: event.pointerId, grab: distance >= 0 && distance <= pieceWidth ? distance : pieceWidth / 2 }
    move(event)
  }
  const handlers = {
    onPointerDown: grab, onPointerMove: move,
    onLostPointerCapture: () => { drag.current = null }
  }
  const placement = { width: pieceWidth / pictureWidth * 100 + '%', left: value / pictureWidth * 100 + '%' }
  return <>
    <div className="dx-image" ref={stage}>
      <img src={challenge.background} width="320" height="128" alt="请将左侧拼图与画面中的缺口对齐"
        draggable={false} onError={onImageError}/>
      <img {...handlers} className="dx-piece" style={placement} src={challenge.piece} width="52" height="128"
        alt="" draggable={false} onError={onImageError}/>
    </div>
    <div className="dx-range">
      <input {...handlers} ref={range} id="dx-offset" type="range" min="0" max={maxOffset} step="1"
        aria-label="调整拼图位置" aria-invalid={Boolean(error)} aria-describedby={error ? 'dx-offset-error' : 'dx-instruction'}
        disabled={disabled} value={value} onChange={event => onChange(event.currentTarget.valueAsNumber)}/>
      <span className="dx-track" aria-hidden="true" style={{ width: (value + pieceWidth / 2) / pictureWidth * 100 + '%' }}/>
      <span className="dx-knob" aria-hidden="true" style={placement}><ChevronsRight size={21}/></span>
    </div>
    {error && <p id="dx-offset-error" className="dx-error">{error}</p>}
  </>
}

function PreviewLogin({preview,onSuccess}: {preview: NonNullable<Access['preview']>; onSuccess: () => void}) {
  const [username,setUsername] = useState(preview.username)
  const [password,setPassword] = useState(preview.password)
  const [busy,setBusy] = useState(false)
  const [error,setError] = useState('')
  async function login(event: FormEvent) {
    event.preventDefault()
    if (busy) return
    setBusy(true)
    setError('')
    try {
      const {teamId} = await post<{teamId:string}>('/api/demo/preview',{username,password})
      const url = new URL('/', location.origin)
      url.searchParams.set('team',teamId)
      const query = new URLSearchParams(location.search)
      for (const key of ['page','project','folder','asset','version']) {
        const value = query.get(key)
        if (value && (key === 'page' ? value === 'project' : /^[a-f0-9-]{36}$/.test(value)))
          url.searchParams.set(key,value)
      }
      history.replaceState(null,'',url)
      onSuccess()
    } catch (err) {
      setError((err as Error).message)
    } finally { setBusy(false) }
  }
  return <form className="dx-form dx-preview" onSubmit={login} autoComplete="off">
    <header className="dx-heading">
      <h1>体验帧阅</h1>
      <p className="dx-note">从一部自然短片开始，浏览素材、对比剪辑版本，查看逐帧批注和审批记录。</p>
    </header>
    <div className="dx-credentials">
      <label>演示账号<input type="text" autoCapitalize="none" spellCheck={false} autoComplete="off" value={username}
        onChange={e=>setUsername(e.target.value)} required disabled={busy}/></label>
      <label>演示密码<input type="text" autoCapitalize="none" spellCheck={false} autoComplete="off" value={password}
        onChange={e=>setPassword(e.target.value)} required disabled={busy}/></label>
    </div>
    {error&&<div className="dx-error" role="alert">{error} <button type="button" onClick={()=>{
      setUsername(preview.username);setPassword(preview.password);setError('')
    }}>重新填入</button></div>}
    <button className="btn primary dx-submit" type="submit" disabled={busy}>
      {busy?<><LoaderCircle className="dx-spin" size={17}/>正在进入…</>:<>进入演示空间<ArrowRight size={17}/></>}
    </button>
    <p className="dx-note">公开账号已填好，无需注册。可分享样例链接，无法上传、修改或下载原件。</p>
  </form>
}

export default function DemoAccess({ onSuccess }: { onSuccess: () => void }) {
  const [access, setAccess] = useState<Access>()
  const [loadError, setLoadError] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const [challenge, setChallenge] = useState<Challenge>()
  const [puzzleError, setPuzzleError] = useState('')
  const [offset, setOffset] = useState<number | null>(null)
  const [phone, setPhone] = useState('')
  const [code, setCode] = useState('')
  const [sent, setSent] = useState<Sent>()
  const [verifying, setVerifying] = useState(false)
  const [now, setNow] = useState(Date.now)
  const [invalidPhone, setInvalidPhone] = useState(false)
  const [invalidOffset, setInvalidOffset] = useState(false)
  const [serverError, setServerError] = useState('')
  const [busy, setBusy] = useState(false)
  const phoneInput = useRef<HTMLInputElement>(null)
  const otpInput = useRef<HTMLInputElement>(null)
  const submitting = useRef(false)
  const loading = useRef(false)
  const remaining = sent && sent.phone === phone ? Math.max(0, Math.ceil((sent.retryAt - now) / 1000)) : 0
  const expired = !!sent && sent.expiresAt <= now
  const codeStep = verifying && sent

  const refresh = useCallback(async () => {
    if (loading.current) return
    loading.current = true
    setOffset(null)
    setChallenge(undefined)
    setInvalidOffset(false)
    setPuzzleError('')
    try {
      setChallenge(await post<Challenge>('/api/demo/challenge', {}))
    } catch (error) {
      setPuzzleError(failure(error, 'puzzle'))
    } finally {
      loading.current = false
    }
  }, [])

  useEffect(() => {
    const controller = new AbortController()
    api<Access>('/api/demo/access', { signal: controller.signal }).then(info => {
      if (controller.signal.aborted) return
      setAccess(info)
      if (info.enabled && info.smsReady) void refresh()
    }).catch(() => {
      if (!controller.signal.aborted) setLoadError(true)
    })
    return () => controller.abort()
  }, [attempt, refresh])

  useEffect(() => {
    if (!sent || expired) return
    const tick = () => setNow(Date.now())
    const timer = window.setInterval(tick, 1000)
    document.addEventListener('visibilitychange', tick)
    return () => {
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', tick)
    }
  }, [sent, expired])

  useEffect(() => {
    if (verifying && !busy && !expired) {
      otpInput.current?.focus()
      otpInput.current?.select()
    }
  }, [verifying, busy, expired])

  function restart() {
    if (submitting.current || loading.current) return
    setAccess(undefined)
    setLoadError(false)
    setServerError('')
    setAttempt(n => n + 1)
  }

  function editPhone(value: string) {
    const next = value.replace(/[\s()-]/g, '').replace(/^(?:\+86|0086)/, '').replace(/\D/g, '')
    setPhone(next)
    if (invalidPhone) setInvalidPhone(!validPhone(next))
    setServerError('')
  }

  function backToPuzzle(changeNumber: boolean, notice = '') {
    setVerifying(false)
    setCode('')
    setServerError(notice)
    if (changeNumber) setPhone('')
    void refresh()
  }

  async function send() {
    if (loading.current || submitting.current || !challenge) return
    if (sent && phone === sent.phone && sent.retryAt > Date.now()) return
    if (!validPhone(phone)) {
      setInvalidPhone(true)
      phoneInput.current?.focus()
      return
    }
    if (offset === null) {
      setInvalidOffset(true)
      document.getElementById('dx-offset')?.focus()
      return
    }
    submitting.current = true
    setBusy(true)
    setServerError('')
    try {
      const { requestId, retryAfter, expiresIn } = await post<Delivery>('/api/demo/send', {
        phone, challengeId: challenge.id, offset
      })
      const time = Date.now()
      setNow(time)
      setSent({ phone, requestId, retryAt: time + retryAfter * 1000, expiresAt: time + expiresIn * 1000 })
      setChallenge(undefined)
      setOffset(null)
      setCode('')
      setVerifying(true)
    } catch (error) {
      setServerError(failure(error, 'send'))
      await refresh()
    } finally {
      submitting.current = false
      setBusy(false)
    }
  }

  async function login(value: string) {
    if (!sent || submitting.current) return
    if (Date.now() >= sent.expiresAt) {
      backToPuzzle(false, '验证码已过期，请重新完成拼图并获取验证码')
      return
    }
    if (!/^\d{6}$/.test(value)) {
      setServerError('请填写 6 位短信验证码')
      otpInput.current?.focus()
      return
    }
    submitting.current = true
    setBusy(true)
    setServerError('')
    try {
      const { teamId } = await post<{ teamId: string }>('/api/demo/login', {
        phone: sent.phone, requestId: sent.requestId, code: value
      })
      setCode('')
      history.replaceState(null, '', '/?team=' + encodeURIComponent(teamId))
      onSuccess()
    } catch (error) {
      const notice = failure(error, 'login')
      if (error instanceof ApiError && error.code === 'DEMO_SMS_EXPIRED') {
        setSent(undefined)
        backToPuzzle(false, notice)
      } else {
        setServerError(notice)
        if (error instanceof ApiError && [400, 401, 403].includes(error.status)) setCode('')
      }
      submitting.current = false
      setBusy(false)
    }
  }

  function submit(event: FormEvent) {
    event.preventDefault()
    if (codeStep) void login(code)
    else void send()
  }

  const retry = <button type="button" className="btn" onClick={restart}><RefreshCw size={16}/>重新检查</button>
  return <main className="dx-page">
    <aside className="dx-cover">
      <div className="dx-brand"><Logo/><span>演示版</span></div>
      <div className="dx-caption"><strong>多洛米蒂，意大利</strong><span>Marco Bonomo</span></div>
    </aside>
    <section className="dx-content">
      <div className="dx-panel">
        {!access ? loadError ? <>
          <h1>暂时无法连接演示站</h1><p className="dx-note" role="alert">请检查网络后重试。</p>{retry}
        </> : <div role="status" className="row muted"><LoaderCircle className="dx-spin" size={18}/>正在连接演示站…</div>
        : !access.enabled ? <>
          <h1>演示站暂未开放</h1><p className="dx-note">请稍后再试，或联系站点管理员。</p>{retry}
        </> : access.preview ? <PreviewLogin preview={access.preview} onSuccess={onSuccess}/> : !access.smsReady ? <>
          <h1>短信登录暂不可用</h1><p className="dx-note">站点尚未开通短信验证，请联系管理员完成配置。</p>{retry}
        </> : <form className="dx-form" onSubmit={submit} noValidate>
          <header className="dx-heading">
            <div>
              <h1>{codeStep ? '输入短信验证码' : '手机验证码登录'}</h1>
              {codeStep ? <button type="button" disabled={busy} onClick={() => backToPuzzle(true)}>更换号码</button>
                : access.full && <button type="button" disabled={busy || !challenge && !puzzleError} onClick={restart}>重新检查</button>}
            </div>
            {codeStep ? <p className="dx-note" role="status">短信已发送至 <strong>{masked(codeStep.phone)}</strong>，验证码 5 分钟内有效。</p>
              : <>
                <p className="dx-note">首次登录自动创建独立空间。所有体验身份的操作均关联此手机号，请本人使用。</p>
                <p className="dx-note">获取验证码时，手机号会提交给阿里云号码认证服务，用于发送和验证短信。</p>
                {access.full && <p className="dx-note" role="status">演示名额暂满，已有账号可以继续登录。</p>}
              </>}
          </header>
          {codeStep ? <>
            <div className="dx-field">
              <label htmlFor="dx-code">6 位验证码</label>
              <div className="dx-digits">
                <input id="dx-code" type="text" name="code" inputMode="numeric" autoComplete="one-time-code"
                  ref={otpInput} value={code} disabled={busy || expired} aria-invalid={!!serverError}
                  aria-describedby={serverError ? 'dx-login-error' : undefined}
                  onChange={event => {
                    const next = event.target.value.replace(/\D/g, '').slice(0, 6)
                    setCode(next)
                    setServerError('')
                    if (next.length === 6) void login(next)
                  }}/>
                {Array.from({ length: 6 }, (_, i) => <span key={i} className={i === Math.min(code.length, 5) ? 'active' : ''}
                  aria-hidden="true">{code[i]}</span>)}
              </div>
            </div>
            {expired && <p className="dx-error" role="alert">验证码已过期，请重新完成拼图并获取验证码。</p>}
            {serverError && !expired && <p id="dx-login-error" className="dx-error" role="alert">{serverError}</p>}
            <button type="submit" className="btn primary dx-submit" disabled={busy}>
              {busy && <LoaderCircle size={17} className="dx-spin"/>}
              {busy ? '正在登录…' : expired ? '重新验证' : '登录演示站'}
              {!busy && <ArrowRight size={17}/>}
            </button>
            {!expired && <button className="dx-resend" type="button" disabled={busy || remaining > 0}
              onClick={() => backToPuzzle(false)}>{remaining > 0 ? remaining + ' 秒后可重新获取' : '重新获取验证码'}</button>}
          </> : <>
            <div className="dx-field">
              <label htmlFor="dx-phone">手机号</label>
              <div className="dx-entry">
                <span aria-hidden="true">+86</span>
                <input className="input" name="phone" id="dx-phone" type="tel" inputMode="numeric" autoComplete="tel-national"
                  ref={phoneInput} value={phone} placeholder="中国大陆手机号" required disabled={busy}
                  aria-invalid={invalidPhone} aria-describedby={invalidPhone ? 'dx-phone-error' : undefined}
                  onChange={event => editPhone(event.target.value)}
                  onBlur={() => setInvalidPhone(!validPhone(phone))}/>
                {phone && <Tip label="清空手机号"><button type="button" className="icon-btn" disabled={busy}
                  aria-label="清空手机号" onClick={() => { editPhone(''); phoneInput.current?.focus() }}><X size={16}/></button></Tip>}
              </div>
              {invalidPhone && <p id="dx-phone-error" className="dx-error">请填写 11 位中国大陆手机号</p>}
            </div>
            <div className="dx-challenge">
              <div className="dx-tools"><span id="dx-instruction">拖动滑块，将拼图对准缺口</span>
                <button type="button" onClick={() => { setServerError(''); void refresh() }} disabled={busy || !challenge && !puzzleError}>
                  <RefreshCw size={14}/>换一张
                </button>
              </div>
              {challenge && !puzzleError ? <Puzzle challenge={challenge} key={challenge.id}
                value={offset ?? 0} disabled={busy} error={invalidOffset ? '请先拖动滑块，将拼图对准缺口' : ''}
                onImageError={() => { setChallenge(undefined); setPuzzleError('拼图加载失败，请换一张') }}
                onChange={next => { setOffset(next); setInvalidOffset(false) }}/>
              : <div className="dx-pending" role="status">{puzzleError || <><LoaderCircle className="dx-spin" size={17}/>加载拼图…</>}</div>}
            </div>
            {serverError && <p className="dx-error" role="alert">{serverError}</p>}
            <button type="submit" className="btn primary dx-submit" disabled={busy || !challenge || remaining > 0}>
              {busy && <LoaderCircle size={17} className="dx-spin"/>}
              {busy ? '正在发送…' : remaining ? remaining + ' 秒后可重新获取' : '获取验证码'}
              {!busy && !remaining && <ArrowRight size={17}/>}
            </button>
          </>}
          <div className="dx-limits">
            <p>空间创建 {access.lifetimeHours} 小时后自动清理。禁止上传敏感或违规素材。分享链接仅供本人预览，无法邀请其他人。</p>
            <p>容量 {quotaSize(access.limitBytes)} · 单个文件 {quotaSize(access.maxFileBytes)} 以内 · 最多 {access.maxFiles} 个文件</p>
          </div>
        </form>}
        <SourceLink/>
      </div>
    </section>
  </main>
}
