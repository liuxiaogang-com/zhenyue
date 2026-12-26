import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempDisposableSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import express, { type ErrorRequestHandler } from 'express'
import { defaultAccess } from '../shared/types.ts'
import type { ProjectAccess, ProjectSummary, TeamInvite } from '../shared/teams.ts'

const fixture = mkdtempDisposableSync(join(tmpdir(), 'yingge-members-'))
process.env.DATA_DIR = fixture.path
const { db, run } = await import('../server/core.ts')
const { accessFor, overrideFor } = await import('../server/access.ts')
const app = express()
app.use(express.json())
for (const mod of [await import('../server/auth.ts'), await import('../server/teams.ts'), await import('../server/social.ts')]) mod.register(app)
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
assert(address && typeof address !== 'string')
const api = 'http://127.0.0.1:' + address.port + '/api'
for (const id of ['owner', 'admin', 'editor', 'guest', 'other']) {
  run('INSERT INTO users(id,name,createdAt) VALUES(?,?,0)', id, id)
  run('INSERT INTO authSessions VALUES(?,?,?)', createHash('sha256').update(id).digest('hex'), id, Date.now() + 60000)
}
for (const team of ['north', 'south']) {
  run('INSERT INTO teams VALUES(?,?,0)', team, team)
  for (const role of ['owner', 'admin', 'editor']) run('INSERT INTO members VALUES(?,?,?,0)', team, role, role)
  for (const suffix of ['1', '2']) run("INSERT INTO projects VALUES(?,?,?,'blue',0,0)", team + suffix, team, team + suffix)
}
async function request(path: string, who: string, method = 'GET', body?: unknown, status = 200) {
  const res = await fetch(api + path, {
    method, headers: { cookie: 'yg_sid=' + who, 'Content-Type': 'application/json' }, body: JSON.stringify(body)
  })
  const data = await res.json()
  assert.equal(res.status, status, method + ' ' + path + ' ' + (data.message ?? ''))
  return data
}

test('项目邀请只能使用一次，不能越权、跨团队、复用已撤销或失权邀请', async () => {
  const path = '/teams/north/invites'
  const args = { days: 1, role: 'viewer', external: true, projectId: 'north1', permissions: defaultAccess('viewer') }
  const invite = (): Promise<TeamInvite> => request(path, 'admin', 'POST', args, 201)
  await request(path, 'admin', 'POST', { ...args, projectId: 'south1' }, 404)
  await request(path, 'admin', 'POST', { ...args, permissions: defaultAccess('editor') }, 400)
  await request(path, 'editor', 'POST', args, 403)
  const link = await invite()
  const preview = await request('/invite/' + link.token, 'guest')
  assert.equal(preview.external, true)
  assert.equal(preview.projectName, 'north1')
  await request('/invite/' + link.token, 'guest', 'POST', {})
  await request('/invite/' + link.token, 'other', 'POST', {}, 410)
  assert.deepEqual(accessFor('guest', 'north1'), defaultAccess('viewer'))
  assert.equal(accessFor('guest', 'north2').view, false)
  await request('/teams', 'guest', 'POST', { name: '外部新建' }, 403)
  await request('/teams/north/activity', 'guest', 'GET', undefined, 403)
  await request('/teams/north/members', 'guest', 'GET', undefined, 403)
  const revoked = await invite()
  await request(path + '/' + revoked.id, 'owner', 'DELETE')
  await request('/invite/' + revoked.token, 'other', 'GET', undefined, 410)
  const expired = await invite()
  await request('/teams/north/members/admin', 'owner', 'PATCH', { role: 'editor' })
  await request('/invite/' + expired.token, 'other', 'GET', undefined, 410)
  await request('/projects/north1/access/guest', 'owner', 'PATCH', { override: 'deny' })
  assert.deepEqual(await request('/teams', 'guest'), [])
})

test('私密项目权限可覆盖、拒绝、继承，切换内外身份时清除旧授权并隔离归档项目', async () => {
  const url = '/projects/south1/access'
  const member = '/teams/south/members/editor'
  await request(url, 'editor', 'PATCH', { private: true }, 403)
  await request(url, 'owner', 'PATCH', { private: true })
  assert.equal(accessFor('editor', 'south1').view, false)
  await request(url + '/editor', 'owner', 'PATCH', { override: defaultAccess('reviewer') })
  const project: ProjectAccess = await request(url, 'admin')
  assert.equal(project.private, true)
  assert.deepEqual(project.members.find(m => m.id === 'editor')?.effective, defaultAccess('reviewer'))
  await request(url + '/editor', 'owner', 'PATCH', { override: 'deny' })
  await request(url, 'owner', 'PATCH', { private: false })
  assert.equal(accessFor('editor', 'south1').view, false)
  await request(url + '/editor', 'admin', 'PATCH', { override: 'inherit' })
  assert.equal(accessFor('editor', 'south1').share, true)
  await request('/projects/south2/access/editor', 'admin', 'PATCH', { override: defaultAccess('editor') })
  run("UPDATE projects SET archived=1 WHERE id='south2'")
  await request(member, 'admin', 'PATCH', { external: true }, 400)
  assert.equal(accessFor('editor', 'south1').download, true)
  await request(member, 'admin', 'PATCH', { external: true, projectId: 'south1', permissions: defaultAccess('viewer') })
  assert.equal(overrideFor('editor', 'south2'), null)
  run("UPDATE projects SET archived=0 WHERE id='south2'")
  assert.equal(accessFor('editor', 'south2').view, false)
  await request(member, 'admin', 'PATCH', { external: false, role: 'reviewer' })
  const list: ProjectSummary[] = await request(member + '/projects', 'owner')
  assert.equal(list.find(p => p.projectId === 'south1')?.effective.download, false)
  assert.equal(list.find(p => p.projectId === 'south2')?.effective.download, true)
  await request(member, 'admin', 'DELETE')
  assert.equal(accessFor('editor', 'south1').view, false)
  assert.equal(overrideFor('editor', 'south1'), null)
})
