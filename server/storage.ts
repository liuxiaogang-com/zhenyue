import type { Express, Request } from 'express'
import { requireUser } from './auth.ts'
import { fail, id, run, tx } from './core.ts'
import {
  bucketConfig, levels, persistProfile, policy, publicPolicy, setupStorage, vodConfig,
  type Bucket, type Policy, type Vod
} from './storageConfig.ts'
import { probeBucket } from './storageFiles.ts'
import { listJobs, probeVod, retryVod, startVod } from './storageVod.ts'

export { localPath, fileSize, fileStream, copyToFile, deleteFile, putFile } from './storageFiles.ts'
export { queueVod, vodQualities, vodSize, vodStream, purgeVod } from './storageVod.ts'

export const activeStorage = () => policy().storageId
export const transcodeHeights = () => policy().heights

const clean = (s: unknown) => typeof s === 'string' ? s.trim() : ''

function admin(req: Request) {
  if (!requireUser(req).isAdmin) fail(403, '仅系统管理员可以管理存储和转码')
}

function heights(input: unknown) {
  if (!Array.isArray(input) || input.some(n => !levels.includes(n))) fail(400, '请选择支持的分辨率')
  return levels.filter(n => input.includes(n))
}

function credentials(input: Record<string, unknown>, saved?: Bucket | Vod) {
  const access = clean(input.access)
  const secret = clean(input.secret)
  if (!access && !secret && saved) return {access: saved.access, secret: saved.secret}
  if (!access || !secret || access.length > 512 || secret.length > 512 || /\s/.test(access + secret)) {
    fail(400, '请同时填写有效的密钥 ID 和密钥')
  }
  return {access, secret}
}

function serviceURL(s: string) {
  if (!s) return ''
  if (!URL.canParse(s)) fail(400, '请填写有效的 S3 服务地址')
  const url = new URL(s)
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && process.env.ALLOW_HTTP_S3 === '1')) {
    fail(400, '请使用 HTTPS 服务地址')
  }
  if (url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    fail(400, '服务地址只能包含协议、主机和端口')
  }
  return url.origin
}

function destination(input: Record<string, unknown>) {
  const selected = clean(input.id)
  if (selected === 'local') return {id: 'local', value: null}
  if (selected && selected !== 'new') {
    // Bind saved credentials to the original endpoint. A new destination needs its own credentials.
    const existing = bucketConfig(selected)
    if (existing.kind === 's3') serviceURL(existing.endpoint)
    return {id: selected, value: {...existing, ...credentials(input, existing)}}
  }
  const kind = clean(input.kind)
  const bucket = clean(input.bucket)
  const region = clean(input.region)
  if (kind !== 'cos' && kind !== 'oss' && kind !== 's3') fail(400, '请选择存储服务')
  if (!/^[a-z0-9][a-z0-9-]{1,60}$/.test(region)) fail(400, '请核对存储桶地域')
  if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket) || bucket.includes('..') ||
      (kind !== 's3' && bucket.includes('.')) || (kind === 'cos' && !/-\d+$/.test(bucket))) {
    fail(400, '请核对存储桶名称，腾讯云 COS 需带数字 APPID 后缀')
  }
  const endpoint = kind === 's3' ? serviceURL(clean(input.endpoint)) :
    kind === 'oss' ? 'https://oss-' + region + '.aliyuncs.com' : ''
  const pathStyle = kind === 's3' && input.pathStyle === true
  const value: Bucket = {kind, bucket, region, endpoint, pathStyle, ...credentials(input)}
  const duplicate = publicPolicy().buckets.some(b => b.kind === kind && b.region === region &&
    b.bucket === bucket && b.endpoint === endpoint && b.pathStyle === pathStyle)
  if (duplicate) fail(409, '已添加过这个存储桶，请选用已保存的配置')
  return {id: id(), value}
}

function application(input: Record<string, unknown>) {
  const selected = clean(input.id)
  if (!selected) return {id: null, value: null}
  const saved = selected === 'new' ? undefined : vodConfig(selected)
  const appId = saved?.appId ?? Number(clean(input.appId))
  if (!Number.isSafeInteger(appId) || appId < 1) fail(400, '请填写云点播应用 ID')
  if (!saved && publicPolicy().applications.some(a => a.appId === appId)) {
    fail(409, '该应用已存在，请选用已保存的配置')
  }
  const playbackKey = clean(input.playbackKey) || saved?.playbackKey || ''
  if (playbackKey.length > 512) fail(400, '防盗链密钥无效')
  const value: Vod = {appId, playbackKey, ...credentials(input, saved)}
  return {id: saved ? selected : id(), value}
}

export function register(app: Express) {
  setupStorage()
  startVod()
  app.get('/api/admin/storage', (req, res) => {
    admin(req)
    res.set('Cache-Control', 'no-store').json(publicPolicy())
  })
  app.post('/api/admin/storage', async (req, res) => {
    admin(req)
    const body = req.body
    if (!body?.bucket || !body.vod || typeof body.vod.id !== 'string') fail(400, '请检查存储和转码设置')
    const bucket = destination(body.bucket)
    const vod = application(body.vod)
    const next: Policy = {
      storageId: bucket.id, heights: heights(body.heights),
      vodId: vod.id, vodHeights: heights(body.vodHeights)
    }
    if (vod.value && !next.vodHeights.length) fail(400, '请至少选择一种云端清晰度')
    if (policy().revision !== body.revision) fail(409, '其他管理员已修改配置，请重新打开后再试')
    if (bucket.value) await probeBucket(bucket.value)
    if (vod.value) await probeVod(vod.value, next.vodHeights)
    tx(() => {
      const saved = run('UPDATE storage_policy SET policy=?,revision=revision+1 WHERE id=1 AND revision=?',
        JSON.stringify(next), body.revision)
      if (!saved.changes) fail(409, '存储配置已更新，请重新打开后再试')
      if (bucket.value) persistProfile(bucket.id, 'bucket', bucket.value)
      if (vod.value && vod.id) persistProfile(vod.id, 'vod', vod.value)
    })
    res.json({ok:true})
  })
  app.get('/api/admin/storage/jobs', (req, res) => {
    admin(req)
    res.set('Cache-Control', 'no-store').json(listJobs())
  })
  app.post('/api/admin/storage/jobs/:version/retry', (req, res) => {
    admin(req)
    retryVod(req.params.version)
    res.json({ok:true})
  })
}
