import type { Express } from 'express'
import { can, noAccess, validAccess, type Access, type Member } from '../shared/types.ts'
import type { Override, ProjectAccess, ProjectOption, ProjectSummary } from '../shared/teams.ts'
import { requireUser } from './auth.ts'
import { all, audit, fail, one, requireRole, tx } from './core.ts'
import { accessFor, isExternal, isPrivate, overrideFor, setOverride, setPrivate } from './access.ts'
import { reconcileAccess } from './social.ts'

type Row = Omit<Member, 'external'> & { external: number }

export function teamMembers(teamId: string): Member[] {
  const rows = all<Row>(`SELECT u.id,u.name,m.role, x.userId IS NOT NULL AS external
    FROM members m JOIN users u ON u.id=m.userId
    LEFT JOIN externalMembers x ON x.teamId=m.teamId AND x.userId=m.userId
    WHERE m.teamId=? ORDER BY m.role='owner' DESC,m.role='admin' DESC,external,m.createdAt,u.id`, teamId)
  return rows.map(row => ({ ...row, external: Boolean(row.external) }))
}

function projectOptions(teamId: string): ProjectOption[] {
  const rows = all<{ projectId: string; name: string; restricted: number }>(`
    SELECT p.id AS projectId,p.name,x.projectId IS NOT NULL AS restricted
    FROM projects p LEFT JOIN privateProjects x ON x.projectId=p.id
    WHERE p.teamId=? AND p.archived=0 ORDER BY p.createdAt,p.id`, teamId)
  return rows.map(({ projectId, name, restricted }) => ({ projectId, name, private: Boolean(restricted) }))
}

function managedProject(userId: string, projectId: string) {
  return one<{ teamId: string; name: string }>(`SELECT p.teamId,p.name FROM projects p
    JOIN members m ON m.teamId=p.teamId WHERE p.id=? AND p.archived=0 AND m.userId=?
    AND m.role IN ('admin','owner')`, projectId, userId) ?? fail(403, '仅团队管理员可管理有效项目的权限')
}

function summary(userId: string, projectId: string): Pick<ProjectSummary, 'override' | 'effective'> {
  const raw = overrideFor(userId, projectId)
  const override: Override = !raw ? 'inherit' : raw.view ? raw : 'deny'
  return { override, effective: accessFor(userId, projectId) }
}

function parseOverride(value: unknown, external: boolean): Access | null {
  if (value === 'inherit') return null
  if (value === 'deny') return noAccess()
  if (validAccess(value, external)) return value
  return fail(400, '项目权限设置不完整或超出成员身份允许的范围')
}

export function projectGrant(teamId: string, projectId: unknown, rights: unknown, external: boolean) {
  if (typeof projectId !== 'string' || !projectId) return fail(400, '请选择项目')
  const project = one<{ name: string }>('SELECT name FROM projects WHERE id=? AND teamId=? AND archived=0', projectId, teamId)
  if (!project) return fail(404, '此项目不属于当前团队或已归档')
  if (!validAccess(rights, external) || !rights.view) return fail(400, '请配置有效的项目权限，至少允许查看')
  return { projectId, name: project.name, rights }
}

export function registerProjectAccess(app: Express) {
  app.get('/api/teams/:teamId/projects', (req, res) => {
    const { teamId } = req.params
    requireRole(requireUser(req).id, teamId, 'admin')
    res.json(projectOptions(teamId))
  })

  app.get('/api/teams/:teamId/members/:target/projects', (req, res) => {
    const { teamId, target } = req.params
    requireRole(requireUser(req).id, teamId, 'admin')
    if (!one('SELECT 1 FROM members WHERE teamId=? AND userId=?', teamId, target)) fail(404, '找不到此团队成员')
    const response: ProjectSummary[] = projectOptions(teamId).map(project => ({
      ...project, ...summary(target, project.projectId)
    }))
    res.json(response)
  })

  app.get('/api/projects/:projectId/access', (req, res) => {
    const { projectId } = req.params
    const project = managedProject(requireUser(req).id, projectId)
    const response: ProjectAccess = {
      projectId, private: isPrivate(projectId),
      members: teamMembers(project.teamId).map(member => ({ ...member, ...summary(member.id, projectId) }))
    }
    res.json(response)
  })

  app.patch('/api/projects/:projectId/access', (req, res) => {
    const { projectId } = req.params
    const user = requireUser(req)
    const restricted = req.body?.private
    tx(() => {
      const { teamId, name } = managedProject(user.id, projectId)
      if (typeof restricted !== 'boolean') fail(400, '请选择项目的可见范围')
      if (isPrivate(projectId) === restricted) return
      setPrivate(projectId, restricted)
      reconcileAccess(teamId, user.id)
      audit(teamId, user.id, restricted ? '设为私密项目' : '恢复团队可见', name)
    })
    res.json({ ok: true })
  })

  app.patch('/api/projects/:projectId/access/:target', (req, res) => {
    const { projectId, target } = req.params
    const user = requireUser(req)
    tx(() => {
      const { teamId, name } = managedProject(user.id, projectId)
      const member = one<Pick<Member, 'name' | 'role'>>(`SELECT u.name,m.role FROM members m
        JOIN users u ON u.id=m.userId WHERE m.teamId=? AND m.userId=?`, teamId, target)
      if (!member) return fail(404, '找不到此团队成员')
      if (can(member.role, 'admin')) fail(403, '不能更改管理员的项目权限')
      const access = parseOverride(req.body?.override, isExternal(target, teamId))
      setOverride(target, projectId, access)
      reconcileAccess(teamId, user.id)
      const action = !access ? '重置项目权限' : access.view ? '调整项目权限' : '禁止访问项目'
      audit(teamId, user.id, action, name + ' · ' + member.name)
    })
    res.json({ ok: true })
  })
}
