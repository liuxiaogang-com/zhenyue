import type { Express, Request } from 'express'
import { all, audit, db, fail, id, one, role, run, tx } from './core.ts'
import { requireUser } from './auth.ts'
import { accessFor, isExternal, projectScope, requireVersionAccess } from './access.ts'
import { checkDemoActive, isDemoTeam } from './demo-policy.ts'
import { feedbackFor, limitGuest, registerLinks, revokeIneligibleLinks, sharedReview, watermarkText } from './social-links.ts'
import { can, noAccess, type Access as Rights, type Role } from '../shared/types.ts'
import type { ApprovalItem, ApprovalReviewer, ReviewComment, ReviewData, Stroke } from '../shared/social.ts'

export { requireSharedMedia, requireCollection, recordCollection, requireDownloadScope, requireSharedDownload } from './social-links.ts'

interface VersionInfo {
  teamId: string
  projectId: string
  assetName: string
  approval: string
  duration: number
  number: number
}

interface Access extends VersionInfo {
  userId: string | null
  userName: string
  role: Role | null
  shareId: string | null
  guestId: string | null
  canComment: boolean
  rights: Rights
  externalMember: boolean
  canFeedback: boolean
  watermarkText: string
}

interface CommentRow extends Omit<ReviewComment, 'drawing' | 'resolved' | 'canDelete' | 'canResolve' | 'guest' | 'external'> {
  drawing: string
  resolved: number
  guestId: string | null
  shareId: string | null
  hasReplies: number
}

const visibleAssets = `p.archived=0 AND a.deletedAt IS NULL AND
  (a.folderId IS NULL OR a.folderId IN (SELECT id FROM liveFolders))`

function versionInfo(versionId: string) {
  const info = one<VersionInfo>(`
    SELECT p.teamId, p.id projectId, a.name assetName, v.approval, v.duration, v.number FROM versions v
    JOIN assets a ON a.id=v.assetId JOIN projects p ON p.id=a.projectId
    WHERE v.id=? AND ${visibleAssets}`, versionId) ?? fail(404, '版本不存在或已移除')
  checkDemoActive(info.teamId)
  return info
}

const demoLimits = {
  comments: [2000, '条评论和回复'],
  approvals: [500, '轮审批'],
  share_feedback: [1000, '条访客审阅结论'],
} as const

function ensureDemoCapacity(teamId: string, table: keyof typeof demoLimits) {
  if (!isDemoTeam(teamId)) return
  const [max, noun] = demoLimits[table]
  const count = one(`SELECT count(*) n FROM ${table} r JOIN versions v ON v.id=r.versionId
    JOIN assets a ON a.id=v.assetId JOIN projects p ON p.id=a.projectId WHERE p.teamId=?`, teamId).n
  if (count >= max) fail(429, `每个体验空间最多保存 ${max} ${noun}，已达到上限`)
}

function access(req: Request, versionId: string): Access {
  if (req.query.share !== undefined) {
    if (typeof req.query.share !== 'string') fail(400, '无效的分享链接')
    const { link, guestId } = sharedReview(req, req.query.share, versionId)
    return { ...versionInfo(versionId), userId: null, userName: '', role: null, shareId: link.id,
      guestId, canComment: !!link.allowComment, rights: noAccess(), externalMember: false,
      canFeedback: !!link.allowFeedback, watermarkText: watermarkText(guestId, link.watermark) }
  }
  const user = requireUser(req)
  const rights = requireVersionAccess(user.id, versionId)
  const info = versionInfo(versionId)
  const membership = role(user.id, info.teamId)
  return { ...info, userId: user.id, userName: user.name, role: membership, shareId: null, guestId: null,
    canComment: rights.comment, rights, externalMember: isExternal(user.id, info.teamId),
    canFeedback: false, watermarkText: '' }
}

const isPublic = 'c.shareId IS NULL AND EXISTS(SELECT 1 FROM project_comments pc WHERE pc.commentId=c.id)'
const commentQuery = `SELECT c.*, EXISTS(SELECT 1 FROM comments r WHERE r.parentId=c.id) hasReplies,
  CASE WHEN c.shareId IS NOT NULL THEN 'link' WHEN ${isPublic} THEN 'project' ELSE 'internal' END visibility FROM comments c`

