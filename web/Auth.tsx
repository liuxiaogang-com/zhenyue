import { useEffect, useRef, useState } from 'react'
import { ArrowLeft, ArrowRight, Check, Eye, EyeOff, LoaderCircle, Mail, ScanLine, Smartphone, X } from 'lucide-react'
import { Checkbox, Tooltip } from 'radix-ui'
import { ApiError, api, post } from './api.ts'
import { Logo, SourceLink } from './ui.tsx'
import type { TeamInvite } from '../shared/teams.ts'
import './auth.css'

type Mode = 'setup' | 'login' | 'register' | 'email' | 'phone' | 'code' | 'confirm'
type Options = { email: boolean; phone: boolean; wechat: boolean; token: boolean; openSignup: boolean }
type Result = { joined?: boolean; needsPassword?: boolean }
type Invitation = Pick<TeamInvite, 'projectName' | 'external' | 'trial' | 'trialExpiresAt' | 'expiresAt'> & { teamName: string }
const empty = { name: '', teamName: '北岸影像', email: '', phone: '', password: '', token: '', code: '' }
type Field = keyof typeof empty
const labels: Record<Field, string> = {
  name: '姓名', teamName: '团队名称', email: '邮箱', phone: '手机号', password: '密码', code: '验证码', token: '初始化口令'
}
const hints: Record<Field, string> = {
  name: '你的显示名称', teamName: '如 北岸影像', email: 'name@example.com', phone: '中国大陆手机号',
  password: '8 至 128 位', code: '', token: '部署时设置的 SETUP_TOKEN'
}
const autocomplete: Record<Field, string> = {
  name: 'name', teamName: 'organization', email: 'email', phone: 'tel-national',
  password: 'current-password', code: 'one-time-code', token: 'off'
}
const titles: Record<Mode, string> = {
  setup: '创建管理员账号', login: '登录帧阅', register: '创建账号', email: '邮箱验证码登录',
  phone: '手机验证码登录', code: '输入验证码', confirm: '确认账号密码'
}

