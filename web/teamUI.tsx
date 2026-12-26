import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { RadioGroup } from 'radix-ui'
import { Check, LoaderCircle, RefreshCw, Search, UserPlus, X } from 'lucide-react'
import { capabilities, defaultAccess, noAccess, type Access, type Capability, type Member, type Role } from '../shared/types.ts'
import type { Override, ProjectSummary } from '../shared/teams.ts'
import { patch, publicDemo } from './api.ts'
import { Modal, confirmAction, toast } from './ui.tsx'
import { message, useLeaveWarning } from './sharing/common.tsx'
import './team.css'

type Panel = { onClose: () => void }

export const demoInviteNotice = '为防止邀请链接外发，演示站已关闭成员邀请。可在体验空间切换三种内置身份。'

export function InviteAction({ onClick }: { onClick: () => void }) {
  if (publicDemo()) return <span className="tm-note" style={{ order: -1, marginRight: 'auto' }}>{demoInviteNotice}</span>
  return <button type="button" className="btn primary" onClick={onClick}><UserPlus size={16}/>邀请成员</button>
}

export const roles = {
  owner: ['所有者', '拥有团队全部权限'],
  admin: ['管理员', '管理团队设置、邀请和普通成员'],
  editor: ['编辑者', '上传和管理素材、分享文件、发起审批'],
  reviewer: ['审阅者', '预览、下载、评论、查看历史版本和参与审批'],
  viewer: ['浏览者', '预览团队共享项目'],
} satisfies Record<Role, [string, string]>

export function roleDescription(role: Role) {
  return publicDemo() && role === 'admin' ? '管理团队设置和普通成员' : roles[role][1]
}

export function useAction() {
  const locked = useRef(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  async function run(action: () => Promise<void>) {
    if (locked.current) return
    locked.current = true
    setBusy(true)
    setError('')
    try {
      await action()
    } catch (error) {
      setError(message(error))
    } finally {
      locked.current = false
      setBusy(false)
    }
  }
  return { run, busy, error }
}

export function Load({ error, retry }: { error?: string, retry: () => void }) {
  return error ? <div className="tm-failure" role="alert">{error}
    <button type="button" className="btn" onClick={retry}><RefreshCw size={15}/>重试</button>
  </div> : <div className="tm-skeleton" aria-label="加载中" aria-busy="true"><i/><i/><i/></div>
}

export function Avatar({ name }: { name: string }) {
  return <span className="tm-avatar" aria-hidden="true">{Array.from(name)[0]?.toUpperCase()}</span>
}

export function FormPanel({ title, save, dirty, onClose, onSave, children, disabled, width = 432 }: Panel & {
  title: string, save: string, dirty: boolean, onSave: () => Promise<void>,
  children: ReactNode, disabled?: boolean, width?: number,
}) {
  const id = useId()
  const { run, busy, error } = useAction()
  const composing = useRef(false)
  useLeaveWarning(dirty && !busy)
  async function close() {
    if (busy) return
    if (!dirty || await confirmAction('已填写的内容将被清除。', '放弃修改？')) onClose()
  }
  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    if (!disabled && !composing.current) void run(onSave)
  }
  return <Modal title={title} onClose={close} width={width} footer={<>
    <button type="button" className="btn" disabled={busy} onClick={close}>取消</button>
    <button type="submit" form={id} className="btn primary" disabled={busy || disabled}>
      {busy && <LoaderCircle className="tm-spinner" size={15}/>}{save}
    </button>
  </>}>
    <form id={id} className="tm-stack" onSubmit={submit}
      onCompositionStart={() => { composing.current = true }}
      onCompositionEnd={() => { composing.current = false }}>
      <fieldset className="tm-stack" disabled={busy}>{children}</fieldset>
      {error && <div className="tm-error" role="alert">{error}</div>}
    </form>
  </Modal>
}


export function Segment({ label, value, options, onChange }: {
  label: string, value: string, options: [string, string][], onChange: (key: string) => void,
}) {
  return <RadioGroup.Root className="tm-days" aria-label={label} value={value} onValueChange={onChange}>
    {options.map(([key, name]) => <RadioGroup.Item value={key} key={key}>{name}</RadioGroup.Item>)}
  </RadioGroup.Root>
}

export function MemberFilter({ value, onChange, label = '搜索成员' }: {
  value: string, onChange: (value: string) => void, label?: string,
}) {
  const composing = useRef(false)
  const [draft, setDraft] = useState(value)
  useEffect(() => {
    if (draft === value || composing.current) return
    const id = setTimeout(() => onChange(draft), 250)
    return () => clearTimeout(id)
  }, [draft, value, onChange])
  return <div className="tm-search">
    <Search size={16}/>
    <input type="search" className="input" aria-label={label} placeholder={label} value={draft}
      onCompositionStart={() => { composing.current = true }}
      onCompositionEnd={e => { composing.current = false; onChange(e.currentTarget.value) }}
      onChange={e => setDraft(e.currentTarget.value)}/>
    {draft && <button type="button" className="icon-btn" aria-label="清空搜索" title="清空搜索"
      onClick={() => { setDraft(''); onChange('') }}><X size={15}/></button>}
  </div>
}