export function visibleCommentCount(userId: string, versionId: string): number {
  const info = one(`SELECT p.teamId,p.id projectId,v.number=(SELECT max(number) FROM versions WHERE assetId=a.id) latest
    FROM versions v JOIN assets a ON a.id=v.assetId JOIN projects p ON p.id=a.projectId
    WHERE v.id=? AND ${visibleAssets}`, versionId)
  if (!info) return 0
  const rights = accessFor(userId, info.projectId)
  if (!rights.view || (!rights.history && !info.latest)) return 0
  const filter = isExternal(userId, info.teamId) ? ' AND ' + isPublic : ''
  return one('SELECT count(*) n FROM comments c WHERE c.versionId=? AND c.parentId IS NULL' + filter, versionId).n
}

function visibleTo(row: CommentRow, viewer: Access) {
  if (viewer.shareId) return viewer.canComment && row.shareId === viewer.shareId
  return !viewer.externalMember || row.visibility === 'project'
}

function commentInfo(row: CommentRow, viewer: Access): ReviewComment {
  const { guestId, shareId, hasReplies, ...comment } = row
  const mine = viewer.guestId ? guestId === viewer.guestId : row.authorId === viewer.userId
  const editor = viewer.rights.edit && viewer.canComment
  return {
    ...comment, authorId: viewer.shareId || viewer.externalMember ? null : comment.authorId, guest: guestId !== null,
    external: !!shareId, drawing: JSON.parse(row.drawing), resolved: !!row.resolved,
    canDelete: !!editor || (viewer.canComment && mine && !hasReplies),
    canResolve: !viewer.shareId && !viewer.externalMember && viewer.canComment && !row.parentId,
  }
}

function getComment(req: Request, commentId: string) {
  const row = one<CommentRow>(commentQuery + ' WHERE c.id=?', commentId)
  if (!row) fail(404, '评论已移除')
  const viewer = access(req, row.versionId)
  if (!visibleTo(row, viewer)) fail(404, '评论不存在')
  return { viewer, comment: commentInfo(row, viewer) }
}

function trimmed(value: unknown, max: number, label: string, required = false) {
  if (typeof value !== 'string' || (required && !value.trim()) || value.trim().length > max)
    fail(400, label + (required ? '不能为空，且' : '') + '最多 ' + max + ' 个字符')
  return value.trim()
}

function drawingValue(value: unknown): Stroke[] {
  if (!Array.isArray(value) || value.length > 100) fail(400, '单次标注最多 100 笔')
  let total = 0
  return value.map(stroke => {
    if (!stroke || typeof stroke.color !== 'string' || !/^#[0-9a-f]{6}$/i.test(stroke.color) ||
        (stroke.tool !== undefined && !['pen', 'rect', 'arrow', 'ellipse'].includes(stroke.tool)) ||
        !Array.isArray(stroke.points) || !stroke.points.length) fail(400, '标注格式无效')
    total += stroke.points.length
    if (total > 10000) fail(400, '标注过多，请分几条发送')
    for (const point of stroke.points) {
      if (!Array.isArray(point) || point.length !== 2 || !point.every(n => Number.isFinite(n) && n >= 0 && n <= 1))
        fail(400, '标注坐标超出画面范围')
    }
    return { color: stroke.color, tool: stroke.tool ?? 'pen', points: stroke.points }
  })
}

function timestamp(value: unknown, duration: number) {
  if (value === undefined || value === null) return null
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > duration + 0.25)
    fail(400, '时间码超出素材时长')
  return Math.min(value, duration)
}

