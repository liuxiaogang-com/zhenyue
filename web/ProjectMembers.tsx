import { useEffect, useState } from 'react'
import { Tabs } from 'radix-ui'
import { ChevronRight, LockKeyhole, ShieldCheck, UsersRound } from 'lucide-react'
import { can, type Project, type Team, type User } from '../shared/types.ts'
import type { ProjectAccess, ProjectMember, TeamInvite } from '../shared/teams.ts'
import { api, patch } from './api.ts'
import { message } from './sharing/common.tsx'
import { LinkPanel, NewLink } from './Team.tsx'
import {
  Avatar, FormPanel, InviteAction, Load, MemberFilter, ProjectPermission, Segment, accessSource, accessSummary, roles,
} from './teamUI.tsx'
import { Modal, toast } from './ui.tsx'

interface Props {
  team: Team
  project: Project
  user: User
  onClose: () => void
  onChange: () => void
}

function ChangeVisibility({ name, data, onClose, onSaved }: {
  name: string, data: ProjectAccess, onClose: () => void, onSaved: () => void,
}) {
  const [restricted, setRestricted] = useState(data.private)
  const inherited = data.members.filter(member =>
    !member.external && !can(member.role, 'admin') && member.override === 'inherit')
  const count = inherited.length
  const dirty = restricted !== data.private
  const visible = data.members.filter(member => member.effective.view).length
  const projected = visible + (dirty ? restricted ? -count : count : 0)
  async function save() {
    if (!dirty) { onClose(); return }
    await patch('/api/projects/' + data.projectId + '/access', { private: restricted })
    toast(restricted ? '已设为私密项目' : '项目已向团队共享', 'success')
    onSaved()
  }
  return <FormPanel title="修改项目可见范围" save="保存范围" dirty={dirty} onClose={onClose} onSave={save} width={470}>
    <strong>{name}</strong>
    <Segment label="项目可见范围" value={restricted ? 'private' : 'shared'}
      options={[['shared', '团队共享'], ['private', '私密项目']]} onChange={key => setRestricted(key === 'private')}/>
    <p>{restricted ? '仅团队管理员和单独授权的成员可访问。' : '内部成员按团队角色继承权限，外部成员需单独授权。'}
      已单独授予或拒绝的权限保持不变。</p>
    <div className="tm-notice" role="status">
      <strong>可访问人数　{dirty ? visible + ' → ' + projected : visible}</strong>
      {dirty && count > 0 && <p>{count} 位内部成员将{restricted ? '失去' : '获得'}访问权。
        {restricted && inherited.some(member => member.effective.share) && '失去分享权的成员此前创建的项目外链将失效。'}
        {restricted && inherited.some(member => member.effective.approve) && '仍需这些成员表决的项目审批将撤销。'}</p>}
    </div>
  </FormPanel>
}

function MemberRow({ member, self, onEdit }: { member: ProjectMember, self: boolean, onEdit: () => void }) {
  const admin = can(member.role, 'admin')
  const body = <>
    <Avatar name={member.name}/>
    <span className="tm-grow">{member.name}{self && '（我）'}
      <span className="tm-origin">{member.external ? '外部' : roles[member.role][0]}</span>
      <small>{admin ? '拥有本项目的全部权限' : accessSummary(member.effective)}</small>
    </span>
    <span className="tm-role">{admin ? <><ShieldCheck size={15}/>团队管理</> : accessSource(member.override)}</span>
    {!admin && <ChevronRight size={16} className="muted"/>}
  </>
  return admin ? <div className="tm-item tm-static">{body}</div> :
    <button type="button" className="tm-item" onClick={onEdit}>{body}</button>
}

function ProjectRoster({ team, project, user, onChange, onClose }: Props) {
  const [view, setView] = useState<'privacy' | 'invite' | ProjectMember | TeamInvite>()
  const [tab, setTab] = useState('visible')
  const [filter, setFilter] = useState('')
  const [data, setData] = useState<ProjectAccess>()
  const [error, setError] = useState('')
  const [revision, setRevision] = useState(0)
  const reload = () => setRevision(n => n + 1)
  useEffect(() => {
    let active = true
    const controller = new AbortController()
    setError('')
    api<ProjectAccess>('/api/projects/' + project.id + '/access', { signal: controller.signal }).then(value => {
      if (active) setData(value)
    }).catch(reason => {
      if (active) setError(message(reason))
    })
    return () => { active = false; controller.abort() }
  }, [project.id, revision])
  const back = () => setView(undefined)
  const saved = () => { back(); reload(); onChange() }
  if (!data || error) return <Modal title="项目成员" onClose={onClose}>
    <Load retry={reload} error={error}/>
  </Modal>
  const option = { projectId: data.projectId, private: data.private, name: project.name }
  if (view === 'privacy') return <ChangeVisibility name={project.name} data={data} onClose={back} onSaved={saved}/>
  if (view === 'invite') return <NewLink team={team} onClose={back} onCreated={setView} project={option} externalDefault/>
  if (view) {
    if ('token' in view) return <LinkPanel team={team} link={view} onClose={back}/>
    return <ProjectPermission person={view} project={{ ...option, override: view.override, effective: view.effective }}
      onClose={back} onSaved={saved}/>
  }
  const visible = data.members.filter(member => member.effective.view).length
  const matching = data.members.filter(member => member.name.toLowerCase().includes(filter.trim().toLowerCase()))
  return <Modal title="项目成员" width={612} onClose={onClose} footer={<>
    <button type="button" className="btn" onClick={onClose}>完成</button>
    <InviteAction onClick={() => setView('invite')}/>
  </>}>
    <div className="tm-stack">
      <div className="tm-identity">
        <span className="tm-symbol">{data.private ? <LockKeyhole size={21}/> : <UsersRound size={22}/>}</span>
        <div className="tm-grow">
          <strong>{project.name}</strong>
          <small>{data.private ? '私密项目 · 需单独授权' : '团队共享 · 内部成员默认可访问'}</small>
        </div>
        <button type="button" className="btn" onClick={() => setView('privacy')}>修改范围</button>
      </div>
      {(data.members.length > 6 || filter) && <MemberFilter value={filter} onChange={setFilter}/>}
      <Tabs.Root value={tab} onValueChange={setTab}>
        <Tabs.List className="tm-tabs" aria-label="项目成员">
          <Tabs.Trigger value="visible">可访问 {visible}</Tabs.Trigger>
          <Tabs.Trigger value="hidden">未授权 {data.members.length - visible}</Tabs.Trigger>
        </Tabs.List>
        {['visible', 'hidden'].map(key => {
          const rows = matching.filter(member => member.effective.view === (key === 'visible'))
          return <Tabs.Content className="tm-pane" value={key} key={key}>
            {key === 'hidden' && !!rows.length && <p className="tm-note">选择已有成员，单独授予此项目的权限。</p>}
            {rows.length ? rows.map(person => <MemberRow key={person.id} member={person} self={person.id === user.id}
              onEdit={() => setView(person)}/>) :
              <div className="tm-empty">{filter ? '未找到匹配的成员' : '所有团队成员都可以访问'}</div>}
          </Tabs.Content>
        })}
      </Tabs.Root>
    </div>
  </Modal>
}

export default function ProjectMembers(props: Props) {
  if (!can(props.team.role, 'admin') || props.team.id !== props.project.teamId) {
    return <Modal title="项目成员" onClose={props.onClose}>请联系团队管理员调整项目权限。</Modal>
  }
  return <ProjectRoster key={props.project.id} {...props}/>
}
