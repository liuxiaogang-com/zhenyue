import { lstat, readdir, rm, rmdir } from 'node:fs/promises'
import { join } from 'node:path'
import { all, dataDir, db, one, run, tx } from './core.ts'
import { checkPurge, purgeVersion } from './media-process.ts'
import { clearReservation, isTeamUploading } from './media-upload.ts'

type Version = { id: string; status: string; storageKey: string }
type Upload = { id: string; result: string | null }

// Do not infer ownership from current membership, display names, or the visible library.
// Removed guests still have a demoUsers row. Archived and trashed content is still owned.
function assertIsolated(teamId: string) {
  const space = one(`SELECT 1 FROM demoSpaces d JOIN teams t ON t.id=d.teamId
    JOIN demoUsers o ON o.teamId=d.teamId AND o.slot='owner'
    WHERE d.teamId=? AND d.closing=1`, teamId)
  if (!space) throw new Error('体验空间身份不完整')
  // Check both sides of a relationship before following SQLite cascades. In particular a
  // folder, comment parent, invite or share may otherwise remove a row owned by another team.
  const conflict = db.prepare(`WITH
    people AS (SELECT userId FROM demoUsers WHERE teamId=:team),
    projectsHere AS (SELECT id FROM projects WHERE teamId=:team),
    dirs AS (SELECT id FROM folders WHERE projectId IN projectsHere),
    items AS (SELECT id FROM assets WHERE projectId IN projectsHere),
    versionsHere AS (SELECT id FROM versions WHERE assetId IN items),
    links AS (SELECT id FROM shares WHERE projectId IN projectsHere),
    notes AS (SELECT id FROM comments WHERE versionId IN versionsHere),
    votes AS (SELECT id FROM approvals WHERE versionId IN versionsHere),
    pending AS (SELECT id FROM uploads WHERE projectId IN projectsHere)
    SELECT '账号' reason FROM users WHERE id IN people AND (isAdmin<>0 OR
      email IS NOT NULL OR phone IS NOT NULL OR wechat IS NOT NULL OR passwordHash IS NOT NULL)
    UNION ALL SELECT '绑定' FROM authVerified WHERE userId IN people
    UNION ALL SELECT '成员' FROM members WHERE (teamId=:team)<>(userId IN people)
    UNION ALL SELECT '活动' FROM events WHERE userId IS NOT NULL AND (teamId=:team)<>(userId IN people)
    UNION ALL SELECT '项目权限' FROM projectPermissions WHERE (teamId=:team)<>(projectId IN projectsHere)
    UNION ALL SELECT '邀请' FROM projectInvites p JOIN teamInvites i ON i.id=p.inviteId
      WHERE (i.teamId=:team)<>(p.projectId IN projectsHere)
    UNION ALL SELECT '上级目录' FROM folders WHERE parentId IS NOT NULL AND (id IN dirs)<>(parentId IN dirs)
    UNION ALL SELECT '素材目录' FROM assets WHERE folderId IS NOT NULL AND (id IN items)<>(folderId IN dirs)
    UNION ALL SELECT '素材作者' FROM assets WHERE createdBy IS NOT NULL AND (id IN items)<>(createdBy IN people)
    UNION ALL SELECT '版本作者' FROM versions WHERE createdBy IS NOT NULL AND (id IN versionsHere)<>(createdBy IN people)
    UNION ALL SELECT '收藏' FROM favorites WHERE (userId IN people)<>(assetId IN items)
    UNION ALL SELECT '分享' FROM shares WHERE (id IN links)<>(creatorId IN people)
      OR (folderId IS NOT NULL AND (id IN links)<>(folderId IN dirs))
      OR (assetId IS NOT NULL AND (id IN links)<>(assetId IN items))
    UNION ALL SELECT '锁定版本' FROM share_options s JOIN versions v ON v.id=s.versionId
      WHERE (s.shareId IN links)<>(v.id IN versionsHere)
    UNION ALL SELECT '访客意见' FROM share_feedback WHERE (shareId IN links)<>(versionId IN versionsHere)
    UNION ALL SELECT '评论' FROM comments WHERE (parentId IS NOT NULL AND (id IN notes)<>(parentId IN notes))
      OR (authorId IS NOT NULL AND (id IN notes)<>(authorId IN people))
      OR (shareId IS NOT NULL AND (id IN notes)<>(shareId IN links))
    UNION ALL SELECT '审批' FROM approvals WHERE (id IN votes)<>(creatorId IN people)
      OR (cancelledBy IS NOT NULL AND (id IN votes)<>(cancelledBy IN people))
    UNION ALL SELECT '审批人' FROM approval_votes WHERE (approvalId IN votes)<>(userId IN people)
    UNION ALL SELECT '通知' FROM inbox_reads WHERE (teamId=:team)<>(versionId IN versionsHere)
    UNION ALL SELECT '上传' FROM uploads WHERE userId IS NOT NULL AND (id IN pending)<>(userId IN people)
    UNION ALL SELECT '收集原件' FROM collectionOwners WHERE (ownerId IN people)<>(versionId IN versionsHere)
    UNION ALL SELECT '收集暂存' FROM collectionReservations WHERE (ownerId IN people)<>(uploadId IN pending)
    UNION ALL SELECT '点播' FROM vod_jobs WHERE versionId IN versionsHere
    UNION ALL SELECT '空间项目' FROM demoSpaces d JOIN projects p ON p.id=d.projectId
      WHERE (d.teamId=:team)<>(p.teamId=:team)
    UNION ALL SELECT '空间素材' FROM demoSpaces d JOIN assets a ON a.id=d.assetId
      WHERE (d.teamId=:team)<>(a.id IN items)
    LIMIT 1`).get({team:teamId})
  if (conflict) throw new Error('归属冲突：' + conflict.reason)
}