function validate(key: Field, value: string, creating: boolean): string {
  if (!value.trim()) return '请填写' + labels[key]
  if (key === 'name' && value.trim().length > 32) return '姓名最多 32 个字符'
  if (key === 'teamName' && value.trim().length > 40) return '团队名称最多 40 个字符'
  if (key === 'phone' && !/^(\+86)?1[3-9]\d{9}$/.test(value.trim())) return '请填写 11 位中国大陆手机号'
  if (key === 'email' && (value.length > 254 || !/^[a-z0-9._%+-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i.test(value.trim()))) return '请检查邮箱格式'
  if (key === 'password' && creating && (value.length < 8 || value.length > 128)) return '密码应为 8 至 128 位'
  if (key === 'code' && value.length !== 6) return '请输入 6 位验证码'
  return ''
}

function wechatNotice() {
  const params = new URLSearchParams(location.search)
  switch (params.get('wechat')) {
    case 'expired': return '微信登录已过期，请重新扫码'
    case 'cancelled': return '已取消微信登录'
    case 'failed': return '微信登录失败，请稍后重试或换一种登录方式'
    case 'invite': return '新微信账号请通过有效的团队邀请链接登录'
    default: return ''
  }
}

type InputProps = {
  field: Field
  value: string
  error?: string
  disabled: boolean
  creating: boolean
  guest?: boolean
  onChange: (next: string) => void
  onBlur: () => void
}

function Input({ field, value, error, creating, guest, onChange, onBlur, disabled }: InputProps) {
  const [reveal, setReveal] = useState(false)
  const ref = useRef<HTMLInputElement>(null)
  const isSecret = field === 'password' || field === 'token'
  const label = guest ? '署名' : labels[field]
  const tip = (isSecret ? reveal ? '隐藏' : '显示' : '清除') + label
  const id = 'auth-' + field
  const limit = field === 'name' ? 32 : field === 'teamName' ? 40 : null
  return <div className="yg-auth-line">
    <div className="yg-auth-label"><label htmlFor={id}>{label}</label>
      {limit && value && <small>{value.length}/{limit}</small>}
    </div>
    <div className="yg-auth-box">
      {field === 'phone' && <span>+86</span>}
      <input id={id} ref={ref} name={field} type={isSecret ? reveal ? 'text' : 'password' : field === 'email' ? 'email' : field === 'phone' ? 'tel' : 'text'}
        placeholder={field === 'password' && !creating ? '输入账号密码' : hints[field]} value={value} disabled={disabled}
        autoComplete={guest ? 'nickname' : field === 'password' && creating ? 'new-password' : autocomplete[field]}
        inputMode={field === 'phone' ? 'numeric' : undefined}
        aria-invalid={Boolean(error)} aria-describedby={error ? id + '-hint' : undefined}
        onChange={event => onChange(event.target.value)} onBlur={onBlur} />
      {(isSecret || value) && <Tooltip.Root>
        <Tooltip.Trigger asChild>
          <button type="button" className="yg-auth-icon" aria-label={tip} disabled={disabled} onClick={() => {
            if (isSecret) setReveal(!reveal)
            else onChange('')
            ref.current?.focus()
          }}>{isSecret ? reveal ? <EyeOff size={17} /> : <Eye size={17} /> : <X size={15} />}</button>
        </Tooltip.Trigger>
        <Tooltip.Portal><Tooltip.Content className="yg-auth-tip" sideOffset={4}>{tip}</Tooltip.Content></Tooltip.Portal>
      </Tooltip.Root>}
    </div>
    {error && <small className="yg-auth-error" id={id + '-hint'}>{error}</small>}
  </div>
}

export default function Auth({ setup, onSuccess }: { setup: boolean; onSuccess: () => void }) {
  const invite = setup ? '' : location.pathname.match(/^\/invite\/([A-Za-z0-9_-]+)$/)?.[1] ?? ''
  const [mode, setMode] = useState<Mode>(setup ? 'setup' : 'login')
  const [options, setOptions] = useState<Options>()
  const [invitation, setInvitation] = useState<Invitation>()
  const [retry, setRetry] = useState(0)
  const [values, setValues] = useState(() => ({
    ...empty, email: sessionStorage.getItem('yg:wxEmail') ?? ''
  }))
  const [seed, setSeed] = useState(true)
  const [errors, setErrors] = useState<Partial<Record<Field, string>>>({})
  const [error, setError] = useState(wechatNotice)
  const [busy, setBusy] = useState('')
  const guest = Boolean(invitation?.trial)
  const awaitingInvite = Boolean(invite && !invitation)
  const ready = !awaitingInvite && (guest || Boolean(options))
  const [method, setMethod] = useState<'email' | 'phone'>('email')
  const [cooldown, setCooldown] = useState(0)
  const lock = useRef(false)
  const composing = useRef(false)
  const creating = mode === 'setup' || mode === 'register'
  const wechat = options?.wechat && !/MicroMessenger|Android|iPhone|iPod|iPad/i.test(navigator.userAgent)
  const canRegister = Boolean(invitation || (!invite && options?.openSignup))

  useEffect(() => {
    const controller = new AbortController()
    const signal = controller.signal
    sessionStorage.removeItem('yg:wxEmail')
    async function load() {
      if (invite) {
        const preview = await api<Invitation>('/api/invite/' + invite, { signal })
        if (signal.aborted) return
        setInvitation(preview)
        if (preview.trial) return
      }
      const settings = await api<Options>('/api/auth/options', { signal })
      if (!signal.aborted) setOptions(settings)
    }
    load().catch(e => { if (!signal.aborted) setError(e.message) })
    return () => controller.abort()
  }, [retry, invite])

  useEffect(() => {
    if (cooldown <= 0) return
    const timer = window.setTimeout(() => setCooldown(cooldown - 1), 1000)
    return () => window.clearTimeout(timer)
  }, [cooldown])

  function changeMode(next: Mode) {
    setMode(next)
    setErrors({})
    setError('')
    if (next === 'email' || next === 'phone') setMethod(next)
    if (next === 'confirm' || next === 'register' || next === 'login') {
      setValues(v => ({ ...v, password: '' }))
    }
  }

  const fields: Field[] = awaitingInvite ? [] : guest ? ['name']
    : mode === 'setup' ? ['name', 'teamName', 'email', 'password']
    : mode === 'register' ? ['name', 'email', 'password']
    : mode === 'login' ? ['email', 'password']
    : mode === 'confirm' ? ['password'] : [mode]
  if (mode === 'setup' && options?.token) fields.push('token')

  function edit(key: Field, value: string) {
    setValues(v => ({ ...v, [key]: value }))
    if (errors[key] && !composing.current) setErrors(prev => ({ ...prev, [key]: validate(key, value, creating) }))
    setError('')
  }

  async function submit(action: 'submit' | 'resend' | 'wechat' = 'submit', code = values.code) {
    if (lock.current || !ready || composing.current) return
    if (action === 'submit') {
      const issues: Partial<Record<Field, string>> = {}
      for (const key of fields) {
        const invalid = validate(key, key === 'code' ? code : values[key], creating)
        if (invalid) issues[key] = invalid
      }
      const first = Object.keys(issues)[0]
      setErrors(issues)
      if (first) {
        document.getElementById('auth-' + first)?.focus()
        return
      }
    }
    lock.current = true
    setBusy(action)
    setError('')
    try {
      if (guest) {
        const { teamId } = await post<{ teamId: string }>('/api/demo/join', { invite, name: values.name })
        history.replaceState(null, '', '/?team=' + encodeURIComponent(teamId))
        onSuccess()
        return
      }
      if (action === 'wechat') {
        const { url } = await post<{ url: string }>('/api/auth/wechat', { next: location.pathname })
        sessionStorage.setItem('yg:wxEmail', values.email)
        location.assign(url)
        return
      }
      if (mode === 'email' || mode === 'phone' || action === 'resend') {
        await post('/api/auth/code', { method, [method]: values[method], invite })
        setCooldown(60)
        edit('code', '')
        changeMode('code')
        return
      }
      const { name, email, password, token } = values
      const result = mode === 'setup'
        ? await post<Result>('/api/auth/setup', { name, email, password, teamName: values.teamName, token, seed })
        : mode === 'register'
          ? await post<Result>('/api/auth/register', { name, email, password, invite })
          : mode === 'login'
            ? await post<Result>('/api/auth/login', { email, password })
            : await post<Result>('/api/auth/verify', { method, [method]: values[method], code, password: mode === 'confirm' ? password : undefined, invite })
      if (result.needsPassword) return changeMode('confirm')
      if (result.joined || location.search.includes('wechat=')) history.replaceState(null, '', result.joined ? '/' : location.pathname)
      onSuccess()
    } catch (e) {
      if (e instanceof ApiError && e.status === 0) {
        setError('连接已中断，操作结果未确认。请检查网络后重试。')
      } else setError(e instanceof Error ? e.message : '操作失败，请重试')
    } finally {
      lock.current = false
      setBusy('')
    }
  }

  const submitText = awaitingInvite ? '正在检查邀请' : guest ? '加入体验空间' : mode === 'setup' ? '创建工作区'
    : mode === 'register' ? invite ? '注册并加入团队' : '注册账号'
    : mode === 'email' || mode === 'phone' ? '获取验证码' : '登录'
  const description = awaitingInvite ? '' : mode === 'setup' ? '此账号将管理系统设置和第一个团队。'
    : mode === 'code' ? `验证码已发送至 ${values[method]}，5 分钟内有效。`
    : mode === 'confirm' ? '首次使用邮箱验证码，需要确认已有账号的密码。'
    : invitation ? `你受邀以${invitation.external ? '外部成员' : '内部成员'}身份加入「${invitation.teamName}」${invitation.projectName ? '的项目「' + invitation.projectName + '」' : ''}`
    : mode === 'login' && !canRegister ? '新成员请通过团队邀请链接注册。'
    : mode === 'register' ? '创建独立的团队工作区。'
    : mode !== 'login' && options?.openSignup ? '未注册的账号将在验证后自动创建。' : ''

  return <Tooltip.Provider delayDuration={300}>
    <main className="yg-auth">
      <aside className="yg-auth-cover">
        <div className="yg-auth-logo"><Logo /></div>
        <div className="yg-auth-caption" aria-hidden="true">
          <span>多洛米蒂，意大利</span>
          <small>Marco Bonomo</small>
        </div>
      </aside>
      <section className="yg-auth-side">
        <form className="yg-auth-form" noValidate onSubmit={event => { event.preventDefault(); void submit() }}
          onCompositionStart={() => { composing.current = true }} onCompositionEnd={() => { composing.current = false }}>
          <div className="yg-auth-title">
            {mode !== 'login' && mode !== 'setup' && <button type="button" disabled={!!busy} className="yg-auth-back"
              onClick={() => changeMode(mode === 'code' || mode === 'confirm' ? method : 'login')}><ArrowLeft size={16} /> 返回</button>}
            <h1>{awaitingInvite ? '团队邀请' : guest ? '加入体验空间' : titles[mode]}</h1>
            {description && <p>{description}</p>}
            {guest && invitation && <p>使用临时身份加入，退出后需要重新邀请。体验空间将于
              {new Date(invitation.trialExpiresAt ?? invitation.expiresAt).toLocaleString('zh-CN', { month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit' })}
              到期，届时将清理临时资料和素材。</p>}
          </div>
          <div className="yg-auth-fields">
            {fields.map(field => field === 'code' ? <div className="yg-auth-line" key={field}>
              <label htmlFor="auth-code" className="yg-auth-label">6 位验证码</label>
              <div className="yg-auth-digits">
                <input autoFocus type="text" id="auth-code" inputMode="numeric" autoComplete="one-time-code"
                  aria-invalid={Boolean(errors.code)} aria-describedby={errors.code ? 'auth-code-hint' : undefined}
                  value={values.code} disabled={!!busy} onChange={event => {
                    const code = event.target.value.replace(/\D/g, '').slice(0, 6)
                    edit('code', code)
                    if (code.length === 6) void submit('submit', code)
                  }} />
                {Array.from({ length: 6 }, (_, i) => <span key={i} aria-hidden="true"
                  className={i === Math.min(5, values.code.length) ? 'active' : ''}>{values.code[i]}</span>)}
              </div>
              {errors.code && <small id="auth-code-hint" className="yg-auth-error">{errors.code}</small>}
            </div> : <Input key={field} field={field} value={values[field]} error={errors[field]}
              disabled={!!busy} creating={creating} guest={guest} onChange={value => edit(field, value)}
              onBlur={() => {
                if (!composing.current) setErrors(prev => ({ ...prev, [field]: validate(field, values[field], creating) }))
              }} />)}
          </div>
          {mode === 'setup' && <label className="yg-auth-seed">
            <Checkbox.Root checked={seed} onCheckedChange={value => setSeed(value === true)} disabled={!!busy}>
              <Checkbox.Indicator><Check size={14} strokeWidth={3} /></Checkbox.Indicator>
            </Checkbox.Root>
            导入示例项目和素材
          </label>}
          {error && <p className="yg-auth-error" role="alert">{error}</p>}
          {!ready && error ? <button className="btn" type="button" onClick={() => { setError(''); setRetry(retry+1) }}>重新加载</button>
            : <button className="btn primary yg-auth-submit" type="submit" disabled={!ready || !!busy}>
              {busy === 'submit' || !ready ? <LoaderCircle className="yg-auth-spin" size={17} /> : null}
              {submitText}
              {!busy && ready && <ArrowRight size={17} />}
            </button>}
          {awaitingInvite && error && <a className="yg-auth-link" href="/">返回登录</a>}
          {mode === 'code' && <button className="yg-auth-link" type="button" disabled={!!busy || cooldown > 0}
            onClick={() => void submit('resend')}>{cooldown ? `${cooldown} 秒后重新获取` : busy === 'resend' ? '发送中…' : '重新获取验证码'}</button>}
          {mode === 'login' && !guest && !awaitingInvite && options && <>
            {(options.email || options.phone || wechat) && <div className="yg-auth-methods">
              {options.email && <button type="button" disabled={!!busy} onClick={() => changeMode('email')}><Mail size={16} />邮箱验证码</button>}
              {options.phone && <button type="button" disabled={!!busy} onClick={() => changeMode('phone')}><Smartphone size={16} />手机验证码</button>}
              {wechat && <button type="button" disabled={!!busy} onClick={() => void submit('wechat')}><ScanLine size={16} />{busy === 'wechat' ? '跳转中…' : '微信扫码'}</button>}
            </div>}
            {canRegister && <button type="button" disabled={!!busy} className="yg-auth-link" onClick={() => changeMode('register')}>注册新账号</button>}
          </>}
          <SourceLink />
        </form>
      </section>
    </main>
  </Tooltip.Provider>
}
