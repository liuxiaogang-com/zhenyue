import { test } from 'node:test'
import { once } from 'node:events'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { mkdtempDisposableSync, readFileSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import express, { type ErrorRequestHandler } from 'express'
import { demoExtensions } from '../shared/demo.ts'

test('独立演示站按真实媒体限制上传，并回收拒绝文件的额度和分片', async t => {
  const temp = mkdtempDisposableSync(join(tmpdir(), 'zhenyue-demo-uploads-'))
  process.env.DATA_DIR = temp.path
  process.env.PUBLIC_DEMO = '1'
  const { db, id, run, one } = await import('../server/core.ts')
  const { demoConfig, demoUsage } = await import('../server/demo-policy.ts')
  const { registerUploads } = await import('../server/media-upload.ts')
  const app = express()
  app.use(express.json())
  ;(await import('../server/auth.ts')).register(app)
  registerUploads(app)
  const errors: ErrorRequestHandler = (e,_req,res,_next) => res.status(e.status || 500).json({message:e.message})
  app.use(errors)
  const server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()))
    db.close()
    temp.remove()
  })
  const address = server.address()
  assert(address && typeof address !== 'string')
  const base = 'http://127.0.0.1:' + address.port + '/api/uploads'
  const now = Date.now(), expires = now + 3600_000
  const user = id(), team = id(), projectId = id(), sid = id()
  demoConfig()
  run('UPDATE demoPolicy SET enabled=1,maxFileBytes=? WHERE id=1', 1024**2)
  run('INSERT INTO teams VALUES(?,?,?)', team, '体验', now)
  run('INSERT INTO demoSpaces(teamId,createdAt,expiresAt) VALUES(?,?,?)', team, now, expires)
  run('INSERT INTO users(id,name,createdAt) VALUES(?,?,?)', user, '测试', now)
  run('INSERT INTO demoUsers VALUES(?,?,?)', user, team, 'owner')
  run('INSERT INTO members VALUES(?,?,?,?)', team, user, 'owner', now)
  run('INSERT INTO projects VALUES(?,?,?,?,?,0)', projectId, team, '测试', 'blue', now)
  run('INSERT INTO authSessions VALUES(?,?,?)', createHash('sha256').update(sid).digest('hex'), user, expires)

  async function send(path: string, body: Buffer | object, status: number) {
    const binary = Buffer.isBuffer(body)
    const res = await fetch(base + path, {
      method: binary ? 'PUT' : 'POST',
      headers: {cookie:'yg_sid=' + sid, 'content-type':binary ? 'application/octet-stream' : 'application/json'},
      body: binary ? new Uint8Array(body) : JSON.stringify(body)
    })
    const data = await res.json()
    assert.equal(res.status, status, path + ' ' + data.message)
    return data
  }

  const random = () => randomBytes(16).toString('hex')
  async function upload(name: string, data: Buffer, status: number) {
    const uploadId = random()
    await send('', {name, size:data.length, projectId, uploadId}, 200)
    await send('/' + uploadId + '?offset=0', data, 200)
    const result = await send('/' + uploadId + '/finish', {}, status)
    assert.equal(demoUsage(team).reserved, 0)
    assert.deepEqual(readdirSync(join(temp.path, 'uploads')), [])
    if (status === 201) {
      const { storageKey } = one('SELECT storageKey FROM versions WHERE id=?', result.versionId)
      const [storage, key] = JSON.parse(storageKey)
      assert.equal(storage, 'local')
      assert.deepEqual(readFileSync(join(temp.path, 'media', key)), data)
    } else {
      assert.equal(one('SELECT 1 FROM uploads WHERE id=?', uploadId), undefined)
    }
  }

  const source = (ext: string) => join(temp.path, 'clip.' + ext)
  const media = (ext: string) => readFileSync(source(ext))
  execFileSync('ffmpeg', [
    '-nostdin','-loglevel','error','-f','lavfi','-i','testsrc2=s=64x48:d=0.5:r=24',
    '-f','lavfi','-i','anullsrc=r=22050:d=0.5',
    ...['mp4','mov','webm'].flatMap(ext => ['-map','0:v','-threads','1','-c:v',ext === 'webm' ? 'libvpx' : 'libx264', source(ext)]),
    ...['mp3','m4a','wav'].flatMap(ext => ['-map','1:a',source(ext)]),
    ...['jpg','png','webp'].flatMap(ext => ['-map','0:v','-threads','1','-frames:v','1',source(ext)]),
    '-map','0:v','-threads','1','-c:v','libx264','-r','150',source('fast.mp4')
  ], { windowsHide:true, timeout:20000 })
  await send('', {name:'外部.m3u8',size:64,projectId,uploadId:random()}, 415)
  await send('', {name:'脚本.exe.jpg',size:64,projectId,uploadId:random()}, 400)
  await send('', {name:'超额.mp4',size:1024**2+1,projectId,uploadId:random()}, 413)
  await upload('链接.mp4', Buffer.from('#EXTM3U\n#EXTINF:10,\nhttps://example.org/movie.ts\n'), 422)
  await upload('错误后缀.png', media('jpg'), 422)
  await upload('无音频.mp3', Buffer.concat([Buffer.from('ID3'), Buffer.alloc(128)]), 422)
  await upload('超帧率.mp4', media('fast.mp4'), 422)
  const ref = media('mp4'), dref = ref.indexOf('dref')
  assert(dref > 0)
  ref.writeUInt32BE(0, dref + 20)
  await upload('引用.mov.mp4', ref, 422)
  assert.equal(demoUsage(team).files, 0)
  for (const ext of demoExtensions) {
    await upload('演示片.' + ext.toUpperCase(), media(ext === 'jpeg' ? 'jpg' : ext), 201)
  }
  assert.equal(demoUsage(team).files, demoExtensions.length)
})
