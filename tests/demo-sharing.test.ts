import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempDisposableSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import express, { type ErrorRequestHandler } from 'express'
import type { ShareLink } from '../shared/social.ts'

const fixture = mkdtempDisposableSync(join(tmpdir(), 'yingge-demo-sharing-'))
process.env.DATA_DIR = fixture.path
process.env.PUBLIC_DEMO = '1'
const { db, run, one } = await import('../server/core.ts')
const { register: auth } = await import('../server/auth.ts')
const { setupStorage } = await import('../server/storageConfig.ts')
const { register } = await import('../server/social.ts')
const { register: media } = await import('../server/media.ts')
const { register: downloads } = await import('../server/download.ts')
const { putFile } = await import('../server/storage.ts')
const app = express()
app.use(express.json())
setupStorage()
auth(app)
register(app)
media(app)
downloads(app)
const errors: ErrorRequestHandler = (error, _req, res, _next) => {
  res.status(error.status ?? 500).json({ message: error.message, code: error.code })
}
app.use(errors)
const server = app.listen(0, '127.0.0.1')
await new Promise<void>(resolve => server.once('listening', resolve))
after(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()))
  db.close()
  fixture.remove()
})
const address = server.address()
assert.ok(address && typeof address !== 'string')
const root = 'http://127.0.0.1:' + address.port + '/api'

const deadline = Date.now() + 3600_000
run("INSERT INTO demoPolicy(id,token,enabled) VALUES (1,'fixture',1)")
for (const key of ['trial','full','normal']) {
  run('INSERT INTO teams VALUES(?,?,0)', key, key)
  run('INSERT INTO users(id,name,createdAt) VALUES(?,?,0)', key, key)
  run("INSERT INTO members VALUES(?,?,'owner',0)", key, key)
  run('INSERT INTO authSessions VALUES(?,?,?)', createHash('sha256').update(key).digest('hex'), key, deadline)
  run("INSERT INTO projects VALUES(?,?,?,'blue',0,0)", key, key, key)
  if (key !== 'normal') {
    run('INSERT INTO demoSpaces(teamId,createdAt,expiresAt) VALUES(?,0,?)', key, deadline)
    run("INSERT INTO demoUsers VALUES(?,?,'owner')", key, key)
  }
  run("INSERT INTO assets(id,projectId,name,createdAt) VALUES(?,?,'样片',0)", key, key)
  const file = join(fixture.path, key)
  writeFileSync(file, 'abc')
  await putFile('local', key, file)
  run(`INSERT INTO versions(id,assetId,number,name,size,mime,kind,createdAt,storageKey,status)
    VALUES(?,?,1,'样片',3,'text/plain','file',0,?,'ready')`, key, key, JSON.stringify(['local',key]))
}

async function request(path: string, who: string, method = 'GET', body?: unknown, status = 200) {
  const cookie = who.includes('=') || !who ? who : 'yg_sid=' + who
  const res = await fetch(root + path, {
    method, headers: { cookie, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  })
  assert.equal(res.status, status, method + ' ' + path)
  return res
}


run("INSERT INTO users(id,name,createdAt) VALUES('second','剪辑师',0)")
run("INSERT INTO members VALUES('trial','second','editor',0)")
run("INSERT INTO demoUsers VALUES('second','trial','editor')")
run("INSERT INTO authSessions VALUES(?,'second',?)", createHash('sha256').update('second').digest('hex'), deadline)

async function create(mode: 'review'|'collect') {
  const result = await request('/teams/trial/shares', 'trial', 'POST', {
    title: '试用', projectId: 'trial', mode, allowComment: true, allowFeedback: true, allowDownload: true,
  })
  const { token }: ShareLink = await result.json()
  const path = '/public/' + token
  const opened = await request(path + '/open', 'trial', 'POST', {})
  assert.equal((await opened.json()).publicDemo, true)
  const cookie = opened.headers.get('set-cookie')!.split(';')[0]
  return { path, token, query: '?share=' + token, cookie, owner: 'yg_sid=trial; ' + cookie }
}

test('独立演示站的链接及 ZIP 票据只接受当前体验空间的登录会话和相符的访客身份', async () => {
  const link = await create('review')
  for (const who of ['', 'full', 'normal']) {
    const denied = await request(link.path + '/open', who, 'POST', {}, 403)
    assert.equal((await denied.json()).code, 'DEMO_SHARE_RESTRICTED')
    assert.equal(denied.headers.has('set-cookie'), false)
  }
  const other = await request(link.path + '/open', 'second', 'POST', {})
  const ownCookie = other.headers.get('set-cookie')!.split(';')[0]
  const peer = 'yg_sid=second; ' + ownCookie
  await request(link.path, peer)
  const mediaPath = '/media/trial/original' + link.query
  assert.equal(await (await request(mediaPath, link.owner)).text(), 'abc')
  const {ticket} = await (await request('/downloads', link.owner, 'POST', {share: link.token})).json()
  const download = '/downloads/' + ticket
  for (const who of [link.cookie, 'yg_sid=full; ' + link.cookie, 'yg_sid=second; ' + link.cookie]) {
    await request(link.path, who, 'GET', undefined, 403)
    await request('/versions/trial/review' + link.query, who, 'GET', undefined, 403)
    await request('/versions/trial/comments' + link.query, who, 'POST', {guestName:'甲', text:'反馈'}, 403)
    await request('/versions/trial/feedback' + link.query, who, 'POST', {guestName:'甲', decision:'approved'}, 403)
    await request(mediaPath, who, 'GET', undefined, 403)
    await request('/downloads', who, 'POST', {share:link.token}, 403)
    await request(download, who, 'GET', undefined, 403)
  }
  await request(download, peer, 'GET', undefined, 403)
  const response = await request(download, link.owner)
  assert.equal(response.headers.get('content-type'), 'application/zip')
  assert.ok((await response.arrayBuffer()).byteLength > 0)
})

test('演示收集页拒绝匿名、跨空间和已退出会话继续上传', async () => {
  const link = await create('collect')
  const task = { name: 'a.jpg', size: 3, guest: '作者', uploadId: 'b'.repeat(32) }
  const uploads = '/uploads' + link.query
  await request(uploads, link.owner, 'POST', task)
  const file = '/uploads/' + task.uploadId
  for (const who of [link.cookie, 'yg_sid=full; ' + link.cookie]) {
    await request(uploads, who, 'POST', task, 403)
    await request('/uploads/folders' + link.query, who, 'POST', {guest:'作者',directory:'剪辑'}, 403)
    await request(file + '/finish' + link.query, who, 'POST', {}, 403)
    await request(file + link.query, who, 'DELETE', undefined, 403)
  }
  await request('/logout', 'trial', 'POST', {})
  const part = await fetch(root + file + link.query + '&offset=0', {
    method:'PUT', body:'abc', headers:{cookie:link.owner,'Content-Type':'application/octet-stream'}
  })
  assert.equal(part.status, 403)
  assert.equal(one('SELECT offset FROM uploads WHERE id=?',task.uploadId).offset, 0)
  await request(link.path + '/open', link.owner, 'POST', {}, 403)
})
