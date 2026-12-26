import {useEffect, useState, type ReactNode} from 'react'
import {Tabs} from 'radix-ui'
import {RefreshCw, SearchX} from 'lucide-react'
import {api, ApiError} from '../api.ts'

export const message = (error: unknown) => error instanceof Error ? error.message : '网络连接异常，请重试'
export const dateTime = (value: number) => new Date(value).toLocaleString('zh-CN', {
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
})
export const expires = (time: number | null) => time ? dateTime(time) + ' 到期' : '长期有效'

export function Group({label, value, items, onChange}: {
  label: string
  value: string
  items: [string, string][]
  onChange: (value: string) => void
}) {
  return <Tabs.Root value={value} onValueChange={onChange} className="sh-tabs">
    <Tabs.List aria-label={label}>
      {items.map(([key, text]) => <Tabs.Trigger key={key} value={key}>{text}</Tabs.Trigger>)}
    </Tabs.List>
  </Tabs.Root>
}

export function useParam(key: string, initial: string) {
  const read = () => new URLSearchParams(location.search).get(key) ?? initial
  const [value, setValue] = useState(read)
  useEffect(() => {
    const update = () => setValue(read())
    window.addEventListener('popstate', update)
    return () => window.removeEventListener('popstate', update)
  }, [key, initial])
  const change = (next: string) => {
    const url = new URL(location.href)
    if (next === initial) url.searchParams.delete(key)
    else url.searchParams.set(key, next)
    history.replaceState(history.state, '', url)
    setValue(next)
  }
  return [value, change] as const
}

// Poll only while the lists are in view. Keep existing rows on transient failures.
export function useRows<T>(path: string) {
  const [request, setRequest] = useState(0)
  const [result, setResult] = useState<{path: string, rows?: T[], error?: string}>({path})
  useEffect(() => {
    let valid = true
    let pending = false
    const load = async () => {
      if (pending) return
      pending = true
      try {
        const rows = await api<T[]>(path)
        if (valid) setResult({path, rows})
      } catch (error) {
        const denied = error instanceof ApiError && [401, 403, 404, 410].includes(error.status)
        if (valid) setResult(prev => ({
          path, rows: !denied && prev.path === path ? prev.rows : undefined, error: message(error),
        }))
      } finally {
        pending = false
      }
    }
    const refresh = () => { if (!document.hidden) void load() }
    void load()
    const timer = setInterval(refresh, 20000)
    window.addEventListener('focus', refresh)
    return () => {
      valid = false
      clearInterval(timer)
      window.removeEventListener('focus', refresh)
    }
  }, [path, request])
  return {
    rows: result.path === path ? result.rows : undefined,
    error: result.path === path ? result.error : undefined,
    replace(predicate: (row: T) => boolean, next: T) {
      setResult(prev => prev.path !== path ? prev : {
        ...prev, rows: prev.rows?.map(row => predicate(row) ? next : row),
      })
    },
    reload() {
      setResult(prev => ({...prev, error: undefined}))
      setRequest(n => n + 1)
    },
  }
}

export function Rows({error, retry, loading, empty, children}: {
  error?: string
  retry: () => void
  loading: boolean
  empty?: ReactNode
  children: ReactNode
}) {
  return <div className="sh-list">
    {error && <div className="sh-failure" role="alert">
      <span>{error}</span>
      <button type="button" className="btn" onClick={retry}><RefreshCw size={15}/>重试</button>
    </div>}
    {loading ? !error && <div className="sh-skeleton" aria-label="正在加载" aria-busy="true"><i/><i/><i/></div>
      : empty ? <div className="sh-empty"><SearchX size={30}/>{empty}</div> : children}
  </div>
}

export function useLeaveWarning(active: boolean) {
  useEffect(() => {
    if (!active) return
    const guard = (event: BeforeUnloadEvent) => {
      event.preventDefault()
      event.returnValue = true
    }
    window.addEventListener('beforeunload', guard)
    return () => window.removeEventListener('beforeunload', guard)
  }, [active])
}
