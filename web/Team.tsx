import { useEffect, useId, useRef, useState } from 'react'
import { Tabs } from 'radix-ui'
import {
  ArrowRight, ChevronRight, Copy, Eye, EyeOff, FolderClosed, KeyRound, Link2, LoaderCircle, LockKeyhole,
  Pencil, ShieldCheck, UserPlus, Users, UserMinus, UsersRound,
} from 'lucide-react'
import { can, defaultAccess, type Access, type Member, type Role, type Team, type User } from '../shared/types.ts'
import type { InvitePreview, NewInvite, ProjectOption, ProjectSummary, TeamInvite } from '../shared/teams.ts'
import { api, del, patch, post, publicDemo } from './api.ts'
import { Modal, Select, confirmAction, toast } from './ui.tsx'
import { dateTime, message, useRows } from './sharing/common.tsx'
import {
  Avatar, FormPanel, InviteAction, Load, MemberFilter, ProjectPermission, Rights, Segment, demoInviteNotice,
  accessSource, accessSummary, reviewOnly, roleDescription, roles, useAction,
} from './teamUI.tsx'

interface Props {
  team: Team | null
  user: User
  mode: 'create' | 'settings' | 'profile' | 'activity' | 'invite'
  onClose: () => void
  onChange: (teamId?: string) => void
  token?: string
}

type Panel = { onClose: () => void }
type EventRow = { id: string, actor: string | null, action: string, detail: string, createdAt: number }
type ActivityPage = { items: EventRow[], next: number | null }

function TextField({ label, value, setValue, password, autoFocus }: {
  label: string, value: string, setValue: (next: string) => void,
  password?: 'current-password' | 'new-password', autoFocus?: boolean,
}) {
  const id = useId()
  const [visible, setVisible] = useState(false)
  const [touched, setTouched] = useState(false)
  const error = !password && (!value.trim() || /[\p{Cc}]/u.test(value))
    ? '请填写' + label : password && !value ? '请填写' + label
    : password === 'new-password' && value.length < 8 ? '新密码至少 8 个字符' : ''
  const invalid = touched && !!error
  const max = password ? 128 : label === '团队名称' ? 40 : 32
  return <div className="field tm-field">
    <label htmlFor={id}>{label}<span>{password ? (password === 'new-password' ? '8 至 128 个字符' : '') : value.length + ' / ' + max}</span></label>
    <div className="tm-input-wrap">
      <input id={id} className="input" type={password && !visible ? 'password' : 'text'}
        autoFocus={autoFocus} autoComplete={password || 'off'} value={value}
        onBlur={() => setTouched(true)} onInvalid={() => setTouched(true)} required maxLength={max}
        minLength={password === 'new-password' ? 8 : 1} pattern={!password ? '.*\\S.*' : undefined}
        aria-invalid={invalid} aria-describedby={invalid ? id + '-message' : undefined}
        onChange={event => setValue(event.currentTarget.value)}/>
      {password && <button type="button" className="tm-eye" aria-label={visible ? '隐藏密码' : '显示密码'}
        title={visible ? '隐藏密码' : '显示密码'} onClick={() => setVisible(!visible)}>
        {visible ? <EyeOff size={17}/> : <Eye size={17}/>}
      </button>}
    </div>
    {invalid && <span className="tm-error" id={id + '-message'}>{error}</span>}
  </div>
}

function NamePanel({ mode, user, team, onClose, onChange }: Props) {
  const profile = mode === 'profile'
  const create = mode === 'create'
  const start = create ? '' : profile ? user.name : team?.name ?? ''
  const [value, setValue] = useState(start)
  const [password, setPassword] = useState(false)
  const dirty = value !== start
  if (password) return <Password onClose={() => setPassword(false)}/>
  async function save() {
    const name = value.trim()
    let teamId: string | undefined
    if (create) teamId = (await post<Team>('/api/teams', { name })).id
    else if (name !== start) await patch(profile ? '/api/profile' : '/api/teams/' + team!.id, { name })
    toast(create ? '已创建团队' : '已保存', 'success')
    onClose()
    onChange(teamId)
  }
  return <FormPanel title={profile ? '个人资料' : create ? '创建团队' : '修改团队名'}
    save={create ? '创建团队' : '保存'} dirty={dirty} onClose={onClose} onSave={save}>
    {profile && <div className="tm-identity">
      <Avatar name={user.name}/>
      <div className="tm-grow"><strong>{user.name}</strong><small>{user.trial?'体验身份 · '+dateTime(user.trial.expiresAt)+' 到期':user.email || user.phone || '微信账号'}</small></div>
      {user.hasPassword && <button type="button" className="btn" onClick={() => setPassword(true)}><KeyRound size={15}/>修改密码</button>}
    </div>}
    <TextField label={profile ? '显示名称' : '团队名称'} value={value} setValue={setValue} autoFocus/>
    {create && <p className="tm-note">你将成为团队所有者。新团队有独立的项目、成员和分享链接。</p>}
  </FormPanel>
}

