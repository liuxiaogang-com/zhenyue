import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import type { Express, Request, Response } from 'express'
import { all, assetFor, audit, db, fail, folderFor, id, one, projectFor, role, run, toVersion, tx } from './core.ts'
import { accessFor, projectScope, requireAccess } from './access.ts'
import { checkDemoActive, isDemoTeam, publicDemo } from './demo-policy.ts'
import { collectionFileLimit } from './quota.ts'
import { getUser, hashPassword, requireUser, verifyPassword } from './auth.ts'
import { httpsOnly } from './auth-providers.ts'
import { can, type Access, type Asset, type Folder, type Role } from '../shared/types.ts'
import type { GuestFeedback, PublicShare, ShareLink } from '../shared/social.ts'

interface Link extends Omit<ShareLink, 'allowComment' | 'allowDownload' | 'revoked' | 'protected' | 'canManage' |
  'unavailable' | 'watermark' | 'allowFeedback' | 'allVersions' | 'versions' | 'feedback' | 'canShareHistory'> {
  teamId: string
  creatorId: string
  authKey: string
  passwordHash: string | null
  allowComment: number
  allowDownload: number
  allowFeedback: number
  allVersions: number
  watermark: number
  revoked: number
  unavailable: number
}

const optionColumns = `o.versionId, locked.number versionNumber, coalesce(o.allVersions,0) allVersions,
  coalesce(o.watermark,0) watermark, coalesce(o.allowFeedback,0) allowFeedback`
const optionJoins = `LEFT JOIN share_options o ON o.shareId=s.id
  LEFT JOIN versions locked ON locked.id=o.versionId AND locked.assetId=s.assetId`
const linksQuery = `
  SELECT s.*, p.teamId, p.name projectName, u.name creatorName, ${optionColumns},
         coalesce(a.name, f.name, p.name) targetName,
         (p.archived=1 OR (o.versionId IS NOT NULL AND locked.id IS NULL) OR (s.folderId IS NOT NULL AND f.id IS NULL)
          OR (s.assetId IS NOT NULL AND (a.id IS NULL OR a.deletedAt IS NOT NULL))
          OR (coalesce(s.folderId,a.folderId) IS NOT NULL AND coalesce(s.folderId,a.folderId)
            NOT IN (SELECT id FROM liveFolders))) unavailable
  FROM shares s JOIN projects p ON p.id=s.projectId JOIN users u ON u.id=s.creatorId
  LEFT JOIN folders f ON f.id=s.folderId AND f.projectId=p.id
  LEFT JOIN assets a ON a.id=s.assetId AND a.projectId=p.id ${optionJoins}`

const visitorCode = (guestId: string) => guestId.slice(0, 8).toUpperCase()

function effectiveExpiry(teamId: string, requested: number | null) {
  const space = one<{expiresAt: number}>('SELECT expiresAt FROM demoSpaces WHERE teamId=?', teamId)
  if (!space) return requested
  checkDemoActive(teamId)
  return Math.min(requested ?? space.expiresAt, space.expiresAt)
}

function ensureLinkCapacity(teamId: string) {
  if (!isDemoTeam(teamId)) return
  checkDemoActive(teamId)
  const count = one(`SELECT count(*) n FROM shares s JOIN projects p ON p.id=s.projectId WHERE p.teamId=?`, teamId).n
  if (count >= 100) fail(429, '每个体验空间最多创建 100 条分享和收集链接，请使用已有链接')
}

export function watermarkText(guestId: string, enabled: number) {
  return enabled ? '访客 ' + visitorCode(guestId) : ''
}

