import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from 'react'
import { AudioLines, Check, ChevronDown, ChevronUp, CircleAlert, CloudUpload, Ellipsis, File as FileIcon, FileImage, FileVideo, FolderClosed, X } from 'lucide-react'
import { Menu, Tip, toast, useMobile } from './ui.tsx'
import { ApiError, publicDemo } from './api.ts'
import { demoExtensions } from '../shared/demo.ts'
import { fileLabel, isDirectory, uploadDirectory } from './Drop.ts'
import { discardUpload, upload } from './upload.ts'
import './transfers.css'

const allowedExtensions = new Set<string>(demoExtensions)
export const demoAccept = demoExtensions.map(extension => '.' + extension).join(',')
export const demoFormatHint = '演示站仅支持 ' + demoExtensions.join('、').toUpperCase()

export function filterDemoFiles(files: File[]) {
  if (!publicDemo()) return files
  const accepted = files.filter(file => {
    if (isDirectory(file)) return true
    const dot = file.name.lastIndexOf('.')
    return dot > 0 && allowedExtensions.has(file.name.slice(dot + 1).toLowerCase())
  })
  const skipped = files.length - accepted.length
  if (skipped) toast('已跳过 ' + skipped + ' 个不支持的文件。' + demoFormatHint + '。', 'error')
  return accepted
}

type Target = { projectId: string; folderId?: string | null; assetId?: string }
export type TransferHandle = {
  add: (files: File[], target: Target) => void
  open: () => void
}

type Task = {
  id: number
  file: File
  target: Target
  progress: number
  state: 'waiting' | 'active' | 'paused' | 'cancelling' | 'cancelled' | 'failed' | 'uploaded'
  message?: string
  verifying?: boolean
}

const pending = (row: Task) => row.state === 'active' || row.state === 'waiting'

function Thumbnail({ file }: {file: File}) {
  const [url, setUrl] = useState('')
  useEffect(() => {
    if (!/^image\/(png|jpeg|webp|gif|avif)$/.test(file.type)) return
    const local = URL.createObjectURL(file)
    setUrl(local)
    return () => URL.revokeObjectURL(local)
  }, [file])
  const Icon = isDirectory(file) ? FolderClosed : file.type.startsWith('audio/') ? AudioLines : file.type.startsWith('video/') ? FileVideo :
    file.type.startsWith('image/') ? FileImage : FileIcon
  return <span className="transfer-thumbnail">
    {url ? <img src={url} loading="lazy" alt="" onError={() => setUrl('')}/> : <Icon size={18} aria-hidden/>}
  </span>
}

function status(row: Task) {
  switch (row.state) {
    case 'active': return row.verifying ? '校验已上传内容…' :
      isDirectory(row.file) ? '正在保存文件夹' : '上传中 ' + row.progress + '%'
    case 'waiting': return '等待上传'
    case 'paused': return '已暂停 · ' + row.progress + '%'
    case 'cancelling': return '正在取消…'
    case 'cancelled': return '已取消'
    case 'failed': return row.message || '上传失败，请重试'
    case 'uploaded': return row.target.assetId ? '已上传新版本' : isDirectory(row.file) ? '已保存文件夹' : '已上传'
  }
}

