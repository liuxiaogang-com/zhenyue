import { createHash, createHmac, randomBytes, randomInt, scrypt, timingSafeEqual } from 'node:crypto'
import type { Express, Request, Response } from 'express'
import type { User } from '../shared/types.ts'
import { audit, db, fail, id, one, run, tx } from './core.ts'
import { channels, httpsOnly, sendCode, wechatIdentity, wechatLoginURL } from './auth-providers.ts'
import { acceptInvitation, validInvitation } from './teams.ts'
import { checkDemoActive, demoIdentity, publicDemo, readOnlyDemo } from './demo-policy.ts'

const minute = 60_000
const sessionAge = 14 * 24 * 60 * minute
const sessionCookie = 'yg_sid'
const setupToken = process.env.SETUP_TOKEN
const openSignup = !publicDemo && process.env.REGISTRATION === 'open'
const secret = () => randomBytes(32).toString('hex')
const digest = (text: string) => createHash('sha256').update(text).digest('hex')
const str = (value: unknown) => typeof value === 'string' ? value : ''
const same = (a: string, b: string) => timingSafeEqual(Buffer.from(digest(a)), Buffer.from(digest(b)))

type Account = {
  id: string
  name: string
  passwordHash: string | null
  isAdmin: number
  email: string | null
  phone: string | null
}

function toUser(account: Account): User {
  const { id, name, email, phone, isAdmin, passwordHash } = account
  const trial = demoIdentity(id)
  return { id, name, email, phone, isAdmin: Boolean(isAdmin), hasPassword: Boolean(passwordHash), ...(trial && { trial }) }
}

function derive(password: string, salt: string) {
  return new Promise<Buffer>((resolve, reject) => {
    // Limit each derivation to roughly 32 MiB on NAS installations.
    scrypt(password, salt, 32, { N: 32768, r: 8, p: 3, maxmem: 48 * 1024 ** 2 },
      (err, key) => err ? reject(err) : resolve(key))
  })
}

export async function hashPassword(password: string) {
  const salt = randomBytes(16).toString('hex')
  const key = await derive(password, salt)
  return `s1$${salt}$${key.toString('hex')}`
}

export async function verifyPassword(password: string, hash: string): Promise<boolean> {
  const [version, salt, key] = hash.split('$')
  if (version !== 's1' || !salt || !/^[a-f0-9]{64}$/.test(key)) return false
  return timingSafeEqual(Buffer.from(key, 'hex'), await derive(password, salt))
}

function cookie(req: Request, name: string) {
  return req.headers.cookie?.split(/;\s*/).find(part => part.startsWith(name + '='))?.slice(name.length + 1) || ''
}

function session(req: Request) {
  const token = cookie(req, sessionCookie)
  if (!token) return
  return one<Account>(`SELECT u.* FROM users u JOIN authSessions s ON s.userId=u.id
    WHERE s.key=? AND s.expiresAt>?`, digest(token), Date.now())
}

export function getUser(req: Request): User | null {
  const account = session(req)
  if (!account) return null
  const user = toUser(account)
  if (user.trial) {
    if (Boolean(user.trial.readOnly) !== readOnlyDemo) return null
    const { teamId, slot } = user.trial
    try {
      checkDemoActive(teamId)
      if (slot === 'guest' && !one('SELECT 1 FROM members WHERE userId=? AND teamId=?', user.id, teamId)) {
        fail(410, '你已离开体验空间')
      }
    } catch (error) {
      if (!(error instanceof Error && 'status' in error && error.status === 410)) throw error
      run('DELETE FROM authSessions WHERE key=?', digest(cookie(req, sessionCookie)))
      return null
    }
  }
  return user
}

export function requireUser(req: Request): User {
  return getUser(req) ?? fail(401, '请先登录', 'SESSION_REQUIRED')
}

function cookieOptions(req: Request) {
  return { httpOnly: true, secure: httpsOnly || req.secure, sameSite: 'lax' as const, path: '/' }
}