const versionsOf = (teamId: string) => all<Version>(`SELECT v.id,v.status,v.storageKey FROM versions v
  JOIN assets a ON a.id=v.assetId JOIN projects p ON p.id=a.projectId WHERE p.teamId=? ORDER BY v.id`, teamId)
const outputsOf = (teamId: string) => all<{versionId:string; objectKey:string}>(`SELECT o.versionId,o.objectKey
  FROM media_outputs o JOIN versions v ON v.id=o.versionId JOIN assets a ON a.id=v.assetId
  JOIN projects p ON p.id=a.projectId WHERE p.teamId=? ORDER BY o.versionId,o.objectKey`, teamId)
const uploadsOf = (teamId: string) => all<Upload>(`SELECT u.id,u.result FROM uploads u
  JOIN projects p ON p.id=u.projectId WHERE p.teamId=? ORDER BY u.id`, teamId)

async function inspect(path: string, directory: boolean) {
  try {
    const info = await lstat(path)
    if (info.isSymbolicLink() || !(directory ? info.isDirectory() : info.isFile())) {
      throw new Error('文件或目录类型异常')
    }
    return true
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw e
  }
}

async function localVersions(versions: Version[], outputs: ReturnType<typeof outputsOf>) {
  const local = new Map<string,Set<string>>()
  for (const v of versions) {
    const record: unknown = JSON.parse(v.storageKey)
    if (!Array.isArray(record) || record.length !== 2 || typeof record[1] !== 'string') throw new Error('存储记录异常')
    const [storage, path] = record
    if (storage === 'sample') continue
    if (storage !== 'local' || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(v.id) ||
        !path.startsWith(v.id + '/') || !/^original(?:\.[a-z0-9]{1,8})?$/.test(path.slice(v.id.length + 1))) {
      throw new Error('原件不属于体验空间的本地目录')
    }
    local.set(v.id, new Set([path.slice(v.id.length + 1)]))
  }
  if (!local.size) return local
  for (const {versionId,objectKey} of outputs) {
    const names = local.get(versionId)
    if (!names) continue
    const file = objectKey.slice(versionId.length + 1)
    if (!objectKey.startsWith(versionId + '/') || !/^(?:thumb\.(?:jpg|png)|preview\.(?:jpg|m4a)|wave\.png|\d+p\.mp4)$/.test(file)) {
      throw new Error('预览不属于原件目录')
    }
    names.add(file)
  }
  const aliases = one(`WITH locations AS (
    SELECT id, json_extract(CASE WHEN json_valid(storageKey) THEN storageKey END,'$[1]') path FROM versions
    UNION ALL SELECT versionId,objectKey FROM media_outputs
  ), directories AS (SELECT id, lower(substr(path,1,instr(path,'/')-1)) dir FROM locations)
  SELECT 1 FROM directories WHERE id<>dir AND dir IN (SELECT value FROM json_each(?)) LIMIT 1`,
  JSON.stringify([...local.keys()]))
  if (aliases) throw new Error('其他版本引用了体验空间目录')
  const root = join(dataDir,'media')
  await inspect(root, true)
  for (const [version, names] of local) {
    const path = join(root,version)
    if (!await inspect(path, true)) continue
    for (const entry of await readdir(path, {withFileTypes:true})) {
      if (!names.has(entry.name) || !entry.isFile()) throw new Error('原件目录有未登记文件')
    }
  }
  return local
}

