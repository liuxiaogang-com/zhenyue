import { mkdirSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { open, rm, stat } from 'node:fs/promises'
import { basename, dirname, extname, join } from 'node:path'
import express, { type Express, type Request } from 'express'
import { requireUser } from './auth.ts'
import { all, assetFor, audit, dataDir, db, fail, folderFor, id, one, projectFor, run, tx } from './core.ts'
import { requireAccess } from './access.ts'
import { assertCapacity, setupQuotas } from './quota.ts'
import { checkDemoActive, isDemoTeam } from './demo-policy.ts'
import { demoExtension, validateDemoMedia } from './demo-upload.ts'
import { checkDirectory, checkName, resolveFolder, uniqueAssetName } from './media-folders.ts'
import { recordCollection, requireCollection } from './social.ts'
import { limitGuest } from './social-links.ts'
import { activeStorage, deleteFile, putFile, queueVod } from './storage.ts'
import { queueMedia } from './media-process.ts'
import type { Version } from '../shared/types.ts'

interface Target {
  projectId: string
  folderId: string | null
  assetId: string | null
  userId: string | null
  ownerId: string | null
  guest: string | null
  shareId: string | null
  visitorId: string | null
  directory: string
}
interface Upload extends Target {
  id: string
  name: string
  size: number
  offset: number
  result: string | null
  prefixHash: string
}

const formats = new Map<string, string>(Object.entries({
  mp4: 'video/mp4', m4v: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', avi: 'video/x-msvideo',
  mkv: 'video/x-matroska', flv: 'video/x-flv', mts: 'video/mp2t', ts: 'video/mp2t', wmv: 'video/x-ms-wmv',
  mxf: 'video/mxf', mpg: 'video/mpeg', mpeg: 'video/mpeg', m2ts: 'video/mp2t', '3gp': 'video/3gpp',
  mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', opus: 'audio/ogg', flac: 'audio/flac', m4a: 'audio/mp4',
  wma: 'audio/x-ms-wma', aif: 'audio/aiff', aiff: 'audio/aiff', aac: 'audio/aac', ape: 'audio/ape',
  jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', png: 'image/png', webp: 'image/webp',
  bmp: 'image/bmp', tif: 'image/tiff', tiff: 'image/tiff', avif: 'image/avif', heic: 'image/heic'
}))

const inflight = new Map<string, string>()
const cancelled = new Set<string>()
const publicDemo = process.env.PUBLIC_DEMO === '1'
let receiving = 0
let finishing = 0
const partFile = (uploadId: string) => join(dataDir, 'uploads', uploadId + '.part')
const findTask = (key: string) => one<Upload>(`SELECT u.*,m.directory,m.visitorId,m.prefixHash,COALESCE(u.userId,c.ownerId) ownerId
  FROM uploads u JOIN upload_meta m ON m.id=u.id LEFT JOIN collectionReservations c ON c.uploadId=u.id WHERE u.id=?`, key)

export function isTeamUploading(teamId: string) {
  for (const team of inflight.values()) if (team === teamId) return true
  return false
}

function checkTarget(target: Target) {
  const project = projectFor(target.projectId)
  checkDemoActive(project.teamId)
  if (target.userId) requireAccess(target.userId, project.id, target.assetId ? 'version' : 'upload')
  if (target.folderId && folderFor(target.folderId).projectId !== project.id) fail(400, '文件夹不属于此项目')
  if (target.assetId) {
    const asset = assetFor(target.assetId)
    if (asset.projectId !== project.id || asset.folderId !== target.folderId || target.directory) {
      fail(409, '版本目标已变更，请重新选择素材')
    }
  }
  return project.teamId
}

function targetFrom(req: Request): Target {
  const body = req.body ?? {}
  const directory = checkDirectory(body.directory)
  if (req.query.share !== undefined) {
    if (typeof req.query.share !== 'string') fail(400, '无效的收集链接')
    const { projectId, folderId, shareId, visitorId, creatorId } = requireCollection(req, req.query.share)
    if (body.assetId != null || body.folderId != null || body.projectId != null) fail(403, '不可指定收集链接以外的目标')
    if (typeof body.guest !== 'string' || !body.guest.trim() || body.guest.trim().length > 32 || /\p{Cc}/u.test(body.guest)) {
      fail(400, '请填写 1 到 32 字的署名')
    }
    return { userId: null, ownerId: creatorId, projectId, folderId, shareId, guest: body.guest.trim(), assetId: null, directory, visitorId }
  }
  const userId = requireUser(req).id
  for (const value of [body.projectId, body.assetId, body.folderId]) {
    if (value != null && (typeof value !== 'string' || !value.trim() || value.length > 80)) fail(400, '上传目标无效')
  }
  const assetId = body.assetId ?? null
  const existing = assetId ? assetFor(assetId) : undefined
  const folderId = body.folderId === undefined ? existing?.folderId ?? null : body.folderId
  const projectId = body.projectId ?? existing?.projectId
  if (!projectId) fail(400, '请选择项目')
  return { userId, ownerId: userId, projectId, folderId, assetId, shareId: null, guest: null, directory, visitorId: null }
}

function validate(req: Request, upload: Upload) {
  if (upload.shareId) {
    const token = req.query.share
    if (typeof token !== 'string') fail(403, '收集链接无效')
    const link = requireCollection(req, token)
    if (link.shareId !== upload.shareId || link.projectId !== upload.projectId || link.folderId !== upload.folderId ||
      link.visitorId !== upload.visitorId || (upload.ownerId && upload.ownerId !== link.creatorId)) {
      fail(403, '收集链接已变更，请重新上传')
    }
  } else if (req.query.share !== undefined || requireUser(req).id !== upload.userId) {
    fail(403, '不能继续其他用户的上传')
  }
  checkTarget(upload)
}

function findUpload(req: Request) {
  const row = findTask(String(req.params.id))
  if (!row) fail(410, '上传任务已失效，请重新上传')
  validate(req, row)
  if (inflight.has(row.id)) fail(409, '正在处理上一次请求，请稍后重试', 'UPLOAD_BUSY')
  return row
}

// Project, role and collection scope are rechecked after slow remote writes.
export interface PreparedPreview {
  width:number; height:number; fps:number; duration:number; qualities:string[]; files:string[]
}
async function commit(path: string, name: string, size: number, target: Target, uploadId?:string, finish?: (result: {assetId:string;versionId:string}) => void, preview?:PreparedPreview) {
  const demo = isDemoTeam(checkTarget(target))
  const assetId = target.assetId || id()
  const versionId = id()
  const extension = extname(name).slice(1).toLowerCase()
  const mime = formats.get(extension) || 'application/octet-stream'
  const kind = (formats.has(extension) ? mime.split('/')[0] : 'file') as Version['kind']
  const storage = publicDemo || demo ? 'local' : activeStorage()
  const key = versionId + '/original' + (formats.has(extension) ? '.' + extension : '')
  await putFile(storage, key, path)
  try {
    if (preview) {
      for (const file of preview.files) await putFile(storage, versionId + '/' + file, join(dirname(path), 'previews', basename(path), file))
    }
    tx(() => {
      const teamId = checkTarget(target)
      assertCapacity(teamId, size, uploadId, target.ownerId ?? undefined)
      finish?.({ assetId, versionId })
      const now = Date.now()
      if (!target.assetId) {
        const folderId = resolveFolder(target.projectId, target.folderId, target.directory)
        const label = uniqueAssetName(target.projectId, folderId, name)
        run('INSERT INTO assets (id,projectId,folderId,name,createdAt,createdBy) VALUES (?,?,?,?,?,?)',
          assetId, target.projectId, folderId, label, now, target.userId)
      }
      const number = one<{ n: number }>('SELECT COALESCE(MAX(number),0)+1 n FROM versions WHERE assetId=?', assetId)!.n
      run('INSERT INTO versions (id,assetId,number,name,size,mime,kind,createdAt,createdBy,uploaderName,storageKey,status) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
        versionId, assetId, number, name, size, mime, kind, now, target.userId, target.guest,
        JSON.stringify([storage, key]), kind === 'file' ? 'ready' : 'queued')
      if (preview) {
        run("UPDATE versions SET status='ready',width=?,height=?,fps=?,duration=?,qualities=? WHERE id=?",
          preview.width,preview.height,preview.fps,preview.duration,JSON.stringify(preview.qualities),versionId)
        for (const file of preview.files) run('INSERT INTO media_outputs VALUES (?,?,?,1)', versionId, file.split('.')[0],versionId + '/' + file)
      }
      if (target.shareId) {
        if (!demo) run('INSERT INTO collectionOwners(versionId,ownerId) VALUES(?,?)', versionId, target.ownerId)
        recordCollection(target.shareId)
      }
      audit(teamId, target.userId, target.shareId ? '收集素材' : target.assetId ? '上传新版本' : '上传素材',
        (target.guest ? target.guest + ' · ' : '') + name + (target.assetId ? ' · V' + number : ''))
    })
  } catch (error) {
    if (preview) for (const file of preview.files) await deleteFile(storage, versionId + '/' + file)
    await deleteFile(storage, key)
    throw error
  }
  if (!preview) {
    if (!publicDemo && !demo && kind === 'video') queueVod(versionId, storage, key, name)
    queueMedia()
  }
  return { assetId, versionId }
}

export async function ingest(path: string, name: string, target: { projectId: string; userId: string; folderId?: string | null; assetId?: string }, preview?:PreparedPreview) {
  const job = id()
  inflight.set(job, projectFor(target.projectId).teamId)
  try {
    const { size } = await stat(path)
    return await commit(path, checkName(name), size, {
      projectId: target.projectId, userId: target.userId, ownerId: target.userId,
      folderId: target.folderId ?? (target.assetId ? assetFor(target.assetId).folderId : null),
      assetId: target.assetId || null, guest: null, shareId: null, visitorId: null, directory: ''
    }, undefined, undefined, preview)
  } finally {
    inflight.delete(job)
  }
}

async function discard(uploadId: string) {
  try {
    await rm(partFile(uploadId), { force: true })
    run('DELETE FROM uploads WHERE id=?', uploadId)
  } finally {
    cancelled.delete(uploadId)
  }
}

export async function clearReservation(teamId: string, uploadId: string) {
  if (!one('SELECT 1 FROM uploads u JOIN projects p ON p.id=u.projectId WHERE u.id=? AND p.teamId=? AND u.result IS NULL', uploadId, teamId)) {
    fail(404, '未找到未完成的上传任务')
  }
  if (inflight.has(uploadId)) fail(409, '任务正在处理，请稍后再试')
  inflight.set(uploadId, teamId)
  try {
    await discard(uploadId)
  } finally {
    inflight.delete(uploadId)
  }
}

async function release(uploadId: string) {
  try {
    if (cancelled.delete(uploadId)) await rm(partFile(uploadId), {force:true})
  } finally {
    inflight.delete(uploadId)
  }
}

async function cleanUploads() {
  const expires = Date.now() - 24 * 3600_000
  const rows = all<{ id:string;teamId:string|null }>(
    'SELECT u.id,p.teamId FROM uploads u LEFT JOIN projects p ON p.id=u.projectId WHERE u.updatedAt<?',expires)
  for (const row of rows) {
    if (inflight.has(row.id)) continue
    inflight.set(row.id, row.teamId ?? '')
    try {
      await discard(row.id)
    } finally {
      inflight.delete(row.id)
    }
  }
}

export function registerUploads(app: Express) {
  mkdirSync(join(dataDir, 'uploads'), { recursive: true })
  db.exec('CREATE TABLE IF NOT EXISTS uploads (' +
    'id TEXT PRIMARY KEY,name TEXT NOT NULL,size INTEGER NOT NULL,offset INTEGER DEFAULT 0,' +
    'userId TEXT,projectId TEXT NOT NULL,folderId TEXT,assetId TEXT,guest TEXT,shareId TEXT,result TEXT,updatedAt INTEGER NOT NULL);' +
    'CREATE INDEX IF NOT EXISTS uploads_cleanup ON uploads(updatedAt);' +
    "CREATE TABLE IF NOT EXISTS upload_meta (id TEXT PRIMARY KEY REFERENCES uploads(id) ON DELETE CASCADE, directory TEXT NOT NULL DEFAULT '',visitorId TEXT,prefixHash TEXT NOT NULL DEFAULT '');" +
    'INSERT OR IGNORE INTO upload_meta(id) SELECT id FROM uploads')
  setupQuotas()
  const clean = () => cleanUploads().catch(error => console.error('回收过期上传失败', error))
  clean()
  setInterval(clean, 3600_000).unref()

  app.post('/api/uploads/folders', (req, res) => {
    if (publicDemo) limitGuest(req, 'demo-folders', 120)
    const target = targetFrom(req)
    if (target.assetId || !target.directory) fail(400, '请指定需要创建的文件夹')
    tx(() => {
      const team = checkTarget(target)
      resolveFolder(target.projectId, target.folderId, target.directory)
      audit(team, target.userId, '上传文件夹', (target.guest ? target.guest + ' · ' : '') + target.directory)
    })
    res.json({ ok: true })
  })

  app.post('/api/uploads', (req, res) => {
    if (publicDemo) limitGuest(req, 'demo-uploads', 120)
    const name = checkName(req.body?.name)
    if (publicDemo) {
      if (name !== req.body.name.normalize('NFC')) fail(400, '请去掉文件名首尾的空白字符')
      demoExtension(name)
    }
    const { size, uploadId } = req.body
    if (typeof uploadId !== 'string' || !/^[a-f0-9]{32}$/.test(uploadId)) fail(400, '上传标识无效')
    const target = targetFrom(req)
    const limit = target.shareId ? 10 : 100
    if (!Number.isSafeInteger(size) || size < 1 || size > limit * 1024 ** 3) fail(400, '请选择非空文件，单个最大 ' + limit + ' GiB')
    const team = checkTarget(target)
    if (inflight.has(uploadId)) fail(409, '正在处理上一次请求，请稍后重试', 'UPLOAD_BUSY')
    const existing = findTask(uploadId)
    if (existing) {
      validate(req, existing)
      if (existing.size !== size || existing.name !== name || existing.projectId !== target.projectId ||
        existing.assetId !== target.assetId || existing.folderId !== target.folderId || existing.guest !== target.guest ||
        existing.directory !== target.directory) {
        fail(409, '上传任务已变更，请重新选择文件')
      }
      res.json({ offset: existing.offset, prefixHash: existing.prefixHash, result: existing.result && JSON.parse(existing.result) })
      return
    }
    const count = one<{ n: number }>('SELECT COUNT(*) n FROM uploads WHERE userId IS ? AND shareId IS ? AND result IS NULL',
      target.userId, target.shareId)!.n
    if (count >= 100) fail(429, '未完成的上传过多，请先完成或取消已有上传')
    tx(() => {
      assertCapacity(team, size, undefined, target.ownerId ?? undefined)
      run('INSERT INTO uploads (id,name,size,userId,projectId,folderId,assetId,guest,shareId,updatedAt) VALUES (?,?,?,?,?,?,?,?,?,?)',
        uploadId, name, size, target.userId, target.projectId, target.folderId, target.assetId, target.guest, target.shareId, Date.now())
      run('INSERT INTO upload_meta(id,directory,visitorId) VALUES(?,?,?)', uploadId, target.directory, target.visitorId)
      if (target.shareId && !isDemoTeam(team)) {
        run('INSERT INTO collectionReservations(uploadId,ownerId) VALUES(?,?)', uploadId, target.ownerId)
      }
    })
    res.json({ offset: 0, prefixHash: '', result: null })
  })

  if (publicDemo) {
    // Authenticate and bound concurrent bodies before express.raw buffers the bytes.
    app.put('/api/uploads/:id', (req, res, next) => {
      limitGuest(req, 'demo-chunks', 360)
      findUpload(req)
      if (receiving >= 8) fail(429, '演示站正在接收其他文件，请稍后重试', 'UPLOAD_BUSY')
      receiving++
      res.once('close', () => { receiving-- })
      next()
    })
  }
  app.put('/api/uploads/:id', express.raw({ type: 'application/octet-stream', limit: '4mb', inflate: false }), async (req, res) => {
    const row = findUpload(req)
    const offset = Number(req.query.offset)
    if (!Buffer.isBuffer(req.body) || !req.body.length || !Number.isSafeInteger(offset) || offset < 0 || offset > row.offset ||
      offset + req.body.length > row.size) fail(400, '上传分片大小或位置无效')
    if (row.result) fail(409, '文件已上传，请刷新列表')
    inflight.set(row.id, projectFor(row.projectId).teamId)
    try {
      if (offset < row.offset) {
        // A lost acknowledgement may be retried. Never acknowledge different content at the same offset.
        const file = await open(partFile(row.id), 'r')
        const bytes = Buffer.alloc(req.body.length)
        try {
          const {bytesRead} = await file.read(bytes, 0, bytes.length, offset)
          if (offset + bytes.length > row.offset || bytesRead !== bytes.length || !bytes.equals(req.body)) {
            fail(409, '已传内容不一致，请取消任务后重新选择文件')
          }
        } finally {
          await file.close()
        }
        res.json({ offset: offset + bytes.length })
        return
      }
      const file = await open(partFile(row.id), offset === 0 ? 'w' : 'r+')
      try {
        let written = 0
        while (written < req.body.length) {
          const part = await file.write(req.body, written, req.body.length - written, offset + written)
          if (!part.bytesWritten) fail(507, '写入失败，请检查可用磁盘空间')
          written += part.bytesWritten
        }
      } finally {
        await file.close()
      }
      const next = offset + req.body.length
      if (cancelled.has(row.id)) fail(409, '上传已取消')
      validate(req, row)
      const hash = createHash('sha256').update(Buffer.from(row.prefixHash, 'hex')).update(req.body).digest('hex')
      tx(() => {
        run('UPDATE uploads SET offset=?,updatedAt=? WHERE id=?', next, Date.now(), row.id)
        run('UPDATE upload_meta SET prefixHash=? WHERE id=?', hash, row.id)
      })
      res.json({ offset: next })
    } finally {
      await release(row.id)
    }
  })

  app.post('/api/uploads/:id/finish', async (req, res) => {
    const row = findUpload(req)
    if (row.result) {
      res.json(JSON.parse(row.result))
      return
    }
    if (row.offset !== row.size) fail(409, '文件尚未传输完成')
    if (publicDemo) {
      limitGuest(req, 'demo-finish', 120)
      if (finishing >= 2) fail(429, '演示站正在校验其他文件，请稍后重试', 'UPLOAD_BUSY')
    }
    inflight.set(row.id, projectFor(row.projectId).teamId)
    if (publicDemo) finishing++
    try {
      const path = partFile(row.id)
      try {
        if ((await stat(path)).size !== row.size) fail(409, '文件大小校验失败，请重新上传')
        if (publicDemo) await validateDemoMedia(path, row.name, row.size)
      } catch (error) {
        if (publicDemo) await discard(row.id)
        throw error
      }
      if (cancelled.has(row.id) || res.destroyed) fail(409, '上传已取消')
      const result = await commit(path, row.name, row.size, row, row.id, ids => {
        if (cancelled.has(row.id) || res.destroyed) fail(409, '上传已取消')
        validate(req, row)
        run('UPDATE uploads SET result=?,updatedAt=? WHERE id=?', JSON.stringify(ids), Date.now(), row.id)
      })
      await rm(path, { force: true }).catch(error => console.error('清理上传暂存文件失败', error))
      res.status(201).json(result)
    } finally {
      if (publicDemo) finishing--
      await release(row.id)
    }
  })

  app.delete('/api/uploads/:id', async (req, res) => {
    const row = findTask(req.params.id) ?? fail(410, '上传任务已失效')
    validate(req, row)
    if (row.result) fail(409, '已上传，请前往素材库管理该文件')
    if (inflight.has(row.id)) {
      // Release the reservation immediately. The writer owns the open file until it unwinds.
      cancelled.add(row.id)
      run('DELETE FROM uploads WHERE id=?', row.id)
    } else {
      await clearReservation(projectFor(row.projectId).teamId, row.id)
    }
    res.json({ cancelled: true })
  })
}
