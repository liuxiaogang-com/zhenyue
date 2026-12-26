import { randomBytes } from 'node:crypto'
import type { Express } from 'express'
import { can, capabilities, validAccess, type Access, type Member, type Role, type Team } from '../shared/types.ts'
import type { InvitePreview, TeamInvite } from '../shared/teams.ts'
import { getUser, requireUser, startTemporarySession } from './auth.ts'
import { all, audit, db, fail, id, one, requireRole, run, tx } from './core.ts'
import { isExternal, overrideFor, projectScope, setExternal, setOverride } from './access.ts'
import { projectGrant, registerProjectAccess, teamMembers } from './team-access.ts'
import { reconcileAccess } from './social.ts'
import { checkDemoActive, demoIdentity, isDemoTeam, publicDemo } from './demo-policy.ts'

const roleNames = { owner: '所有者', admin: '管理员', editor: '编辑者', reviewer: '审阅者', viewer: '浏览者' }

function checkedName(value: unknown, label: '团队名称' | '显示名称' | '署名') {
  const limit = label === '团队名称' ? 40 : 32
  if (typeof value !== 'string' || !value.trim() || value.trim().length > limit || /[\p{Cc}]/u.test(value)) {
    fail(400, `${label}应为 1 到 ${limit} 个字符，不可包含换行或控制字符`)
  }
  return value.trim()
}

function checkAssignment(actor: Role, target: unknown): asserts target is Exclude<Role, 'owner'> {
  if (target === 'admin' && actor === 'owner') return
  if (can(actor, 'admin') && (target === 'editor' || target === 'reviewer' || target === 'viewer')) return
  fail(403, '你不能管理此角色')
}

function managedMember(userId: string, teamId: string, target: string) {
  const actor = requireRole(userId, teamId, 'admin')
  if (userId === target) fail(403, '不能更改自己的权限或将自己移出团队')
  const person = one<Member>(`SELECT u.id,u.name,m.role FROM members m JOIN users u ON u.id=m.userId
    WHERE m.teamId=? AND m.userId=?`, teamId, target)
  if (!person) fail(404, '成员已离开团队，请刷新成员列表')
  checkAssignment(actor, person.role)
  return { person, actor }
}

type Invitation = Omit<InvitePreview, 'currentRole' | 'currentExternal'>
type InviteRow = Omit<Invitation, 'permissions' | 'external' | 'trial' | 'trialExpiresAt'> & {
  token: string; rights: string | null; external: number | null; trialExpiresAt: number | null
}

const invitationQuery = `
  SELECT i.id,i.token,i.teamId,t.name AS teamName,i.role,u.name AS creator,i.expiresAt,
         s.projectId,s.external,s.rights,p.name AS projectName,d.expiresAt AS trialExpiresAt
  FROM teamInvites i JOIN teams t ON t.id=i.teamId JOIN users u ON u.id=i.createdBy
  JOIN members m ON m.teamId=i.teamId AND m.userId=i.createdBy
  LEFT JOIN projectInvites s ON s.inviteId=i.id
  LEFT JOIN demoSpaces d ON d.teamId=i.teamId
  LEFT JOIN projects p ON p.id=s.projectId AND p.teamId=i.teamId AND p.archived=0
  WHERE m.role IN ('admin','owner') AND (i.role!='admin' OR m.role='owner')
  AND (s.inviteId IS NULL OR p.id IS NOT NULL) AND i.expiresAt>?`

function invitationInfo(row: InviteRow): Invitation {
  const { id, teamId, teamName, role, creator, expiresAt, projectId, projectName, trialExpiresAt } = row
  const external = Boolean(row.external)
  const permissions: Access | null = row.rights ? JSON.parse(row.rights) : null
  if (projectId && (!validAccess(permissions, external) || !permissions.view)) fail(410, '项目邀请已失效，请重新获取')
  return { id, teamId, teamName, role, external, creator, expiresAt, projectId, projectName, permissions,
    trial: trialExpiresAt !== null, trialExpiresAt: trialExpiresAt ?? undefined }
}

