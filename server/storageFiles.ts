import { constants, createReadStream, createWriteStream, readFileSync, realpathSync } from 'node:fs'
import { copyFile, mkdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { Readable } from 'node:stream'
import { ReadableStream } from 'node:stream/web'
import { pipeline } from 'node:stream/promises'
import { DeleteObjectCommand, GetObjectCommand, HeadObjectCommand, S3Client } from '@aws-sdk/client-s3'
import { Upload } from '@aws-sdk/lib-storage'
import COS from 'cos-nodejs-sdk-v5'
import { dataDir, fail, id } from './core.ts'
import { bucketConfig, type Bucket } from './storageConfig.ts'
import type { PreparedPreview } from './media-upload.ts'

const MiB = 1024 * 1024

function validate(key: string) {
  if (!key.split('/').every(p => /^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/.test(p) && !p.endsWith('.'))) {
    fail(400, '无效的文件路径')
  }
  return key
}

interface Sample {
  name: string
  file: string
  previous?: string
  tags: string[]
}

function loadSamples() {
  const root = realpathSync(join(import.meta.dirname, '..', 'samples'))
  const items: Sample[] = JSON.parse(readFileSync(join(root, 'index.json'), 'utf8'))
  const previews: Record<string, PreparedPreview> = JSON.parse(readFileSync(join(root, 'previews.json'), 'utf8'))
  const keys = new Set<string>()
  for (const item of items) {
    for (const file of [item.file, item.previous]) {
      if (!file) continue
      if (!/^[\w-]+\.(mp4|mp3|jpg)$/.test(file) || !previews[file]) fail(500, '示例素材清单无效')
      keys.add(file)
      for (const output of previews[file].files) {
        if (!/^(?:thumb\.(?:jpg|png)|preview\.(?:jpg|m4a)|wave\.png|\d+p\.mp4)$/.test(output))
          fail(500, '示例预览清单无效')
        keys.add('previews/' + file + '/' + output)
      }
    }
  }
  return { root, items, previews, keys }
}

// Packaged media is shared by all demo spaces. Ordinary installations need not load it.
let samples: ReturnType<typeof loadSamples>
export function sampleCatalog() {
  const { items, previews } = samples ??= loadSamples()
  return { items, previews }
}

export function localPath(storageId: string, key: string) {
  if (storageId === 'sample') {
    const { root, keys } = samples ??= loadSamples()
    if (!keys.has(key)) fail(404, '找不到示例素材')
    const file = join(root, key)
    if (realpathSync(file) !== file) fail(404, '示例素材路径无效')
    return file
  }
  return storageId === 'local' ? join(dataDir, 'media', validate(key)) : undefined
}

function s3(b: Bucket) {
  return new S3Client({
    endpoint: b.endpoint || undefined, region: b.region, forcePathStyle: b.pathStyle,
    credentials: {accessKeyId: b.access, secretAccessKey: b.secret},
    // OSS and some self-hosted S3 endpoints do not support AWS chunked trailers.
    requestChecksumCalculation: 'WHEN_REQUIRED', responseChecksumValidation: 'WHEN_REQUIRED',
    maxAttempts: 2, requestHandler: { connectionTimeout: 8000, socketTimeout: 60000 }
  })
}

function cos(b: Bucket) {
  return new COS({SecretId: b.access, SecretKey: b.secret, Protocol: 'https:', Timeout: 60000, MaxPartNumber: 10000})
}

function object(b: Bucket, key: string) {
  return {Bucket: b.bucket, Key: 'yingge/' + validate(key)}
}

async function upload(b: Bucket, key: string, path: string, probe = false) {
  const obj = object(b, key)
  const size = (await stat(path)).size
  const partSize = probe ? 5 * MiB : Math.max(8 * MiB, Math.ceil(size / 9900))
  if (b.kind === 'cos') {
    await cos(b).uploadFile({...obj, Region: b.region, FilePath: path, SliceSize: partSize, ChunkSize: partSize})
    return
  }
  const client = s3(b)
  const file = createReadStream(path)
  try {
    await new Upload({
      client, partSize, queueSize: 2, params: {...obj, Body: file, ContentLength: size}
    }).done()
  } finally {
    file.destroy()
    client.destroy()
  }
}

async function remove(b: Bucket, key: string) {
  const obj = object(b, key)
  if (b.kind === 'cos') {
    await cos(b).deleteObject({...obj, Region: b.region})
    return
  }
  const client = s3(b)
  try { await client.send(new DeleteObjectCommand(obj)) } finally { client.destroy() }
}

async function sizeOf(b: Bucket, key: string) {
  const obj = object(b, key)
  if (b.kind === 'cos') {
    const info = await cos(b).headObject({...obj, Region: b.region})
    return Number(info.headers?.['content-length'])
  }
  const client = s3(b)
  try {
    return Number((await client.send(new HeadObjectCommand(obj))).ContentLength)
  } finally { client.destroy() }
}

function bytes(start?: number, end?: number) {
  return start === undefined && end === undefined ? undefined : `bytes=${start ?? 0}-${end ?? ''}`
}

// Signed provider URLs never reach the browser. All requests go through the media authorization route.
export async function fetchStream(url: string, start?: number, end?: number): Promise<Readable> {
  const range = bytes(start, end)
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 20000)
  try {
    const result = await fetch(url, {
      headers: { 'accept-encoding': 'identity', ...(range ? { range } : {}) },
      redirect: 'error', signal: controller.signal
    })
    if (result.status !== (range ? 206 : 200) || !(result.body instanceof ReadableStream)) {
      await result.body?.cancel()
      fail(502, '云端媒体读取失败，请检查权限及访问域名')
    }
    return Readable.fromWeb(result.body)
  } finally { clearTimeout(timer) }
}