function removeRecords(teamId: string) {
  // Membership removal cascades to invitations, project grants, inbox receipts and quota
  // overrides. Delete team-owned parents before their authors, including former members.
  run('DELETE FROM uploads WHERE projectId IN (SELECT id FROM projects WHERE teamId=?)', teamId)
  run('DELETE FROM members WHERE teamId=?', teamId)
  run('DELETE FROM events WHERE teamId=?', teamId)
  run('DELETE FROM assets WHERE projectId IN (SELECT id FROM projects WHERE teamId=?)', teamId)
  run('DELETE FROM folders WHERE projectId IN (SELECT id FROM projects WHERE teamId=?)', teamId)
  run('DELETE FROM projects WHERE teamId=?', teamId)
  run('DELETE FROM users WHERE id IN (SELECT userId FROM demoUsers WHERE teamId=?)', teamId)
  const result = run('DELETE FROM teams WHERE id=? AND id IN (SELECT teamId FROM demoSpaces WHERE closing=1)', teamId)
  if (result.changes !== 1) throw new Error('体验空间状态已变化')
}

async function cleanSpace(teamId: string) {
  if (isTeamUploading(teamId)) return
  const versions = versionsOf(teamId)
  if (versions.some(v => v.status === 'processing')) return
  const ids = versions.map(v => v.id)
  checkPurge(ids)
  assertIsolated(teamId)
  const outputs = outputsOf(teamId)
  const local = await localVersions(versions, outputs)
  const uploads = uploadsOf(teamId)
  if (uploads.length) await inspect(join(dataDir, 'uploads'), true)
  const part = (upload: Upload) => join(dataDir,'uploads',upload.id + '.part')
  for (const upload of uploads) {
    if (!/^[0-9a-f]{32}$/.test(upload.id)) throw new Error('上传标识无效')
    await inspect(part(upload), false)
  }
  if (isTeamUploading(teamId)) return
  checkPurge(ids)
  if (JSON.stringify(versions) !== JSON.stringify(versionsOf(teamId)) ||
      JSON.stringify(outputs) !== JSON.stringify(outputsOf(teamId))) return

  // An interrupted cleanup is retryable. Only remove known files and empty directories,
  // never recurse into a directory and never pass shared sample keys to filesystem removal.
  for (const upload of uploads) {
    if (upload.result === null) await clearReservation(teamId, upload.id)
    else if (one(`SELECT 1 FROM uploads u JOIN projects p ON p.id=u.projectId
      WHERE u.id=? AND u.result=? AND p.teamId=?`, upload.id, upload.result, teamId)) {
      await rm(part(upload), {force:true})
    }
  }
  for (const versionId of local.keys()) {
    await purgeVersion(versionId)
    try { await rmdir(join(dataDir, 'media', versionId)) }
    catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e }
  }
  tx(() => {
    assertIsolated(teamId)
    checkPurge(ids)
    if (isTeamUploading(teamId) || uploadsOf(teamId).some(u => u.result === null) ||
        JSON.stringify(versions) !== JSON.stringify(versionsOf(teamId)) ||
        JSON.stringify(outputs) !== JSON.stringify(outputsOf(teamId))) throw new Error('清理期间素材状态变化')
    removeRecords(teamId)
  })
}

let active: Promise<void> | undefined
let requested = false
let started = false

async function sweep() {
  try {
    do {
      requested = false
      run('UPDATE demoSpaces SET closing=1 WHERE closing=0 AND expiresAt<=?', Date.now())
      for (const {teamId} of all<{teamId:string}>('SELECT teamId FROM demoSpaces WHERE closing=1')) {
        try { await cleanSpace(teamId) }
        catch (error) {
          if ((error as {status?:number}).status !== 409) {
            console.error('体验空间清理已暂停，将在下一轮重试', teamId,
              (error as NodeJS.ErrnoException).code ?? (error instanceof Error ? error.message : '未知错误'))
          }
        }
      }
    } while (requested)
  } finally { active = undefined }
}

export function cleanDemos(): Promise<void> {
  requested = true
  active ??= Promise.resolve().then(sweep)
  return active
}

function schedule() {
  void cleanDemos().catch(e => console.error('体验空间清理调度失败', (e as NodeJS.ErrnoException).code))
}
export function closeDemo(teamId: string) {
  if (run('UPDATE demoSpaces SET closing=1 WHERE teamId=?', teamId).changes) schedule()
}
export function startDemoCleanup() {
  if (started) return
  started = true
  schedule()
  setInterval(schedule, 60000).unref()
}
