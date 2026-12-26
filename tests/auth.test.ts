import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { once } from 'node:events'
import express, { type ErrorRequestHandler } from 'express'

test('仅允许一个管理员完成初始化，邀请只能注册一次，改密使其他会话失效', async t => {
  const temporary = resolve(tmpdir())
  const dir = await mkdtemp(join(temporary, 'yingge-auth-'))
  process.env.DATA_DIR = dir
  process.env.REGISTRATION = 'invite'
  process.env.SETUP_TOKEN = randomBytes(16).toString('hex')
  delete process.env.SMTP_HOST
  delete process.env.SMS_SECRET_ID
  delete process.env.WECHAT_APP_SECRET
  const { db, one } = await import('../server/core.ts')
  const app = express()
  app.use(express.json())
  for (const module of [await import('../server/auth.ts'), await import('../server/teams.ts')]) module.register(app)
  const errors: ErrorRequestHandler = (error, _req, res, _next) => res.status(error.status || 500).json({ message: error.message })
  app.use(errors)
  const server = app.listen(0, '127.0.0.1')
  t.after(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()))
    db.close()
    assert.equal(dirname(resolve(dir)), temporary)
    await rm(dir, { recursive: true, force: true })
  })
  await once(server, 'listening')
  const address = server.address()
  assert(address && typeof address !== 'string')
  const base = 'http://127.0.0.1:' + address.port + '/api/'
  async function request(route: string, data?: unknown, cookie = '') {
    const response = await fetch(base + route, {
      method: route === 'auth/password' ? 'PATCH' : data ? 'POST' : 'GET',
      headers: { 'content-type': 'application/json', cookie }, body: JSON.stringify(data)
    })
    const header = response.headers.get('set-cookie') || ''
    return { status: response.status, data: await response.json(), cookie: header.split(';')[0], header }
  }
  const manager = { name: '站点管理', email: 'admin@example.org', password: randomBytes(16).toString('hex'), seed: false }
  assert.equal((await request('auth/setup', manager)).status, 403)
  const setup = { ...manager, token: process.env.SETUP_TOKEN }
  const attempts = await Promise.all([request('auth/setup', setup), request('auth/setup', setup)])
  assert.deepEqual(attempts.map(x => x.status).sort(), [200, 409])
  const owner = attempts.find(x => x.status === 200)!
  assert.match(owner.header, /HttpOnly/)
  assert.equal(owner.data.user.isAdmin, true)
  assert.equal(owner.data.user.passwordHash, undefined)
  assert.equal((await request('auth/code', { method: 'email', email: manager.email })).status, 503)
  const guest = { name: '外部审阅人', email: 'guest@example.org', password: randomBytes(16).toString('hex') }
  assert.equal((await request('auth/register', guest)).status, 403)
  const invitation = await request('teams/' + owner.data.teamId + '/invites', { role: 'reviewer', days: 1 }, owner.cookie)
  assert.equal(invitation.status, 201)
  const signup = { ...guest, invite: invitation.data.token }
  const member = await request('auth/register', signup)
  assert.equal(member.status, 200)
  assert.equal(member.data.teamId, owner.data.teamId)
  assert.equal(member.data.user.isAdmin, false)
  const reuse = await request('auth/register', { ...signup, email: 'other@example.org' })
  assert.equal(reuse.status, 410)
  assert.equal(one('SELECT COUNT(*) AS n FROM users').n, 2)
  assert.equal(one('SELECT COUNT(*) AS n FROM teams').n, 1)
  const secondLogin = await request('auth/login', guest)
  assert.equal(secondLogin.status, 200)
  const changed = await request('auth/password', {
    currentPassword: guest.password, newPassword: randomBytes(16).toString('hex')
  }, member.cookie)
  assert.equal(changed.status, 200)
  assert.equal((await request('me', undefined, secondLogin.cookie)).data.user, null)
  assert.equal((await request('me', undefined, member.cookie)).data.user.id, member.data.user.id)
  assert.equal((await request('auth/login', guest)).status, 400)
  assert.equal((await request('logout', {}, member.cookie)).status, 200)
  assert.equal((await request('me', undefined, member.cookie)).data.user, null)
})