function startSession(req: Request, res: Response, account: Account, temporary = false) {
  const user = toUser(account)
  if (Boolean(user.trial) !== temporary) fail(403, '账号与当前登录方式不匹配')
  const now = Date.now()
  const expiresAt = Math.min(now + (user.trial?.readOnly ? 8 * 60 * minute : sessionAge), user.trial?.expiresAt ?? Infinity)
  if (expiresAt <= now) fail(410, '体验空间已到期')
  const key = secret()
  run('DELETE FROM authSessions WHERE expiresAt<=? OR key=?', now, digest(cookie(req, sessionCookie)))
  run('INSERT INTO authSessions (key,userId,expiresAt) VALUES (?,?,?)', digest(key), account.id, expiresAt)
  res.cookie(sessionCookie, key, { ...cookieOptions(req), maxAge: expiresAt - now })
  return user
}

export function startTemporarySession(req: Request, res: Response, userId: string): User {
  const target = demoIdentity(userId)
  if (!target || Boolean(target.readOnly) !== readOnlyDemo) return fail(403, '仅限当前演示模式的体验身份')
  checkDemoActive(target.teamId)
  const current = getUser(req)
  if (current && (current.trial?.teamId !== target.teamId || (current.trial.slot === 'guest' && current.id !== userId))) {
    fail(403, '请在未登录的浏览器窗口打开此体验空间')
  }
  const account = one<Account>(`SELECT u.* FROM users u JOIN members m ON m.userId=u.id
    WHERE u.id=? AND m.teamId=? AND u.isAdmin=0 AND u.email IS NULL AND u.phone IS NULL
    AND u.wechat IS NULL AND u.passwordHash IS NULL`, userId, target.teamId)
  if (!account) return fail(403, '当前体验身份已失效')
  return startSession(req, res, account, true)
}

function checkPermanentInvite(token: string) {
  if (token && validInvitation(token).trial) fail(403, '体验邀请仅支持临时署名加入，请重新打开邀请链接')
}

function initialized() {
  return Boolean(one('SELECT 1 FROM users LIMIT 1'))
}

function newUser(data: {
  name: string; passwordHash?: string; email?: string; phone?: string; wechat?: string; teamName?: string; admin?: boolean; invite?: string
}) {
  if (!data.admin && !data.invite && !openSignup) fail(403, '请通过团队邀请链接注册，或改用已有账号登录')
  const userId = id()
  const now = Date.now()
  run(`INSERT INTO users (id,name,email,phone,wechat,passwordHash,isAdmin,createdAt)
    VALUES (?,?,?,?,?,?,?,?)`, userId, data.name, data.email ?? null, data.phone ?? null, data.wechat ?? null,
    data.passwordHash ?? null, data.admin ? 1 : 0, now)
  const account = one<Account>('SELECT * FROM users WHERE id=?', userId)!
  if (data.invite) return { account, teamId: acceptInvitation(data.invite, userId) }
  const teamId = id()
  const teamName = data.teamName || data.name.slice(0, 24) + '的工作室'
  run('INSERT INTO teams (id,name,createdAt) VALUES (?,?,?)', teamId, teamName, now)
  run('INSERT INTO members (userId,teamId,role,createdAt) VALUES (?,?,?,?)', userId, teamId, 'owner', now)
  audit(teamId, userId, '创建团队', teamName)
  return { account, teamId }
}

// Persistent limits survive restarts. Do not store addresses, IPs or OTPs in cleartext in the counters.
export function limit(key: string, max: number, period: number) {
  const now = Date.now()
  run('DELETE FROM authLimits WHERE until<=?', now)
  const changed = run(`INSERT INTO authLimits (key,hits,until) VALUES (?,1,?)
    ON CONFLICT(key) DO UPDATE SET hits=hits+1 WHERE hits<?`, digest(key), now + period, max)
  if (!changed.changes) fail(429, '操作过于频繁，请稍后再试')
}