async function read(b: Bucket, key: string, start?: number, end?: number): Promise<Readable> {
  const obj = object(b, key)
  if (b.kind === 'cos') {
    const url = cos(b).getObjectUrl({...obj, Region: b.region, Sign: true, Expires: 180})
    return fetchStream(url, start, end)
  }
  const client = s3(b)
  try {
    const Range = bytes(start, end)
    const response = await client.send(new GetObjectCommand({...obj, Range}))
    if (!(response.Body instanceof Readable) || (Range && !response.ContentRange)) {
      throw new Error('无效的对象存储响应')
    }
    response.Body.once('close', () => client.destroy())
    return response.Body
  } catch (error) {
    client.destroy()
    throw error
  }
}

async function cloud<T>(storageId: string, fn: (b: Bucket) => Promise<T>) {
  const bucket = bucketConfig(storageId)
  try { return await fn(bucket) } catch {
    fail(502, '对象存储访问失败，请检查网络、存储配置和读写权限')
  }
}

export async function putFile(storageId: string, key: string, filePath: string): Promise<void> {
  if (storageId === 'sample') fail(403, '示例原件为只读文件')
  const path = localPath(storageId, key)
  if (!path) return cloud(storageId, b => upload(b, key, filePath))
  await mkdir(dirname(path), { recursive: true })
  const tmp = path + '.' + id() + '.part'
  try {
    await copyFile(filePath, tmp)
    await rename(tmp, path)
  } finally { await rm(tmp, {force: true}) }
}

export async function fileSize(storageId: string, key: string): Promise<number> {
  const path = localPath(storageId, key)
  return path ? (await stat(path)).size : cloud(storageId, b => sizeOf(b, key))
}

export async function fileStream(storageId: string, key: string, start?: number, end?: number): Promise<Readable> {
  const path = localPath(storageId, key)
  return path ? createReadStream(path, {start, end}) : cloud(storageId, b => read(b, key, start, end))
}

export async function copyToFile(storageId: string, key: string, filePath: string): Promise<void> {
  const path = localPath(storageId, key)
  await mkdir(dirname(filePath), {recursive: true})
  if (path) return copyFile(path, filePath, storageId === 'sample' ? constants.COPYFILE_EXCL : 0)
  await pipeline(await fileStream(storageId, key), createWriteStream(filePath))
}

export async function deleteFile(storageId: string, key: string): Promise<void> {
  if (storageId === 'sample') return
  const path = localPath(storageId, key)
  if (path) await rm(path, {force: true})
  else await cloud(storageId, b => remove(b, key))
}

export async function probeBucket(b: Bucket) {
  const marker = id()
  const key = 'check/' + marker
  const tmp = join(dataDir, 'probe-' + marker)
  const sample = Buffer.alloc(5 * MiB + marker.length)
  sample.write(marker, 5 * MiB)
  try {
    await writeFile(tmp, sample, {flag: 'wx'})
    await upload(b, key, tmp, true)
    try {
      const total = await sizeOf(b, key)
      const result = await read(b, key, 5 * MiB, sample.length - 1)
      let value = ''
      for await (const chunk of result) value += chunk.toString()
      if (total !== sample.length || value !== marker) throw new Error('探测内容不一致')
    } finally { await remove(b, key) }
  } catch {
    fail(400, '存储桶读写校验失败，请检查地域、凭据、分片上传、读取和删除权限')
  } finally { await rm(tmp, {force: true}) }
}