export function feedbackFor(target: { versionId?: string; shareId?: string; guestId?: string; latest?: boolean }) {
  const rows = all<GuestFeedback & {guestId: string}>(`
    SELECT f.id,f.guestId,f.guestName,f.note,f.decision,f.createdAt,f.versionId,
      a.id assetId,a.name assetName,v.number versionNumber
    FROM share_feedback f JOIN versions v ON v.id=f.versionId JOIN assets a ON a.id=v.assetId
    JOIN shares s ON s.id=f.shareId AND s.projectId=a.projectId
    WHERE a.deletedAt IS NULL AND (a.folderId IS NULL OR a.folderId IN (SELECT id FROM liveFolders))
      AND (? IS NULL OR f.versionId=?) AND (? IS NULL OR f.shareId=?) AND (? IS NULL OR f.guestId=?)
      AND (?=0 OR v.number=(SELECT max(number) FROM versions WHERE assetId=a.id))
    ORDER BY f.createdAt DESC`, target.versionId ?? null, target.versionId ?? null,
    target.shareId ?? null, target.shareId ?? null, target.guestId ?? null, target.guestId ?? null, Number(!!target.latest))
  return rows.map(({guestId,...row}) => ({...row, visitorCode: visitorCode(guestId)}))
}

function canPublish(rights: Access, link: Pick<Link, 'mode'|'allVersions'|'versionId'>) {
  return rights.share && rights.download && (link.mode !== 'collect' || rights.upload) &&
    (!(link.allVersions || link.versionId) || rights.history)
}

export function revokeIneligibleLinks(teamId: string, actorId: string) {
  const links = all<Link>(`SELECT s.*, ${optionColumns} FROM shares s JOIN projects p ON p.id=s.projectId
    ${optionJoins} WHERE s.revoked=0 AND p.teamId=?`, teamId)
  for (const link of links) {
    if (canPublish(accessFor(link.creatorId, link.projectId), link)) continue
    run('UPDATE shares SET revoked=1 WHERE id=?', link.id)
    audit(teamId, actorId, '权限变更，撤销链接', link.title)
  }
}

function describe(link: Link, userId: string, role: Role): ShareLink {
  const { teamId, creatorId, authKey, passwordHash, ...safe } = link
  const rights = accessFor(userId, link.projectId)
  return {
    ...safe,
    expiresAt: effectiveExpiry(teamId, link.expiresAt),
    allowComment: !!link.allowComment, allowDownload: !!link.allowDownload,
    watermark: !!link.watermark, allVersions: !!link.allVersions, allowFeedback: !!link.allowFeedback,
    canShareHistory: rights.history,
    versions: link.assetId && rights.history ? all('SELECT id,number FROM versions WHERE assetId=? ORDER BY number DESC', link.assetId) : [],
    feedback: link.mode === 'review' ? feedbackFor({shareId: link.id, latest: !rights.history}) : [],
    revoked: !!link.revoked, unavailable: !!link.unavailable, protected: !!passwordHash,
    canManage: !link.revoked && (creatorId === userId || can(role, 'admin')),
  }
}

function manage(shareId: string, userId: string) {
  const link = one<Link>(linksQuery + ' WHERE s.id=?', shareId)
  if (!link) fail(404, '链接不存在')
  const membership = role(userId, link.teamId)
  checkDemoActive(link.teamId)
  if (!canPublish(requireAccess(userId, link.projectId, 'share'), link)) fail(403, '没有管理此链接的权限')
  if (link.revoked) fail(410, '链接已撤销')
  if (link.creatorId !== userId && !can(membership, 'admin')) fail(403, '仅创建人或管理员可修改链接')
  return { link, role: membership }
}

function passwordValue(value: unknown) {
  if (typeof value !== 'string') fail(400, '请检查访问码')
  const code = value.trim()
  if (code && (code.length < 4 || code.length > 64)) fail(400, '访问码需 4 至 64 个字符')
  return code
}

