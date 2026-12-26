import {useEffect, useRef, useState} from 'react'
import {CheckCircle2, File, FolderClosed, FolderPlus, UploadCloud} from 'lucide-react'
import {discardUpload, upload} from '../upload.ts'
import {fileLabel, folderPicker, isDirectory, readDrop, selectFiles, supportsFolders} from '../Drop.ts'
import {message, useLeaveWarning} from './common.tsx'
import {quotaSize} from '../Usage.tsx'

type Job = {
  id: number
  file: File
  guest: string
  state: 'selected' | 'queued' | 'uploading' | 'paused' | 'complete' | 'failed' | 'invalid'
  progress: number
  verifying?: boolean
  error?: string
}

function PickedFile({file}: {file: File}) {
  const [url, setUrl] = useState('')
  useEffect(() => {
    if (!/^image\/(jpeg|png|webp|gif|avif)$/.test(file.type)) return
    const preview = URL.createObjectURL(file)
    setUrl(preview)
    return () => URL.revokeObjectURL(preview)
  }, [file])
  if (isDirectory(file)) return <FolderClosed size={20}/>
  return url ? <img loading="lazy" src={url} alt="" onError={() => setUrl('')}/> : <File size={20}/>
}

export function Collection({token, title, limit = 10 * 1024 ** 3}: {token: string, title: string, limit?: number}) {
  const [guest, setGuest] = useState('')
  const [jobs, setJobs] = useState<Job[]>([])
  const [dragging, setDragging] = useState(false)
  const [required, setRequired] = useState(false)
  const [notice, setNotice] = useState('')
  const [reading, setReading] = useState(false)
  const [readError, setReadError] = useState('')
  const chooser = useRef<HTMLInputElement>(null)
  const folders = useRef<HTMLInputElement>(null)
  const name = useRef<HTMLInputElement>(null)
  const uploads = useRef(new Map<number, AbortController>())
  const next = useRef(0)
  const selected = jobs.filter(j => j.state === 'selected').length
  const active = jobs.filter(j => j.state === 'queued' || j.state === 'uploading').length
  const done = jobs.filter(j => j.state === 'complete').length
  const canPickFolder = supportsFolders()
  useLeaveWarning(Boolean(selected + active) || reading || jobs.some(j => j.state === 'paused' || j.state === 'failed'))
  useEffect(() => {
    const pending = uploads.current
    return () => {
      pending.forEach(controller => controller.abort())
      pending.clear()
    }
  }, [])

  function update(id: number, changes: Partial<Job>) {
    setJobs(rows => rows.map(row => row.id === id ? {...row, ...changes} : row))
  }
  useEffect(() => {
    for (const job of jobs) {
      if (uploads.current.size >= 2) break
      if (job.state !== 'queued' || uploads.current.has(job.id)) continue
      const controller = new AbortController()
      uploads.current.set(job.id, controller)
      update(job.id, {state: 'uploading', verifying: false})
      const progress = (percent: number) => {
        if (!controller.signal.aborted) update(job.id, {progress: Math.floor(percent)})
      }
      const finish = (result: Partial<Job>) => {
        if (uploads.current.get(job.id) !== controller) return
        uploads.current.delete(job.id)
        update(job.id, result)
      }
      const verify = (verifying: boolean) => {
        if (!controller.signal.aborted) update(job.id, {verifying})
      }
      void upload(job.file, {share: token, guest: job.guest}, progress, controller.signal, verify).then(() => {
        finish({state: 'complete', progress: 100})
      }).catch(error => {
        finish({state: 'failed', error: message(error)})
      })
    }
  }, [jobs, token])

  function add(files: File[]) {
    if (!files?.length) return
    const fresh: Job[] = []
    const key = (file: File) => JSON.stringify([fileLabel(file), file.lastModified, file.size])
    const seen = new Set(jobs.map(j => key(j.file)))
    for (const file of files) {
      if (seen.has(key(file))) continue
      seen.add(key(file))
      const error = file.size > limit ? '超过 ' + quotaSize(limit) + ' 上限' : !isDirectory(file) && file.size === 0 ? '无法上传空文件' : undefined
      fresh.push({
        file, id: ++next.current, guest: '', progress: 0, error,
        state: error ? 'invalid' : 'selected',
      })
    }
    setNotice(fresh.length === files.length ? '' : '已跳过本次列表中路径、大小和修改时间相同的文件。')
    setJobs(prev => [...fresh, ...prev])
  }
  function pick(input: HTMLInputElement) {
    setReadError('')
    try {
      add(selectFiles(input.files))
    } catch (error) {
      setReadError(message(error))
    } finally {
      input.value = ''
    }
  }
  async function drop(transfer: DataTransfer) {
    if (reading || !transfer.types.includes('Files')) return
    setReading(true)
    setReadError('')
    try {
      add(await readDrop(transfer))
    } catch (error) {
      setReadError(message(error))
    } finally {
      setReading(false)
    }
  }
  function submit(retry?: number) {
    if (!guest.trim()) {
      setRequired(true)
      name.current?.focus()
      return
    }
    setJobs(prev => prev.map(row => (retry != null ? row.id === retry && row.state === 'failed' : row.state === 'selected')
      ? {...row, guest: row.guest || guest.trim(), state: 'queued', progress: 0, error: undefined} : row))
  }
  function pause(job: Job) {
    const pending = uploads.current.get(job.id)
    if (!pending) return
    pending.abort('pause')
    uploads.current.delete(job.id)
    update(job.id, {state: 'paused', verifying: false})
  }
  function remove(job: Job) {
    const pending = uploads.current.get(job.id)
    if (pending) {
      pending.abort()
      uploads.current.delete(job.id)
    } else if (job.guest) {
      void discardUpload(job.file, {share: token, guest: job.guest}).catch(error => setReadError(message(error)))
    }
    setNotice('')
    setJobs(prev => prev.filter(row => row.id !== job.id))
  }

  return <main className="sh-collection">
    <h1>{title}</h1>
    <p className="muted">文件将送至收集者的项目。访客无法通过此链接浏览已收集的内容。</p>
    <label className="field">
      <span className="sh-split">你的署名<small>{guest.length} / 32</small></span>
      <input className="input" ref={name} placeholder="姓名或工作室名称" value={guest} autoComplete="name" maxLength={32}
        aria-invalid={required} aria-describedby={required ? 'sh-name-error' : undefined}
        onChange={e => { setGuest(e.target.value); setRequired(required && !e.target.value.trim()) }}/>
      {required && <small className="sh-error" id="sh-name-error">请填写署名，方便项目成员确认来源</small>}
    </label>
    <input type="file" multiple hidden ref={chooser} onChange={e => pick(e.target)}/>
    {canPickFolder && <input type="file" multiple hidden ref={node => {
      folders.current = node
      folderPicker(node)
    }} onChange={e => pick(e.target)}/>}
    <div className={'sh-drop' + (dragging ? ' over' : '')}
      onDragOver={e => {
        if (!e.dataTransfer.types.includes('Files')) return
        e.preventDefault()
        setDragging(true)
        e.dataTransfer.dropEffect = 'copy'
      }}
      onDragLeave={e => { if (!(e.relatedTarget instanceof Node && e.currentTarget.contains(e.relatedTarget))) setDragging(false) }}
      onDrop={e => {
        e.preventDefault()
        setDragging(false)
        void drop(e.dataTransfer)
      }}>
      <UploadCloud size={32}/>
      <strong className="sh-drag-hint">拖放文件或文件夹到此处</strong>
      <div className="sh-inline">
        <button type="button" className="btn" disabled={reading} onClick={() => chooser.current?.click()}>选择文件</button>
        {canPickFolder && <button type="button" disabled={reading} className="btn" onClick={() => folders.current?.click()}>
          <FolderPlus size={16}/>选择文件夹
        </button>}
      </div>
      <small aria-live="polite">{reading ? '正在读取目录…' : '单个文件不超过 ' + quotaSize(limit) + (canPickFolder ? ' · 保留文件夹层级' : ' · 可多选')}</small>
    </div>
    {readError && <p className="sh-error" role="alert">{readError}</p>}
    {notice && <p role="status">{notice}</p>}
    {jobs.length > 0 && <>
      <div className="sh-split">
        <span aria-live="polite">{done} 个已送达{active > 0 && ' · ' + active + ' 个传输中'}</span>
        {selected > 0 && <button type="button" className="btn primary" onClick={() => submit()}>上传 {selected} 项</button>}
      </div>
      <ul className="sh-jobs">
        {jobs.map(job => <li key={job.id}>
          {job.state === 'complete' ? <CheckCircle2 size={20} className="sh-live"/> : <PickedFile file={job.file}/>}
          <span className="sh-main">
            <strong title={fileLabel(job.file)}>{fileLabel(job.file)}</strong>
            <small className={job.error ? 'sh-error' : 'muted'}>
              {job.state === 'paused' ? '已暂停 · ' + job.progress + '%' : job.state === 'queued' ? '排队中' : job.state === 'uploading' ?
                job.verifying ? '正在校验已上传内容' : job.progress >= 99 ? '正在保存' : '上传中 ' + job.progress + '%'
                : job.state === 'complete' ? '已送达 · ' + job.guest : job.error || '待上传'}
            </small>
            {(job.state === 'uploading' || job.state === 'paused') && <progress value={job.verifying ? undefined : job.progress} max="100" aria-label={fileLabel(job.file)}/>}
          </span>
          {job.state === 'uploading' && !isDirectory(job.file) && job.progress < 99 && <button type="button" className="btn" onClick={() => pause(job)}>暂停</button>}
          {job.state === 'paused' && <button type="button" className="btn" onClick={() => update(job.id, {state: 'queued'})}>继续</button>}
          {job.state === 'failed' && <button type="button" className="btn" onClick={() => submit(job.id)}>重试</button>}
          {job.state !== 'complete' && <button type="button" className="btn" onClick={() => remove(job)}>
            {job.state === 'uploading' || job.state === 'queued' || job.state === 'paused' ? '取消' : '移除'}</button>}
        </li>)}
      </ul>
    </>}
  </main>
}