function Password({ onClose }: Panel) {
  const [oldValue, setOld] = useState('')
  const [next, setNext] = useState('')
  async function save() {
    await patch('/api/auth/password', { currentPassword: oldValue, newPassword: next })
    toast('密码已更新', 'success')
    onClose()
  }
  return <FormPanel title="修改密码" save="更新密码" dirty={!!(oldValue || next)} onClose={onClose} onSave={save}>
    <TextField label="当前密码" value={oldValue} setValue={setOld} password="current-password" autoFocus/>
    <TextField label="新密码" value={next} setValue={setNext} password="new-password"/>
    <p className="tm-note">更改密码后，其他设备需要重新登录。</p>
  </FormPanel>
}

function Identity({ team, role, external, allowAdmin, onChange }: {
  team: Team, role: Role, external: boolean, allowAdmin: boolean, onChange: (external: boolean, role: Role) => void,
}) {
  const choices: Role[] = ['viewer', 'reviewer', 'editor']
  if (allowAdmin && team.role === 'owner') choices.push('admin')
  return <>
    <div className="field">
      <span>成员身份</span>
      <Segment label="成员身份" value={external ? 'external' : 'internal'}
        options={[['internal', '内部成员'], ['external', '外部成员']]}
        onChange={key => onChange(key === 'external', 'viewer')}/>
      <p className="tm-note">{external ? '仅可访问单独授权的项目，不可查看内部讨论。' :
        role === 'admin' ? '可以访问全部项目，包括私密项目。' : '可访问团队共享项目。私密项目需单独授权。'}</p>
    </div>
    {!external && <div className="field">
      <span>团队角色</span>
      <Segment label="团队角色" value={role} options={choices.map(key => [key, roles[key][0]])}
        onChange={key => onChange(false, key as Role)}/>
      <p className="tm-note">{roleDescription(role)}</p>
    </div>}
  </>
}

function ProjectSelect({ rows, error, reload, value, onChange, required }: {
  rows?: ProjectOption[], error?: string, reload: () => void, value: string, onChange: (value: string) => void, required: boolean,
}) {
  if (error || !rows) return <Load error={error} retry={reload}/>
  if (!rows.length) return <p className="tm-note">{required ? '请先创建项目，再设置外部成员。' : '暂无项目'}</p>
  return <>
    <Select placeholder="选择项目" value={value} onChange={onChange}
      options={[...(!required ? [{ value: '', label: '不指定项目，按团队角色继承' }] : []),
        ...rows.map(item => ({ value: item.projectId, label: item.name + (item.private ? ' · 私密' : '') }))]}/>
    {required && !value && <p className="tm-note">外部成员必须指定一个项目。</p>}
    {value && !rows.some(item => item.projectId === value) && <p className="tm-error" role="alert">项目已不可用，请重新选择</p>}
  </>
}