const Transfers = forwardRef<TransferHandle, {onChange: () => void}>(function Transfers({onChange}, ref) {
  const [rows, setRows] = useState<Task[]>([])
  const [view, setView] = useState<'closed'|'compact'|'expanded'>('closed')
  const mobile = useMobile()
  const sequence = useRef(0)
  const active = useRef(new Map<number, AbortController>())
  const changed = useRef(onChange)
  useEffect(() => { changed.current = onChange }, [onChange])

  useImperativeHandle(ref, () => ({
    open: () => setView('expanded'),
    add(files, target) {
      if (!files.length) return
      const tasks: Task[] = Array.from(new Set(files), file => ({
        id: ++sequence.current, file, target: {...target}, progress: 0, state: 'waiting'
      }))
      setRows(previous => [...previous.filter(pending), ...tasks, ...previous.filter(row => !pending(row))])
      setView('expanded')
    }
  }), [])

  function update(id: number, patch: Partial<Task>) {
    setRows(previous => previous.map(row => row.id === id ? {...row, ...patch} : row))
  }

  useEffect(() => {
    const requests = active.current
    return () => {
      for (const controller of requests.values()) controller.abort()
      requests.clear()
    }
  }, [])

  useEffect(() => {
    const requests = active.current
    for (const row of rows) {
      if (requests.size >= 2) break
      if (row.state !== 'waiting' || requests.has(row.id)) continue
      const controller = new AbortController()
      requests.set(row.id, controller)
      update(row.id, {state: 'active'})
      const progress = (value: number) => {
        if (requests.get(row.id) === controller && !controller.signal.aborted) update(row.id, {progress: value})
      }
      const verify = (verifying: boolean) => {
        if (requests.get(row.id) === controller && !controller.signal.aborted) update(row.id, {verifying})
      }
      void upload(row.file, row.target, progress, controller.signal, verify).then(() => {
        if (!requests.delete(row.id)) return
        update(row.id, {state: 'uploaded', progress: 100})
        changed.current()
      }, error => {
        if (!requests.delete(row.id)) return
        if (controller.signal.reason === 'pause') update(row.id, {state: 'paused', verifying: false})
        else if (controller.signal.aborted && !(error instanceof ApiError)) update(row.id, {state: 'cancelled', progress: 0})
        else update(row.id, {state: 'failed', verifying: false, message: error instanceof Error ? error.message : '上传失败，请重试'})
        changed.current()
      })
    }
  }, [rows])

  const remaining = rows.filter(pending)
  const failed = rows.filter(row => row.state === 'failed').length
  const paused = rows.filter(row => row.state === 'paused').length
  const completed = rows.filter(row => row.state === 'uploaded').length
  const expanded = view === 'expanded'
  const activeTasks = remaining.filter(row => row.state === 'active')
  const summary = remaining.length ? '剩余 ' + remaining.length + ' 个' :
    failed ? failed + ' 个失败' : paused ? paused + ' 个暂停' : completed ? completed + ' 个已上传' : ''

  const lastFailed = useRef(0)
  const lastCompleted = useRef(0)
  useEffect(() => {
    if (view === 'closed' && failed > lastFailed.current) toast('上传失败，请打开传输记录重试', 'error')
    if (view === 'closed' && !remaining.length && completed > lastCompleted.current) toast('文件已上传')
    lastFailed.current = failed
    lastCompleted.current = completed
  }, [failed, completed, remaining.length, view])

  function cancel(row: Task) {
    update(row.id, {state: 'cancelling'})
    const controller = active.current.get(row.id)
    if (controller) controller.abort()
    else void discardUpload(row.file, row.target).then(
      () => { update(row.id, {state: 'cancelled', progress: 0}); changed.current() },
      error => update(row.id, {state: 'failed', message: error instanceof Error ? error.message : '取消失败，请重试'})
    )
  }

  function actions(row: Task) {
    if (row.state === 'uploaded') return <span className="transfer-done"><Check size={17} aria-hidden/></span>
    if (row.state === 'cancelling') return null
    const items = []
    if (pending(row) && !isDirectory(row.file) && row.progress < 99) {
      items.push({label: '暂停', onClick: () => {
        const controller = active.current.get(row.id)
        if (controller) controller.abort('pause')
        else update(row.id, {state: 'paused'})
      }})
    } else if (!pending(row)) {
      items.push({label: row.state === 'paused' ? '继续' : '重试',
        onClick: () => update(row.id, {state: 'waiting', message: undefined})})
    }
    if (row.state !== 'cancelled') items.push({label: mobile ? '取消上传' : '取消', onClick: () => cancel(row)})
    if (mobile && items.length > 1) return <Menu items={items} trigger={
      <button type="button" className="icon-btn" aria-label={'更多传输操作 ' + fileLabel(row.file)}><Ellipsis size={18}/></button>
    }/>
    return <div className="transfer-actions">{items.map(item =>
      <button key={item.label} type="button" className="transfer-action" onClick={item.onClick}
        aria-label={item.label + ' ' + fileLabel(row.file)}>{item.label}</button>)}</div>
  }

  if (view === 'closed') return null
  return <aside className="transfer-panel" aria-label="上传队列">
    <div className="transfer-head">
      <button className="transfer-toggle" aria-expanded={expanded} type="button"
        onClick={() => setView(expanded ? 'compact' : 'expanded')}>
        {failed && !remaining.length ? <CircleAlert className="transfer-alert" size={18}/> : <CloudUpload size={19}/>}
        <strong>传输记录</strong>
        <span role="status" className="muted">{summary}</span>
        {expanded ? <ChevronDown size={17}/> : <ChevronUp size={17}/>}
      </button>
      <Tip label="隐藏传输记录"><button type="button" className="icon-btn" aria-label="隐藏传输记录"
        onClick={() => setView('closed')}><X size={17}/></button></Tip>
    </div>
    {!expanded && activeTasks.map(row => <div key={row.id} className="transfer-track" role="progressbar"
      aria-label={row.file.name} aria-valuemin={0} aria-valuemax={100} aria-valuenow={row.progress}>
      <span style={{transform: 'scaleX(' + row.progress / 100 + ')'}}/>
    </div>)}
    {expanded && <div className="transfer-list">
      {!rows.length && <p className="muted">还没有传输记录，请从项目中上传文件</p>}
      {rows.map(row => <div key={row.id} className={'transfer-item ' + row.state}>
        <Thumbnail file={row.file}/>
        <div className="transfer-body">
          <div className="transfer-filename" title={fileLabel(row.file)}>{row.file.name}</div>
          {uploadDirectory(row.file) && <div className="transfer-path" title={fileLabel(row.file)}>
            {isDirectory(row.file) ? fileLabel(row.file) : uploadDirectory(row.file) + '/'}
          </div>}
          <div className="transfer-description" role={row.state === 'failed' ? 'alert' : undefined}>{status(row)}</div>
          {(pending(row) || row.state === 'paused') && <div className="transfer-track" role="progressbar" aria-label={fileLabel(row.file)}
            aria-valuemin={0} aria-valuemax={100} aria-valuenow={row.progress}>
            <span style={{transform: 'scaleX(' + row.progress / 100 + ')'}}/>
          </div>}
        </div>
        {actions(row)}
      </div>)}
    </div>}
  </aside>
})

export default Transfers
