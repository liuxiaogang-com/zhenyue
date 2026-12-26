import type { Express } from 'express'
import { pipeline } from 'node:stream/promises'
import { requireUser } from './auth.ts'
import { assetFor, audit, fail, one, projectFor, run } from './core.ts'
import { requireVersionAccess } from './access.ts'
import { requireSharedMedia } from './social.ts'
import { fileSize, fileStream, vodQualities, vodSize, vodStream } from './storage.ts'
import { queueMedia, startMediaQueue, type MediaRow } from './media-process.ts'
import { registerUploads } from './media-upload.ts'

export { ingest, clearReservation } from './media-upload.ts'
export { purgeVersion, checkPurge } from './media-process.ts'

function findVersion(id: string) {
  const version = one<MediaRow>('SELECT * FROM versions WHERE id=?', id) ?? fail(404, '版本不存在')
  const asset = assetFor(version.assetId)
  return { version, teamId: projectFor(asset.projectId).teamId }
}

function byteRange(range: string, size: number) {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(range.trim())
  if (!match || (!match[1] && !match[2])) return
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]))
  const end = match[1] && match[2] ? Math.min(size - 1, Number(match[2])) : size - 1
  if (start <= end && Number.isSafeInteger(start) && Number.isSafeInteger(end)) return { start, end }
}

export function register(app: Express) {
  registerUploads(app)
  startMediaQueue()

  app.post('/api/media/:versionId/retry', (req, res) => {
    const { version, teamId } = findVersion(req.params.versionId)
    const user = requireUser(req)
    requireVersionAccess(user.id, version.id, 'edit')
    if (version.status !== 'failed') fail(409, '仅可重试失败的转码任务')
    run("UPDATE versions SET status='queued',error=NULL WHERE id=?", version.id)
    audit(teamId, user.id, '重试转码', version.name)
    queueMedia()
    res.json({ status: 'queued' })
  })

  app.get('/api/media/:versionId/:variant', async (req, res) => {
    const { version } = findVersion(req.params.versionId)
    const variant = req.params.variant
    const original = variant === 'original'
    const download = req.query.download === '1'
    const token = req.query.share
    if (typeof token === 'string') {
      requireSharedMedia(req, token, version.id, original || download)
    } else {
      requireVersionAccess(requireUser(req).id, version.id, original || download ? 'download' : 'view')
    }

    const [storage, source]: [string, string] = JSON.parse(version.storageKey)
    const vod = variant.startsWith('vod-') && vodQualities(version.id).includes(variant)
    let key = source
    let mime = version.mime
    if (vod) {
      mime = 'video/mp4'
    } else if (!original) {
      const output = one<{ objectKey: string }>(
        'SELECT objectKey FROM media_outputs WHERE versionId=? AND variant=? AND ready=1', version.id, variant)
      if (!output) fail(404, '预览尚未就绪或清晰度不存在')
      key = output.objectKey
      mime = key.endsWith('.jpg') ? 'image/jpeg' : key.endsWith('.png') ? 'image/png' :
        key.endsWith('.m4a') ? 'audio/mp4' : 'video/mp4'
    }

    const size = vod ? vodSize(version.id, variant) : await fileSize(storage, key)
    if (!Number.isSafeInteger(size) || size < 1) fail(502, '媒体长度无效，请检查存储')
    const header = req.headers.range
    const range = header ? byteRange(header, size) : undefined
    res.set({
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; sandbox",
      'Cross-Origin-Resource-Policy': 'same-origin'
    })
    if (header && !range) {
      res.status(416).set('Content-Range', 'bytes */' + size).end()
      return
    }
    const stream = req.method === 'HEAD' ? undefined : vod ?
      await vodStream(version.id, variant, range?.start, range?.end) :
      await fileStream(storage, key, range?.start, range?.end)
    if (download || version.kind === 'file') res.attachment(version.name)
    res.set('Content-Type', mime)
    if (range) {
      res.status(206).set('Content-Range', 'bytes ' + range.start + '-' + range.end + '/' + size)
      res.set('Content-Length', String(range.end - range.start + 1))
    } else {
      res.set('Content-Length', String(size))
    }
    if (!stream) {
      res.end()
      return
    }
    if (res.destroyed) {
      stream.destroy()
      return
    }
    // Seeking frequently interrupts a prior response. pipeline closes upstream cloud streams too.
    try {
      await pipeline(stream, res)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ERR_STREAM_PREMATURE_CLOSE' && !req.aborted) throw error
    }
  })
}