function ChangeIdentity({ team, person, onClose, saved }: Panel & {
  team: Team, person: Member, saved: (member: Member) => void,
}) {
  const [role, setRole] = useState(person.role)
  const [external, setExternal] = useState(!!person.external)
  const dirty = role !== person.role || external !== !!person.external
  const { rows, error, reload } = useRows<ProjectOption>('/api/teams/' + team.id + '/projects')
  const [projectId, setProjectId] = useState('')
  const [permissions, setPermissions] = useState(() => defaultAccess('viewer'))
  const converting = external && !person.external
  const project = rows?.find(item => item.projectId === projectId)
  const warning = !dirty ? '' : converting ? '转为外部成员会清空所有项目授权，包括已归档项目。仅保留下方重新选择的项目。' :
    role === 'admin' ? '升为管理员会清除项目的单独设置，并开放全部项目。' :
    person.role === 'admin' && !publicDemo() ? '降低管理员权限将撤销其发出的所有待使用邀请。' :
    person.external ? '转为内部成员后，可访问团队共享项目。已有单独授权和拒绝记录保留。' :
    '默认项目按新角色更新，单独授权保持不变。'
  async function save() {
    if (!dirty) { onClose(); return }
    if (converting && !await confirmAction('所有现有项目授权将清空。仅保留「' + project?.name + '」的新授权。', '转为外部成员？')) return
    await patch('/api/teams/' + team.id + '/members/' + person.id, {
      role, external, ...(converting ? { projectId, permissions } : {}),
    })
    toast('成员身份与角色已更新', 'success')
    saved({ ...person, role, external })
  }
  return <FormPanel title="修改成员身份与角色" save="保存修改" dirty={dirty} onClose={onClose} onSave={save}
    disabled={converting && (!project || !!error)} width={530}>
    <div className="tm-identity"><Avatar name={person.name}/><strong>{person.name}</strong></div>
    <Identity team={team} role={role} external={external} allowAdmin
      onChange={(next, value) => { setExternal(next); setRole(value) }}/>
    {warning && <p className="tm-notice" role="status">{warning}
      {!person.external && role !== 'admin' && '失去分享或审批权时，此前创建的相关外链或仍需该成员表决的审批会撤销。'}
    </p>}
    {converting && <div className="field"><span>重新授权的项目</span>
      <ProjectSelect {...{ rows, error, reload }} value={projectId} onChange={setProjectId} required/>
    </div>}
    {converting && project && <Rights external value={permissions} onChange={setPermissions}/>}

  </FormPanel>
}

function EditMember({ team, person, onClose, saved }: Panel & {
  team: Team, person: Member, saved: (updated: Member) => void,
}) {
  const [identity, setIdentity] = useState(false)
  const [filter, setFilter] = useState('')
  const [selected, setSelected] = useState<ProjectSummary>()
  const path = '/api/teams/' + team.id + '/members/' + person.id
  const { rows, error, reload } = useRows<ProjectSummary>(path + '/projects')
  const action = useAction()
  const admin = can(person.role, 'admin')
  async function remove() {
    if (!await confirmAction('此人将失去项目访问权。其创建的分享、收集链接和仍需其表决的审批会撤销。已上传的文件和审阅记录会保留。', '移出「' + person.name + '」？')) return
    await del(path)
    toast('成员已移出团队', 'success')
    onClose()
  }
  if (identity) return <ChangeIdentity team={team} person={person} onClose={() => setIdentity(false)}
    saved={updated => { saved(updated); setIdentity(false); reload() }}/>
  if (selected) return <ProjectPermission person={person} project={selected} onClose={() => setSelected(undefined)}
    onSaved={() => { setSelected(undefined); reload() }}/>
  const list = rows?.filter(project => project.name.toLowerCase().includes(filter.trim().toLowerCase()))
  return <Modal title="管理成员" width={580} onClose={onClose} footer={<>
    {!publicDemo() && <button type="button" className="btn tm-remove" disabled={action.busy} onClick={() => action.run(remove)}>
      <UserMinus size={15}/>移出团队
    </button>}
    <button type="button" className="btn" onClick={onClose}>完成</button>
  </>}>
    <div className="tm-stack">
      <div className="tm-identity">
        <Avatar name={person.name}/>
        <div className="tm-grow"><strong>{person.name}</strong>
          <small>{person.external ? '外部成员 · 按项目授权' : '内部成员 · ' + roles[person.role][0]}</small>
        </div>
        <button type="button" className="btn" onClick={() => setIdentity(true)}><Pencil size={14}/>修改身份</button>
      </div>
      {action.error && <p className="tm-error" role="alert">{action.error}</p>}
      {admin ? <p className="tm-note">管理员可以访问全部项目，不能单独修改项目权限。</p> : <>
        <div className="tm-subtitle">项目权限{rows && <span>可访问 {rows.filter(item => item.effective.view).length} / {rows.length} 个项目</span>}</div>
        {rows && (rows.length > 6 || filter) && <MemberFilter value={filter} onChange={setFilter} label="搜索项目"/>}
        {error || !list ? <Load error={error} retry={reload}/> :
          !list.length ? <div className="tm-empty">{filter ? '未找到匹配的项目' : '暂无项目'}</div> :
          <div className="tm-list">
            {list.map(item => <button type="button" key={item.projectId} className="tm-item" onClick={() => setSelected(item)}>
              {item.private ? <LockKeyhole size={17} aria-label="私密项目"/> : <FolderClosed size={17} aria-label="团队共享"/>}
              <span className="tm-grow">{item.name}<small>{accessSummary(item.effective)}</small></span>
              <span className="tm-role">{accessSource(item.override)}</span>
              <ChevronRight size={16} className="muted"/>
            </button>)}
          </div>}
      </>}
    </div>
  </Modal>
}