export function validInvitation(token: string) {
  if (typeof token !== 'string' || !/^[\w-]{43}$/.test(token)) fail(400, '团队邀请链接格式有误')
  const row = one<InviteRow>(invitationQuery + ' AND i.token=?', Date.now(), token)
  if (!row) return fail(410, '邀请已使用、撤销或过期，请联系管理员获取新链接')
  if (row.trialExpiresAt !== null) checkDemoActive(row.teamId)
  return invitationInfo(row)
}

function checkInvitationSpace(invite: Invitation, userId: string) {
  const trial = demoIdentity(userId)
  if (invite.trial && invite.teamId !== trial?.teamId) {
    fail(403, '此链接用于临时体验，请在未登录的浏览器窗口中打开')
  }
  if (trial && !invite.trial) fail(403, '请先退出体验空间，再使用正式账号加入团队')
}

// Registration and existing-account joins both call this inside the caller's transaction.
export function acceptInvitation(token: string, userId: string): string {
  const invite = validInvitation(token)
  checkInvitationSpace(invite, userId)
  const existing = one<{ role: Role }>('SELECT role FROM members WHERE teamId=? AND userId=?', invite.teamId, userId)
  if (existing && isExternal(userId, invite.teamId) !== invite.external) {
    fail(409, '你已是不同身份的成员，请让团队管理员调整身份')
  }
  if (!existing) {
    run('INSERT INTO members (teamId,userId,role,createdAt) VALUES (?,?,?,?)', invite.teamId, userId, invite.role, Date.now())
    if (invite.external) setExternal(userId, invite.teamId, true)
    audit(invite.teamId, userId, '加入团队', `${invite.external ? '外部成员' : roleNames[invite.role]} · ${invite.creator} 邀请`)
  } else if (!invite.projectId || can(existing.role, 'admin')) {
    return invite.teamId
  }
  if (invite.projectId && invite.permissions) {
    const rights = { ...invite.permissions }
    if (existing) {
      const prior = overrideFor(userId, invite.projectId)
      if (prior && !prior.view) fail(403, '此项目已禁止你访问，请联系管理员调整权限')
      // Never turn inherited team rights into permanent overrides just by accepting a link.
      if (prior) for (const key of capabilities) rights[key] ||= prior[key]
    }
    setOverride(userId, invite.projectId, rights)
    if (existing) reconcileAccess(invite.teamId, userId)
    audit(invite.teamId, userId, '接受项目邀请', `${invite.projectName} · ${invite.creator} 邀请`)
  }
  run('DELETE FROM teamInvites WHERE id=?', invite.id)
  return invite.teamId
}

