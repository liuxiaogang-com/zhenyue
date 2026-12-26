import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { all, db, dataDir, fail, one, run } from './core.ts'

export type Credentials = { access: string; secret: string }
export type Bucket = Credentials & {
  kind: 'cos' | 'oss' | 's3'
  region: string
  bucket: string
  endpoint: string
  pathStyle: boolean
}
export type Vod = Credentials & { appId: number; playbackKey: string }
export type Policy = { storageId: string; heights: number[]; vodId: string | null; vodHeights: number[] }
export const levels = [360, 540, 720, 1080]

export function setupStorage() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS storage_profiles (
      id TEXT PRIMARY KEY, type TEXT NOT NULL, config TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS storage_policy (
      id INTEGER PRIMARY KEY CHECK (id = 1), policy TEXT NOT NULL, revision INTEGER DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS vod_jobs (
      versionId TEXT PRIMARY KEY, vodId TEXT NOT NULL, storageId TEXT NOT NULL, key TEXT NOT NULL,
      name TEXT NOT NULL, heights TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'upload',
      fileId TEXT, taskId TEXT, outputs TEXT NOT NULL DEFAULT '{}', failure TEXT,
      nextAt INTEGER NOT NULL, started INTEGER NOT NULL, attempts INTEGER DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS vod_schedule ON vod_jobs(state, nextAt);
  `)
  const initial: Policy = { storageId: 'local', heights: levels.slice(1), vodId: null, vodHeights: [720, 1080] }
  run('INSERT OR IGNORE INTO storage_policy(id,policy) VALUES(1,?)', JSON.stringify(initial))
}

let master: Buffer | undefined
function masterKey() {
  if (master) return master
  const injected = process.env.STORAGE_KEY
  if (injected) {
    if (!/^[a-fA-F0-9]{64}$/.test(injected)) fail(500, 'STORAGE_KEY 应为 64 位十六进制字符串')
    master = Buffer.from(injected, 'hex')
  } else {
    const file = join(dataDir, 'storage.key')
    if (!existsSync(file)) {
      if (one('SELECT 1 FROM storage_profiles LIMIT 1')) fail(500, '存储主密钥丢失，请从备份还原')
      writeFileSync(file, randomBytes(32), { mode: 0o600, flag: 'wx' })
    }
    master = readFileSync(file)
    if (master.length !== 32) {
      master = undefined
      fail(500, '存储主密钥无效，请从备份还原')
    }
  }
  return master
}

export function persistProfile(id: string, type: 'bucket' | 'vod', value: Bucket | Vod) {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', masterKey(), iv)
  cipher.setAAD(Buffer.from(type + '/' + id))
  const bytes = Buffer.concat([iv, cipher.update(JSON.stringify(value)), cipher.final(), cipher.getAuthTag()])
  run('INSERT INTO storage_profiles VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET config=excluded.config', id, type, bytes.toString('base64'))
}

function profile<T>(id: string, type: string): T {
  const row = one<{config: string}>('SELECT config FROM storage_profiles WHERE id=? AND type=?', id, type)
  if (!row) fail(400, '找不到对应的存储配置，请刷新重试')
  const key = masterKey()
  try {
    const bytes = Buffer.from(row.config, 'base64')
    const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12))
    decipher.setAAD(Buffer.from(type + '/' + id))
    decipher.setAuthTag(bytes.subarray(-16))
    return JSON.parse(Buffer.concat([decipher.update(bytes.subarray(12, -16)), decipher.final()]).toString())
  } catch {
    fail(500, '无法读取云端配置，请核对存储主密钥')
  }
}

export const bucketConfig = (id: string) => profile<Bucket>(id, 'bucket')
export const vodConfig = (id: string) => profile<Vod>(id, 'vod')

export function policy(): Policy & {revision: number} {
  const row = one<{policy: string; revision: number}>('SELECT * FROM storage_policy WHERE id=1')!
  return { ...JSON.parse(row.policy), revision: row.revision }
}

export function publicPolicy() {
  const buckets = all<{id:string}>("SELECT id FROM storage_profiles WHERE type='bucket'").map(({id}) => {
    const {kind, region, bucket, endpoint, pathStyle} = bucketConfig(id)
    return { id, kind, region, bucket, endpoint, pathStyle }
  })
  const applications = all<{id:string}>("SELECT id FROM storage_profiles WHERE type='vod'").map(({id}) => {
    const {appId, playbackKey} = vodConfig(id)
    return {id, appId, signed: !!playbackKey}
  })
  return { ...policy(), buckets, applications, allowHttp: process.env.ALLOW_HTTP_S3 === '1' }
}
