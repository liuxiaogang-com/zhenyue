import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { mkdtempDisposableSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import express, { type ErrorRequestHandler } from 'express'

const fixture = mkdtempDisposableSync(join(tmpdir(), 'yingge-trial-auth-'))
process.env.DATA_DIR = fixture.path
process.env.REGISTRATION = 'open'
const { db, run, one } = await import('../server/core.ts')
const app = express()
app.use(express.json())
for (const mod of [await import('../server/auth.ts'), await import('../server/teams.ts')]) mod.register(app)
const errors: ErrorRequestHandler = (error, _req, res, _next) => res.status(error.status || 500).json({ message: error.message })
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
const now = Date.now()
const expiresAt = now + 3600000
run("INSERT INTO demoPolicy(id,token,enabled) VALUES(1,'test',1)")
for (const id of ['real', 'trial', 'second']) {
  run('INSERT INTO teams VALUES(?,?,?)', id, id, now)
  run('INSERT INTO users(id,name,createdAt) VALUES(?,?,?)', id, id, now)
  run("INSERT INTO members VALUES(?,?,'owner',?)", id, id, now)
  run('INSERT INTO authSessions VALUES(?,?,?)', createHash('sha256').update(id).digest('hex'), id, expiresAt)
  if (id !== 'real') {
    run('INSERT INTO demoSpaces(teamId,createdAt,expiresAt) VALUES(?,?,?)', id, now, expiresAt)
    run("INSERT INTO demoUsers VALUES(?,?,'owner')", id, id)
  }
}
async function request(path: string, who = '', body?: unknown, expected = 200) {
  const res = await fetch(api + path, {
    method: body ? 'POST' : 'GET', headers: { cookie: 'yg_sid=' + who, 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  })
  const data = await res.json()
  assert.equal(res.status, expected, path + ' ' + (data.message ?? ''))
  return { data, token: res.headers.get('set-cookie')?.split(';')[0].split('=')[1] }
}
async function invitation(team: string) {
  return (await request('/teams/' + team + '/invites', team, { days: 30, role: 'reviewer' }, 201)).data.token
}

test('体验邀请仅可署名加入，不覆盖已登录账号，不接受跨空间或任何正式注册路径', async () => {
  const invite = await invitation('trial')
  const token = '/invite/' + invite
  const preview = await request(token)
  assert.equal(preview.data.trial, true)
  assert.equal(preview.data.expiresAt, expiresAt)
  await request('/teams', 'trial', { name: '额外团队' }, 403)
  await request('/demo/join', 'real', { invite, name: '测试' }, 403)
  assert.equal((await request('/me', 'real')).data.user.id, 'real')
  await request(token, 'real', {}, 403)
  await request(token, 'second', {}, 403)
  const real = await invitation('real')
  await request('/invite/' + real, 'trial', {}, 403)
  await request('/demo/join', '', { invite: real, name: '访客' }, 403)
  await request('/auth/register', '', { invite, name: '不能注册', email: 'person@example.org', password: randomBytes(16).toString('hex') }, 403)
  await request('/auth/code', '', { invite, email: 'person@example.org', method: 'email' }, 403)
  await request('/auth/verify', '', { invite, phone: '13800000000', method: 'phone', code: '000000' }, 403)
  await request('/auth/wechat', '', { next: token }, 403)
  assert.equal(one('SELECT count(*) AS n FROM users').n, 3)
  const joined = await request('/demo/join', '', { invite, name: '临时审阅人' }, 201)
  assert.ok(joined.token)
  assert.deepEqual(joined.data.user.trial, { teamId: 'trial', slot: 'guest', expiresAt })
  assert.equal(joined.data.user.hasPassword, false)
  assert.equal(one('SELECT expiresAt FROM authSessions WHERE userId=?', joined.data.user.id).expiresAt, expiresAt)
  assert.equal((await request('/teams', joined.token)).data[0].trial, true)
  await request('/demo/join', '', { invite, name: '第二人' }, 410)
  run("UPDATE demoSpaces SET expiresAt=? WHERE teamId='trial'", Date.now() - 1)
  assert.equal((await request('/me', joined.token)).data.user, null)
  await request('/teams', joined.token, undefined, 401)
})

test('体验空间人数上限与关闭状态在服务端生效，不创建残留账号', async () => {
  const invite = await invitation('second')
  for (let i = 0; i < 12; i++) {
    const user = 'guest-' + i
    run('INSERT INTO users(id,name,createdAt) VALUES(?,?,?)', user, user, Date.now())
    run("INSERT INTO demoUsers VALUES(?,'second','guest')", user)
    run("INSERT INTO members VALUES('second',?,'viewer',?)", user, Date.now())
  }
  await request('/demo/join', '', { invite, name: '满员' }, 409)
  assert.equal(one("SELECT count(*) AS n FROM demoUsers WHERE teamId='second' AND slot='guest'").n, 12)
  assert.equal(one("SELECT 1 FROM users WHERE name='满员'"), undefined)
  run("UPDATE demoSpaces SET closing=1 WHERE teamId='second'")
  await request('/invite/' + invite, '', undefined, 410)
  await request('/demo/join', '', { invite, name: '已关闭' }, 410)
  assert.equal((await request('/me', 'second')).data.user, null)
})
