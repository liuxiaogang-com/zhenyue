import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempDisposableSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import express, { type ErrorRequestHandler } from 'express'
import { defaultAccess } from '../shared/types.ts'

const fixture = mkdtempDisposableSync(join(tmpdir(), 'yingge-inbox-'))
process.env.DATA_DIR = fixture.path
const { db, one, run } = await import('../server/core.ts')
const { register: auth } = await import('../server/auth.ts')
const { setupStorage } = await import('../server/storageConfig.ts')
const { register: social } = await import('../server/social.ts')
const { register } = await import('../server/inbox.ts')
const { setOverride, setExternal, setPrivate } = await import('../server/access.ts')
const app = express()
app.use(express.json())
setupStorage()
auth(app)
social(app)
register(app)
const errors: ErrorRequestHandler = (error, _req, res, _next) => {
  res.status(error.status ?? 500).json({message: error.message})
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

async function request(user: string, path: string, body?: unknown, status = 200) {
  const res = await fetch(root + path, {
    method: body ? 'POST' : 'GET',
    headers: {cookie: 'yg_sid=' + user, 'Content-Type': 'application/json'}, body: JSON.stringify(body)
  })
  const data = await res.json()
  assert.equal(res.status, status, path + ' ' + JSON.stringify(data))
  return data
}
function version(id: string, asset: string, number: number, user: string) {
  run(`INSERT INTO versions(id,assetId,number,name,size,mime,kind,createdAt,storageKey,createdBy)
    VALUES(?,?,?,'样片',48,'video/mp4','video',?,'private',?)`, id, asset, number, Date.now(), user)
}
function workspace(team: string, author: string, reviewer: string) {
  run('INSERT INTO teams VALUES(?,?,0)', team, team)
  for (const user of [author, reviewer]) {
    run('INSERT INTO users(id,name,createdAt) VALUES(?,?,0)', user, user)
    run('INSERT INTO members VALUES(?,?,?,0)', team, user, user === author ? 'editor' : 'reviewer')
    run('INSERT INTO authSessions VALUES(?,?,?)', createHash('sha256').update(user).digest('hex'), user, Date.now() + 60000)
  }
  run("INSERT INTO projects VALUES(?,?,'外景','blue',0,0)", team, team)
  run("INSERT INTO folders VALUES(?,?,NULL,'初剪',0,NULL)", team, team)
  run("INSERT INTO assets(id,projectId,folderId,name,createdAt,createdBy) VALUES(?,?,?,'山.mp4',0,?)", team, team, team, author)
  version(team, team, 1, author)
  return '/teams/' + team + '/inbox'
}

test('仅本人收到待审批，点击已读幂等，审批结束后转为发起人的结果通知', async () => {
  const path = workspace('a', 'author', 'critic')
  await request('author', '/versions/a/approvals', {reviewerIds: ['critic'], note: '请审阅'})
  const id = one("SELECT id FROM approvals WHERE versionId='a'").id
  assert.equal((await request('author', path)).unread, 0)
  const read = {id: 'request:' + id}
  const pending = await request('critic', path)
  assert.equal(pending.unread, 1)
  assert.equal(pending.items[0].versionId, 'a')
  await request('author', path + '/read', read, 404)
  await request('critic', path + '/read', read)
  await request('critic', path + '/read', read)
  assert.equal((await request('critic', path + '?summary=1')).unread, 0)
  await request('critic', '/approvals/' + id + '/decide', {decision: 'changes', note: '再剪一秒'})
  assert.equal((await request('critic', path)).total, 0)
  const result = await request('author', path)
  assert.equal(result.items[0].kind, 'changes')
  assert.equal(result.items[0].snippet, '再剪一秒')
  await request('author', path + '/read', {through: result.asOf})
  assert.equal((await request('author', path)).unread, 0)
})

test('仅显示当前身份可见的项目讨论与版本，归档、回收、撤权时移除对应消息与角标', async () => {
  const path = workspace('b', 'editor', 'artist')
  const comments = '/versions/b/comments'
  await request('artist', comments, {text: '内部备注'})
  await request('artist', comments, {text: '公开意见', visibility: 'project'})
  await request('editor', comments, {text: '内部问题'})
  const parentId = one("SELECT id FROM comments WHERE text='内部问题'").id
  await request('artist', comments, {text: '内部回复', parentId})
  version('next', 'b', 2, 'artist')
  const original = await request('editor', path)
  assert.equal(original.total, 3)
  assert.deepEqual(original.items.map((row: {kind: string}) => row.kind).sort(), ['comment', 'reply', 'version'])
  const receipt = {id: 'version:next'}
  run("UPDATE folders SET deletedAt=1 WHERE id='b'")
  assert.equal((await request('editor', path)).unread, 0)
  run("UPDATE folders SET deletedAt=NULL WHERE id='b'")
  run("UPDATE projects SET archived=1 WHERE id='b'")
  assert.equal((await request('editor', path)).total, 0)
  run("UPDATE projects SET archived=0 WHERE id='b'")
  setPrivate('b', true)
  assert.equal((await request('editor', path)).total, 0)
  run("UPDATE members SET role='viewer' WHERE userId='editor'")
  setExternal('editor', 'b', true)
  setOverride('editor', 'b', defaultAccess('viewer'))
  const current = await request('editor', path)
  assert.equal(current.total, 1)
  assert.equal(current.items[0].id, receipt.id)
  assert.equal(current.items[0].actor, null)
  setOverride('editor', 'b', defaultAccess('reviewer'))
  assert.equal((await request('editor', path)).total, 2)
  setOverride('editor', 'b', null)
  assert.equal((await request('editor', path + '?summary=1')).unread, 0)
  await request('editor', path + '/read', receipt, 404)
  run("DELETE FROM members WHERE userId='editor'")
  await request('editor', path, undefined, 403)
})