export function register(app: Express) {
  if (publicDemo) {
    app.all(['/api/invite/:token','/api/demo/join'], () => fail(403, '演示站不开放成员邀请'))
    app.post('/api/teams/:teamId/invites', () => fail(403, '演示站不开放成员邀请'))
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS teamInvites (
      id TEXT PRIMARY KEY, token TEXT NOT NULL UNIQUE, role TEXT NOT NULL,
      teamId TEXT NOT NULL, createdBy TEXT NOT NULL, createdAt INTEGER NOT NULL, expiresAt INTEGER NOT NULL,
      FOREIGN KEY(teamId, createdBy) REFERENCES members(teamId, userId) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS teamInvites_by_team ON teamInvites(teamId, expiresAt);
    CREATE TABLE IF NOT EXISTS projectInvites (
      inviteId TEXT PRIMARY KEY REFERENCES teamInvites(id) ON DELETE CASCADE,
      projectId TEXT NOT NULL REFERENCES projects(id),
      external INTEGER NOT NULL, rights TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS projectInvites_by_project ON projectInvites(projectId);
    CREATE TRIGGER IF NOT EXISTS retireProjectInvites AFTER UPDATE OF archived ON projects
      WHEN NEW.archived=1 BEGIN
        DELETE FROM teamInvites WHERE id IN (SELECT inviteId FROM projectInvites WHERE projectId=NEW.id);
      END;
  `)
  registerProjectAccess(app)

  app.get('/api/teams', (req, res) => {
    const user = requireUser(req)
    const teams = all<Team>(`SELECT t.id,t.name,m.role FROM teams t JOIN members m ON t.id=m.teamId
      WHERE m.userId=? ORDER BY m.createdAt,t.id`, user.id)
    res.json(teams.filter(team => user.trial ? team.id === user.trial.teamId : !isDemoTeam(team.id))
      .map(team => ({ ...team, external: isExternal(user.id, team.id), ...(user.trial && { trial: true }), ...(user.trial?.readOnly && {readOnly:true}) }))
      .filter(team => !team.external || projectScope(user.id, team.id).length > 0))
  })

  app.post('/api/teams', (req, res) => {
    const user = requireUser(req)
    if (user.trial) fail(403, '体验空间内不能创建更多团队')
    if (!user.isAdmin && !one(`SELECT 1 FROM members m LEFT JOIN externalMembers e
      ON e.teamId=m.teamId AND e.userId=m.userId WHERE m.userId=? AND e.userId IS NULL`, user.id)) {
      fail(403, '仅团队内部成员可以创建团队')
    }
    const name = checkedName(req.body?.name, '团队名称')
    const teamId = id()
    const now = Date.now()
    tx(() => {
      run('INSERT INTO teams (id,name,createdAt) VALUES (?,?,?)', teamId, name, now)
      run('INSERT INTO members (teamId,userId,role,createdAt) VALUES (?,?,?,?)', teamId, user.id, 'owner', now)
      audit(teamId, user.id, '创建团队', name)
    })
    res.status(201).json({ id: teamId, name, role: 'owner', external: false })
  })

  app.patch('/api/profile', (req, res) => {
    const user = requireUser(req)
    const name = checkedName(req.body?.name, '显示名称')
    run('UPDATE users SET name=? WHERE id=?', name, user.id)
    res.json({ name })
  })

  app.patch('/api/teams/:teamId', (req, res) => {
    const user = requireUser(req)
    const { teamId } = req.params
    const name = checkedName(req.body?.name, '团队名称')
    tx(() => {
      requireRole(user.id, teamId, 'admin')
      run('UPDATE teams SET name=? WHERE id=?', name, teamId)
      audit(teamId, user.id, '修改团队名', name)
    })
    res.json({ name })
  })

  app.get('/api/teams/:teamId/members', (req, res) => {
    const { teamId } = req.params
    const user = requireUser(req)
    requireRole(user.id, teamId, user.trial?.readOnly && user.trial.teamId === teamId ? 'viewer' : 'admin')
    res.json(teamMembers(teamId))
  })

  app.patch('/api/teams/:teamId/members/:target', (req, res) => {
    const user = requireUser(req)
    const { teamId, target } = req.params
    tx(() => {
      const { actor, person } = managedMember(user.id, teamId, target)
      const wasExternal = isExternal(target, teamId)
      const external = req.body?.external === undefined ? wasExternal : req.body.external
      if (typeof external !== 'boolean') fail(400, '请指定正确的成员身份')
      const next: unknown = req.body?.role === undefined ? external ? 'viewer' : person.role : req.body.role
      checkAssignment(actor, next)
      if (external && next !== 'viewer') fail(400, '外部成员只可按项目设置权限')
      if (person.role === next && wasExternal === external) return
      const grant = external ? projectGrant(teamId, req.body?.projectId, req.body?.permissions, true) : null
      run('UPDATE members SET role=? WHERE teamId=? AND userId=?', next, teamId, target)
      if (wasExternal !== external) setExternal(target, teamId, external)
      // Also clear archived-project grants before the new identity can access a restored project.
      if (external || next === 'admin') run('DELETE FROM projectPermissions WHERE teamId=? AND userId=?', teamId, target)
      if (grant) {
        setOverride(target, grant.projectId, grant.rights)
        audit(teamId, user.id, '配置外部项目权限', grant.name + ' · ' + person.name)
      }
      run('DELETE FROM teamInvites WHERE teamId=? AND createdBy=?', teamId, target)
      reconcileAccess(teamId, user.id)
      audit(teamId, user.id, '修改成员角色',
        `${person.name} · ${wasExternal ? '外部成员' : roleNames[person.role]} → ${external ? '外部成员' : roleNames[next]}`)
    })
    res.json({ ok: true })
  })

  app.delete('/api/teams/:teamId/members/:target', (req, res) => {
    const user = requireUser(req)
    if (publicDemo) fail(403, '演示站保留预置成员，方便切换身份体验')
    const { teamId, target } = req.params
    tx(() => {
      const { person } = managedMember(user.id, teamId, target)
      run('DELETE FROM members WHERE teamId=? AND userId=?', teamId, target)
      reconcileAccess(teamId, user.id)
      audit(teamId, user.id, '移出团队', person.name)
    })
    res.json({ ok: true })
  })

  app.get('/api/teams/:teamId/invites', (req, res) => {
    const { teamId } = req.params
    const actor = requireRole(requireUser(req).id, teamId, 'admin')
    const rows = all<InviteRow>(invitationQuery + ` AND i.teamId=? AND (i.role!='admin' OR ?='owner')
      ORDER BY i.createdAt DESC`, Date.now(), teamId, actor)
    res.json(rows.map(row => {
      const { teamId, teamName, ...info } = invitationInfo(row)
      return { ...info, token: row.token }
    }))
  })

  app.post('/api/teams/:teamId/invites', (req, res) => {
    const user = requireUser(req)
    const { teamId } = req.params
    const days: unknown = req.body?.days
    const next: unknown = req.body?.role
    if (days !== 1 && days !== 7 && days !== 30) fail(400, '请选择有效期')
    const now = Date.now()
    const link = tx(() => {
      const actor = requireRole(user.id, teamId, 'admin')
      if (isDemoTeam(teamId) ? user.trial?.teamId !== teamId : user.trial) fail(403, '不能跨体验空间发出邀请')
      checkAssignment(actor, next)
      const external = req.body?.external === undefined ? false : req.body.external
      const projectId = req.body?.projectId ?? null
      const permissions: unknown = req.body?.permissions ?? null
      if (typeof external !== 'boolean') fail(400, '请指定正确的成员身份')
      if (external && next !== 'viewer') fail(400, '外部成员只可按项目设置权限')
      let projectName: string | null = null
      let rights: Access | null = null
      if (projectId !== null) {
        if (next === 'admin') fail(400, '项目邀请不能授予管理员身份')
        const grant = projectGrant(teamId, projectId, permissions, external)
        projectName = grant.name
        rights = grant.rights
      } else if (external || permissions !== null) {
        fail(400, '请选择要邀请加入的项目')
      }
      const invitation: TeamInvite = {
        id: id(), token: randomBytes(32).toString('base64url'), role: next, creator: user.name,
        expiresAt: Math.min(now + days * 86400000, user.trial?.expiresAt ?? Infinity),
        trial: Boolean(user.trial), trialExpiresAt: user.trial?.expiresAt, external, projectId, projectName, permissions: rights
      }
      run('DELETE FROM teamInvites WHERE teamId=? AND expiresAt<=?', teamId, now)
      if (user.trial && one('SELECT count(*) n FROM teamInvites WHERE teamId=?', teamId).n >= 50)
        fail(409, '体验空间最多保留 50 个有效邀请，请先撤销不用的链接')
      run(`INSERT INTO teamInvites (id,token,teamId,role,createdBy,createdAt,expiresAt)
        VALUES (?,?,?,?,?,?,?)`, invitation.id, invitation.token, teamId, next, user.id, now, invitation.expiresAt)
      if (projectId) {
        run('INSERT INTO projectInvites (inviteId,projectId,external,rights) VALUES (?,?,?,?)',
          invitation.id, projectId, external ? 1 : 0, JSON.stringify(rights))
      }
      audit(teamId, user.id, projectId ? '创建项目邀请' : '创建团队邀请',
        `${projectName ? projectName + ' · ' : ''}${external ? '外部成员' : roleNames[next]} · ${days} 天内有效`)
      return invitation
    })
    res.status(201).json(link)
  })

  app.delete('/api/teams/:teamId/invites/:inviteId', (req, res) => {
    const user = requireUser(req)
    const { teamId, inviteId } = req.params
    tx(() => {
      const actor = requireRole(user.id, teamId, 'admin')
      const invitation = one<{ role: Role }>('SELECT role FROM teamInvites WHERE teamId=? AND id=?', teamId, inviteId)
      if (!invitation) return
      checkAssignment(actor, invitation.role)
      run('DELETE FROM teamInvites WHERE teamId=? AND id=?', teamId, inviteId)
      audit(teamId, user.id, '撤销团队邀请', roleNames[invitation.role])
    })
    res.json({ ok: true })
  })

  app.get('/api/invite/:token', (req, res) => {
    const user = getUser(req)
    const invite = validInvitation(req.params.token)
    if (!user) {
      res.json({ teamName: invite.teamName, role: invite.role, expiresAt: invite.expiresAt,
        external: invite.external, projectName: invite.projectName, trial: invite.trial, trialExpiresAt: invite.trialExpiresAt })
      return
    }
    checkInvitationSpace(invite, user.id)
    const existing = one('SELECT role FROM members WHERE teamId=? AND userId=?', invite.teamId, user.id)
    const preview: InvitePreview = { ...invite, currentRole: existing?.role ?? null, currentExternal: isExternal(user.id, invite.teamId) }
    res.json(preview)
  })

  app.post('/api/invite/:token', (req, res) => {
    const user = requireUser(req)
    const teamId = tx(() => acceptInvitation(req.params.token, user.id))
    res.json({ teamId })
  })

  app.post('/api/demo/join', (req, res) => {
    if (getUser(req)) fail(403, '当前窗口已登录，请在未登录的浏览器窗口中打开体验邀请')
    const name = checkedName(req.body?.name, '署名')
    const result = tx(() => {
      const invite = validInvitation(req.body?.invite)
      if (!invite.trial) fail(403, '请登录正式账号加入此团队')
      const guests = one<{ n: number }>("SELECT count(*) AS n FROM demoUsers WHERE teamId=? AND slot='guest'", invite.teamId)
      if (guests && guests.n >= 12) fail(409, '此体验空间已达到 12 名访客上限')
      const userId = id()
      run('INSERT INTO users(id,name,createdAt) VALUES (?,?,?)', userId, name, Date.now())
      run("INSERT INTO demoUsers(userId,teamId,slot) VALUES (?,?,'guest')", userId, invite.teamId)
      const teamId = acceptInvitation(req.body.invite, userId)
      return { user: startTemporarySession(req, res, userId), teamId, joined: true }
    })
    res.status(201).json(result)
  })

  app.get('/api/teams/:teamId/activity', (req, res) => {
    const { teamId } = req.params
    const user = requireUser(req)
    requireRole(user.id, teamId, user.trial?.readOnly && user.trial.teamId === teamId ? 'viewer' : 'admin')
    const cursor = req.query.before === undefined ? Number.MAX_SAFE_INTEGER : Number(req.query.before)
    if (!Number.isSafeInteger(cursor) || cursor < 1) fail(400, '无效的记录位置')
    const items = all(`SELECT e.rowid AS cursor,e.id,u.name AS actor,e.action,e.detail,e.createdAt
      FROM events e LEFT JOIN users u ON u.id=e.userId WHERE e.teamId=? AND e.rowid<?
      ORDER BY e.rowid DESC LIMIT 51`, teamId, cursor)
    res.json({ items: items.slice(0, 50), next: items.length > 50 ? items[49].cursor : null })
  })
}