export function NewLink({ team, onClose, onCreated, project, externalDefault = false }: Panel & {
  team: Team, onCreated: (link: TeamInvite) => void, project?: ProjectOption, externalDefault?: boolean,
}) {
  const [external, setExternal] = useState(externalDefault)
  const [role, setRole] = useState<Role>(externalDefault ? 'viewer' : 'reviewer')
  const [days, setDays] = useState('7')
  const [selected, setSelected] = useState(project?.projectId || '')
  const [customized, setCustomized] = useState(false)
  const [rights, setRights] = useState<Access>(externalDefault ? reviewOnly : () => defaultAccess('reviewer'))
  const { rows, error, reload } = useRows<ProjectOption>('/api/teams/' + team.id + '/projects')
  const current = project || rows?.find(row => row.projectId === selected)
  const required = external && !current
  const chooseIdentity = (next: boolean, value: Role) => {
    setRole(value)
    if (next !== external || !selected || !customized) setRights(next ? reviewOnly() : defaultAccess(value))
    if (next !== external || !selected) setCustomized(false)
    setExternal(next)
    if (value === 'admin') setSelected('')
  }
  async function save() {
    const body: NewInvite = { role, days: Number(days), external,
      projectId: current?.projectId || null, permissions: current ? rights : null }
    onCreated(await post<TeamInvite>('/api/teams/' + team.id + '/invites', body))
  }
  const changed = external !== externalDefault || customized || days !== '7' ||
    role !== (externalDefault ? 'viewer' : 'reviewer') || selected !== (project?.projectId || '')
  return <FormPanel title="邀请成员" save="生成邀请链接" dirty={changed} width={560}
    disabled={required || (!!selected && !current)} onClose={onClose} onSave={save}>
    <Identity team={team} role={role} external={external} allowAdmin={!project}
      onChange={chooseIdentity}/>
    {role !== 'admin' && <div className="field">
      <span>{external ? '授权项目' : '单独授权的项目（选填）'}</span>
      {project ? <strong>{project.name}</strong> :
        <ProjectSelect {...{ rows, error, reload }} value={selected} onChange={setSelected} required={external}/>}
      {!external && current && <p className="tm-note">此处仅调整「{current.name}」的权限。若只允许访问此项目，请选择外部成员。</p>}
    </div>}
    {current && <Rights external={external} value={rights} onChange={next => { setRights(next); setCustomized(true) }}/>}
    <div className="field"><span>链接有效期</span>
      {team.trial?<p>随体验空间到期</p>:
        <Segment label="链接有效期" value={days} onChange={setDays} options={['1', '7', '30'].map(n => [n, n + ' 天'])}/>}
      <p className="tm-note">一条链接仅可使用一次。{team.trial&&'受邀成员只能用自己的身份协作，共用本空间的上传额度。'}</p>
    </div>
  </FormPanel>
}

function InviteScope({ link }: { link: TeamInvite | InvitePreview }) {
  return <div className="tm-notice">
    <strong>{link.external ? '外部成员' : '内部成员 · ' + roles[link.role][0]}</strong>
    {link.projectName && link.permissions && <p>「{link.projectName}」 · {accessSummary(link.permissions)}</p>}
    {!link.external && <p>{link.role === 'admin' ? '可访问全部项目' : '团队共享项目按团队角色开放'}</p>}
  </div>
}

