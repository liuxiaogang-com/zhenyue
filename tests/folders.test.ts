import { test } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createHash, randomBytes } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import express, { type ErrorRequestHandler } from 'express'
import { defaultAccess } from '../shared/types.ts'

test('文件夹上传', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'yingge-folders-'))
  process.env.DATA_DIR = dir
  delete process.env.SETUP_TOKEN
  const {db, id, one, run} = await import('../server/core.ts')
  const {setOverride} = await import('../server/access.ts')
  const {spaceUsage} = await import('../server/quota.ts')
  const media = await import('../server/media.ts')
  const app = express()
  app.use(express.json())
  for (const module of [await import('../server/auth.ts'), await import('../server/storage.ts'), await import('../server/social.ts'), media]) {
    module.register(app)
  }
  const errors: ErrorRequestHandler = (error, _req, res, _next) => {
    res.status(error.status || 500).json({message: error.message, code: error.code})
  }
  app.use(errors)
  const server = app.listen(0, '127.0.0.1')
  t.after(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()))
    db.close()
    await rm(dir, {recursive: true, force: true})
  })
  await once(server, 'listening')
  const address = server.address()
  assert(address && typeof address !== 'string')
  const base = 'http://127.0.0.1:' + address.port + '/api/'
  async function post(path: string, body: object, cookie = '', status = 200) {
    const response = await fetch(base + path, {
      method: 'POST', headers: {'content-type': 'application/json', cookie}, body: JSON.stringify(body)
    })
    const data = await response.json()
    assert.equal(response.status, status, data.message)
    return {data, cookie: response.headers.get('set-cookie')?.split(';')[0] || ''}
  }
  async function part(path: string, cookie: string, bytes: string, status = 200) {
    const response = await fetch(base + 'uploads/' + path, {
      method: 'PUT', headers: {'content-type': 'application/octet-stream', cookie}, body: bytes
    })
    assert.equal(response.status, status)
    await response.arrayBuffer()
  }
  const {data: {user, teamId}, cookie} = await post('auth/setup', {
    name: '上传测试', email: 'upload@example.org', password: randomBytes(16).toString('hex'), seed: false
  })
  const projectId = id()
  run('INSERT INTO projects VALUES(?,?,?,?,?,0)', projectId, teamId, '审阅', 'green', Date.now())
  const task = () => ({uploadId: randomBytes(16).toString('hex'), name: '现场.txt', size: 3, directory: '拍摄/A机'})

  await t.test('仅上传授权允许合并目录，不得覆盖同名文件、冒传版本或在撤权后继续', async () => {
    run("UPDATE members SET role='viewer' WHERE userId=?", user.id)
    const access = {...defaultAccess('viewer'), upload: true}
    setOverride(user.id, projectId, access)
    for (const directory of ['../其他', 'D:/照片', '本地\\目录', '/上级', '相机//镜头', '层/'.repeat(32) + '底']) {
      await post('uploads', {...task(), projectId, directory}, cookie, 400)
    }
    run('INSERT INTO quotas VALUES(?,?)', teamId, 6)
    const a = {...task(), projectId}
    const b = {...task(), projectId}
    await post('uploads', a, cookie)
    await post('uploads', b, cookie)
    assert.equal(spaceUsage(teamId).reserved, 6)
    const over = await post('uploads', {...task(), projectId}, cookie, 409)
    assert.equal(over.data.code, 'STORAGE_LIMIT')
    await part(a.uploadId + '?offset=0', cookie, 'ab')
    await part(a.uploadId + '?offset=0', cookie, 'xy', 409)
    const resume = (await post('uploads', a, cookie)).data
    assert.equal(resume.offset, 2)
    assert.equal(resume.prefixHash, createHash('sha256').update('ab').digest('hex'))
    setOverride(user.id, projectId, null)
    await part(a.uploadId + '?offset=2', cookie, 'c', 403)
    setOverride(user.id, projectId, access)
    await part(a.uploadId + '?offset=2', cookie, 'c')
    await part(b.uploadId + '?offset=0', cookie, '123')
    const result = (await post('uploads/' + a.uploadId + '/finish', {}, cookie, 201)).data
    await post('uploads/' + b.uploadId + '/finish', {}, cookie, 201)
    assert.equal(spaceUsage(teamId).reserved, 0)
    assert.equal(one('SELECT count(*) n FROM folders').n, 2)
    assert.equal(one('SELECT count(DISTINCT folderId) n FROM assets').n, 1)
    assert.equal(one('SELECT name FROM assets WHERE id!=?', result.assetId).name, '现场 (2).txt')
    await post('uploads', {...task(), directory:'', projectId, assetId: result.assetId}, cookie, 403)
    const original = await fetch(base + 'media/' + result.versionId + '/original', {headers: {cookie}})
    assert.equal(original.status, 403)
  })

  await t.test('收集只在指定位置创建文件夹，任务绑定访客，取消后立即释放配额', async () => {
    run("UPDATE members SET role='owner' WHERE userId=?", user.id)
    run('UPDATE quotas SET limitBytes=100 WHERE teamId=?', teamId)
    const root = id()
    run('INSERT INTO folders(id,projectId,parentId,name,createdAt) VALUES(?,?,NULL,?,?)', root, projectId, '收件', Date.now())
    const link = await post('teams/' + teamId + '/shares', {mode:'collect', folderId:root, title:'投稿', projectId}, cookie)
    const token = link.data.token
    const query = '?share=' + token
    const first = await post('public/' + token + '/open', {})
    const second = await post('public/' + token + '/open', {})
    const data = {...task(), guest:'摄影师'}
    await post('uploads' + query, {...data, folderId:id()}, first.cookie, 403)
    await post('uploads' + query, data, first.cookie)
    await post('uploads' + query, data, second.cookie, 403)
    await post('uploads' + query, {...data, directory:'替换目标'}, first.cookie, 409)
    const created = await post('uploads/folders' + query, {guest:data.guest, directory:'拍摄/空目录'}, first.cookie)
    assert.deepEqual(created.data, {ok:true})
    assert.equal(one("SELECT count(*) n FROM folders WHERE parentId=? AND name='拍摄'", root).n, 1)
    assert.equal(spaceUsage(teamId).reserved, 3)
    const cancel = await fetch(base + 'uploads/' + data.uploadId + query, {method:'DELETE', headers:{cookie:first.cookie}})
    assert.equal(cancel.status, 200)
    assert.equal(spaceUsage(teamId).reserved, 0)
  })
})
