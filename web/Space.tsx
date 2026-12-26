import { useState } from 'react'
import { Tabs } from 'radix-ui'
import { ChevronRight, Clock3, LoaderCircle, Pencil, RefreshCw, Trash2 } from 'lucide-react'
import type { Limits, MemberUsage, QuotaPatch, TeamQuota } from '../shared/quota.ts'
import { Modal, Select, confirmAction, toast } from './ui.tsx'
import { del, patch } from './api.ts'
import { Avatar, FormPanel, Load, MemberFilter, Segment, roles, useAction } from './teamUI.tsx'
import { dateTime, useRows } from './sharing/common.tsx'
import { GiB, Meter, fileCeiling, quotaSize } from './Usage.tsx'
import './space.css'

const MiB = 1024 ** 2
const fieldInfo = {
  limitBytes: ['团队原件总量', 'GiB', GiB],
  limitFiles: ['团队原件总数', '份', 1],
  memberBytes: ['每人累计容量', 'GiB', GiB],
  memberFiles: ['每人累计份数', '份', 1],
  maxFileBytes: ['单文件上限', 'MiB', MiB],
} as const

type Field = keyof typeof fieldInfo
type Values = Record<Field, string>
type Selection = { team: TeamQuota, member?: MemberUsage }
type Props = { active?: string, onClose: () => void, onChange: () => void }

function formatLimit(value: number, unit: number) {
  if (!value) return ''
  // Ten decimal places in GiB preserve a whole-byte limit from earlier installations.
  return (value / unit).toFixed(10).replace(/\.?0+$/, '')
}

function readLimit(input: string, key: Field) {
  const unit = fieldInfo[key][2]
  const s = input.trim()
  if (!s) return 0
  const valid = unit === 1 ? /^\d+$/.test(s) : /^\d+(\.\d{1,10})?$/.test(s)
  const value = Math.round(Number(s) * unit)
  if (!valid || !Number.isSafeInteger(value) || value <= 0 || (key === 'maxFileBytes' && value > fileCeiling)) return NaN
  return value
}

function LimitInput({ field, value, update }: {
  field: Field, value: string, update: (key: Field, value: string) => void,
}) {
  const [touched, setTouched] = useState(false)
  const [label, unit, multiplier] = fieldInfo[field]
  const invalid = touched && Number.isNaN(readLimit(value, field))
  const error = multiplier === 1 ? '请填写正整数或留空' :
    field === 'maxFileBytes' ? '请填写 0 到 102400 之间的正数或留空' : '请填写正数，最多 10 位小数'
  return <label className="field">
    {label}
    <span className="quota-input">
      <input type="text" className="input" inputMode={multiplier === 1 ? 'numeric' : 'decimal'}
        aria-label={label + '（' + unit + '）'} autoComplete="off" value={value} placeholder="不限"
        aria-invalid={invalid} aria-describedby={invalid ? 'quota-' + field : undefined}
        onBlur={() => setTouched(true)} onChange={e => update(field, e.currentTarget.value)}/>
      <span>{unit}</span>
    </span>
    {invalid && <span className="tm-error" id={'quota-' + field}>{error}</span>}
  </label>
}

const amount = (n: number) => n ? quotaSize(n) : '不限'
const count = (n: number) => n ? n + ' 份' : '不限'

function LimitSummary({ team, member }: Selection) {
  return <dl className="quota-summary">
    {!member && <>
      <div><dt>团队原件总量</dt><dd>{amount(team.limitBytes)}</dd></div>
      <div><dt>团队原件总数</dt><dd>{count(team.limitFiles)}</dd></div>
    </>}
    <div><dt>每人累计容量</dt><dd>{amount(team.memberBytes)}</dd></div>
    <div><dt>每人累计份数</dt><dd>{count(team.memberFiles)}</dd></div>
    <div><dt>单文件上限</dt><dd>{team.maxFileBytes ? quotaSize(team.maxFileBytes) : '按系统限制'}</dd></div>
  </dl>
}