function emailValue(value: unknown) {
  const email = str(value).trim().toLowerCase()
  if (email.length > 254 || !/^[a-z0-9._%+-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(email)) fail(400, '请填写有效的邮箱地址')
  return email
}

function contact(req: Request) {
  if (req.body?.method === 'email' && channels.email) return { method: 'email' as const, address: emailValue(req.body.email) }
  if (req.body?.method === 'phone' && channels.phone) {
    const phone = str(req.body.phone).trim().replace(/^\+86/, '')
    if (!/^1[3-9]\d{9}$/.test(phone)) fail(400, '请填写 11 位中国大陆手机号')
    return { method: 'phone' as const, address: '+86' + phone }
  }
  return fail(503, '此验证码通道尚未启用，请使用其他方式登录')
}

function newPassword(value: unknown) {
  const password = str(value)
  if (password.length < 8 || password.length > 128 || !password.trim()) fail(400, '密码应为 8 至 128 位，不能全为空格')
  return password
}

async function createAccount(req: Request, res: Response, admin: boolean) {
  limit('signup:' + req.ip, 10, 10 * minute)
  if (admin && initialized()) fail(409, '系统已初始化，请刷新页面登录')
  if (!admin && !initialized()) fail(409, '请先创建管理员')
  const invite = admin ? '' : str(req.body?.invite)
  checkPermanentInvite(invite)
  if (!admin && !invite && !openSignup) fail(403, '请通过团队邀请链接注册')
  if (admin && setupToken && !same(setupToken, str(req.body?.token))) fail(403, '初始化口令有误，请核对部署配置')
  const name = str(req.body?.name).trim()
  if (!name || name.length > 32 || /\p{Cc}/u.test(name)) fail(400, '姓名应为 1 至 32 个字符，不能包含换行')
  const teamName = admin ? str(req.body.teamName ?? '北岸影像').trim() : undefined
  if (admin && (!teamName || teamName.length > 40 || /\p{Cc}/u.test(teamName))) fail(400, '团队名称应为 1 至 40 个字符，不能包含换行')
  const email = emailValue(req.body.email)
  const passwordHash = await hashPassword(newPassword(req.body.password))
  const { account, teamId } = tx(() => {
    if (admin && initialized()) fail(409, '系统已初始化，请刷新页面登录')
    if (one('SELECT 1 FROM users WHERE email=?', email)) fail(409, '此邮箱已有账号，请使用原有方式登录')
    return newUser({ name, email, passwordHash, admin, teamName, invite })
  })
  if (admin && req.body.seed !== false) {
    try {
      const {seed} = await import('./seed.ts')
      await seed(teamId, account.id)
    } catch (error) {
      console.error('示例素材导入未完成', error)
      audit(teamId, account.id, '示例素材导入未完成', '请检查数据目录的空间和权限')
    }
  }
  res.json({ user: startSession(req, res, account), teamId, joined: Boolean(invite) })
}

const otpKey = randomBytes(32)
const otpHash = (address: string, code: string) => createHmac('sha256', otpKey).update(address + ':' + code).digest('hex')

async function requestCode(req: Request, res: Response) {
  if (!initialized()) fail(409, '请先创建管理员')
  const token = str(req.body?.invite)
  checkPermanentInvite(token)
  const { method, address } = contact(req)
  limit('send:' + req.ip, 12, 10 * minute)
  if (!openSignup && !one(`SELECT 1 FROM users WHERE ${method}=?`, address)) {
    if (!token) fail(403, '请使用已注册的账号或有效的团队邀请链接')
  }
  limit('cooldown:' + address, 1, minute)
  limit('target:' + address, 8, 60 * minute)
  limit('budget:' + method, 180, 60 * minute)
  const code = randomInt(1_000_000).toString().padStart(6, '0')
  const key = digest(address)
  const hash = otpHash(address, code)
  run('DELETE FROM authCodes WHERE expiresAt<=?', Date.now())
  run('INSERT OR REPLACE INTO authCodes (key,hash,attempts,expiresAt) VALUES (?,?,0,?)', key, hash, Date.now()+5*minute)
  try {
    await sendCode(method, address, code)
  } catch {
    run('DELETE FROM authCodes WHERE key=? AND hash=?', key, hash)
    fail(502, '验证码未发出，请一分钟后重试或联系管理员检查发送配置')
  }
  res.json({ ok: true })
}

async function useCode(req: Request, res: Response) {
  limit('verify:' + req.ip, 30, 10 * minute)
  const invite = str(req.body?.invite)
  checkPermanentInvite(invite)
  const { method, address } = contact(req)
  const key = digest(address)
  const code = str(req.body.code)
  const row = one<{ hash: string }>(`UPDATE authCodes SET attempts=attempts+1
    WHERE key=? AND attempts<5 AND expiresAt>? RETURNING hash`, key, Date.now())
  if (!row || !/^\d{6}$/.test(code) || !same(row.hash, otpHash(address, code))) {
    return fail(400, '验证码有误、已失效或尝试次数过多，请核对后重试或重新获取')
  }
  const findAccount = () => one<Account>(`SELECT * FROM users WHERE ${method}=?`, address)
  const original = findAccount()
  // A locally registered email is only a login identifier until both factors have been proven.
  if (method === 'email' && original?.passwordHash && !one('SELECT 1 FROM authVerified WHERE userId=? AND address=?', original.id, key)) {
    if (!req.body.password) {
      res.json({ needsPassword: true })
      return
    }
    const password = str(req.body.password)
    if (password.length > 128 || !(await verifyPassword(password, original.passwordHash))) {
      return fail(400, '密码有误，请核对后重试')
    }
  }
  const account = tx(() => {
    const current = findAccount()
    if (original?.id !== current?.id || original?.passwordHash !== current?.passwordHash ||
      !run('DELETE FROM authCodes WHERE key=? AND hash=? AND expiresAt>?', key, row.hash, Date.now()).changes) {
      return fail(409, '验证已失效，请重新获取验证码')
    }
    const user = current ?? newUser(method === 'email'
      ? { name: address.split('@')[0].slice(0, 32), email: address, invite }
      : { name: '用户' + address.slice(-4), phone: address, invite }).account
    if (method === 'email') run('INSERT OR REPLACE INTO authVerified (userId,address) VALUES (?,?)', user.id, key)
    return user
  })
  res.json({ user: startSession(req, res, account), joined: !original && Boolean(invite) })
}

function wechatRoutes(app: Express) {
  const cookieName = 'yg_oauth'
  app.post('/api/auth/wechat', (req, res) => {
    const next = str(req.body?.next)
    const destination = /^\/invite\/[a-zA-Z0-9_-]{1,256}$/.test(next) ? next : '/'
    checkPermanentInvite(destination.split('/')[2] || '')
    if (!initialized() || !channels.wechat) return fail(503, '微信登录尚未启用')
    limit('wx:' + req.ip, 20, 10 * minute)
    const state = secret()
    run('DELETE FROM authOAuth WHERE expiresAt<=?', Date.now())
    run('INSERT INTO authOAuth (key,destination,expiresAt) VALUES (?,?,?)', digest(state), destination, Date.now()+10*minute)
    res.cookie(cookieName, state, { ...cookieOptions(req), maxAge: 10 * minute })
    res.json({ url: wechatLoginURL(state) })
  })
  app.get('/api/auth/wechat/callback', async (req, res) => {
    const state = str(req.query.state)
    const grant = channels.wechat && state && same(cookie(req, cookieName), state)
      ? one<{ destination: string }>('DELETE FROM authOAuth WHERE key=? AND expiresAt>? RETURNING destination', digest(state), Date.now())
      : undefined
    res.set('Referrer-Policy', 'no-referrer')
    res.clearCookie(cookieName, cookieOptions(req))
    if (!grant) return res.redirect('/?wechat=expired')
    const code = str(req.query.code)
    if (!code) return res.redirect(grant.destination + '?wechat=cancelled')
    const invite = grant.destination.split('/')[2]
    if (invite) {
      try { checkPermanentInvite(invite) }
      catch (error) {
        if (error instanceof Error && 'expose' in error) return res.redirect('/?wechat=invite')
        throw error
      }
    }
    let identity: string
    try {
      identity = await wechatIdentity(code)
    } catch {
      return res.redirect(grant.destination + '?wechat=failed')
    }
    const existing = one<Account>('SELECT * FROM users WHERE wechat=?', identity)
    if (!existing && !invite && !openSignup) return res.redirect('/?wechat=invite')
    try {
      const account = existing ?? tx(() =>
        newUser({ name: '微信用户' + randomInt(1000, 10000), wechat: identity, invite }).account)
      startSession(req, res, account)
      res.redirect(existing ? grant.destination : '/')
    } catch (error) {
      if (invite && error instanceof Error && 'expose' in error) return res.redirect('/?wechat=invite')
      throw error
    }
  })
}

export function register(app: Express) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS authSessions (
      key TEXT PRIMARY KEY, userId TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, expiresAt INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS authSessionExpiry ON authSessions(expiresAt);
    CREATE TABLE IF NOT EXISTS authLimits (key TEXT PRIMARY KEY, hits INTEGER NOT NULL, until INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS authLimitExpiry ON authLimits(until);
    CREATE TABLE IF NOT EXISTS authCodes (key TEXT PRIMARY KEY, hash TEXT NOT NULL, attempts INTEGER NOT NULL, expiresAt INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS authVerified (userId TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE, address TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS authOAuth (key TEXT PRIMARY KEY, destination TEXT NOT NULL, expiresAt INTEGER NOT NULL);
  `)
  if (readOnlyDemo) {
    // Apply before every business router, including public share and chunk upload routes.
    const sessionRoutes = new Set(['/api/logout', '/api/demo/preview', '/api/diagnostics/start',
      '/api/diagnostics/stop', '/api/diagnostics/v1/ingest'])
    app.use((req, _res, next) => {
      if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return next()
      if (req.method === 'POST' && sessionRoutes.has(req.path)) return next()
      const user = getUser(req)
      if (!user && req.method === 'POST' && ['/api/auth/login','/api/auth/setup'].includes(req.path)) return next()
      if (!user?.isAdmin) fail(403, '当前为只读演示，不能上传或修改内容', 'DEMO_READONLY')
      next()
    })
  }
  app.use(['/api/me', '/api/auth', '/api/logout'], (_req, res, next) => {
    res.set('Cache-Control', 'no-store')
    next()
  })
  app.get('/api/me', (req, res) => {
    res.json({ user: getUser(req), setup: !initialized(), ...(publicDemo && {publicDemo:true}) })
  })
  app.get('/api/auth/options', (_req, res) => {
    res.json({ ...(publicDemo ? { email:false, phone:false, wechat:false } : channels), token: Boolean(setupToken) && !initialized(), openSignup })
  })
  app.use('/api/auth', (req, _res, next) => {
    if(publicDemo && !['/login','/password','/setup'].includes(req.path))fail(403,'请通过演示站首页创建体验账号')
    if(publicDemo && req.path==='/setup' && !setupToken)fail(403,'独立演示站须先配置初始化口令')
    if (getUser(req)?.trial) fail(403, '请先退出体验空间，再使用正式账号')
    next()
  })
  app.post('/api/auth/setup', (req, res) => createAccount(req, res, true))
  app.post('/api/auth/register', (req, res) => createAccount(req, res, false))
  app.post('/api/auth/login', async (req, res) => {
    limit('login:' + req.ip, 50, 10 * minute)
    const email = emailValue(req.body?.email)
    limit('login-email:' + email, 10, 10 * minute)
    const password = str(req.body.password)
    const account = one<Account>('SELECT * FROM users WHERE email=?', email)
    const hash = account?.passwordHash || 's1$invalid$' + '0'.repeat(64)
    if (password.length > 128 || !(await verifyPassword(password, hash)) || !account?.passwordHash ||
      !one('SELECT 1 FROM users WHERE id=? AND passwordHash=?', account.id, hash)) {
      return fail(400, '邮箱或密码有误，请检查后重新登录')
    }
    run('DELETE FROM authLimits WHERE key=?', digest('login-email:' + email))
    res.json({ user: startSession(req, res, account) })
  })
  app.patch('/api/auth/password', async (req, res) => {
    const account = session(req)
    if (!account) return fail(401, '请先登录', 'SESSION_REQUIRED')
    if (!account.passwordHash) return fail(400, '当前账号未设置密码')
    limit('password:' + account.id, 10, 10 * minute)
    const password = str(req.body?.currentPassword)
    if (password.length > 128 || !(await verifyPassword(password, account.passwordHash))) return fail(400, '原密码不正确')
    const hash = await hashPassword(newPassword(req.body.newPassword))
    tx(() => {
      if (session(req)?.passwordHash !== account.passwordHash) fail(409, '账号状态已变化，请重新登录')
      run('UPDATE users SET passwordHash=? WHERE id=?', hash, account.id)
      run('DELETE FROM authSessions WHERE userId=? AND key<>?', account.id, digest(cookie(req, sessionCookie)))
    })
    res.json({ ok: true })
  })
  app.post('/api/logout', (req, res) => {
    run('DELETE FROM authSessions WHERE key=?', digest(cookie(req, sessionCookie)))
    res.clearCookie(sessionCookie, cookieOptions(req))
    res.json({ ok: true })
  })
  app.post('/api/auth/code', requestCode)
  app.post('/api/auth/verify', useCode)
  wechatRoutes(app)
}
