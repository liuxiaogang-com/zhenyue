import { useCallback, useEffect, useRef, useState } from 'react'
import { Bell, CheckCheck, CircleCheck, CircleMinus, ClipboardCheck, FileStack, Inbox as Tray,
  LoaderCircle, MessageSquare, RefreshCw, Reply, RotateCcw } from 'lucide-react'
import type { Team, User } from '../shared/types.ts'
import { api, ApiError } from './api.ts'
import { Modal, Tip, toast } from './ui.tsx'
import './inbox.css'

const actions = {
  request: [ClipboardCheck, '邀请你审批'],
  approved: [CircleCheck, '审批已通过'],
  changes: [RotateCcw, '审批已退回'],
  cancelled: [CircleMinus, '审批已撤销'],
  comment: [MessageSquare, '评论了你的素材'],
  reply: [Reply, '回复了你'],
  version: [FileStack, '上传了新版本']
} as const

type Notice = {
  id: string
  kind: keyof typeof actions
  assetId: string
  versionId: string
  versionNumber: number
  projectName: string
  assetName: string
  actor: string | null
  snippet: string
  createdAt: number
  unread: boolean
}
type Page = { total: number; unread: number; items: Notice[]; asOf: number }
type Props = { team: Team; user: User; onOpen: (assetId: string, versionId?: string) => void }

function NoticeButton({ row, busy, open }: {row: Notice; busy: string; open: () => void}) {
  const [Icon, action] = actions[row.kind]
  const when = new Date(row.createdAt)
  const time = when.toLocaleString('zh-CN', {
    year: when.getFullYear() === new Date().getFullYear() ? undefined : 'numeric',
    month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit'
  })
  return <button type="button" className={'inbox-item' + (row.unread ? ' unread' : '')} onClick={open}
    aria-busy={busy === row.id} disabled={!!busy}>
    <span className="inbox-icon" aria-hidden>{busy === row.id ?
      <LoaderCircle size={17} className="inbox-spinner"/> : <Icon size={17}/>}</span>
    <span className="inbox-detail">
      <span className="inbox-topline">
        {row.unread && <span className="sr-only">未读</span>}
        <strong>{row.actor && row.actor + ' '}{!row.actor && row.kind === 'request' ? '待你审批' : action}</strong>
        <time dateTime={when.toISOString()}>{time}</time>
      </span>
      <span className="inbox-source"><span>{row.projectName} / {row.assetName}</span><b>V{row.versionNumber}</b></span>
      {row.snippet && <span className="inbox-preview">{row.snippet}</span>}
    </span>
  </button>
}

