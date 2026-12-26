import { useEffect, useState } from 'react'
import { ChevronRight, HardDrive, RefreshCw } from 'lucide-react'
import { can, type Team } from '../shared/types.ts'
import type { Usage as PersonalUsage } from '../shared/quota.ts'
import { api, ApiError } from './api.ts'
import { isDirectory } from './Drop.ts'
import { Modal, confirmAction, toast } from './ui.tsx'
import { message } from './sharing/common.tsx'
import './space.css'

export const GiB = 1024 ** 3
export const fileCeiling = 100 * GiB
export function quotaSize(bytes: number) {
  const unit = bytes >= 1024 ? Math.min(5, Math.floor(Math.log2(bytes) / 10)) : 0
  return Number((bytes / 1024 ** unit).toFixed(2)) + ' ' + ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB'][unit]
}

function endpoint(teamId: string) {
  return '/api/teams/' + teamId + '/usage'
}

export function usePersonalUsage(teamId?: string, updates = 0) {
  const [data, setData] = useState<{ id: string, usage?: PersonalUsage, error?: string }>()
  const [refresh, setRefresh] = useState(0)
  useEffect(() => {
    if (!teamId) return
    const controller = new AbortController()
    let loading = false
    async function load(id: string) {
      if (loading) return
      loading = true
      try {
        const usage = await api<PersonalUsage>(endpoint(id), { signal: controller.signal })
        if (!controller.signal.aborted) setData({ id, usage })
      } catch (error) {
        if (!controller.signal.aborted) setData({ id, error: message(error) })
      } finally { loading = false }
    }
    void load(teamId)
    const update = () => { if (!document.hidden) void load(teamId) }
    const timer = setInterval(update, 30000)
    window.addEventListener('focus', update)
    return () => {
      controller.abort()
      clearInterval(timer)
      window.removeEventListener('focus', update)
    }
  }, [teamId, updates, refresh])
  return { usage: data?.id === teamId ? data?.usage : undefined, error: data?.id === teamId ? data?.error : undefined,
    retry: () => { setData(undefined); setRefresh(n => n + 1) } }
}

export function quotaHint(usage: PersonalUsage) {
  const details = ['单文件最大 ' + quotaSize(usage.maxFileBytes || fileCeiling)]
  if (usage.limitBytes) details.push('剩余 ' + quotaSize(Math.max(0, usage.limitBytes - usage.bytes - usage.reserved)))
  if (usage.limitFiles) details.push('还可上传 ' + Math.max(0, usage.limitFiles - usage.files - usage.reservedFiles) + ' 份')
  return details.join(' · ')
}

export function uploadWarning(files: File[], usage: PersonalUsage) {
  const originals = files.filter(file => !isDirectory(file))
  if (!originals.length) return
  const max = usage.maxFileBytes || fileCeiling
  const tooBig = originals.filter(file => file.size > max)
  const empty = originals.filter(file => !file.size)
  const usable = originals.filter(file => file.size > 0 && file.size <= max)
  const warnings: string[] = []
  if (tooBig.length) warnings.push((tooBig.length === 1 ? '「' + tooBig[0].name + '」' : tooBig.length + ' 个文件') + '超过单文件上限 ' + quotaSize(max))
  if (empty.length) warnings.push(empty.length + ' 个空文件无法上传')
  const bytes = usable.reduce((sum, file) => sum + file.size, 0)
  const free = usage.limitBytes - usage.bytes - usage.reserved
  const slots = usage.limitFiles - usage.files - usage.reservedFiles
  if (usage.limitBytes && bytes > free && bytes > 0) warnings.push('需 ' + quotaSize(bytes) + '，剩余 ' + quotaSize(Math.max(0, free)))
  if (usage.limitFiles && usable.length > slots && usable.length) warnings.push('需 ' + usable.length + ' 份名额，剩余 ' + Math.max(0, slots) + ' 份')
  if (!warnings.length) return
  // Pre-existing reservations may include the same files after a refresh. The server checks resume eligibility.
  const blocked = !usable.length || (!usage.reservedFiles && (
    (usage.limitFiles > 0 && slots <= 0) || (usage.limitBytes > 0 && usable.every(file => file.size > free))))
  return { reason: warnings.join('。') + '。', blocked }
}