export function LinkPanel({ team, link, onClose }: Panel & { team: Team, link: TeamInvite }) {
  const input = useRef<HTMLInputElement>(null)
  const { busy, error, run } = useAction()
  const url = location.origin + '/invite/' + link.token
  async function revoke() {
    if (!await confirmAction('此邀请将立即失效。', '撤销邀请链接？')) return
    await del('/api/teams/' + team.id + '/invites/' + link.id)
    toast('邀请链接已撤销', 'success')
    onClose()
  }
  async function copy() {
    try {
      await navigator.clipboard.writeText(url)
      toast('已复制邀请链接', 'success')
    } catch {
      input.current?.select()
      throw new Error('当前浏览器无法自动复制，请手动复制上方链接')
    }
  }
  return <Modal title="团队邀请链接" onClose={onClose} width={454} footer={<>
    <button type="button" className="btn tm-remove" disabled={busy} onClick={() => run(revoke)}>撤销邀请</button>
    <button type="button" className="btn" disabled={busy} onClick={onClose}>完成</button>
    <button type="button" className="btn primary" disabled={busy} onClick={() => run(copy)}><Copy size={15}/>复制链接</button>
  </>}>
    <div className="tm-stack">
      <div className="tm-identity"><span className="tm-avatar"><Link2 size={18}/></span>
        <div className="tm-grow"><strong>{team.name}</strong>
          <small>{dateTime(link.expiresAt)} 到期</small>
        </div>
      </div>
      <InviteScope link={link}/>
      <input className="input" ref={input} aria-label="团队邀请链接" value={url} readOnly onFocus={e => e.currentTarget.select()}/>
      <p className="tm-note">链接仅可使用一次，请单独发给受邀成员。{team.trial&&'请对方用未登录的窗口打开，填写昵称加入。'}</p>
      {error && <div className="tm-error" role="alert">{error}</div>}
    </div>
  </Modal>
}

function Members({ team, user, edit, rows, error, retry, external }: {
  team: Team, user: User, edit?: (person: Member) => void, rows?: Member[], error?: string, retry: () => void, external: boolean,
}) {
  const [filter, setFilter] = useState('')
  if (!rows || error) return <Load error={error} retry={retry}/>
  const members = rows.filter(person => !!person.external === external)
  const list = members.filter(person => person.name.toLowerCase().includes(filter.trim().toLowerCase()))
  if (!members.length) return <div className="tm-empty"><UserPlus size={22}/>还没有外部成员
    {!publicDemo() && <small>可邀请客户或供应商，仅开放指定项目。</small>}</div>
  return <div className="tm-list">
    {(members.length > 6 || filter) && <MemberFilter value={filter} onChange={setFilter}/>}
    {!list.length && <div className="tm-empty">未找到匹配的成员</div>}
    {list.map(person => {
      const self = user.id === person.id
      const editable = edit && !self && person.role !== 'owner' && can(team.role, person.role === 'admin' ? 'owner' : 'admin')
      const content = <>
        <Avatar name={person.name}/>
        <span className="tm-grow">{person.name}{self && <span className="muted">（我）</span>}</span>
        <span className="tm-role">{person.role === 'owner' && <ShieldCheck size={15}/>}{person.external ? '按项目授权' : roles[person.role][0]}</span>
        {editable && <ChevronRight size={16} className="muted"/>}
      </>
      return editable
        ? <button type="button" key={person.id} className="tm-item" onClick={() => edit(person)}>{content}</button>
        : <div key={person.id} className="tm-item tm-static">{content}</div>
    })}
  </div>
}

function Links({ team, open }: { team: Team, open: (link: TeamInvite) => void }) {
  const { rows, error, reload } = useRows<TeamInvite>('/api/teams/' + team.id + '/invites')
  if (!rows || error) return <Load error={error} retry={reload}/>
  if (!rows.length) return <div className="tm-empty"><Link2 size={26}/>没有待使用的邀请</div>
  return <div className="tm-list">
    {rows.map(link => <button type="button" key={link.id} className="tm-item" onClick={() => open(link)}>
      <span className="tm-avatar"><Link2 size={17}/></span>
      <span className="tm-grow">{link.external ? '外部成员' : '内部成员 · ' + roles[link.role][0]}
        {link.projectName && ' · ' + link.projectName}
        <small>{link.creator} 发起 · {dateTime(link.expiresAt)} 到期</small>
      </span>
      <ChevronRight size={16} className="muted"/>
    </button>)}
  </div>
}

