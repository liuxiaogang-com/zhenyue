import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempDisposableSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import express, { type ErrorRequestHandler } from 'express'
import type { ReviewData } from '../shared/social.ts'

const fixture = mkdtempDisposableSync(join(tmpdir(), 'yingge-demo-seed-'))
process.env.DATA_DIR = fixture.path
const { db, one, all, run, tx } = await import('../server/core.ts')
const { register: auth } = await import('../server/auth.ts')
const { setupStorage } = await import('../server/storageConfig.ts')
const { fileSize, putFile } = await import('../server/storageFiles.ts')
const { register: social } = await import('../server/social.ts')
const { register: inbox } = await import('../server/inbox.ts')
const { register: media, purgeVersion } = await import('../server/media.ts')
const { setExternal, projectScope } = await import('../server/access.ts')
const { demoUsage } = await import('../server/demo-policy.ts')
const { seedDemo } = await import('../server/demo-seed.ts')
const app = express()
app.use(express.json())
setupStorage()
auth(app)
social(app)
inbox(app)
media(app)
const errors: ErrorRequestHandler = (error, _req, res, _next) => {
  res.status(error.status ?? 500).json({ message: error.message })
}
app.use(errors)
const server = app.listen(0, '127.0.0.1')
await once(server, 'listening')
after(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()))
  db.close()
  fixture.remove()
})
const address = server.address()
assert(address && typeof address !== 'string')
const base = 'http://127.0.0.1:' + address.port + '/api'
const expiresAt = Date.now() + 3600000
run("INSERT INTO demoPolicy(id,token,enabled) VALUES(1,'test',1)")

function create(team: string) {
  const users = {owner: team + '-owner', editor: team + '-editor', external: team + '-external'}
  return tx(() => {
    run('INSERT INTO teams VALUES(?,?,0)', team, team)
    run('INSERT INTO demoSpaces(teamId,createdAt,expiresAt) VALUES(?,?,?)', team, Date.now(), expiresAt)
    for (const [slot, user] of Object.entries(users)) {
      run('INSERT INTO users(id,name,createdAt) VALUES(?,?,0)', user, user)
      run('INSERT INTO members VALUES(?,?,?,0)', team, user, slot === 'external' ? 'viewer' : slot)
      run('INSERT INTO demoUsers(userId,teamId,slot) VALUES(?,?,?)', user, team, slot)
      run('INSERT INTO authSessions VALUES(?,?,?)', createHash('sha256').update(user).digest('hex'), user, expiresAt)
    }
    setExternal(users.external, team, true)
    return { ...seedDemo(team, users), ...users }
  })
}

async function request(path: string, who: string, body?: unknown, status = 200) {
  const response = await fetch(base + path, {
    method: body ? 'POST' : 'GET', body: JSON.stringify(body),
    headers: {cookie: 'yg_sid=' + who, 'Content-Type': 'application/json'}
  })
  const data = await response.json()
  assert.equal(response.status, status, data.message)
  return data
}

test('三个角色进入真实项目，审批、访客链接和协作提醒闭环，按身份隔离', async () => {
  const space = create('first')
  assert.equal(projectScope(space.owner, 'first').length, 3)
  assert.equal(projectScope(space.editor, 'first').length, 2)
  assert.deepEqual(projectScope(space.external, 'first'), [space.projectId])
  assert.equal(one('SELECT count(*) n FROM assets').n, 10)
  assert.equal(one("SELECT count(*) n FROM versions WHERE status='ready'").n, 11)
  assert.equal(demoUsage('first').bytes, 0)
  assert.equal(demoUsage('first').files, 0)
  const v2 = one('SELECT id FROM versions WHERE assetId=? AND number=2', space.assetId).id
  const review = '/versions/' + v2 + '/review'
  const owner: ReviewData = await request(review, space.owner)
  const visitor: ReviewData = await request(review, space.external)
  assert(owner.comments.some(row => row.visibility === 'internal'))
  assert(visitor.comments.some(row => row.parentId))
  assert(visitor.comments.some(row => row.drawing.length && row.endTime))
  assert(visitor.comments.every(row => row.visibility === 'project'))
  assert.equal(visitor.approvals.length, 0)
  assert(owner.approvals[0].canDecide)
  const alerts = await request('/teams/first/inbox', space.owner)
  assert(alerts.items.some((item: {kind: string}) => item.kind === 'request'))
  await request('/approvals/' + owner.approvals[0].id + '/decide', space.owner, {decision: 'approved'})
  assert.equal(one('SELECT approval FROM versions WHERE id=?', v2).approval, 'approved')
  const links = all('SELECT token,mode,expiresAt FROM shares')
  assert.equal(links.length, 2)
  for (const link of links) {
    assert.equal(link.expiresAt, expiresAt)
    const result = await request('/public/' + link.token + '/open', '', {})
    if (link.mode === 'review') assert.deepEqual(result.assets[0].versions.map((v: {id: string}) => v.id), [v2])
    else assert.deepEqual(result.assets, [])
  }
})

test('不同体验空间共用只读样片，预览可分段读取且删除不会影响其他空间', async () => {
  const left = create('left')
  const right = create('right')
  const v2 = one('SELECT id FROM versions WHERE assetId=? AND number=2', left.assetId).id
  await request('/versions/' + v2 + '/review', right.owner, undefined, 403)
  for (const { objectKey } of all('SELECT DISTINCT objectKey FROM media_outputs'))
    assert(await fileSize('sample', objectKey) > 0)
  for (const key of ['index.json', 'previews.json', '../package.json', 'previews/horizon.mp4/../thumb.jpg'])
    await assert.rejects(fileSize('sample', key), {status: 404})
  await assert.rejects(putFile('sample', 'horizon.mp4', join(fixture.path, 'absent')), {status: 403})
  const original = await fileSize('sample', 'horizon.mp4')
  await purgeVersion(v2)
  run('DELETE FROM versions WHERE id=?', v2)
  assert.equal(await fileSize('sample', 'horizon.mp4'), original)
  const version = one('SELECT id FROM versions WHERE assetId=? AND number=2', right.assetId).id
  const res = await fetch(base + '/media/' + version + '/720p', {headers: {cookie: 'yg_sid=' + right.external, Range: 'bytes=0-15'}})
  assert.equal(res.status, 206)
  assert.equal((await res.arrayBuffer()).byteLength, 16)
  await request('/media/' + version + '/original', right.external, undefined, 403)
})