function commentRoutes(app: Express) {
  app.post('/api/versions/:versionId/comments', (req, res) => {
    const { versionId } = req.params
    const viewer = access(req, versionId)
    if (!viewer.canComment) fail(403, '当前没有评论权限')
    if (viewer.guestId) limitGuest(req, 'comment/' + viewer.shareId, 60)
    const body = req.body ?? {}
    const authorName = viewer.guestId ? trimmed(body.guestName, 40, '署名', true) : viewer.userName
    const parentId = body.parentId ?? null
    let threadShare = viewer.shareId
    let projectVisible = viewer.externalMember
    if (parentId !== null) {
      if (typeof parentId !== 'string') fail(400, '回复对象不正确')
      const parent = one<CommentRow>(commentQuery + ' WHERE c.id=? AND c.versionId=? AND c.parentId IS NULL', parentId, versionId)
      if (!parent || !visibleTo(parent, viewer)) fail(404, '原评论不存在')
      threadShare = parent.shareId
      projectVisible = parent.visibility === 'project'
    } else if (!threadShare && !viewer.externalMember) {
      if (body.visibility !== undefined && !['internal', 'project'].includes(body.visibility)) fail(400, '评论可见范围无效')
      projectVisible = body.visibility === 'project'
    }
    const drawing = drawingValue(body.drawing ?? [])
    const text = trimmed(body.text ?? '', 3000, '评论', !drawing.length)
    const time = timestamp(body.time, viewer.duration)
    const endTime = timestamp(body.endTime, viewer.duration)
    if (endTime !== null && (time === null || endTime < time)) fail(400, '结束时间不能早于开始时间')
    tx(() => {
      ensureDemoCapacity(viewer.teamId, 'comments')
      const commentId = id()
      run(`INSERT INTO comments (id,versionId,parentId,shareId,authorId,authorName,guestId,
          text,time,endTime,drawing,createdAt) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
        commentId, versionId, parentId, threadShare, viewer.userId, authorName, viewer.guestId,
        text, time, endTime, JSON.stringify(drawing), Date.now())
      if (projectVisible) run('INSERT INTO project_comments(commentId) VALUES(?)', commentId)
      audit(viewer.teamId, viewer.userId, parentId ? '回复评论' : '发表评论',
        viewer.guestId ? `访客 ${authorName} · ${viewer.assetName}` : viewer.assetName)
    })
    res.json({ ok: true })
  })

  app.post('/api/versions/:versionId/feedback', (req, res) => {
    const { versionId } = req.params
    const viewer = access(req, versionId)
    if (!viewer.guestId || !viewer.shareId || !viewer.canFeedback) fail(403, '此链接未开放访客审阅意见')
    limitGuest(req, 'feedback/' + viewer.shareId, 30)
    const guestName = trimmed(req.body?.guestName, 40, '署名', true)
    const decision = req.body?.decision
    if (decision !== 'approved' && decision !== 'changes') fail(400, '请选择通过或需要修改')
    const note = trimmed(req.body?.note ?? '', 1000, '审阅意见')
    tx(() => {
      if (isDemoTeam(viewer.teamId) && !one(
        'SELECT 1 FROM share_feedback WHERE shareId=? AND versionId=? AND guestId=?',
        viewer.shareId, versionId, viewer.guestId)) ensureDemoCapacity(viewer.teamId, 'share_feedback')
      run(`INSERT INTO share_feedback(id,shareId,versionId,guestId,guestName,decision,note,createdAt) VALUES(?,?,?,?,?,?,?,?)
        ON CONFLICT(shareId,versionId,guestId) DO UPDATE SET guestName=excluded.guestName,
          decision=excluded.decision,note=excluded.note,createdAt=excluded.createdAt`,
        id(), viewer.shareId, versionId, viewer.guestId, guestName, decision, note, Date.now())
      audit(viewer.teamId, null, decision === 'approved' ? '访客确认通过' : '访客建议修改',
        `${guestName} · ${viewer.assetName} · V${viewer.number}`)
    })
    res.json({ ok: true })
  })

  app.patch('/api/comments/:id', (req, res) => {
    const { viewer, comment } = getComment(req, req.params.id)
    if (!comment.canResolve) fail(403, '无权修改这条评论的状态')
    const resolved = req.body?.resolved
    if (typeof resolved !== 'boolean') fail(400, '评论状态无效')
    tx(() => {
      run('UPDATE comments SET resolved=? WHERE id=?', Number(resolved), comment.id)
      audit(viewer.teamId, viewer.userId, resolved ? '解决评论' : '重新打开评论', viewer.assetName)
    })
    res.json({ ok: true })
  })

  app.delete('/api/comments/:id', (req, res) => {
    const { viewer, comment } = getComment(req, req.params.id)
    if (!comment.canDelete) fail(403, '无权删除这条评论')
    tx(() => {
      run('DELETE FROM comments WHERE id=?', comment.id)
      audit(viewer.teamId, viewer.userId, '删除评论', viewer.assetName)
    })
    res.json({ ok: true })
  })
}

const approvalQuery = `
  SELECT r.*, u.name creatorName, a.id assetId, a.name assetName,
    v.number versionNumber, p.id projectId, p.name projectName,
    v.number=(SELECT max(number) FROM versions WHERE assetId=a.id) latest
  FROM approvals r JOIN users u ON u.id=r.creatorId JOIN versions v ON v.id=r.versionId
  JOIN assets a ON a.id=v.assetId JOIN projects p ON p.id=a.projectId
  WHERE ${visibleAssets}`

function approvals(userId: string, membership: Role, teamId: string, versionId?: string): ApprovalItem[] {
  const external = isExternal(userId, teamId)
  const filter = versionId ? 'r.versionId=?' : 'p.id IN (SELECT value FROM json_each(?))'
  const key = versionId ?? JSON.stringify(projectScope(userId, teamId, external ? 'approve' : 'view'))
  const rows = all<ApprovalItem & { latest: number }>(approvalQuery + ` AND ${filter} ORDER BY r.createdAt DESC,r.rowid DESC`, key)
  const votes = new Map<string, ApprovalReviewer[]>()
  if (rows.length) {
    const results = all<ApprovalReviewer & {approvalId: string}>(`
      SELECT d.approvalId,d.userId id,d.name,d.decision,d.note,d.decidedAt FROM approval_votes d
      JOIN approvals r ON r.id=d.approvalId JOIN versions v ON v.id=r.versionId
      JOIN assets a ON a.id=v.assetId JOIN projects p ON p.id=a.projectId
      WHERE ${visibleAssets} AND ${filter} AND (? IS NULL OR d.userId=?) ORDER BY d.rowid`,
      key, external ? userId : null, userId)
    for (const { approvalId, ...vote } of results) {
      const list = votes.get(approvalId) ?? []
      list.push(vote)
      votes.set(approvalId, list)
    }
  }
  const permissions = new Map<string, Rights>()
  const result: ApprovalItem[] = []
  for (const { latest, ...row } of rows) {
    const rights = permissions.get(row.projectId) ?? accessFor(userId, row.projectId)
    permissions.set(row.projectId, rights)
    if (!rights.view || (!latest && !rights.history)) continue
    const reviewers = votes.get(row.id) ?? []
    if (external && (!rights.approve || !reviewers.length)) continue
    result.push({
      id: row.id, versionId: row.versionId, assetId: row.assetId, assetName: row.assetName, versionNumber: row.versionNumber,
      projectId: row.projectId, projectName: row.projectName, note: row.note, status: row.status, createdAt: row.createdAt,
      creatorId: external ? '' : row.creatorId, creatorName: row.creatorName, reviewers,
      canCancel: row.status === 'pending' && rights.submit && (row.creatorId === userId || can(membership, 'admin')),
      canDecide: row.status === 'pending' && rights.approve &&
        reviewers.some(v => v.id === userId && v.decision === 'pending'),
    })
  }
  return result
}

function reviewerOptions(teamId: string, projectId: string) {
  return all<{id: string; name: string}>(`
    SELECT u.id,u.name FROM users u JOIN members m ON m.userId=u.id
    WHERE m.teamId=? ORDER BY u.name`, teamId).filter(m => accessFor(m.id, projectId).approve)
}

function reviewData(req: Request, versionId: string): ReviewData {
  const viewer = access(req, versionId)
  const filter = viewer.shareId ? ' AND c.shareId=?' : viewer.externalMember ? ' AND ' + isPublic : ''
  const params = viewer.shareId ? [versionId, viewer.shareId] : [versionId]
  const comments = viewer.shareId && !viewer.canComment ? [] :
    all<CommentRow>(commentQuery + ' WHERE c.versionId=?' + filter + ' ORDER BY c.createdAt,c.rowid', ...params)
  const canSubmit = viewer.rights.submit && viewer.approval !== 'pending'
  const feedback = viewer.shareId && viewer.guestId
    ? viewer.canFeedback ? feedbackFor({versionId, shareId: viewer.shareId, guestId: viewer.guestId}) : []
    : viewer.externalMember ? [] : feedbackFor({versionId})
  return {
    comments: comments.map(row => commentInfo(row, viewer)),
    approvals: viewer.userId && viewer.role ? approvals(viewer.userId, viewer.role, viewer.teamId, versionId) : [],
    canComment: viewer.canComment, canSubmit,
    reviewers: canSubmit ? reviewerOptions(viewer.teamId, viewer.projectId) : [],
    canChooseVisibility: viewer.canComment && !viewer.shareId && !viewer.externalMember,
    canFeedback: viewer.canFeedback, feedback, watermarkText: viewer.watermarkText,
  }
}

function recordState(approvalId: string, versionId: string, status: ApprovalItem['status']) {
  run('UPDATE approvals SET status=? WHERE id=?', status, approvalId)
  // Cancelling a new round restores the last completed decision on this exact version.
  const versionState = status === 'cancelled' ? one(`SELECT status FROM approvals
    WHERE versionId=? AND status IN ('approved','changes') ORDER BY createdAt DESC,rowid DESC LIMIT 1`,
    versionId)?.status ?? 'none' : status
  run('UPDATE versions SET approval=? WHERE id=?', versionState, versionId)
}

/** Called within the same transaction as a membership, role or project permission change. */
export function reconcileAccess(teamId: string, actorId: string) {
  if (!one("SELECT 1 FROM sqlite_master WHERE type='table' AND name='shares'")) return
  revokeIneligibleLinks(teamId, actorId)
  const pending = all(`SELECT r.id,r.versionId,p.id projectId,a.name,d.userId FROM approvals r
    JOIN approval_votes d ON d.approvalId=r.id JOIN versions v ON v.id=r.versionId
    JOIN assets a ON a.id=v.assetId JOIN projects p ON p.id=a.projectId
    WHERE r.status='pending' AND d.decision='pending' AND p.teamId=?`, teamId)
  const cancelled = new Set<string>()
  for (const row of pending) {
    if (cancelled.has(row.id) || accessFor(row.userId, row.projectId).approve) continue
    const reason = '审批人已失去该项目的审批权限'
    run('UPDATE approvals SET cancelledBy=?,cancelledAt=?,cancelNote=? WHERE id=?', actorId, Date.now(), reason, row.id)
    recordState(row.id, row.versionId, 'cancelled')
    audit(teamId, actorId, '权限变更，撤销审批', row.name + ' · ' + reason)
    cancelled.add(row.id)
  }
}

function approvalRoutes(app: Express) {
  app.get('/api/teams/:teamId/approvals', (req, res) => {
    const user = requireUser(req)
    const { teamId } = req.params
    const membership = role(user.id, teamId)
    checkDemoActive(teamId)
    res.json(approvals(user.id, membership, teamId))
  })

  app.post('/api/versions/:versionId/approvals', (req, res) => {
    const user = requireUser(req)
    const { versionId } = req.params
    const info = versionInfo(versionId)
    requireVersionAccess(user.id, versionId, 'submit')
    if (info.approval === 'pending') fail(409, '此版本已有进行中的审批')
    const ids: unknown = req.body?.reviewerIds
    if (!Array.isArray(ids) || !ids.length || ids.length !== new Set(ids).size) fail(400, '请指定审批人且不要重复')
    const members = new Map(reviewerOptions(info.teamId, info.projectId).map(m => [m.id, m.name]))
    if (!ids.every(key => members.has(key))) fail(400, '审批人已离开团队或没有审批权限，请重新选择')
    const note = trimmed(req.body?.note ?? '', 1000, '审批备注')
    tx(() => {
      ensureDemoCapacity(info.teamId, 'approvals')
      const approvalId = id()
      run('INSERT INTO approvals (id,versionId,creatorId,note,createdAt) VALUES(?,?,?,?,?)',
        approvalId, versionId, user.id, note, Date.now())
      for (const userId of ids) run('INSERT INTO approval_votes (approvalId,userId,name) VALUES(?,?,?)',
        approvalId, userId, members.get(userId)!)
      run("UPDATE versions SET approval='pending' WHERE id=?", versionId)
      audit(info.teamId, user.id, '发起审批', `${info.assetName} · V${info.number} · ${ids.length} 人`)
    })
    res.json({ ok: true })
  })

  app.post('/api/approvals/:id/decide', (req, res) => {
    const user = requireUser(req)
    const approval = one('SELECT * FROM approvals WHERE id=?', req.params.id)
    if (!approval) fail(404, '审批不存在')
    const info = versionInfo(approval.versionId)
    const membership = role(user.id, info.teamId)
    const decision = req.body?.decision
    requireVersionAccess(user.id, approval.versionId, decision === 'cancelled' ? 'submit' : 'approve')
    if (isExternal(user.id, info.teamId) && !one('SELECT 1 FROM approval_votes WHERE approvalId=? AND userId=?',
      approval.id, user.id)) fail(403, '你未被指派此审批')
    if (approval.status !== 'pending') fail(409, '审批已经结束，请刷新')
    if (!['approved', 'changes', 'cancelled'].includes(decision)) fail(400, '请选择审批结果')
    const note = trimmed(req.body?.note ?? '', 1000, '审批备注')
    tx(() => {
      let status = decision
      if (decision === 'cancelled') {
        if (approval.creatorId !== user.id && !can(membership, 'admin')) fail(403, '仅发起人或管理员可撤销审批')
        run('UPDATE approvals SET cancelledBy=?,cancelledAt=?,cancelNote=? WHERE id=?', user.id, Date.now(), note, approval.id)
      } else {
        const changed = run(`UPDATE approval_votes SET decision=?,note=?,decidedAt=?
          WHERE approvalId=? AND userId=? AND decision='pending'`, decision, note, Date.now(), approval.id, user.id)
        if (!changed.changes) fail(403, '你未被指派，或已提交过审批意见')
        if (decision === 'approved' && one("SELECT 1 FROM approval_votes WHERE approvalId=? AND decision='pending'", approval.id))
          status = 'pending'
      }
      recordState(approval.id, approval.versionId, status)
      const action = decision === 'cancelled' ? '撤销审批' : decision === 'changes' ? '要求修改' : '同意通过'
      audit(info.teamId, user.id, action, `${info.assetName} · V${info.number}`)
    })
    res.json({ ok: true })
  })
}

export function register(app: Express) {
  registerLinks(app)
  db.exec(`
    CREATE TABLE IF NOT EXISTS comments (
      id TEXT PRIMARY KEY, versionId TEXT NOT NULL REFERENCES versions(id) ON DELETE CASCADE,
      parentId TEXT REFERENCES comments(id) ON DELETE CASCADE, shareId TEXT REFERENCES shares(id) ON DELETE SET NULL,
      authorId TEXT REFERENCES users(id), authorName TEXT NOT NULL, guestId TEXT, text TEXT NOT NULL,
      time REAL, endTime REAL, drawing TEXT NOT NULL DEFAULT '[]', resolved INTEGER NOT NULL DEFAULT 0,
      createdAt INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS comments_version ON comments(versionId,parentId);
    CREATE INDEX IF NOT EXISTS comment_replies ON comments(parentId);
    CREATE TABLE IF NOT EXISTS project_comments (
      commentId TEXT PRIMARY KEY REFERENCES comments(id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS approvals (
      id TEXT PRIMARY KEY, versionId TEXT NOT NULL REFERENCES versions(id) ON DELETE CASCADE,
      creatorId TEXT NOT NULL REFERENCES users(id), note TEXT NOT NULL DEFAULT '', createdAt INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','changes','cancelled')),
      cancelledBy TEXT REFERENCES users(id), cancelledAt INTEGER, cancelNote TEXT
    );
    CREATE INDEX IF NOT EXISTS approvals_version ON approvals(versionId);
    CREATE UNIQUE INDEX IF NOT EXISTS one_pending ON approvals(versionId) WHERE status='pending';
    CREATE TABLE IF NOT EXISTS approval_votes (
      approvalId TEXT NOT NULL REFERENCES approvals(id) ON DELETE CASCADE, userId TEXT NOT NULL REFERENCES users(id),
      name TEXT NOT NULL, decision TEXT NOT NULL DEFAULT 'pending' CHECK(decision IN ('pending','approved','changes')),
      note TEXT NOT NULL DEFAULT '', decidedAt INTEGER, PRIMARY KEY(approvalId,userId)
    );
  `)
  app.get('/api/versions/:versionId/review', (req, res) => {
    res.set('Cache-Control', 'no-store').json(reviewData(req, req.params.versionId))
  })
  commentRoutes(app)
  approvalRoutes(app)
}