function options(body: Record<string, unknown>, mode: Link['mode'], assetId: string | null, rights: Access, before?: Link) {
  const title = body.title === undefined ? before?.title : body.title
  if (typeof title !== 'string' || !title.trim() || title.trim().length > 120) fail(400, '请填写 1 至 120 个字符的链接标题')
  const expiresAt = body.expiresAt === undefined ? before?.expiresAt ?? null : body.expiresAt
  if (expiresAt !== null && (typeof expiresAt !== 'number' || !Number.isSafeInteger(expiresAt) ||
      expiresAt <= Date.now() || expiresAt > 8.64e15)) fail(400, '请选择未来的到期时间')
  function flag(key: 'allowComment' | 'allowDownload' | 'allVersions' | 'allowFeedback' | 'watermark') {
    const value = body[key] === undefined ? !!before?.[key] : body[key]
    if (typeof value !== 'boolean') fail(400, '链接权限无效')
    return Number(mode === 'review' && value)
  }
  const versionId = body.versionId === undefined ? before?.versionId ?? null : body.versionId
  const allVersions = flag('allVersions')
  if (versionId !== null && (typeof versionId !== 'string' || !assetId || mode !== 'review' || allVersions ||
      !one('SELECT 1 FROM versions WHERE id=? AND assetId=?', versionId, assetId))) fail(400, '指定版本不属于分享文件')
  if (!canPublish(rights, {mode, allVersions, versionId})) fail(403, '没有相应的分享权限')
  return { title: title.trim(), allowDownload: flag('allowDownload'), allowComment: flag('allowComment'), expiresAt,
    versionId, allVersions, watermark: flag('watermark'), allowFeedback: flag('allowFeedback') }
}

function saveOptions(shareId: string, values: ReturnType<typeof options>) {
  run(`INSERT INTO share_options (shareId,versionId,allVersions,watermark,allowFeedback) VALUES(?,?,?,?,?)
    ON CONFLICT(shareId) DO UPDATE SET versionId=excluded.versionId, allVersions=excluded.allVersions,
      watermark=excluded.watermark,allowFeedback=excluded.allowFeedback`,
    shareId, values.versionId, values.allVersions, values.watermark, values.allowFeedback)
}

function validateTarget(projectId: string, folderId: string | null, assetId: string | null) {
  if (assetId && assetFor(assetId).projectId !== projectId) fail(404, '文件不存在')
  if (folderId && folderFor(folderId).projectId !== projectId) fail(404, '文件夹不存在')
}

function activeLink(token: string) {
  const link = one<Link>(`SELECT s.*,p.teamId,${optionColumns} FROM shares s JOIN projects p ON p.id=s.projectId
    ${optionJoins} WHERE s.token=?`, token)
  if (!link) fail(410, '链接已失效，请联系分享人')
  link.expiresAt = effectiveExpiry(link.teamId, link.expiresAt)
  if (link.revoked || (link.versionId && link.versionNumber === null) ||
    (link.expiresAt !== null && link.expiresAt <= Date.now()) || !canPublish(accessFor(link.creatorId, link.projectId), link))
    fail(410, '链接已失效，请联系分享人')
  projectFor(link.projectId)
  validateTarget(link.projectId, link.folderId, link.assetId)
  return link
}

// Every visitor operation, including playback, each upload chunk and ZIP redemption,
// goes through this gate. A visitor cookie alone cannot authorize demo traffic.
function visitorLink(req: Request, token: string) {
  const link = activeLink(token)
  if (!publicDemo) return link
  const user = getUser(req)
  if (!user?.trial || user.trial.teamId !== link.teamId ||
      !one('SELECT 1 FROM members WHERE teamId=? AND userId=?', link.teamId, user.id)) {
    fail(403, '演示站链接仅限当前体验空间的已登录成员使用。请在创建链接的浏览器中打开。', 'DEMO_SHARE_RESTRICTED')
  }
  // Changing demo roles must not carry over the previous visitor's access code or upload identity.
  return { ...link, authKey: createHmac('sha256', link.authKey).update('demo/' + user.id).digest('base64url') }
}