function Settings(props: Props & { team: Team }) {
  const { team, user, onClose } = props
  const [tab, setTab] = useState('internal')
  const [view, setView] = useState<'rename' | 'new' | Member | TeamInvite | null>(null)
  const { rows, error, reload } = useRows<Member>('/api/teams/' + team.id + '/members')
  const back = () => setView(null)
  if (view === 'rename') return <NamePanel {...props} onClose={back}/>
  if (view === 'new') return <NewLink team={team} onClose={back} externalDefault={tab === 'external'} onCreated={link => {
    setTab('invites')
    setView(link)
  }}/>
  if (view) {
    if ('token' in view) return <LinkPanel team={team} link={view} onClose={back}/>
    return <EditMember team={team} person={view} onClose={() => { back(); reload() }}
      saved={updated => { setView(updated); setTab(updated.external ? 'external' : 'internal'); reload() }}/>
  }
  const counts = (external: boolean) => rows ? ' ' + rows.filter(item => !!item.external === external).length : ''
  return <Modal title="团队设置" width={580} onClose={onClose} footer={<>
    <button type="button" className="btn" onClick={onClose}>完成</button>
    <InviteAction onClick={() => setView('new')}/>
  </>}>
    <div className="tm-stack">
      <div className="tm-identity">
        <span className="tm-symbol"><UsersRound size={22}/></span>
        <div className="tm-grow"><strong>{team.name}</strong><small>{roles[team.role][0]} · {roleDescription(team.role)}</small></div>
        <button type="button" className="btn" onClick={() => setView('rename')}><Pencil size={14}/>改名</button>
      </div>
      <Tabs.Root value={tab} onValueChange={setTab}>
        <Tabs.List className="tm-tabs" aria-label="团队设置">
          <Tabs.Trigger value="internal"><Users size={16}/>内部成员{counts(false)}</Tabs.Trigger>
          <Tabs.Trigger value="external"><UsersRound size={16}/>外部成员{counts(true)}</Tabs.Trigger>
          {!publicDemo() && <Tabs.Trigger value="invites"><Link2 size={16}/>待使用邀请</Tabs.Trigger>}
        </Tabs.List>
        {['internal', 'external'].map(value => <Tabs.Content key={value} value={value} className="tm-pane">
          <Members team={team} user={user} edit={setView} rows={rows} error={error} retry={reload} external={value === 'external'}/>
        </Tabs.Content>)}
        {!publicDemo() && <Tabs.Content value="invites" className="tm-pane">
          <Links team={team} open={setView}/>
        </Tabs.Content>}
      </Tabs.Root>
    </div>
  </Modal>
}

function Join({ token, user, onChange, onClose }: Props) {
  const [preview, setPreview] = useState<InvitePreview>()
  const [loadError, setLoadError] = useState('')
  const [reload, setReload] = useState(0)
  const { busy, run, error } = useAction()
  const path = '/api/invite/' + encodeURIComponent(token || '')
  useEffect(() => {
    let active = true
    setLoadError('')
    api<InvitePreview>(path).then(value => {
      if (active) setPreview(value)
    }).catch(reason => {
      if (active) setLoadError(message(reason))
    })
    return () => { active = false }
  }, [path, reload])
  const conflict = preview?.currentRole && preview.currentExternal !== preview.external
  const existing = preview?.currentRole && (!preview.projectId || can(preview.currentRole, 'admin'))
  async function accept() {
    if (!preview) return
    const id = existing ? preview.teamId : (await post<{ teamId: string }>(path)).teamId
    if (!existing) toast(preview.projectId ? '已加入项目' : '已加入团队', 'success')
    onClose()
    onChange(id)
  }
  return <Modal title="团队邀请" width={444} onClose={onClose} footer={<>
    <button type="button" className="btn" disabled={busy} onClick={onClose}>关闭</button>
    {preview && !conflict && <button type="button" className="btn primary" disabled={busy} onClick={() => run(accept)}>
      {existing ? '打开团队' : preview.projectId ? '接受项目邀请' : '加入团队'}{busy ? <LoaderCircle className="tm-spinner" size={16}/> : <ArrowRight size={16}/>}
    </button>}
  </>}>
    {preview ? <div className="tm-stack">
      <div className="tm-identity">
        <span className="tm-symbol"><UsersRound size={22}/></span>
        <div className="tm-grow"><strong>{preview.teamName}</strong><small>{preview.creator} 邀请 · {dateTime(preview.expiresAt)} 到期</small></div>
      </div>
      <InviteScope link={preview}/>
      {conflict ? <p className="tm-error">你的成员身份与邀请不符，请联系管理员调整身份。</p> :
        existing ? <p>你已在该团队中，当前角色为{roles[preview.currentRole!][0]}。</p> :
        preview.currentRole ? <p>已单独授予的项目权限会保留。此项目将不再继承团队角色权限。</p> :
        <p>以「{user.name}」加入，其他成员会看到你的显示名称。</p>}
      {error && <div className="tm-error" role="alert">{error}</div>}
    </div> : <Load error={loadError} retry={() => setReload(n => n + 1)}/>}
  </Modal>
}

