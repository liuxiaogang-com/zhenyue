import { extname } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { Express, Request, Response } from 'express'
import { ZipFile } from 'yazl'
import { requireAccess, requireVersionAccess } from './access.ts'
import { requireUser } from './auth.ts'
import { all, fail, id, projectFor } from './core.ts'
import { limitGuest, requireDownloadScope, requireSharedDownload, sharedReview } from './social-links.ts'
import { fileStream } from './storage.ts'
import type { Folder } from '../shared/types.ts'

interface Selection {
  projectId?: string
  share?: string
  assetIds: string[]
  folderIds: string[]
  whole: boolean
}
interface Item {
  id: string
  name: string
  folderId: string | null
  versionId: string
  size: number
  storageKey: string
  createdAt: number
}
interface Archive {
  name: string
  files: (Item & {path:string})[]
  empty: string[]
}

function key(value: unknown) {
  if (typeof value !== 'string' || !value.length || value.length > 100) fail(400, '请选择有效的项目或素材')
  return value
}

function ids(input: unknown) {
  if (input === undefined) return []
  if (!Array.isArray(input) || input.length > 1000) fail(400, '一次最多选择 1000 项，可选择文件夹或整个项目')
  return [...new Set(input.map(key))]
}

function selection(body: Record<string, unknown>): Selection {
  const whole = body.assetIds === undefined && body.folderIds === undefined
  const assetIds = ids(body.assetIds)
  const folderIds = ids(body.folderIds)
  if (!whole && !assetIds.length && !folderIds.length) fail(400, '请选择需要下载的素材或文件夹')
  if (assetIds.length + folderIds.length > 1000) fail(400, '一次最多选择 1000 项，可选择文件夹或整个项目')
  const share = body.share === undefined ? undefined : key(body.share)
  const projectId = share && body.projectId === undefined ? undefined : key(body.projectId)
  return {share, projectId, assetIds, folderIds, whole}
}

