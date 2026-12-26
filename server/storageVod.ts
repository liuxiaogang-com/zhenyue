import { createHash } from 'node:crypto'
import { extname, join } from 'node:path'
import { rm } from 'node:fs/promises'
import COS from 'cos-nodejs-sdk-v5'
import tencent from 'tencentcloud-sdk-nodejs-vod'
import { all, dataDir, fail, one, run } from './core.ts'
import { policy, vodConfig, type Vod } from './storageConfig.ts'
import { copyToFile, fetchStream, localPath } from './storageFiles.ts'

type Job = {
  versionId: string
  vodId: string
  storageId: string
  key: string
  name: string
  heights: string
  state: 'upload' | 'submit' | 'poll' | 'failed' | 'ready'
  fileId: string | null
  taskId: string | null
  outputs: string
  attempts: number
  started: number
}
type Outputs = Record<string, {url: string; size: number}>

// Tencent's preset AVC + AAC MP4 definitions for standard VOD applications.
const templates: Record<number, number> = {360: 100010, 540: 100020, 720: 100030, 1080: 100040}
const client = (app: Vod) => new tencent.vod.v20180717.Client({
  credential: {secretId: app.access, secretKey: app.secret},
  region: 'ap-guangzhou', profile: {httpProfile: {reqTimeout: 20}}
})

export async function probeVod(app: Vod, heights: number[]) {
  try {
    const Definitions = heights.map(h => templates[h])
    const info = await client(app).DescribeTranscodeTemplates({ SubAppId: app.appId, Definitions })
    if (!Definitions.every(n => info.TranscodeTemplateSet?.some(t => Number(t.Definition) === n))) {
      throw new Error('缺少转码模板')
    }
  } catch {
    fail(400, '无法读取云点播 MP4 模板，请检查标准版应用 ID、密钥和模板查询权限')
  }
}

export function queueVod(versionId: string, storageId: string, key: string, name: string) {
  const {vodId, vodHeights} = policy()
  if (!vodId) return
  run(`INSERT OR IGNORE INTO vod_jobs(versionId,vodId,storageId,key,name,heights,nextAt,started)
       VALUES (?,?,?,?,?,?,?,?)`, versionId, vodId, storageId, key, name, JSON.stringify(vodHeights), Date.now(), Date.now())
  wake()
}

async function upload(job: Job, app: Vod) {
  const api = client(app)
  const path = localPath(job.storageId, job.key)
  const scratch = join(dataDir, 'vod-' + job.versionId + '.part')
  const file = path || scratch
  try {
    if (!path) await copyToFile(job.storageId, job.key, file)
    const session = await api.ApplyUpload({
      MediaType: extname(job.name).slice(1).toLowerCase(), MediaName: job.name.slice(0, 60),
      SubAppId: app.appId, SourceContext: job.versionId
    })
    const {TempCertificate: cert, StorageBucket, StorageRegion, MediaStoragePath, VodSessionKey} = session
    if (!cert?.SecretId || !cert.SecretKey || !cert.Token || !StorageBucket || !StorageRegion || !MediaStoragePath || !VodSessionKey) {
      throw new Error('未获取完整上传凭据')
    }
    const cos = new COS({
      SecretId: cert.SecretId, SecretKey: cert.SecretKey, SecurityToken: cert.Token,
      Protocol: 'https:', Timeout: 90000, MaxPartNumber: 10000
    })
    await cos.uploadFile({
      Bucket: StorageBucket, Region: StorageRegion, Key: MediaStoragePath.replace(/^\//, ''),
      FilePath: file, SliceSize: 5 * 1024 * 1024, ChunkSize: 8 * 1024 * 1024
    })
    const result = await api.CommitUpload({ SubAppId: app.appId, VodSessionKey })
    if (!result.FileId) throw new Error('云点播未分配文件 ID')
    run("UPDATE vod_jobs SET fileId=?,state='submit' WHERE versionId=?", result.FileId, job.versionId)
  } finally {
    if (!path) await rm(scratch, {force: true})
  }
}

async function submit(job: Job, app: Vod) {
  const heights: number[] = JSON.parse(job.heights)
  const result = await client(app).ProcessMedia({
    SubAppId: app.appId, FileId: job.fileId!, SessionId: job.versionId,
    MediaProcessTask: {TranscodeTaskSet: heights.map(h => ({ Definition: templates[h] }))}
  })
  if (!result.TaskId) throw new Error('云点播未分配任务 ID')
  run("UPDATE vod_jobs SET taskId=?,state='poll',nextAt=?,attempts=0 WHERE versionId=?",
    result.TaskId, Date.now() + 15000, job.versionId)
}

async function poll(job: Job, app: Vod) {
  const result = await client(app).DescribeTaskDetail({ SubAppId: app.appId, TaskId: job.taskId! })
  if (result.Status === 'ABORTED') return markFailed(job, '云端任务已中止，请检查点播控制台')
  if (result.Status !== 'FINISH') {
    if (Date.now() - job.started > 86400000) return markFailed(job, '云端处理超过 24 小时，请重新查询')
    run('UPDATE vod_jobs SET nextAt=?,attempts=0 WHERE versionId=?', Date.now() + 20000, job.versionId)
    return
  }
  const outputs: Outputs = {}
  for (const item of result.ProcedureTask?.MediaProcessResultSet ?? []) {
    const stream = item.TranscodeTask?.Output
    if (!stream?.Url || !stream.Size || item.TranscodeTask?.ErrCode) continue
    const label = Object.keys(templates).find(h => templates[Number(h)] === Number(stream.Definition))
    if (!label) continue
    const url = new URL(stream.Url)
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) continue
    url.protocol = 'https:'
    outputs['vod-' + label + 'p'] = { url: url.href, size: Number(stream.Size) }
  }
  if (!Object.keys(outputs).length) return markFailed(job, '没有可播放的云端结果，请在云点播控制台查看失败原因')
  run("UPDATE vod_jobs SET state='ready',outputs=?,failure=NULL WHERE versionId=?", JSON.stringify(outputs), job.versionId)
}

