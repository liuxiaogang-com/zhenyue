import { useCallback, useEffect, useRef, useState } from 'react'
import type { Version } from '../../shared/types.ts'
import type { ReviewComment, ReviewData } from '../../shared/social.ts'
import { ApiError, api, del, patch, post } from '../api.ts'
import { toast } from '../ui.tsx'

export { Tip } from '../ui.tsx'

export function mediaSrc(id:string, variant:string, share?:string, download=false) {
  const query = new URLSearchParams()
  if (share) query.set('share', share)
  if (download) query.set('download', '1')
  return `/api/media/${id}/${encodeURIComponent(variant)}` + (query.size ? '?' + query : '')
}

export function bestVariant(v:Version, allowOriginal:boolean) {
  const proxies = v.qualities.filter(q => q === 'preview' || /^(vod-)?\d+p$/.test(q))
  const height = (s:string) => Number.parseInt(s.replace('vod-', ''), 10) || 0
  return proxies.sort((a,b) => height(b) - height(a))[0] || (allowOriginal ? 'original' : '')
}

export const qualityName = (q:string) => q === 'original' ? '原片' : q === 'preview' ? '预览' : q.replace('vod-', '云 ')
export const pad = (n:number) => String(Math.floor(n)).padStart(2,'0')
export function clock(time:number, fps=0) {
  const t = Number.isFinite(time) ? Math.max(0,time) : 0
  const hm = (t >= 3600 ? pad(t / 3600) + ':' : '') + pad((t / 60) % 60) + ':' + pad(t % 60)
  return fps ? hm + ':' + pad(Math.min(Math.ceil(fps) - 1, (t % 1) * fps + 0.0001)) : hm
}
export function timestamp(c:ReviewComment, fps=0) {
  return c.time == null ? '整体' : clock(c.time,fps) + (c.endTime != null ? ' – ' + clock(c.endTime,fps) : '')
}
export function displayDate(ms:number) {
  const date = new Date(ms)
  return `${date.getMonth()+1} 月 ${date.getDate()} 日  ${pad(date.getHours())}:${pad(date.getMinutes())}`
}
export const statusText = {none:'未送审',pending:'审批中',approved:'已通过',changes:'需修改',cancelled:'已撤回'}
export const audience = {internal:'仅内部成员',project:'项目全员',link:'分享链接'}

export function exportComments(comments:ReviewComment[], version:Version) {
  const rows = [['版本','时间码','作者','内容','状态','可见范围','记录时间','评论编号','回复对象','画笔标注']]
  const fps = version.kind === 'video' ? version.fps : 0
  const indexed = new Map(comments.map(c=>[c.id,c]))
  for (const comment of comments) {
    const thread = comment.parentId && indexed.get(comment.parentId) || comment
    rows.push(['V'+version.number,timestamp(thread,fps),comment.authorName,comment.text,
      thread.resolved ? '已解决' : '未解决',audience[thread.visibility],new Date(comment.createdAt).toISOString(),comment.id,
      comment.parentId || '', comment.drawing.length ? JSON.stringify(comment.drawing) : ''])
  }
  const cell = (v:string) => '"' + (/^[\s\u0000-\u001f]*[=+\-@]/.test(v) ? "'" : '') + v.replaceAll('"','""') + '"'
  const csv = '\uFEFF' + rows.map(row=>row.map(cell).join(',')).join('\r\n')
  const a = document.createElement('a')
  a.href = URL.createObjectURL(new Blob([csv], {type:'text/csv;charset=utf-8'}))
  a.download = version.name + '-V' + version.number + '-审阅意见.csv'
  a.click()
  window.setTimeout(()=>URL.revokeObjectURL(a.href), 5000)
}

export type Review = ReturnType<typeof useReview>
export function useReview(id:string, share:string|undefined, onChange:()=>void) {
  const [data,setData] = useState<ReviewData>()
  const [error,setError] = useState('')
  const [busy,setBusy] = useState('')
  const lock = useRef(false)
  const activeRequest = useRef<AbortController|null>(null)
  const query = share ? '?share=' + encodeURIComponent(share) : ''
  const base = '/api/versions/' + id
  const refresh = useCallback(async (force=true)=>{
    if (!force && (activeRequest.current || document.hidden)) return
    activeRequest.current?.abort()
    const controller = new AbortController()
    activeRequest.current = controller
    try {
      const review = await api<ReviewData>(base + '/review' + query, {signal:controller.signal})
      if (!controller.signal.aborted) {
        setData(review)
        setError('')
      }
    } catch (e) {
      if (!controller.signal.aborted) {
        if (e instanceof ApiError && [401,403,404,410].includes(e.status)) setData(undefined)
        setError(e instanceof Error ? e.message : '审阅记录加载失败')
      }
    } finally {
      if (controller === activeRequest.current) activeRequest.current = null
    }
  },[base,query])
  useEffect(()=>{
    void refresh()
    const check = () => { void refresh(false) }
    const interval = window.setInterval(check, 6000)
    document.addEventListener('visibilitychange',check)
    return ()=>{
      clearInterval(interval)
      document.removeEventListener('visibilitychange',check)
      activeRequest.current?.abort()
    }
  },[refresh])
  async function mutate(path:string, body:unknown, success:string, method:'POST'|'PATCH'|'DELETE'='POST') {
    if (lock.current) return false
    lock.current = true
    setBusy(path)
    try {
      const url = path + query
      if (method === 'DELETE') await del(url)
      else if (method === 'PATCH') await patch(url,body)
      else await post(url,body)
      toast(success,'success')
      onChange()
      await refresh()
      return true
    } catch (e) {
      toast(e instanceof Error ? e.message : '操作失败，请重试','error')
      return false
    } finally {
      setBusy('')
      lock.current = false
    }
  }
  return {base,data,busy,error,refresh,mutate}
}
