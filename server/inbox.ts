import type { Express } from 'express'
import { isExternal, projectScope } from './access.ts'
import { requireUser } from './auth.ts'
import { db, fail, role } from './core.ts'

// Derive both the badge and the list from live permissions. Read receipts contain no message text.
function scope(userId: string, teamId: string) {
  role(userId, teamId)
  const allowed = (cap: 'view' | 'history' | 'approve' | 'submit') => JSON.stringify(projectScope(userId, teamId, cap))
  return {
    userId, teamId, internal: Number(!isExternal(userId, teamId)),
    projects: allowed('view'), history: allowed('history'), approve: allowed('approve'), submit: allowed('submit')
  }
}

const inbox = `
  WITH visible AS (
    SELECT p.name projectName, a.id assetId, a.name assetName, a.createdBy assetOwner,
      v.id versionId, v.number versionNumber, v.createdBy uploader, v.createdAt uploadedAt,
      p.id IN (SELECT value FROM json_each(:approve)) canApprove, p.id IN (SELECT value FROM json_each(:submit)) canSubmit
    FROM projects p
    JOIN assets a ON a.projectId=p.id AND a.deletedAt IS NULL
    JOIN versions v ON v.assetId=a.id
    WHERE p.teamId=:teamId AND p.archived=0 AND p.id IN (SELECT value FROM json_each(:projects))
      AND (a.folderId IS NULL OR a.folderId IN (SELECT id FROM liveFolders))
      AND (p.id IN (SELECT value FROM json_each(:history)) OR v.number=(SELECT max(number) FROM versions WHERE assetId=a.id))
  ), notices(id, versionId, kind, actor, snippet, createdAt) AS (
    SELECT 'request:'||r.id, r.versionId, 'request', CASE WHEN :internal THEN u.name END,
      substr(r.note,1,140), r.createdAt
    FROM approval_votes d JOIN approvals r ON r.id=d.approvalId
    JOIN users u ON u.id=r.creatorId JOIN visible v ON v.versionId=r.versionId
    WHERE d.userId=:userId AND d.decision='pending' AND r.status='pending' AND v.canApprove
    UNION ALL
    SELECT 'result:'||r.id, r.versionId, r.status, NULL,
      substr(coalesce(r.cancelNote,d.note,''),1,140), coalesce(r.cancelledAt,d.decidedAt,r.createdAt)
    FROM approvals r JOIN visible v ON v.versionId=r.versionId
    LEFT JOIN approval_votes d ON d.rowid=(
      SELECT rowid FROM approval_votes WHERE approvalId=r.id AND decision=r.status
      ORDER BY decidedAt DESC,rowid DESC LIMIT 1
    )
    WHERE :internal AND v.canSubmit AND r.creatorId=:userId AND r.status<>'pending'
      AND r.cancelledBy IS NOT :userId
    UNION ALL
    SELECT 'comment:'||c.id, c.versionId, CASE WHEN c.parentId IS NULL THEN 'comment' ELSE 'reply' END,
      c.authorName, substr(c.text,1,140), c.createdAt
    FROM comments c LEFT JOIN project_comments pc ON pc.commentId=c.id
    JOIN visible v ON v.versionId=c.versionId
    WHERE c.authorId<>:userId AND c.shareId IS NULL AND c.guestId IS NULL AND (
      (c.parentId IS NULL AND pc.commentId IS NOT NULL AND (v.uploader=:userId OR v.assetOwner=:userId))
      OR EXISTS (SELECT 1 FROM comments parent LEFT JOIN project_comments pp ON pp.commentId=parent.id
        WHERE parent.id=c.parentId AND parent.versionId=c.versionId AND parent.authorId=:userId AND parent.shareId IS NULL
          AND (:internal OR (pp.commentId IS NOT NULL AND pc.commentId IS NOT NULL)))
    )
    UNION ALL
    SELECT 'version:'||v.versionId, v.versionId, 'version', CASE WHEN :internal THEN u.name END, '', v.uploadedAt
    FROM visible v LEFT JOIN users u ON u.id=v.uploader
    WHERE v.versionNumber>1 AND v.uploader IS NOT :userId AND
      (v.assetOwner=:userId OR EXISTS (SELECT 1 FROM versions previous WHERE previous.assetId=v.assetId
        AND previous.number<v.versionNumber AND previous.createdBy=:userId))
  ), messages AS (
    SELECT n.*, v.assetId, v.assetName, v.projectName, v.versionNumber, seen.noticeId IS NULL unread
    FROM notices n JOIN visible v ON v.versionId=n.versionId
    LEFT JOIN inbox_reads seen ON seen.teamId=:teamId AND seen.userId=:userId AND seen.noticeId=n.id
  )
`

export function register(app: Express) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS inbox_reads (
      teamId TEXT NOT NULL, userId TEXT NOT NULL, noticeId TEXT NOT NULL,
      versionId TEXT NOT NULL REFERENCES versions(id) ON DELETE CASCADE,
      FOREIGN KEY(teamId,userId) REFERENCES members(teamId,userId) ON DELETE CASCADE,
      PRIMARY KEY(teamId,userId,noticeId)
    );
    CREATE INDEX IF NOT EXISTS inbox_version ON inbox_reads(versionId);
    CREATE INDEX IF NOT EXISTS inbox_reviewer ON approval_votes(userId,decision);
    CREATE INDEX IF NOT EXISTS inbox_creator ON approvals(creatorId,status);
  `)
  app.get('/api/teams/:teamId/inbox', (req, res) => {
    const params = scope(requireUser(req).id, req.params.teamId)
    const totals = db.prepare(inbox + 'SELECT count(*) total, count(*) FILTER (WHERE unread) unread FROM messages').get(params)
    if (req.query.summary === '1') return res.json(totals)
    const limit = Number(req.query.limit ?? 30)
    const offset = Number(req.query.offset ?? 0)
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100 || !Number.isSafeInteger(offset) || offset < 0)
      fail(400, '通知分页参数无效')
    const items = db.prepare(inbox + 'SELECT * FROM messages ORDER BY createdAt DESC,id DESC LIMIT :limit OFFSET :offset')
      .all({ ...params, limit, offset }).map(row => ({ ...row, unread: !!row.unread }))
    res.json({ ...totals, items, asOf: Date.now() })
  })
  app.post('/api/teams/:teamId/inbox/read', (req, res) => {
    const params = scope(requireUser(req).id, req.params.teamId)
    const { id, through } = req.body ?? {}
    const insert = inbox + `INSERT INTO inbox_reads(teamId,userId,noticeId,versionId)
      SELECT :teamId,:userId,id,versionId FROM messages WHERE `
    if (typeof id === 'string' && id && through === undefined) {
      // Validate visibility even on a second click before opening a version.
      const result = db.prepare(insert + 'id=:id ON CONFLICT DO NOTHING').run({ ...params, id })
      if (!result.changes && !db.prepare(inbox + 'SELECT 1 FROM messages WHERE id=:id').get({ ...params, id }))
        fail(404, '通知已失效，请刷新收件箱')
    } else if (id === undefined && Number.isSafeInteger(through) && through > 0 && through <= Date.now()) {
      db.prepare(insert + 'unread AND createdAt<=:through ON CONFLICT DO NOTHING').run({ ...params, through })
    } else fail(400, '请指定要标为已读的通知')
    res.json({ ok: true })
  })
}