// Each link has a separate visitor identity. Changing its access code rotates the signing key.
const visitorLifetime = 7 * 86400_000
const secret = () => randomBytes(32).toString('base64url')
const signature = (link: Link, payload: string) => createHmac('sha256', link.authKey).update(payload).digest('base64url')
function readVisitor(req: Request, link: Link) {
  const key = 'visitor_' + link.id + '='
  const cookie = req.headers.cookie?.split(';').map(c => c.trim()).find(c => c.startsWith(key))?.slice(key.length)
  if (!cookie) return
  const [visitorId, expiresAt, sig] = cookie.split('.')
  if (!sig || !visitorId || !(Number(expiresAt) > Date.now())) return
  const expected = Buffer.from(signature(link, visitorId + '.' + expiresAt))
  const actual = Buffer.from(sig)
  if (expected.length === actual.length && timingSafeEqual(actual, expected)) return visitorId
}

function setVisitor(req: Request, res: Response, link: Link) {
  const visitorId = id()
  const payload = visitorId + '.' + (Date.now() + visitorLifetime)
  res.cookie('visitor_' + link.id, payload + '.' + signature(link, payload), {
    maxAge: visitorLifetime, httpOnly: true, sameSite: 'lax', secure: httpsOnly || req.secure, path: '/api',
  })
  return visitorId
}

const limits = new Map<string, { count: number; until: number }>()
export function limitGuest(req: Request, action: string, max: number) {
  const key = action + '/' + req.ip
  const now = Date.now()
  const entry = limits.get(key)
  if (!entry || entry.until <= now) {
    if (limits.size >= 10000) {
      for (const [k, v] of limits) if (v.until <= now) limits.delete(k)
      if (limits.size >= 10000) fail(429, '访问频繁，请稍后再试')
    }
    limits.set(key, { count: 1, until: now + 60000 })
  } else if (++entry.count > max) fail(429, '操作过于频繁，请一分钟后重试')
}

function visitor(req: Request, token: string, mode: Link['mode']) {
  const link = visitorLink(req, token)
  if (link.mode !== mode) fail(403, '链接类型不符')
  const guestId = readVisitor(req, link)
  if (!guestId) fail(403, '访问已过期，请重新打开链接')
  return { link, guestId }
}

export function sharedReview(req: Request, token: string, versionId: string) {
  const access = visitor(req, token, 'review')
  checkVersion(access.link, versionId)
  return access
}

function checkVersion(link: Link, versionId: string) {
  const version = one(`SELECT v.assetId FROM versions v WHERE v.id=? AND
    (?=1 OR ?=v.id OR (? IS NULL AND v.number=(SELECT max(number) FROM versions WHERE assetId=v.assetId)))`,
    versionId, link.allVersions, link.versionId, link.versionId)
  if (!version) fail(404, '版本已更新，请重新打开链接')
  const asset = assetFor(version.assetId)
  if (asset.projectId !== link.projectId || (link.assetId && asset.id !== link.assetId)) fail(403, '文件不在分享范围内')
  if (link.folderId) {
    const found = one(`WITH RECURSIVE tree(id,parentId) AS (
      SELECT id,parentId FROM folders WHERE id=? AND projectId=? AND deletedAt IS NULL
      UNION SELECT f.id,f.parentId FROM folders f JOIN tree t ON f.id=t.parentId
        WHERE f.projectId=? AND f.deletedAt IS NULL
    ) SELECT 1 FROM tree WHERE id=?`, asset.folderId, link.projectId, link.projectId, link.folderId)
    if (!found) fail(403, '文件不在分享范围内')
  }
}

export function requireDownloadScope(req: Request, token: string) {
  const { link, guestId } = visitor(req, token, 'review')
  if (!link.allowDownload) fail(403, '分享人未开放下载')
  const { projectId, assetId, folderId, title, versionId } = link
  return { projectId, assetId, folderId, title, versionId, guestId, allVersions: !!link.allVersions }
}

