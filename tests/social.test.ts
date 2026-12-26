import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempDisposableSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import express, { type ErrorRequestHandler } from 'express'
import type { ReviewData, ShareLink, PublicShare } from '../shared/social.ts'

const fixture = mkdtempDisposableSync(join(tmpdir(), 'yingge-review-'))
process.env.DATA_DIR = fixture.path
const { db, run, one } = await import('../server/core.ts')
const { register: auth } = await import('../server/auth.ts')
const { setupStorage } = await import('../server/storageConfig.ts')
const { register } = await import('../server/social.ts')
const app = express()
app.use(express.json())
setupStorage()
auth(app)
register(app)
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

run("INSERT INTO teams VALUES('team','测试',0)")
for (const role of ['owner', 'reviewer', 'viewer', 'editor']) {
  run('INSERT INTO users(id,name,createdAt) VALUES(?,?,0)', role, role)
  run("INSERT INTO members VALUES('team',?,?,0)", role, role)
  run('INSERT INTO authSessions VALUES(?,?,?)', createHash('sha256').update(role).digest('hex'), role, Date.now() + 60000)
}
run("INSERT INTO projects VALUES('project','team','山','blue',0,0)")
run("INSERT INTO folders VALUES('shots','project',NULL,'样片',0,NULL)")
run("INSERT INTO folders VALUES('nested','project','shots','花絮',0,NULL)")
run("INSERT INTO assets(id,projectId,folderId,name,createdAt) VALUES('a','project','nested','山.mp4',0)")
run("INSERT INTO assets(id,projectId,name,createdAt) VALUES('b','project','海.mp4',0)")
for (const [id, asset, version] of [['v1', 'a', 1], ['v2', 'a', 2], ['v3', 'b', 1]] as const) {
  run(`INSERT INTO versions(id,assetId,number,name,size,mime,kind,createdAt,storageKey,duration)
    VALUES(?,?,?,'原始名称',42,'video/mp4','video',0,'private',20)`, id, asset, version)
}

async function request(path: string, who: string, method = 'GET', body?: unknown, status = 200) {
  const cookie = who.includes('=') || !who ? who : 'yg_sid=' + who
  const res = await fetch(root + path, {
    method, headers: { cookie, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  })
  assert.equal(res.status, status, method + ' ' + path)
  return res
}

test('访客只能访问本链接最新版本，团队回复可见，内部讨论隔离，撤销即时生效', async () => {
  const link: ShareLink = await (await request('/teams/team/shares', 'owner', 'POST', {
    title: '样片审阅', mode: 'review', projectId: 'project', folderId: 'shots', password: '8654', allowComment: true,
  })).json()
  const open = '/public/' + link.token + '/open'
  await request(open, '', 'POST', {}, 403)
  const response = await request(open, '', 'POST', { password: '8654' })
  const cookie = response.headers.get('set-cookie')!.split(';')[0]
  const data: PublicShare = await response.json()
  assert.deepEqual(data.assets.map(a => a.versions.map(v => v.id)), [['v2']])
  assert.equal('storageKey' in data.assets[0].versions[0], false)
  const query = '?share=' + link.token
  await request('/versions/v1/review' + query, cookie, 'GET', undefined, 404)
  await request('/versions/v3/review' + query, cookie, 'GET', undefined, 403)
  await request('/versions/v2/comments', 'owner', 'POST', { text: '内部意见' })
  await request('/versions/v2/comments' + query, cookie, 'POST', {
    text: '请调整', guestName: '客户', time: 3, endTime: 5, drawing: [{ color: '#ffaa00', points: [[0.5, 0.3]] }],
  })
  const review: ReviewData = await (await request('/versions/v2/review' + query, cookie)).json()
  assert.deepEqual(review.comments.map(c => c.text), ['请调整'])
  assert.deepEqual(review.approvals, [])
  await request('/versions/v2/comments', 'owner', 'POST', { text: '收到', parentId: review.comments[0].id })
  const updated: ReviewData = await (await request('/versions/v2/review' + query, cookie)).json()
  assert.equal(updated.comments[1].text, '收到')
  assert.equal(updated.comments[1].authorId, null)
  await request('/shares/' + link.id, 'owner', 'DELETE')
  await request('/versions/v2/review' + query, cookie, 'GET', undefined, 410)
})

test('多人审批要求全员同意，防止越权和重复，退回与撤销只改变指定版本', async () => {
  const send = () => request('/versions/v2/approvals', 'owner', 'POST', { reviewerIds: ['reviewer', 'editor'] })
  const decision = (who: string, vote: string, status = 200) => {
    const pending = one("SELECT id FROM approvals WHERE versionId='v2' AND status='pending'")
    return request('/approvals/' + pending.id + '/decide', who, 'POST', { decision: vote }, status)
  }
  const state = () => one("SELECT approval FROM versions WHERE id='v2'").approval
  await send()
  await decision('viewer', 'approved', 403)
  await decision('reviewer', 'approved')
  assert.equal(state(), 'pending')
  await decision('reviewer', 'approved', 403)
  await decision('editor', 'approved')
  assert.equal(state(), 'approved')
  await send()
  await decision('reviewer', 'changes')
  assert.equal(state(), 'changes')
  await send()
  await decision('owner', 'cancelled')
  assert.equal(state(), 'changes')
  assert.equal(one("SELECT approval FROM versions WHERE id='v1'").approval, 'none')
})
