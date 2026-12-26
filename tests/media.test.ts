import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import express, { type ErrorRequestHandler } from 'express'

test('分块上传与受限审阅代理', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'yingge-media-'))
  process.env.DATA_DIR = dir
  delete process.env.SETUP_TOKEN
  const { id, run, one, db } = await import('../server/core.ts')
  const app = express()
  app.use(express.json())
  const media = await import('../server/media.ts')
  for (const module of [await import('../server/auth.ts'), await import('../server/storage.ts'), await import('../server/social.ts'), media]) {
    module.register(app)
  }
  const errors: ErrorRequestHandler = (error, _req, res, _next) => {
    res.status(error.status || 500).json({ message: error.message })
  }
  app.use(errors)
  const server = app.listen(0, '127.0.0.1')
  t.after(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()))
    db.close()
    await rm(dir, { recursive: true, force: true })
  })
  await once(server, 'listening')
  const address = server.address()
  assert(address && typeof address !== 'string')
  const base = 'http://127.0.0.1:' + address.port + '/api/'
  async function post(route: string, body: unknown, cookie = '') {
    const res = await fetch(base + route, {
      method: 'POST', headers: { 'Content-Type': 'application/json', cookie }, body: JSON.stringify(body)
    })
    const data = await res.json()
    assert(res.ok, route + ' ' + data.message)
    return { data, cookie: res.headers.get('set-cookie')?.split(';')[0] || '' }
  }
  const { data: { teamId, user }, cookie } = await post('auth/setup', {
    name: '测试', email: 'media@example.org', password: randomBytes(16).toString('hex'), seed: false
  })
  const projectId = id()
  run('INSERT INTO projects VALUES (?,?,?,?,?,0)', projectId, teamId, '样片', 'blue', Date.now())
  async function share(mode: string) {
    const { data: { token } } = await post('teams/' + teamId + '/shares', { projectId, mode, title: '链接' }, cookie)
    const access = await post('public/' + token + '/open', {})
    return { query: '?share=' + token, cookie: access.cookie }
  }
  async function ready(versionId: string) {
    for (let attempts = 0; attempts < 300; attempts++) {
      const row = one('SELECT * FROM versions WHERE id=?', versionId)
      if (row.status === 'failed') assert.fail(row.error)
      if (row.status === 'ready') return row
      await delay(100)
    }
    assert.fail('转码队列未在 30 秒内完成')
  }

  const video = join(dir, 'source.mp4')
  const wave = join(dir, 'silence.wav')
  const image = join(dir, 'photo.png')
  execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=1024x576:r=24:d=1.2',
    '-f', 'lavfi', '-i', 'anullsrc=d=1', '-map', '0:v', '-c:v', 'libx264', video,
    '-map', '1:a', wave, '-map', '0:v', '-frames:v', '1', image], { windowsHide: true })

  await t.test('访客分块重传与重复确认仅落库一次，禁下载分享只可读取代理', async () => {
    const collection = await share('collect')
    const bytes = await readFile(video)
    const uploadId = randomBytes(16).toString('hex')
    const task = { uploadId, guest: '外部摄影', name: '片段.mp4', size: bytes.length }
    const path = 'uploads/' + uploadId
    const init = () => post('uploads' + collection.query, task, collection.cookie)
    assert.equal((await init()).data.offset, 0)
    const split = Math.floor(bytes.length / 2)
    for (const offset of [0, 0, split]) {
      const part = await fetch(base + path + collection.query + '&offset=' + offset, {
        method: 'PUT', body: offset ? bytes.subarray(split) : bytes.subarray(0, split),
        headers: { 'Content-Type': 'application/octet-stream', cookie: collection.cookie }
      })
      assert.equal(part.status, 200)
      assert.equal((await init()).data.offset, offset ? bytes.length : split)
    }
    const finish = () => post(path + '/finish' + collection.query, {}, collection.cookie)
    const { data } = await finish()
    assert.deepEqual((await finish()).data, data)
    const version = await ready(data.versionId)
    assert.equal(version.uploaderName, '外部摄影')
    assert.deepEqual(JSON.parse(version.qualities), ['540p', '576p'])
    assert.equal(version.fps, 24)
    const link = await share('review')
    const url = base + 'media/' + data.versionId + '/'
    const headers = { cookie: link.cookie, Range: 'bytes=6-12' }
    const res = await fetch(url + '540p' + link.query, { headers })
    assert.equal(res.status, 206)
    assert.equal((await res.arrayBuffer()).byteLength, 7)
    assert.equal((await fetch(url + 'original' + link.query, { headers })).status, 403)
    run("UPDATE members SET role='viewer' WHERE userId=?", user.id)
    assert.equal((await fetch(url + 'original', { headers: { cookie } })).status, 403)
    run("UPDATE members SET role='owner' WHERE userId=?", user.id)
    const original = await fetch(url + 'original?download=1', { headers: { cookie } })
    assert.deepEqual(Buffer.from(await original.arrayBuffer()), bytes)
    assert.equal((await fetch(url + 'original', { headers: { cookie, Range: 'bytes=' + bytes.length + '-' } })).status, 416)
  })

  await t.test('音频和图片产生独立的波形、缩略图与兼容代理', async () => {
    const photos: [string, string][] = ['skyline', 'ice', 'summit', 'sand', 'coast'].map(key =>
      [join('samples', key + '.jpg'), key + '.jpg'])
    for (const [file, name] of [[wave, '静音.wav'], [image, '封面.png'], ...photos]) {
      const { versionId } = await media.ingest(file, name, { projectId, userId: user.id })
      const version = await ready(versionId)
      if (file !== wave) assert(version.width > 0 && version.height > 0, name)
      assert.deepEqual(JSON.parse(version.qualities), ['preview'])
      for (const variant of file === wave ? ['thumb', 'wave', 'preview'] : ['thumb', 'preview']) {
        const res = await fetch(base + 'media/' + versionId + '/' + variant, { method: 'HEAD', headers: { cookie } })
        assert.equal(res.status, 200)
        assert(Number(res.headers.get('content-length')) > 0)
      }
    }
  })
})