export function requireSharedDownload(req: Request, token: string, versionIds: string[]) {
  const { link } = visitor(req, token, 'review')
  if (!link.allowDownload) fail(403, '分享人未开放下载')
  if (!versionIds.length) fail(400, '请选择要下载的文件')
  for (const versionId of versionIds) checkVersion(link, versionId)
  if (req.method === 'GET') run('UPDATE shares SET downloads=downloads+1 WHERE id=?', link.id)
}

export function requireSharedMedia(req: Request, token: string, versionId: string, download: boolean) {
  const { link } = sharedReview(req, token, versionId)
  if (download && !link.allowDownload) fail(403, '分享人未开放下载')
  if (download && req.method === 'GET' && (!req.headers.range || req.headers.range.startsWith('bytes=0-'))) {
    run('UPDATE shares SET downloads=downloads+1 WHERE id=?', link.id)
  }
}

export function requireCollection(req: Request, token: string) {
  const { link, guestId } = visitor(req, token, 'collect')
  return { projectId: link.projectId, folderId: link.folderId, creatorId: link.creatorId,
    teamId: link.teamId, shareId: link.id, visitorId: guestId }
}

export function recordCollection(shareId: string) {
  // A long upload may have outlived its space. This runs in the media commit transaction.
  const link = one(`SELECT s.token FROM shares s JOIN projects p ON p.id=s.projectId
    JOIN demoSpaces d ON d.teamId=p.teamId WHERE s.id=?`, shareId)
  if (link) activeLink(link.token)
  run('UPDATE shares SET uploads=uploads+1 WHERE id=?', shareId)
}

function publicData(link: Link, guestId: string): PublicShare {
  const { title, mode, expiresAt, projectId, folderId, assetId } = link
  const data: PublicShare = {
    title, mode, expiresAt, projectId, folderId, assetId, assets: [], folders: [],
    ...(publicDemo && { publicDemo: true }),
    allowComment: !!link.allowComment, allowDownload: !!link.allowDownload,
    versionId: link.versionId, versionNumber: link.versionNumber, allVersions: !!link.allVersions,
    allowFeedback: !!link.allowFeedback, watermark: !!link.watermark, watermarkText: watermarkText(guestId, link.watermark),
  }
  if (mode === 'collect') return {...data, maxFileBytes: collectionFileLimit(link.teamId, link.creatorId)}
  // Null starts at the project root. A folder link includes only descendants, never the parent path.
  const tree = `WITH RECURSIVE tree(id) AS (
    SELECT ? UNION SELECT f.id FROM folders f JOIN tree t ON f.parentId IS t.id
    WHERE f.projectId=? AND f.deletedAt IS NULL
  )`
  if (!assetId) data.folders = all<Folder>(tree + `
    SELECT f.* FROM folders f JOIN tree t ON t.id=f.id WHERE f.id IS NOT ? ORDER BY f.name`, folderId, projectId, folderId)

  const rows = all(tree + `
    SELECT a.name AS assetName, a.folderId AS parentFolder, a.createdAt AS assetCreated,
      v.*, (SELECT count(*) FROM comments c WHERE c.versionId=v.id AND c.shareId=? AND c.parentId IS NULL) AS visibleComments
    FROM assets a JOIN versions v ON v.assetId=a.id AND
      (?=1 OR ?=v.id OR (? IS NULL AND v.number=(SELECT max(number) FROM versions WHERE assetId=a.id)))
    WHERE a.projectId=? AND a.deletedAt IS NULL AND
      ((? IS NOT NULL AND a.id=?) OR (? IS NULL AND EXISTS (SELECT 1 FROM tree t WHERE t.id IS a.folderId)))
    ORDER BY a.createdAt DESC, a.id, v.number DESC`, folderId, projectId, link.id, link.allVersions,
    link.versionId, link.versionId, projectId, assetId, assetId, assetId)
  const assets = new Map<string, Asset>()
  for (const { assetName, parentFolder, assetCreated, visibleComments, ...row } of rows) {
    const version = toVersion(row)
    const asset: Asset = assets.get(version.assetId) ?? {
      id: version.assetId, name: assetName, projectId, folderId: assetId ? null : parentFolder,
      createdAt: assetCreated, createdBy: null, deletedAt: null, favorite: false,
      tags: [], comments: link.allowComment ? visibleComments : 0, versions: [],
    }
    asset.versions.push({ ...version, createdBy: null, uploaderName: null, approval: 'none', error: null, name: assetName })
    assets.set(asset.id, asset)
  }
  data.assets = [...assets.values()]
  return data
}

