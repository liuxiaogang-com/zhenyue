import { api, ApiError } from './api.ts'
import { track } from './diagnostics.ts'
import { fileLabel, isDirectory, uploadDirectory } from './Drop.ts'

export interface UploadTarget {
  projectId?: string
  folderId?: string | null
  assetId?: string
  share?: string
  guest?: string
}
interface Result { assetId: string; versionId: string }
interface State { offset: number; prefixHash: string; result: Result | null }
interface Session { id: string; storageKey: string; checkPrefix: boolean }

const chunkSize = 4 * 1024 ** 2
const sessions = new WeakMap<File, Map<string, Session>>()
const hex = (bytes: Uint8Array) => Array.from(bytes, x => x.toString(16).padStart(2, '0')).join('')
const random = () => hex(crypto.getRandomValues(new Uint8Array(16)))
const page = random()
const queryFor = (target: UploadTarget) => target.share ? '?share=' + encodeURIComponent(target.share) : ''
const keyOf = (target: UploadTarget) => JSON.stringify([target.projectId, target.folderId, target.assetId, target.share, target.guest])

// A tab remembers only an opaque lookup key and task ID. Metadata is a hint, never proof of content.
async function prepare(file: File, key: string): Promise<Session> {
  const fresh = {id: random(), storageKey: '', checkPrefix: false}
  if (!crypto.subtle) return fresh
  const metadata = JSON.stringify([key, fileLabel(file), file.size, file.lastModified])
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(metadata))
  const storageKey = 'yg.upload.' + hex(new Uint8Array(hash))
  try {
    const entry = sessionStorage.getItem(storageKey)?.split(':')
    const resume = entry && entry[0] !== page && /^[a-f0-9]{32}$/.test(entry[1]) && Number(entry[2]) > Date.now()
    const id = resume ? entry[1] : fresh.id
    sessionStorage.setItem(storageKey, [page, id, Date.now() + 86400_000].join(':'))
    return {id, storageKey, checkPrefix: !!resume}
  } catch {
    // Storage may be disabled for embedded or private tabs. Current-page retries still work.
    return fresh
  }
}

function forget(file: File, key: string, session: Session) {
  sessions.get(file)?.delete(key)
  if (!session.storageKey) return
  try {
    if (sessionStorage.getItem(session.storageKey)?.split(':')[1] === session.id) sessionStorage.removeItem(session.storageKey)
  } catch {
    console.warn('无法清除本页的断点续传标记')
  }
}

async function verifyPrefix(file: File, state: State, signal?: AbortSignal) {
  let digest = new Uint8Array(0)
  for (let start = 0; start < state.offset; start += chunkSize) {
    signal?.throwIfAborted()
    const chunk = await file.slice(start, Math.min(state.offset, start + chunkSize)).arrayBuffer()
    const bytes = new Uint8Array(digest.byteLength + chunk.byteLength)
    bytes.set(digest)
    bytes.set(new Uint8Array(chunk), digest.byteLength)
    digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
  }
  if (hex(digest) !== state.prefixHash) throw new Error('文件内容与上次上传不符，请取消该任务后重新选择')
}

async function request<T>(path: string, options: RequestInit): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await api<T>(path, options)
    } catch (error) {
      if (attempt >= 2 || options.signal?.aborted || !(error instanceof ApiError) ||
        (![0, 408, 502, 503, 504].includes(error.status) && error.code !== 'UPLOAD_BUSY')) throw error
      await new Promise(resolve => setTimeout(resolve, 500 * 2 ** attempt))
    }
  }
}

export async function discardUpload(file: File, target: UploadTarget) {
  const key = keyOf(target)
  const session = sessions.get(file)?.get(key)
  if (!session) return
  try {
    await request('/api/uploads/' + session.id + queryFor(target), {method: 'DELETE'})
  } catch (error) {
    if (!(error instanceof ApiError && error.status === 410)) throw error
  }
  forget(file, key, session)
}

export async function upload(
  file: File,
  target: UploadTarget,
  onProgress?: (percent: number) => void,
  signal?: AbortSignal,
  onVerify?: (verifying: boolean) => void
): Promise<Result | {ok: true}> {
  const query = queryFor(target)
  const {projectId, folderId, assetId, guest} = target
  const body = {projectId, folderId, assetId, guest, directory: uploadDirectory(file)}
  if (isDirectory(file)) {
    const folder = await request<{ok: true}>('/api/uploads/folders' + query, {method: 'POST', signal, body: JSON.stringify(body)})
    onProgress?.(100)
    return folder
  }
  const limit = target.share ? 10 : 100
  if (!file.size || file.size > limit * 1024 ** 3) throw new Error('请选择非空文件，单个最大 ' + limit + ' GiB')
  const key = keyOf(target)
  const tasks = sessions.get(file) ?? new Map<string, Session>()
  const session = tasks.get(key) ?? await prepare(file, key)
  tasks.set(key, session)
  sessions.set(file, tasks)
  const base = '/api/uploads/' + session.id

  try {
    const state = await request<State>('/api/uploads' + query, {
      method: 'POST', signal, body: JSON.stringify({ ...body, uploadId: session.id, name: file.name, size: file.size })
    })
    if (session.checkPrefix && state.offset) {
      onVerify?.(true)
      try { await verifyPrefix(file, state, signal) } finally { onVerify?.(false) }
    }
    session.checkPrefix = false
    const percent = (n: number) => Math.min(99, Math.floor(n * 100 / file.size))
    let offset = state.offset
    onProgress?.(percent(offset))
    while (offset < file.size) {
      const end = Math.min(file.size, offset + chunkSize)
      const next = await request<{ offset: number }>(base + query + (query ? '&' : '?') + 'offset=' + offset, {
        method: 'PUT', signal, body: file.slice(offset, end),
        headers: { 'Content-Type': 'application/octet-stream' }
      })
      if (next.offset !== end) throw new Error('上传进度已变更，请取消该任务后重新选择')
      offset = next.offset
      onProgress?.(percent(offset))
    }
    const result = state.result ?? await request<Result>(base + '/finish' + query, { method: 'POST', signal })
    track(target.share?'收集素材':assetId?'上传新版本':'上传素材')
    forget(file, key, session)
    onProgress?.(100)
    return result
  } catch (error) {
    if (signal?.aborted && signal.reason !== 'pause') {
      await discardUpload(file, target)
    } else if (error instanceof ApiError && [403, 410].includes(error.status)) {
      forget(file, key, session)
    }
    throw error
  }
}