function EditLimits({ team, member, onClose, onSaved }: Selection & { onClose: () => void, onSaved: () => void }) {
  const initial: Values = {
    limitBytes: formatLimit(team.limitBytes, GiB),
    limitFiles: formatLimit(team.limitFiles, 1),
    memberBytes: formatLimit(member?.limitBytes ?? team.memberBytes, GiB),
    memberFiles: formatLimit(member?.limitFiles ?? team.memberFiles, 1),
    maxFileBytes: formatLimit(member?.maxFileBytes ?? team.maxFileBytes, MiB),
  }
  const [fields, setFields] = useState(initial)
  const [custom, setCustom] = useState(!!member?.override)
  const editingDefaults = !member || custom
  const keys = Object.keys(fields) as Field[]
  const dirty = custom !== !!member?.override || (editingDefaults && keys.some(key => fields[key] !== initial[key]))
  const update = (key: Field, value: string) => setFields(prev => ({ ...prev, [key]: value }))
  const input = (key: Field) => <LimitInput field={key} value={fields[key]} update={update}/>
  async function save() {
    if (!dirty) { onClose(); return }
    const read = (key: Field) => {
      const n = readLimit(fields[key], key)
      if (!Number.isFinite(n)) {
        document.querySelector<HTMLInputElement>('[aria-label="' + fieldInfo[key][0] + '（' + fieldInfo[key][1] + '）"]')?.focus()
        throw new Error('请检查“' + fieldInfo[key][0] + '”，不设置限额时留空')
      }
      return n
    }
    const limits: QuotaPatch = {
      revision: team.revision, limitBytes: team.limitBytes, limitFiles: team.limitFiles,
      memberBytes: team.memberBytes, memberFiles: team.memberFiles, maxFileBytes: team.maxFileBytes,
    }
    if (member) {
      const override: Limits | null = custom ? {
        limitBytes: read('memberBytes'), limitFiles: read('memberFiles'), maxFileBytes: read('maxFileBytes'),
      } : null
      limits.overrides = [{ userId: member.id, override }]
    } else {
      for (const key of keys) limits[key] = read(key)
    }
    await patch('/api/admin/space/' + team.id, limits)
    toast(member ? (custom ? '已保存个人限额' : '已恢复团队默认限额') : '已更新团队限额')
    onSaved()
  }
  return <FormPanel title={member ? '个人限额' : '修改团队限额'} save="保存限额" width={548}
    dirty={dirty} onClose={onClose} onSave={save}>
    {member ? <>
      <div className="tm-identity"><Avatar name={member.name}/>
        <div className="tm-grow"><strong>{member.name}</strong><small>{team.name} · {member.external ? '外部成员' : roles[member.role][0]}</small></div>
      </div>
      <Meter usage={member} personal/>
      <Segment label="成员限额方式" value={custom ? 'custom' : 'default'} onChange={key => setCustom(key === 'custom')}
        options={[['default', '跟随团队默认'], ['custom', '单独设置']]}/>
      {!custom && <LimitSummary team={team} member={member}/>}
    </> : <>
      <strong>{team.name}</strong>
      <div className="quota-grid">{input('limitBytes')}{input('limitFiles')}</div>
    </>}
    {editingDefaults && <>
      <div className="quota-heading">
        <strong>{member ? '个人例外' : '成员默认限额'}</strong>
        <button type="button" className="btn" onClick={() => update('memberBytes', '1')}>{member ? '设为 1 GiB' : '人均 1 GiB'}</button>
      </div>
      <div className="quota-grid">
        {input('memberBytes')}{input('memberFiles')}{input('maxFileBytes')}
        <small>1 GiB = 1024 MiB<br/>系统上限为 100 GiB，收集链接为 10 GiB。</small>
      </div>
      <p className="tm-note">留空表示该项不限，系统上限仍生效。{member ?
        '单独设置会替代全部三项成员默认限额，仍受团队总量和总数限制。' :
        '适用于内部和外部成员。已单独设置的成员保持原限额。'}</p>
    </>}
  </FormPanel>
}

function Members({ team, select }: { team: TeamQuota, select: (member: MemberUsage) => void }) {
  const [filter, setFilter] = useState('')
  const members = team.members.filter(row => row.name.toLowerCase().includes(filter.toLowerCase().trim()))
  return <div className="quota-people">
    <MemberFilter value={filter} onChange={setFilter}/>
    {!members.length && <p>{filter ? '没有匹配的成员' : '团队暂无成员'}</p>}
    {members.map(member => <button type="button" className="tm-item" key={member.id} onClick={() => select(member)}>
      <Avatar name={member.name}/>
      <span className="tm-grow">
        {member.name}<span className="tm-origin">{member.external ? '外部成员' : roles[member.role][0]}</span>
        <small>{quotaSize(member.bytes + member.reserved)} / {amount(member.limitBytes)}
          {' · '}{member.files + member.reservedFiles} / {count(member.limitFiles)}</small>
      </span>
      <span className={'quota-status' + (member.override ? ' custom' : '')}>{member.override ? '单独设置' : '团队默认'}</span>
      <ChevronRight size={16} className="muted"/>
    </button>)}
    <p>用量含上传预留。已离开团队的成员上传的原件仍计入团队总量。</p>
  </div>
}