function TeamInbox({team, onOpen}: Props) {
  const path = '/api/teams/' + team.id + '/inbox'
  const [open, setOpen] = useState(false)
  const [page, setPage] = useState<Page>()
  const [unread, setUnread] = useState(0)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)
  const [busy, setBusy] = useState('')
  const tail = useRef<HTMLButtonElement>(null)
  const reading = useRef<AbortController | null>(null)
  const current = useRef<AbortController | null>(null)

  const load = useCallback(async (offset = 0) => {
    if (reading.current || current.current) return
    const controller = new AbortController()
    current.current = controller
    setError('')
    setLoading(true)
    try {
      const data = await api<Page>(path + (open ? '?offset=' + offset : '?summary=1'), {signal: controller.signal})
      if (controller.signal.aborted) return
      setUnread(data.unread)
      if (open) setPage(previous => {
        if (!offset || !previous) return data
        const rows = new Map(previous.items.map(row => [row.id, row]))
        data.items.forEach(row => rows.set(row.id, row))
        return { ...data, items: [...rows.values()] }
      })
    } catch (e) {
      if (controller.signal.aborted) return
      if (!offset || (e instanceof ApiError && [401, 403].includes(e.status))) {
        setPage(undefined)
        setUnread(0)
      }
      setError((e as Error).message)
    } finally {
      if (current.current === controller) {
        current.current = null
        setLoading(false)
      }
    }
  }, [path, open])

  useEffect(() => {
    const refresh = () => { if (!document.hidden) void load() }
    refresh()
    document.addEventListener('visibilitychange', refresh)
    const timer = !open ? window.setInterval(refresh, 30000) : undefined
    return () => {
      reading.current?.abort()
      current.current?.abort()
      current.current = null
      document.removeEventListener('visibilitychange', refresh)
      window.clearInterval(timer)
    }
  }, [load, open])

  useEffect(() => {
    if (!tail.current || !page || loading || error || busy) return
    const observer = new IntersectionObserver(entries => {
      if (entries[0]?.isIntersecting) void load(page.items.length)
    })
    observer.observe(tail.current)
    return () => observer.disconnect()
  }, [page, loading, error, busy, load])

  function close() {
    reading.current?.abort()
    reading.current = null
    setBusy('')
    setOpen(false)
    setPage(undefined)
    setError('')
  }

  async function mark(row?: Notice) {
    if (team.readOnly) {
      if (row) { close(); onOpen(row.assetId, row.versionId) }
      return
    }
    if (!page || reading.current) return
    current.current?.abort()
    current.current = null
    setLoading(false)
    const controller = new AbortController()
    reading.current = controller
    setBusy(row?.id || 'all')
    try {
      await api(path + '/read', {
        method: 'POST', signal: controller.signal,
        body: JSON.stringify(row ? {id: row.id} : {through: page.asOf})
      })
      if (controller.signal.aborted) return
      if (row) {
        reading.current = null
        close()
        onOpen(row.assetId, row.versionId)
      } else {
        setUnread(0)
        setPage({...page, unread: 0, items: page.items.map(item => ({...item, unread: false}))})
        toast('已全部标为已读')
      }
    } catch (e) {
      if (controller.signal.aborted) return
      if (e instanceof ApiError && [401, 403, 404].includes(e.status)) {
        setPage(undefined)
        setUnread(0)
        setError(e.message)
      } else toast((e as Error).message, 'error')
    } finally {
      if (reading.current === controller) {
        reading.current = null
        setBusy('')
      }
    }
  }

  const label = '收件箱' + (unread ? '，' + unread + ' 条未读' : '')
  return <>
    <Tip label={label}><button className="icon-btn inbox-trigger" type="button" aria-label={label} aria-haspopup="dialog"
      onClick={() => { setError(''); setOpen(true) }}>
      <Bell size={19}/>{unread > 0 && <span aria-hidden>{unread > 99 ? '99+' : unread}</span>}
    </button></Tip>
    {open && <Modal title="收件箱" onClose={close} width={560} footer={<>
      <Tip label="刷新通知"><button type="button" className="icon-btn inbox-refresh" disabled={loading || !!busy}
        aria-label="刷新通知" onClick={() => load()}><RefreshCw size={16} className={loading ? 'inbox-spinner' : ''}/></button></Tip>
      {!team.readOnly && page && unread > 0 && <button type="button" className="btn" onClick={() => mark()} disabled={!!busy}>
        {busy === 'all' ? <LoaderCircle size={16} className="inbox-spinner"/> : <CheckCheck size={16}/>}全部已读
      </button>}
      <button type="button" className="btn" onClick={close}>关闭</button>
    </>}>
      <div className="inbox-list">
        {!page && !error && <div className="inbox-skeleton" role="status" aria-label="正在加载通知">
          <span/><span/><span/>
        </div>}
        {page && !page.items.length && !error && <div className="inbox-empty">
          <Tray size={30} aria-hidden/><strong>暂无通知</strong><span>审批、项目评论和新版本通知会出现在这里</span>
        </div>}
        {page?.items.map(row => <NoticeButton key={row.id} row={row} busy={busy} open={() => mark(row)}/>)}
        {error ? <div className="inbox-empty" role="alert">{error}
          <button type="button" className="btn" onClick={() => load(page?.items.length)}>重试</button>
        </div> : page && page.items.length < page.total &&
          <button type="button" className="btn inbox-more" ref={tail} onClick={() => load(page.items.length)}
            disabled={loading || !!busy}>{loading ? '正在加载…' : '加载更多'}</button>}
      </div>
    </Modal>}
  </>
}

export default function Inbox(props: Props) {
  const {user, team} = props
  return <TeamInbox key={[user.id, team.id, team.role, team.external].join('/')} {...props}/>
}