// A user-editable name is always a single path component. Normalize before checking
// separators, device names, bidirectional controls and case-insensitive collisions.
function safeName(input: string) {
  let name = input.normalize('NFKC').replace(/[\\/:*?"<>|\p{Cc}\p{Cf}]/gu, '_').trim().replace(/[. ]+$/, '')
  if (!name) name = '未命名'
  if (/^(con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(name)) name = '_' + name
  if (Buffer.byteLength(name) <= 216) return name
  const suffix = extname(name)
  const extension = Buffer.byteLength(suffix) <= 24 ? suffix : ''
  let shortened = ''
  for (const ch of name) {
    if (Buffer.byteLength(shortened + ch + extension) > 216) break
    shortened += ch
  }
  return shortened.trimEnd().replace(/[. ]+$/, '') + extension || '未命名'
}

function pathBuilder() {
  const used = new Set<string>()
  const counts = new Map<string, number>()
  return (prefix: string, raw: string, directory = false) => {
    const name = safeName(raw)
    const ext = directory ? '' : extname(name)
    const stem = name.slice(0, name.length - ext.length)
    const group = (prefix + name).toLowerCase()
    let n = counts.get(group) ?? 0
    let path: string
    do {
      n++
      path = prefix + stem + (n === 1 ? '' : ' (' + n + ')') + ext
    } while (used.has(path.toLowerCase()))
    if (Buffer.byteLength(path) >= 65535) fail(400, '目录层级过深，请分开下载')
    counts.set(group, n)
    used.add(path.toLowerCase())
    return directory ? path + '/' : path
  }
}

function resolveProjects(input: Selection, anchor: string, userId?: string) {
  const root = projectFor(anchor)
  if (userId) requireAccess(userId, anchor, 'download')
  if (input.whole) return [root]
  const rows = all<{projectId: string}>(
    'SELECT projectId FROM assets WHERE deletedAt IS NULL AND id IN (SELECT value FROM json_each(?)) ' +
    'UNION ALL SELECT projectId FROM liveFolders WHERE id IN (SELECT value FROM json_each(?))',
    JSON.stringify(input.assetIds), JSON.stringify(input.folderIds))
  if (rows.length !== input.assetIds.length + input.folderIds.length) fail(404, '所选素材或文件夹已移除')
  return [...new Set(rows.map(row => row.projectId))].map(projectId => {
    if (!userId && projectId !== anchor) fail(403, '所选内容超出分享范围')
    const project = projectFor(projectId)
    if (project.teamId !== root.teamId) fail(403, '不能跨团队打包')
    if (userId) requireAccess(userId, project.id, 'download')
    return project
  })
}

function archive(req: Request, input: Selection, owner?: string) {
  const scope = input.share ? requireDownloadScope(req, input.share) : null
  const userId = scope ? undefined : requireUser(req).id
  const principal = scope ? 'guest/' + scope.guestId : 'user/' + userId
  if (owner && principal !== owner) fail(403, '请使用原账号或浏览器下载')
  if (scope && input.projectId && input.projectId !== scope.projectId) fail(403, '项目不在分享范围内')
  if (scope?.assetId && (input.folderIds.length || input.assetIds.some(a => a !== scope.assetId))) {
    fail(403, '所选内容超出分享范围')
  }
  const anchor = scope?.projectId ?? input.projectId!
  const projects = resolveProjects(input, anchor, userId)
  const name = scope?.title ?? (projects.length > 1 ? '跨项目素材' : projects[0].name)
  const folders = new Set(input.folderIds)
  const assets = new Set(scope?.assetId ? [scope.assetId] : input.assetIds)
  const allocate = pathBuilder()
  const files: Archive['files'] = []
  const empty = new Set<string>()
  let title = name

  for (const project of projects) {
    const prefix = projects.length > 1 ? allocate('', project.name, true) : ''
    const root = scope?.folderId ?? null
    const paths = new Map<string | null, string>()
    if (!scope?.assetId) {
      if (input.whole || (root && folders.delete(root))) paths.set(root, prefix)
      // Folder shares deliberately start below the shared root. No parent path is exposed.
      const tree = all<Folder>('WITH RECURSIVE tree(id,depth) AS (' +
        'SELECT ?,0 UNION ALL SELECT f.id,t.depth+1 FROM folders f JOIN tree t ON f.parentId IS t.id ' +
        'WHERE f.projectId=? AND f.deletedAt IS NULL)' +
        ' SELECT f.* FROM tree t JOIN folders f ON f.id=t.id WHERE depth>0 ORDER BY depth,f.name,f.id',
        root, project.id)
      for (const dir of tree) {
        const picked = folders.delete(dir.id)
        const parent = paths.get(dir.parentId)
        if (!picked && parent === undefined) continue
        if (picked && input.folderIds.length === 1 && !input.assetIds.length) title = dir.name
        const path = allocate(parent ?? prefix, dir.name, true)
        empty.delete(parent ?? prefix)
        empty.add(path)
        paths.set(dir.id, path)
      }
    }

    const rows = all<Item>('SELECT a.id,a.name,a.folderId,v.id versionId,v.size,v.storageKey,v.createdAt ' +
      'FROM assets a JOIN versions v ON v.assetId=a.id AND v.id=COALESCE(?, ' +
      '(SELECT id FROM versions WHERE assetId=a.id ORDER BY number DESC LIMIT 1)) ' +
      'WHERE a.projectId=? AND a.deletedAt IS NULL AND (a.id IN (SELECT value FROM json_each(?)) ' +
      'OR a.folderId IN (SELECT value FROM json_each(?)) OR (a.folderId IS NULL AND ?)) ORDER BY a.createdAt,a.id',
      scope?.versionId ?? null, project.id, JSON.stringify([...assets]), JSON.stringify([...paths.keys()]), Number(paths.has(null)))
    for (const file of rows) {
      if (userId) requireVersionAccess(userId, file.versionId, 'download')
      assets.delete(file.id)
      const parent = paths.get(file.folderId) ?? prefix
      empty.delete(parent)
      files.push({...file, path:allocate(parent, file.name)})
    }
  }

  if (assets.size || folders.size) fail(403, '所选内容不存在或不在下载范围内')
  if (!files.length) fail(400, '当前目录没有可下载的素材')
  if (input.share) requireSharedDownload(req, input.share, files.map(f => f.versionId))
  return {principal, userId, bundle:{files, empty:[...empty], name:safeName(title) + '.zip'}}
}

async function sendZip(req: Request, res: Response, bundle: Archive, input: Selection, userId?: string) {
  const zip = new ZipFile()
  const stream = zip.outputStream
  if (!(stream instanceof Readable)) fail(500, '打包服务不可用')
  const output: Readable = stream
  let current: Readable | undefined
  const stop = (error: Error) => output.destroy(error)
  zip.on('error', stop)
  const cancel = () => {
    current?.destroy()
    if (!output.destroyed) output.destroy()
  }
  res.once('close', cancel)
  try {
    // Avoid invalid Windows path characters in the ASCII fallback for Chinese titles.
    const name = encodeURIComponent(bundle.name).replace(/['()*]/g, c => '%' + c.charCodeAt(0).toString(16))
    if (req.get('Accept') !== 'application/zip') {
      res.set('Content-Disposition', 'attachment; filename="zhenyue.zip"; filename*=UTF-8\'\'' + name)
    }
    res.set({'Content-Type':'application/zip', 'Cache-Control':'private, no-store', 'X-Accel-Buffering':'no'})
    let directoryBytes = 0
    for (const path of bundle.empty) {
      directoryBytes += 84 + Buffer.byteLength(path)
      zip.addEmptyDirectory(path)
    }
    for (const file of bundle.files) {
      directoryBytes += 84 + Buffer.byteLength(file.path)
      zip.addReadStreamLazy(file.path, {
        compress:false, size:file.size, mtime:new Date(file.createdAt)
      }, callback => {
        // Open only when the previous entry has drained. Recheck long-lived downloads
        // before opening each source, including after a share is revoked or expires.
        async function open() {
          if (res.destroyed || output.destroyed) return
          if (input.share) {
            const {link} = sharedReview(req, input.share, file.versionId)
            if (!link.allowDownload) fail(403, '下载权限已关闭')
          } else {
            if (!userId || requireUser(req).id !== userId) fail(403, '下载会话失效')
            requireVersionAccess(userId, file.versionId, 'download')
          }
          const [storageId, key]: [string,string] = JSON.parse(file.storageKey)
          current = await fileStream(storageId, key)
          if (res.destroyed || output.destroyed) {
            current.destroy()
            return
          }
          current.once('error', stop)
          callback(null, current)
        }
        void open().catch(stop)
      })
    }
    // Keep the size calculation and end records consistent for large central directories.
    // yazl also automatically switches to ZIP64 for large file sizes and archive offsets.
    zip.end({forceZip64Format:directoryBytes >= 65535, comment:''}, (size?: number) => {
      if (size && Number.isSafeInteger(size) && size > 0) res.set('Content-Length', String(size))
    })
    await pipeline(output, res)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ERR_STREAM_PREMATURE_CLOSE' && !req.aborted) throw error
  } finally {
    res.off('close', cancel)
    cancel()
  }
}

export function register(app: Express) {
  // A short-lived request handle avoids giant query strings and keeps share tokens out of download paths.
  const tickets = new Map<string, {owner:string; input:Selection; expiresAt:number}>()
  app.post('/api/downloads', (req, res) => {
    const input = selection(req.body ?? {})
    if (input.share) limitGuest(req, 'zip', 30)
    const {principal, bundle} = archive(req, input)
    if (tickets.size >= 256) fail(429, '正在准备的下载过多，请稍后重试')
    const ticket = id()
    tickets.set(ticket, {owner:principal, input, expiresAt:Date.now() + 90000})
    setTimeout(() => tickets.delete(ticket), 90000).unref()
    const bytes = bundle.files.reduce((total, file) => total + file.size, 0)
    res.set('Cache-Control','no-store').json({ticket,name:bundle.name,bytes})
  })
  app.get('/api/downloads/:ticket', async (req, res) => {
    const {ticket} = req.params
    const row = tickets.get(ticket)
    if (!row || row.expiresAt <= Date.now()) fail(410, '下载已失效，请重新选择素材')
    if (req.method !== 'GET') fail(405, '请重新发起下载')
    const {bundle, userId} = archive(req, row.input, row.owner)
    tickets.delete(ticket)
    await sendZip(req, res, bundle, row.input, userId)
  })
}