function Pending({ team, onCleared }: { team: TeamQuota, onCleared: () => void }) {
  const action = useAction()
  const [current, setCurrent] = useState('')
  async function clear(task: TeamQuota['uploads'][number]) {
    setCurrent(task.id)
    const owner = task.ownerName || '未登记成员'
    if (!await confirmAction('清理后，' + owner + ' 的这笔传输无法继续，需要重新上传。已完成的文件不受影响。', '清理上传预留？')) return
    await del('/api/admin/space/' + team.id + '/' + task.id)
    toast('已释放上传预留')
    onCleared()
  }
  if (!team.uploads.length) return <div className="tm-empty"><Clock3 size={23}/>没有未完成的上传</div>
  return <div className="quota-pending">
    <p>暂停或中断的任务按整份原件预留。清理前请和上传人确认。</p>
    {action.error && <div role="alert" className="tm-error">{action.error}</div>}
    {team.uploads.map(task => <div className="tm-item" key={task.id}>
      <div className="tm-grow">
        <strong>{task.ownerName || '未登记成员'}</strong> · {quotaSize(task.offset)} / {quotaSize(task.size)}
        <small>任务 {task.id.slice(-6)} · {dateTime(task.updatedAt)} 更新</small>
      </div>
      <button type="button" className="btn tm-remove" disabled={action.busy} onClick={() => action.run(() => clear(task))}>
        {action.busy && current === task.id ? <LoaderCircle size={15} className="spinning"/> : <Trash2 size={15}/>}清理
      </button>
    </div>)}
  </div>
}

export default function Space({ active, onClose, onChange }: Props) {
  const [current, setCurrent] = useState(active)
  const [tab, setTab] = useState('limits')
  const [editor, setEditor] = useState<Selection>()
  const { rows, error, reload } = useRows<TeamQuota>('/api/admin/space')
  const team = rows?.find(item => item.id === current) ?? rows?.[0]
  const updated = () => { setEditor(undefined); reload(); onChange() }
  if (editor) return <EditLimits {...editor} onClose={() => setEditor(undefined)} onSaved={updated}/>
  return <Modal title="团队容量管理" width={610} onClose={onClose} footer={<>
    <button type="button" className="btn" onClick={onClose}>关闭</button>
    {team && !error && <button type="button" className="btn primary" onClick={() => setEditor({ team })}>
      <Pencil size={15}/>修改限额
    </button>}
  </>}>
    {error || !rows ? <Load error={error} retry={reload}/> :
      !team ? <div className="tm-empty">还没有可管理的普通团队</div> :
      <div className="stack quota-panel" key={team.id}>
        <div className="row">
          <Select value={team.id} options={rows.map(t => ({ value: t.id, label: t.name }))} onChange={setCurrent}/>
          <button className="icon-btn" type="button" aria-label="刷新用量" title="刷新用量" onClick={reload}><RefreshCw size={16}/></button>
        </div>
        <Meter usage={team}/>
        <Tabs.Root value={tab} onValueChange={setTab}>
          <Tabs.List className="tm-tabs" aria-label="限额与用量">
            <Tabs.Trigger value="limits">限额规则</Tabs.Trigger>
            <Tabs.Trigger value="members">成员用量 {team.members.length}</Tabs.Trigger>
            <Tabs.Trigger value="pending">未完成 {team.uploads.length}</Tabs.Trigger>
          </Tabs.List>
          <Tabs.Content value="limits" className="quota-content">
            <LimitSummary team={team}/>
            <p>每个原件版本计一份。历史版本、回收站、归档和上传预留都占用额度，转码缓存另占磁盘。收集文件计入链接创建者的用量。</p>
          </Tabs.Content>
          <Tabs.Content value="members" className="quota-content">
            <Members team={team} select={member => setEditor({ team, member })}/>
          </Tabs.Content>
          <Tabs.Content value="pending" className="quota-content"><Pending team={team} onCleared={updated}/></Tabs.Content>
        </Tabs.Root>
      </div>}
  </Modal>
}