function Activity({ team, onClose }: Panel & { team: Team }) {
  const [events, setEvents] = useState<EventRow[]>([])
  const [before, setBefore] = useState<number>()
  const [next, setNext] = useState<number | null>(null)
  const [error, setError] = useState('')
  const [reload, setReload] = useState(0)
  const [busy, setBusy] = useState(true)
  const tail = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    let active = true
    setBusy(true)
    setError('')
    api<ActivityPage>('/api/teams/' + team.id + '/activity' + (before ? '?before=' + before : '')).then(result => {
      if (!active) return
      setEvents(old => before ? old.concat(result.items) : result.items)
      setNext(result.next)
    }).catch(reason => {
      if (active) setError(message(reason))
    }).finally(() => {
      if (active) setBusy(false)
    })
    return () => { active = false }
  }, [team.id, before, reload])
  useEffect(() => {
    if (!tail.current || next === null || busy || error) return
    const observer = new IntersectionObserver(entries => {
      if (entries[0]?.isIntersecting) setBefore(next)
    })
    observer.observe(tail.current)
    return () => observer.disconnect()
  }, [next, busy, error])
  return <Modal title="团队动态" onClose={onClose} width={560} footer={
    <button type="button" className="btn" onClick={onClose}>完成</button>
  }>
    <div className="tm-activity">
      {events.map(row => <div key={row.id} className="tm-activity-item">
        <Avatar name={row.actor || '访客'}/>
        <div className="tm-grow">
          <div><strong>{row.actor || '访客'}</strong> {row.action}</div>
          {row.detail && <small>{row.detail}</small>}
        </div>
        <time dateTime={new Date(row.createdAt).toISOString()}>{dateTime(row.createdAt)}</time>
      </div>)}
      {error || (busy && !events.length) ? <Load error={error} retry={() => setReload(n => n + 1)}/> :
        !events.length ? <div className="tm-empty">还没有团队动态</div> :
        next !== null && <button type="button" className="btn tm-more" ref={tail} disabled={busy}
          onClick={() => setBefore(next)}>{busy ? '加载中…' : '加载更多'}</button>}
    </div>
  </Modal>
}

function SampleMembers({team,user,onClose}:Props & {team:Team}) {
  const {rows,error,reload}=useRows<Member>('/api/teams/'+team.id+'/members')
  return <Modal title="团队成员" onClose={onClose}>
    <div className="tm-stack">
      <p className="tm-note">{team.name} · 只读演示</p>
      {rows ? [false,true].map(external=><div key={String(external)} className="tm-stack">
        <strong>{external?'外部成员':'内部成员'}</strong>
        <Members {...{team,user,rows,external}} retry={reload}/>
      </div>) : <Load error={error} retry={reload}/>}
    </div>
  </Modal>
}

export function TeamPanel(props: Props) {
  const { mode, team } = props
  if (team?.readOnly) {
    if (mode==='activity') return <Activity team={team} onClose={props.onClose}/>
    if (mode==='settings') return <SampleMembers {...props} team={team}/>
    return <Modal title="个人资料" onClose={props.onClose}>
      <div className="tm-identity"><Avatar name={props.user.name}/>
        <div className="tm-grow"><strong>{props.user.name}</strong><small>公开演示账号 · 只读浏览</small></div>
      </div>
    </Modal>
  }
  if (mode === 'invite') return publicDemo()
    ? <Modal title="团队邀请" onClose={props.onClose}>{demoInviteNotice}</Modal>
    : <Join key={props.token} {...props}/>
  if (mode === 'create' || mode === 'profile') return <NamePanel key={mode} {...props}/>
  if (!team) return null
  if (!can(team.role, 'admin')) return <Modal title={team.name} onClose={props.onClose}>
    <div className="tm-stack">
      <strong>{team.external ? '外部成员' : '内部成员 · ' + roles[team.role][0]}</strong>
      <p>团队成员管理和团队动态仅对管理员开放。如需调整权限，请联系团队管理员。</p>
    </div>
  </Modal>
  if (mode === 'activity') return <Activity key={team.id} team={team} onClose={props.onClose}/>
  return <Settings key={team.id} {...props} team={team}/>
}