export async function proceedUpload(warning: ReturnType<typeof uploadWarning>) {
  if (!warning) return true
  if (warning.blocked) {
    toast(warning.reason + '请重新选择文件或联系管理员。', 'error')
    return false
  }
  return confirmAction(warning.reason + '系统会逐个核验文件和断点续传记录。超出限额的文件将显示在传输列表中。', '继续上传？')
}

export async function checkUpload(team: Team, files: File[]): Promise<boolean> {
  if (team.trial || !files.some(file => !isDirectory(file))) return true
  try {
    const usage = await api<PersonalUsage>(endpoint(team.id))
    return await proceedUpload(uploadWarning(files, usage))
  } catch (error) {
    if (error instanceof ApiError && [401, 403].includes(error.status)) {
      toast(message(error), 'error')
      return false
    }
    toast('暂时无法预估剩余额度，上传时会逐份核验。', 'info')
    return true
  }
}

export function Meter({ usage, personal }: { usage: PersonalUsage, personal?: boolean }) {
  const bytes = usage.bytes + usage.reserved
  const files = usage.files + usage.reservedFiles
  return <div className="quota-meter">
    <div><strong>{personal ? '个人原件' : '团队原件'}　{quotaSize(usage.bytes)}</strong>
      <span>{usage.limitBytes ? '限 ' + quotaSize(usage.limitBytes) : '容量不限'}</span></div>
    {!!usage.limitBytes && <progress aria-label="含预留的容量占比" value={bytes} max={usage.limitBytes}/>}
    <div><span>已上传 {usage.files} 份</span><span>{usage.limitFiles ? '限 ' + usage.limitFiles + ' 份' : '份数不限'}</span></div>
    {!!usage.limitFiles && <progress aria-label="含预留的文件份数占比" value={files} max={usage.limitFiles}/>}
    <small>上传预留　{quotaSize(usage.reserved)} · {usage.reservedFiles} 份</small>
  </div>
}

export default function Usage({ team, updates, onManage }: { team: Team, updates: number, onManage?: () => void }) {
  const [open, setOpen] = useState(false)
  const { usage, error, retry } = usePersonalUsage(team.trial ? undefined : team.id, updates)
  if (team.trial) return null
  if (!open && !onManage && !can(team.role, 'admin') && usage && !usage.limitBytes && !usage.limitFiles && !usage.maxFileBytes) return null
  if (!open && !usage && !error) return null
  const occupied = usage ? usage.bytes + usage.reserved : 0
  const occupiedFiles = usage ? usage.files + usage.reservedFiles : 0
  const showFiles = usage && !usage.limitBytes && !!usage.limitFiles
  const label = !usage ? '我的用量' : showFiles ? '我的原件 ' + occupiedFiles + ' / ' + usage.limitFiles + ' 份' :
    '已占 ' + quotaSize(occupied) + (usage.limitBytes ? ' / ' + quotaSize(usage.limitBytes) : '')
  return <>
    <button type="button" className="side-link usage quota-link" title={label + '（含上传预留）'} aria-label="查看我的用量"
      onClick={() => { setOpen(true); retry() }}>
      <HardDrive size={15}/><span>{label}
        {usage && !!(usage.limitBytes || usage.limitFiles) && <progress value={showFiles ? occupiedFiles : occupied}
          max={showFiles ? usage.limitFiles : usage.limitBytes}/>}
      </span>
    </button>
    {open && <Modal title="我的用量" onClose={() => setOpen(false)} footer={<>
      <button type="button" className="btn" onClick={() => setOpen(false)}>关闭</button>
      {onManage && <button type="button" className="btn primary" onClick={() => { setOpen(false); onManage() }}>
        管理团队容量<ChevronRight size={14}/>
      </button>}
    </>}>
      <div className="stack quota-panel">
        <strong>{team.name}</strong>
        {error ? <div className="quota-error" role="alert">{error}<button type="button" className="btn" onClick={retry}>
          <RefreshCw size={15}/>重试</button></div> : usage ? <>
          <Meter usage={usage} personal/>
          <div>{quotaHint(usage)}</div>
          <p>统计你上传的原件和通过你创建的链接收集的文件。历史版本、回收站和上传预留均占用额度。团队总量限制也同时生效。</p>
        </> : <p aria-busy="true">正在读取用量…</p>}
      </div>
    </Modal>}
  </>
}
