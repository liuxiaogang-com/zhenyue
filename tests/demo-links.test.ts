import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempDisposableSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import express, { type ErrorRequestHandler } from 'express'
import type { ShareLink } from '../shared/social.ts'

const fixture = mkdtempDisposableSync(join(tmpdir(), 'yingge-demo-links-'))
process.env.DATA_DIR = fixture.path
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
  res.status(error.status ?? 500).json({ message: error.message })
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

async function link(team: string, mode = 'review') {
  const response = await request('/teams/' + team + '/shares', team, 'POST', {
    title: '受控外链', projectId: team, mode, allowComment: true, allowFeedback: true, allowDownload: true,
    expiresAt: mode === 'review' ? deadline + 3600_000 : null,
  })
  const result: ShareLink = await response.json()
  const open = await request('/public/' + result.token + '/open', '', 'POST', {})
  const cookie = open.headers.get('set-cookie')!.split(';')[0]
  const query = '?share=' + result.token
  return { ...result, cookie, query }
}

test('体验链接受空间期限限制，停用后已有访客、上传任务与下载票据无法继续使用', async () => {
  const review = await link('trial')
  const collect = await link('trial','collect')
  assert.equal((await (await request('/public/' + collect.token, collect.cookie)).json()).maxFileBytes, 256 * 1024 ** 2)
  assert.equal(review.expiresAt, deadline)
  assert.equal(collect.expiresAt, deadline)
  const patch = async (expiresAt: number | null) =>
    (await request('/shares/' + review.id, 'trial', 'PATCH', { expiresAt })).json()
  assert.equal((await patch(deadline - 20000)).expiresAt, deadline - 20000)
  assert.equal((await patch(null)).expiresAt, deadline)
  const shortened = deadline - 10000
  run("UPDATE demoSpaces SET expiresAt=? WHERE teamId='trial'", shortened)
  const publicUrl = '/public/' + review.token
  assert.equal((await (await request(publicUrl,review.cookie)).json()).expiresAt, shortened)
  const tickets = await request('/downloads', review.cookie, 'POST', {share: review.token})
  const { ticket } = await tickets.json()
  const task = { name: '样片.mp4', size: 3, guest: '访客', uploadId: 'a'.repeat(32) }
  await request('/uploads' + collect.query, collect.cookie, 'POST', task)
  run('UPDATE demoPolicy SET enabled=0')
  await request(publicUrl, review.cookie, 'GET', undefined, 410)
  await request('/versions/trial/comments' + review.query, review.cookie, 'POST', {guestName:'甲',text:'意见'},410)
  await request('/versions/trial/feedback' + review.query, review.cookie, 'POST', {guestName:'乙',decision:'approved'},410)
  await request('/media/trial/original' + review.query, review.cookie, 'GET', undefined, 410)
  await request('/downloads/' + ticket, review.cookie, 'GET', undefined, 410)
  await request('/uploads' + collect.query, collect.cookie, 'POST', task, 410)
  await request('/uploads/' + task.uploadId + '/finish' + collect.query, collect.cookie, 'POST', {}, 410)
  run('UPDATE demoPolicy SET enabled=1')
  run("UPDATE demoSpaces SET closing=1 WHERE teamId='trial'")
  await request('/versions/trial/review' + review.query, review.cookie, 'GET', undefined, 410)
  run("UPDATE demoSpaces SET closing=0,expiresAt=1 WHERE teamId='trial'")
  await request('/public/' + collect.token + '/open', '', 'POST', {}, 410)
  await request('/teams/trial/shares', 'trial', 'POST', {title:'新链接',projectId:'trial',mode:'review'}, 401)
})

test('体验空间限制链接和讨论总量，普通团队仍可长期分享', async () => {
  run('UPDATE demoPolicy SET enabled=1')
  const review = await link('full')
  db.exec(`
    WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<99)
    INSERT INTO shares(id,token,title,projectId,mode,allowComment,allowDownload,authKey,creatorId,createdAt)
      SELECT 's'||i,'key'||i,'外链','full','collect',0,0,'test','full',0 FROM n;
    WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<2000)
    INSERT INTO comments(id,versionId,authorName,text,createdAt) SELECT 'c'||i,'full','甲','意见',0 FROM n;
    WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<500)
    INSERT INTO approvals(id,versionId,creatorId,createdAt,status) SELECT 'a'||i,'full','full',0,'approved' FROM n;
    WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<1000)
    INSERT INTO share_feedback(id,shareId,versionId,guestId,guestName,decision,note,createdAt)
      SELECT 'f'||i,(SELECT id FROM shares WHERE projectId='full' AND mode='review'),
        'full','guest'||i,'访客','changes','意见',0 FROM n;
  `)
  await request('/teams/full/shares', 'full', 'POST', {title:'新链接',projectId:'full',mode:'review'},429)
  await request('/versions/full/comments', 'full', 'POST', {text:'意见'},429)
  await request('/versions/full/feedback' + review.query, review.cookie,'POST',{guestName:'甲',decision:'approved'},429)
  await request('/versions/full/approvals', 'full', 'POST', {reviewerIds:['full']},429)
  assert.equal(one("SELECT count(*) n FROM shares WHERE projectId='full'").n, 100)
  run('UPDATE demoPolicy SET enabled=0')
  const normal = await link('normal','collect')
  assert.equal(normal.expiresAt, null)
  await request('/versions/normal/comments', 'normal', 'POST', {text:'意见'})
  await request('/versions/normal/approvals', 'normal', 'POST', {reviewerIds:['normal']})
})