const labels: Record<Capability, string> = {
  view: '预览素材', upload: '上传素材', version: '上传新版本', download: '下载原件',
  comment: '评论与批注', approve: '参与审批', edit: '整理与改名', delete: '移入回收站',
  share: '分享与收集', submit: '发起审批', history: '查看历史版本',
}
const presets: [string, Access][] = [
  ['仅预览', defaultAccess('viewer')],
  ['批注', { ...defaultAccess('viewer'), comment: true }],
  ['审阅', defaultAccess('reviewer')],
  ['上传', { ...defaultAccess('viewer'), upload: true, version: true }],
  ['编辑', defaultAccess('editor')],
]
const dependencies: [Capability, Capability][] = [['version', 'upload'], ['share', 'download'], ['approve', 'history']]
const equal = (a: Access, b: Access) => capabilities.every(key => a[key] === b[key])
export const reviewOnly = (): Access => ({ ...defaultAccess('viewer'), comment: true })

export function accessSummary(access: Access) {
  if (!access.view) return '无法访问'
  if (capabilities.every(key => access[key])) return '全部素材权限'
  return capabilities.filter(key => access[key]).map(key => labels[key]).join('、')
}

export function accessSource(override: Override) {
  return override === 'deny' ? '拒绝访问' : override === 'inherit' ? '默认继承' : '单独授予'
}

export function Rights({ external, value, onChange }: {
  external: boolean, value: Access, onChange: (value: Access) => void,
}) {
  const choices = capabilities.filter(key => key !== 'view' && (!external || !['edit', 'delete', 'share', 'submit'].includes(key)))
  const change = (key: Capability) => {
    const next = { ...value, [key]: !value[key] }
    for (const [capability, required] of dependencies) {
      if (key === capability && next[key]) next[required] = true
      if (key === required && !next[key]) next[capability] = false
    }
    onChange(next)
  }
  return <div className="tm-rights">
    <div className="tm-subtitle">项目权限<span>含预览，可按需勾选</span></div>
    <div role="group" aria-label="权限预设" className="tm-presets">
      {presets.filter(([key]) => !external || key !== '编辑').map(([key, preset]) =>
        <button key={key} type="button" aria-pressed={equal(value, preset)} onClick={() => onChange(preset)}>{key}</button>)}
    </div>
    <div className="tm-checks">
      {choices.map(key => <label key={key}>
        <input type="checkbox" checked={value[key]} onChange={() => change(key)}/>{labels[key]}
      </label>)}
    </div>
    <p className="tm-note">上传新版本需上传权限，参与审批需查看历史版本{external ? '。外部成员不能整理、删除、分享素材或发起审批。' : '，分享需下载权限。'}相关权限会联动。</p>
    <div className="tm-summary" role="status"><Check size={16}/><div>实际权限　{accessSummary(value)}</div></div>
  </div>
}

export function ProjectPermission({ person, project, onClose, onSaved }: Panel & {
  person: Member, project: ProjectSummary, onSaved: () => void,
}) {
  const { override, effective } = project
  const [mode, setMode] = useState(typeof override === 'string' ? override : 'grant')
  const [grant, setGrant] = useState(effective.view ? effective : defaultAccess('viewer'))
  const next = mode === 'grant' ? grant : mode === 'deny' ? noAccess() :
    project.private ? noAccess() : defaultAccess(person.role, person.external)
  const dirty = (typeof override === 'string' ? override : 'grant') !== mode || !equal(effective, next)
  async function save() {
    if (!dirty) { onClose(); return }
    const body = { override: mode === 'grant' ? grant : mode }
    await patch('/api/projects/' + project.projectId + '/access/' + person.id, body)
    toast('项目权限已更新', 'success')
    onSaved()
  }
  return <FormPanel title="调整项目权限" save="保存权限" width={570} dirty={dirty} onClose={onClose} onSave={save}>
    <div className="tm-identity"><Avatar name={person.name}/>
      <div className="tm-grow">
        <strong>{person.name}</strong> · {person.external ? '外部成员' : roles[person.role][0]}
        <small>{project.name} · {project.private ? '私密项目' : '团队共享'}</small>
      </div>
    </div>
    <Segment label="项目访问方式" value={mode} onChange={setMode}
      options={[['inherit', override === 'inherit' ? '默认继承' : '重置为默认'], ['grant', '单独授予'], ['deny', '拒绝访问']]}/>
    {mode === 'grant' ? <Rights external={!!person.external} value={grant} onChange={setGrant}/> : <>
      <p className="tm-note">{mode === 'deny' ? '此成员无法访问项目。即使项目改为团队共享，也将继续拒绝。' :
        person.external ? '外部成员没有默认项目权限。重置后将失去本项目的访问权。' :
        project.private ? '私密项目需要单独授予权限。若项目改为团队共享，将按团队角色开放。' :
        '按团队角色继承权限。项目改为私密或团队角色变化后，此成员的权限随之调整。'}</p>
      <div className="tm-summary" role="status">实际权限　{accessSummary(next)}</div>
    </>}
    {dirty && ((effective.share && !next.share) || (effective.approve && !next.approve)) &&
      <p className="tm-notice" role="status">
        {effective.share && !next.share && '该成员创建的项目分享和收集链接将失效。'}
        {effective.approve && !next.approve && '仍需该成员表决的项目审批将撤销。'}
      </p>}
  </FormPanel>
}