export function registerLinks(app: Express) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS shares (
      id TEXT PRIMARY KEY, token TEXT NOT NULL UNIQUE, title TEXT NOT NULL,
      projectId TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      folderId TEXT REFERENCES folders(id) ON DELETE CASCADE, assetId TEXT REFERENCES assets(id) ON DELETE CASCADE,
      mode TEXT NOT NULL CHECK(mode IN ('review','collect')),
      allowComment INTEGER NOT NULL, allowDownload INTEGER NOT NULL, passwordHash TEXT, authKey TEXT NOT NULL,
      creatorId TEXT NOT NULL REFERENCES users(id), createdAt INTEGER NOT NULL, expiresAt INTEGER,
      revoked INTEGER NOT NULL DEFAULT 0, visits INTEGER NOT NULL DEFAULT 0,
      downloads INTEGER NOT NULL DEFAULT 0, uploads INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS shares_project ON shares(projectId);
    CREATE TABLE IF NOT EXISTS share_options (
      shareId TEXT PRIMARY KEY REFERENCES shares(id) ON DELETE CASCADE,
      -- Preserve the selected ID if a version disappears. A missing lock must not expose a newer version.
      versionId TEXT, allVersions INTEGER NOT NULL,
      watermark INTEGER NOT NULL, allowFeedback INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS share_feedback (
      id TEXT PRIMARY KEY, shareId TEXT NOT NULL REFERENCES shares(id) ON DELETE CASCADE,
      versionId TEXT NOT NULL REFERENCES versions(id) ON DELETE CASCADE, guestId TEXT NOT NULL,
      guestName TEXT NOT NULL, decision TEXT NOT NULL CHECK(decision IN ('approved','changes')),
      note TEXT NOT NULL, createdAt INTEGER NOT NULL, UNIQUE(shareId,versionId,guestId)
    );
    CREATE INDEX IF NOT EXISTS feedback_version ON share_feedback(versionId);
  `)

  app.get('/api/teams/:teamId/shares', (req, res) => {
    const user = requireUser(req)
    const membership = role(user.id, req.params.teamId)
    checkDemoActive(req.params.teamId)
    const preview = user.trial?.readOnly && user.trial.teamId === req.params.teamId
    const scope = projectScope(user.id, req.params.teamId, preview ? 'view' : 'share')
    const links = all<Link>(linksQuery + ' WHERE p.id IN (SELECT value FROM json_each(?)) ORDER BY s.createdAt DESC',
      JSON.stringify(scope))
    if (preview) return res.json(links.map(link => ({...describe(link, user.id, membership),token:'',canManage:false})))
    res.json(links.filter(link => canPublish(accessFor(user.id,link.projectId),link)).map(link => describe(link, user.id, membership)))
  })

  app.post('/api/teams/:teamId/shares', async (req, res) => {
    const user = requireUser(req)
    const { teamId } = req.params
    const membership = role(user.id, teamId)
    ensureLinkCapacity(teamId)
    const body = req.body ?? {}
    const { projectId, assetId = null, folderId = null, mode } = body
    if (typeof projectId !== 'string' || (mode !== 'review' && mode !== 'collect') ||
        (assetId !== null && (typeof assetId !== 'string' || !assetId || folderId !== null || mode === 'collect')) ||
        (folderId !== null && (typeof folderId !== 'string' || !folderId))) fail(400, '请检查链接目标和类型')
    const code = passwordValue(body.password ?? '')
    requireAccess(user.id, projectId, 'share')
    const hash = code ? await hashPassword(code) : null
    const rights = requireAccess(user.id, projectId, 'share')
    const project = projectFor(projectId)
    if (project.teamId !== teamId) fail(404, '项目不存在')
    validateTarget(projectId, folderId, assetId)
    const values = options(body, mode, assetId, rights)
    const shareId = id()
    tx(() => {
      // Recheck after asynchronous password hashing, including concurrent creates.
      if (code) ensureLinkCapacity(teamId)
      run(`INSERT INTO shares (id,token,title,projectId,folderId,assetId,mode,allowComment,allowDownload,
        passwordHash,authKey,creatorId,createdAt,expiresAt) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        shareId, secret(), values.title, projectId, folderId, assetId, mode, values.allowComment,
        values.allowDownload, hash, secret(), user.id, Date.now(), effectiveExpiry(teamId, values.expiresAt))
      saveOptions(shareId, values)
      audit(teamId, user.id, mode === 'review' ? '创建分享' : '创建收集', values.title)
    })
    res.json(describe(one<Link>(linksQuery + ' WHERE s.id=?', shareId)!, user.id, membership))
  })

  app.patch('/api/shares/:id', async (req, res) => {
    const user = requireUser(req)
    const body = req.body ?? {}
    const before = manage(req.params.id, user.id).link
    const code = body.password === undefined ? undefined : passwordValue(body.password)
    const hash = code ? await hashPassword(code) : null
    const { role, link } = manage(req.params.id, user.id)
    if (before.authKey !== link.authKey) fail(409, '访问码已更新，请刷新再试')
    const values = options(body, link.mode, link.assetId, accessFor(user.id, link.projectId), link)
    tx(() => {
      run(`UPDATE shares SET title=?,allowComment=?,allowDownload=?,expiresAt=?,passwordHash=?,authKey=? WHERE id=?`,
        values.title, values.allowComment, values.allowDownload, effectiveExpiry(link.teamId, values.expiresAt),
        code === undefined ? link.passwordHash : hash, code === undefined ? link.authKey : secret(), link.id)
      saveOptions(link.id, values)
      audit(link.teamId, user.id, '修改链接', values.title)
    })
    res.json(describe(one<Link>(linksQuery + ' WHERE s.id=?', link.id)!, user.id, role))
  })

  app.delete('/api/shares/:id', (req, res) => {
    const user = requireUser(req)
    const { link } = manage(req.params.id, user.id)
    tx(() => {
      run('UPDATE shares SET revoked=1 WHERE id=?', link.id)
      audit(link.teamId, user.id, '撤销链接', link.title)
    })
    res.json({ ok: true })
  })

  app.post('/api/public/:token/open', async (req, res) => {
    let link = visitorLink(req, req.params.token)
    let guestId = readVisitor(req, link)
    if (!guestId) {
      if (link.passwordHash) {
        if (!req.body?.password) fail(403, '请输入访问码')
        limitGuest(req, 'code/' + link.id, 10)
        const code = passwordValue(req.body.password)
        const valid = await verifyPassword(code, link.passwordHash)
        const current = visitorLink(req, req.params.token)
        if (!valid || link.authKey !== current.authKey) fail(403, '访问码不正确')
        link = current
      }
      guestId = setVisitor(req, res, link)
    }
    const data = publicData(link, guestId)
    run('UPDATE shares SET visits=visits+1 WHERE id=?', link.id)
    res.set('Cache-Control', 'no-store').json(data)
  })

  app.get('/api/public/:token', (req, res) => {
    const link = visitorLink(req, req.params.token)
    const guestId = readVisitor(req, link)
    if (!guestId) fail(403, '访问已过期，请重新打开链接')
    res.set('Cache-Control', 'no-store').json(publicData(link, guestId))
  })
}