function markFailed(job: Job, message: string) {
  run("UPDATE vod_jobs SET state='failed',failure=? WHERE versionId=?", message, job.versionId)
}

let running: string | undefined
const removing = new Set<string>()

// SQLite keeps pending work across service restarts. Polling is retryable, billed operations
// are only retried manually when the result is uncertain.
async function work() {
  if (running) return
  const job = one<Job>(`SELECT * FROM vod_jobs WHERE state IN ('upload','submit','poll')
    AND nextAt<=? ORDER BY nextAt LIMIT 1`, Date.now())
  if (!job || removing.has(job.versionId)) return
  running = job.versionId
  try {
    const app = vodConfig(job.vodId)
    if (job.state === 'poll') await poll(job, app)
    else {
      run("UPDATE vod_jobs SET state='sending' WHERE versionId=?", job.versionId)
      if (job.state === 'upload') await upload(job, app)
      else await submit(job, app)
    }
  } catch {
    if (job.state === 'poll' && job.attempts < 4) {
      run('UPDATE vod_jobs SET attempts=attempts+1,nextAt=? WHERE versionId=?', Date.now()+30000, job.versionId)
    } else {
      const stage = job.state === 'poll' ? '查询转码进度失败' : job.state === 'submit' ? '提交转码失败' : '上传云点播失败'
      markFailed(job, stage + '，请检查网络、应用权限和云端记录')
    }
  } finally {
    running = undefined
    setImmediate(wake)
  }
}
function wake() {
  work().catch(() => console.error('读取云点播任务队列失败'))
}
export function startVod() {
  run("UPDATE vod_jobs SET state='failed',failure='上传或提交中断，请核对云端记录后重试' WHERE state='sending'")
  setInterval(wake, 5000).unref()
  wake()
}

export function listJobs() {
  const counts = all<{state:string;n:number}>('SELECT state,count(*) n FROM vod_jobs GROUP BY state')
  const failures = all(`SELECT versionId, failure, taskId, fileId FROM vod_jobs WHERE state='failed' ORDER BY started DESC LIMIT 20`)
  return {counts, failures}
}

export function retryVod(versionId: string) {
  if (removing.has(versionId)) fail(409, '素材正在删除，请稍后再试')
  const result = run(`UPDATE vod_jobs SET state=CASE WHEN taskId IS NOT NULL THEN 'poll'
      WHEN fileId IS NOT NULL THEN 'submit' ELSE 'upload' END,
      started=?, nextAt=?, attempts=0, failure=NULL WHERE versionId=? AND state='failed'`,
    Date.now(), Date.now(), versionId)
  if (!result.changes) fail(409, '任务已变更，请刷新')
  wake()
}

export async function purgeVod(versionId: string): Promise<void> {
  const job = one<Job>('SELECT * FROM vod_jobs WHERE versionId=?', versionId)
  if (!job) return
  if (running === versionId || removing.has(versionId) || job.state === 'poll') {
    fail(409, '云点播仍在处理此视频，请稍后再删除')
  }
  removing.add(versionId)
  try {
    if (job.fileId) {
      const app = vodConfig(job.vodId)
      try {
        await client(app).DeleteMedia({ SubAppId: app.appId, FileId: job.fileId })
      } catch {
        fail(502, '无法删除点播副本，请核对云端记录和删除权限')
      }
    }
    run('DELETE FROM vod_jobs WHERE versionId=?', versionId)
  } finally { removing.delete(versionId) }
}

export function vodQualities(versionId: string): string[] {
  const row = one<{outputs:string}>("SELECT outputs FROM vod_jobs WHERE versionId=? AND state='ready'", versionId)
  return row ? Object.keys(JSON.parse(row.outputs)) : []
}

function output(versionId: string, variant: string) {
  const row = one<Job>("SELECT * FROM vod_jobs WHERE versionId=? AND state='ready'", versionId)
  if (!row || !/^vod-\d+p$/.test(variant)) fail(404, '未找到云端清晰度')
  const stream = (JSON.parse(row.outputs) as Outputs)[variant]
  if (!stream) fail(404, '未找到云端清晰度')
  return {...stream, vodId: row.vodId}
}

export function vodSize(versionId: string, variant: string): number {
  return output(versionId, variant).size
}

export async function vodStream(versionId: string, variant: string, start?: number, end?: number) {
  const rendition = output(versionId, variant)
  const { playbackKey } = vodConfig(rendition.vodId)
  const url = new URL(rendition.url)
  if (playbackKey) {
    // Tencent VOD Key anti-hotlink protocol. Never redirect the client to this URL.
    const t = (Math.floor(Date.now()/1000) + 300).toString(16)
    const dir = url.pathname.slice(0, url.pathname.lastIndexOf('/') + 1)
    const sign = createHash('md5').update(playbackKey + dir + t).digest('hex')
    url.search = new URLSearchParams({ t, sign }).toString()
  }
  try { return await fetchStream(url.href, start, end) } catch {
    fail(502, '点播播放失败，请检查默认分发域名、HTTPS 和防盗链密钥，或切换本机清晰度')
  }
}
