import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempDisposableSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import express, { type ErrorRequestHandler } from 'express'
import type { ApprovalItem, ReviewData, ShareLink, PublicShare } from '../shared/social.ts'

const fixture = mkdtempDisposableSync(join(tmpdir(), 'yingge-collab-'))
process.env.DATA_DIR = fixture.path
const { db, run, one } = await import('../server/core.ts')
const { register: auth } = await import('../server/auth.ts')
const { setupStorage } = await import('../server/storageConfig.ts')
const { register: teams } = await import('../server/teams.ts')
const { setExternal } = await import('../server/access.ts')
const { defaultAccess } = await import('../shared/types.ts')
const { register, visibleCommentCount } = await import('../server/social.ts')
const app = express()
app.use(express.json())
setupStorage()
auth(app)
teams(app)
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
setExternal('viewer', 'team', true)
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

test('私密项目按实际授权隔离讨论和审批，外部成员只见本人的票，撤权同步取消待审', async () => {
  const access = '/projects/project/access'
  await request(access, 'owner', 'PATCH', { private: true })
  const url = '/versions/v2'
  await request(url + '/review', 'editor', 'GET', undefined, 403)
  const rights = { ...defaultAccess('reviewer'), download: false }
  await request(access + '/viewer', 'owner', 'PATCH', { override: rights })
  await request(url + '/comments', 'owner', 'POST', { text: '内部草稿' })
  await request(url + '/comments', 'owner', 'POST', { text: '给全项目', visibility: 'project' })
  const privateId = one("SELECT id FROM comments WHERE text='内部草稿'").id
  await request(url + '/comments', 'viewer', 'POST', { text: '不应可见', parentId: privateId }, 404)
  await request(url + '/comments', 'viewer', 'POST', { text: '外部反馈' })
  const review: ReviewData = await (await request(url + '/review', 'viewer')).json()
  assert.deepEqual(review.comments.map(c => c.text), ['给全项目', '外部反馈'])
  assert.equal(visibleCommentCount('viewer', 'v2'), 2)
  assert.equal(visibleCommentCount('owner', 'v2'), 3)
  await request(url + '/approvals', 'owner', 'POST', { reviewerIds: ['editor'] }, 400)
  await request(url + '/approvals', 'owner', 'POST', { reviewerIds: ['owner'] })
  const approval = one("SELECT id FROM approvals WHERE versionId='v2'").id
  await request('/approvals/' + approval + '/decide', 'owner', 'POST', { decision: 'approved' })
  await request(url + '/approvals', 'owner', 'POST', { reviewerIds: ['owner', 'viewer'] })
  const rows: ApprovalItem[] = await (await request('/teams/team/approvals', 'viewer')).json()
  assert.equal(rows.length, 1)
  assert.equal(rows[0].canDecide, true)
  assert.deepEqual(rows[0].reviewers.map(r => r.id), ['viewer'])
  await request(access + '/viewer', 'owner', 'PATCH', { override: 'deny' })
  assert.equal(one('SELECT status FROM approvals WHERE id=?', rows[0].id).status, 'cancelled')
  assert.equal(one("SELECT approval FROM versions WHERE id='v2'").approval, 'approved')
  await request(url + '/review', 'viewer', 'GET', undefined, 403)
  assert.deepEqual(await (await request('/teams/team/approvals', 'viewer')).json(), [])
})

test('限定版本、独立访客水印和逐版反馈，移除分享权后旧访问凭证立即失效', async () => {
  const access = '/projects/project/access/editor'
  await request(access, 'owner', 'PATCH', { override: defaultAccess('editor') })
  const link: ShareLink = await (await request('/teams/team/shares', 'editor', 'POST', {
    title: '固定版本', mode: 'review', projectId: 'project', assetId: 'a', versionId: 'v1',
    allowFeedback: true, allowDownload: true, watermark: true,
  })).json()
  const url = '/public/' + link.token
  const visit = await request(url + '/open', '', 'POST', {})
  const cookie = visit.headers.get('set-cookie')!.split(';')[0]
  const data: PublicShare = await visit.json()
  assert.deepEqual(data.assets[0].versions.map(v => v.id), ['v1'])
  assert.equal(data.versionNumber, 1)
  assert.ok(data.watermarkText)
  const other = await request(url + '/open', '', 'POST', {})
  assert.notEqual((await other.json()).watermarkText, data.watermarkText)
  const query = '?share=' + link.token
  await request('/versions/v2/review' + query, cookie, 'GET', undefined, 404)
  const body = { guestName: '访客', decision: 'changes', note: '补一帧' }
  await request('/versions/v1/feedback' + query, cookie, 'POST', body)
  await request('/versions/v1/feedback' + query, cookie, 'POST', { ...body, decision: 'approved' })
  const feedback: ReviewData = await (await request('/versions/v1/review', 'editor')).json()
  assert.deepEqual(feedback.feedback.map(f => f.decision), ['approved'])
  assert.equal(one("SELECT approval FROM versions WHERE id='v1'").approval, 'none')
  const secondCookie = other.headers.get('set-cookie')!.split(';')[0]
  assert.deepEqual((await (await request('/versions/v1/review' + query, secondCookie)).json()).feedback, [])
  await request('/shares/' + link.id, 'editor', 'PATCH', { versionId: null, allVersions: true })
  const stack: PublicShare = await (await request(url, cookie)).json()
  assert.deepEqual(stack.assets[0].versions.map(v => v.id), ['v2', 'v1'])
  await request(access, 'owner', 'PATCH', { override: defaultAccess('viewer') })
  await request(url, cookie, 'GET', undefined, 410)
  await request('/versions/v1/review', 'editor', 'GET', undefined, 403)
  assert.equal(one('SELECT revoked FROM shares WHERE id=?', link.id).revoked, 1)
})
