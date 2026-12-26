import type {Express, Request} from 'express'
import {all, audit, db, fail, one, role, run, tx} from './core.ts'
import {requireUser} from './auth.ts'
import {clearReservation} from './media.ts'
import {assertDemoCapacity, demoConfig, isDemoTeam} from './demo-policy.ts'
import type {Role, SpaceUsage} from '../shared/types.ts'
import type {Limits, MemberUsage, TeamQuota, Usage} from '../shared/quota.ts'

interface Policy extends Limits {
  revision: number
  memberBytes: number
  memberFiles: number
}
type Totals = Pick<Usage, 'bytes'|'files'|'reserved'|'reservedFiles'> & {largestPending:number}
const zero = ():Totals => ({bytes:0,files:0,reserved:0,reservedFiles:0,largestPending:0})

export function setupQuotas(){
  const migrate = !one("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='collectionOwners'")
  tx(()=>{
    db.exec(`
      CREATE TABLE IF NOT EXISTS quotaPolicies(
        teamId TEXT PRIMARY KEY REFERENCES teams(id) ON DELETE CASCADE,
        revision INTEGER NOT NULL,limitFiles INTEGER NOT NULL,memberBytes INTEGER NOT NULL,
        memberFiles INTEGER NOT NULL,maxFileBytes INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS quotaExceptions(
        teamId TEXT NOT NULL,userId TEXT NOT NULL,
        limitBytes INTEGER NOT NULL,limitFiles INTEGER NOT NULL,maxFileBytes INTEGER NOT NULL,
        PRIMARY KEY(teamId,userId), FOREIGN KEY(teamId,userId) REFERENCES members(teamId,userId) ON DELETE CASCADE
      );
      CREATE TABLE IF NOT EXISTS collectionOwners(
        versionId TEXT PRIMARY KEY REFERENCES versions(id) ON DELETE CASCADE,ownerId TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS collectionReservations(
        uploadId TEXT PRIMARY KEY REFERENCES uploads(id) ON DELETE CASCADE,ownerId TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS pending_by_project ON uploads(projectId) WHERE result IS NULL;
    `)
    if(!migrate || !one("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='shares'"))return
    // Earlier releases retained upload receipts for 24 h. Only recover an owner from direct evidence.
    db.exec(`
      INSERT OR IGNORE INTO collectionReservations(uploadId,ownerId)
      SELECT u.id,s.creatorId FROM uploads u JOIN shares s ON s.id=u.shareId AND s.projectId=u.projectId
      JOIN projects p ON p.id=u.projectId
      WHERE u.userId IS NULL AND u.result IS NULL AND s.mode='collect'
        AND p.teamId NOT IN (SELECT teamId FROM demoSpaces);
      INSERT OR IGNORE INTO collectionOwners(versionId,ownerId)
      SELECT v.id,s.creatorId FROM uploads u JOIN shares s ON s.id=u.shareId AND s.projectId=u.projectId
      JOIN versions v ON v.id=json_extract(CASE WHEN json_valid(u.result) THEN u.result END,'$.versionId')
      JOIN assets a ON a.id=v.assetId AND a.projectId=u.projectId
      JOIN projects p ON p.id=u.projectId
      WHERE u.userId IS NULL AND v.createdBy IS NULL AND s.mode='collect'
        AND p.teamId NOT IN (SELECT teamId FROM demoSpaces);
    `)
  })
}

function admin(req:Request){
  const user=requireUser(req)
  if(!user.isAdmin)fail(403,'需要系统管理员权限')
  return user
}

function ordinaryTeam(teamId:string){
  if(!one('SELECT 1 FROM teams WHERE id=?',teamId)||isDemoTeam(teamId))fail(404,'未找到团队')
}

function policyFor(teamId:string){
  return one<Policy>(`SELECT COALESCE(q.limitBytes,0) limitBytes, COALESCE(p.limitFiles,0) limitFiles,
    COALESCE(p.memberBytes,0) memberBytes, COALESCE(p.memberFiles,0) memberFiles,
    COALESCE(p.maxFileBytes,0) maxFileBytes, COALESCE(p.revision,0) revision
    FROM teams t LEFT JOIN quotas q ON t.id=q.teamId LEFT JOIN quotaPolicies p ON t.id=p.teamId
    WHERE t.id=?`,teamId)??fail(404,'未找到团队')
}

function defaults(policy:Policy):Limits{
  return {limitBytes:policy.memberBytes,limitFiles:policy.memberFiles,maxFileBytes:policy.maxFileBytes}
}

function limitsFor(teamId:string,userId:string,policy:Policy){
  return one<Limits>('SELECT limitBytes,limitFiles,maxFileBytes FROM quotaExceptions WHERE teamId=? AND userId=?',
    teamId,userId)??defaults(policy)
}

export function collectionFileLimit(teamId:string,creatorId:string){
  const configured=isDemoTeam(teamId)?demoConfig().maxFileBytes:limitsFor(teamId,creatorId,policyFor(teamId)).maxFileBytes
  return Math.min(configured||Infinity,10*1024**3)
}

export function spaceUsage(teamId:string,skipUploadId=''):SpaceUsage{
  const bytes=one(`SELECT COALESCE(sum(v.size),0) n FROM projects p JOIN assets a ON a.projectId=p.id
    JOIN versions v ON v.assetId=a.id WHERE p.teamId=?`,teamId).n
  const reserved=one(`SELECT COALESCE(sum(u.size),0) n FROM uploads u JOIN projects p ON p.id=u.projectId
    WHERE p.teamId=? AND u.result IS NULL AND u.id!=?`,teamId,skipUploadId).n
  const limitBytes=one('SELECT limitBytes FROM quotas WHERE teamId=?',teamId)?.limitBytes??0
  return {bytes,reserved,limitBytes}
}

// Each original version and each unfinished upload count once, including archived and recycled items.
// Collection ownership must survive deletion of its source link and expiration of its upload receipt.
function usageFor(teamId:string,skipUploadId=''){
  const rows=all<Totals & {ownerId:string|null}>(`
    SELECT ownerId, SUM(CASE WHEN pending=0 THEN size ELSE 0 END) bytes,
      SUM(CASE WHEN pending=1 THEN size ELSE 0 END) reserved,
      COUNT(*)-SUM(pending) files,SUM(pending) reservedFiles,
      MAX(CASE WHEN pending=1 THEN size ELSE 0 END) largestPending
    FROM (
      SELECT COALESCE(v.createdBy,c.ownerId) ownerId,v.size,0 pending
      FROM projects p JOIN assets a ON a.projectId=p.id JOIN versions v ON v.assetId=a.id
      LEFT JOIN collectionOwners c ON c.versionId=v.id WHERE p.teamId=?
      UNION ALL
      SELECT COALESCE(u.userId,r.ownerId),u.size,1
      FROM projects p JOIN uploads u ON u.projectId=p.id
      LEFT JOIN collectionReservations r ON r.uploadId=u.id
      WHERE p.teamId=? AND u.result IS NULL AND u.id!=?
    ) GROUP BY ownerId`,teamId,teamId,skipUploadId)
  const total=zero()
  const people=new Map<string,Totals>()
  for(const {ownerId,...row} of rows){
    if(ownerId)people.set(ownerId,row)
    total.bytes+=row.bytes
    total.files+=row.files
    total.reserved+=row.reserved
    total.reservedFiles+=row.reservedFiles
    total.largestPending=Math.max(total.largestPending,row.largestPending)
  }
  return {total,people}
}

function usage(limits:Limits,used:Totals=zero()):Usage{
  const {limitBytes,limitFiles,maxFileBytes}=limits
  const {bytes,files,reserved,reservedFiles}=used
  return {limitBytes,limitFiles,maxFileBytes,bytes,files,reserved,reservedFiles}
}

function exceeds(total:Totals,limits:Limits,extra:number,who:string){
  if(limits.limitBytes&&extra>limits.limitBytes-total.bytes-total.reserved)
    fail(409,who+'容量不足，请清理回收站、取消未完成的传输或联系系统管理员','STORAGE_LIMIT')
  if(limits.limitFiles&&total.files+total.reservedFiles>=limits.limitFiles)
    fail(409,who+'原件份数已达上限，请取消未完成的传输或联系系统管理员','FILE_COUNT_LIMIT')
}

export function assertCapacity(teamId:string,additionalBytes:number,skipUploadId?:string,ownerId?:string){
  if(isDemoTeam(teamId))return assertDemoCapacity(teamId,additionalBytes,skipUploadId)
  const policy=policyFor(teamId)
  if(!ownerId)fail(409,'未能确认上传归属，请重新选择文件')
  const limits=limitsFor(teamId,ownerId,policy)
  if(limits.maxFileBytes&&additionalBytes>limits.maxFileBytes)
    fail(413,'文件超过管理员设定的单文件上限，请缩小文件或联系管理员','FILE_SIZE_LIMIT')
  if(!policy.limitBytes&&!policy.limitFiles&&!limits.limitBytes&&!limits.limitFiles)return
  const {total,people}=usageFor(teamId,skipUploadId)
  exceeds(total,policy,additionalBytes,'团队')
  exceeds(people.get(ownerId)??zero(),limits,additionalBytes,'成员')
}

function membersFor(teamId:string,policy:Policy,people:Map<string,Totals>):MemberUsage[]{
  const rows=all<{id:string;name:string;role:Role;external:number} & Limits>(`
    SELECT u.id,u.name,m.role,e.userId IS NOT NULL AS external,c.limitBytes,c.limitFiles,c.maxFileBytes
    FROM members m JOIN users u ON u.id=m.userId
    LEFT JOIN externalMembers e ON e.teamId=m.teamId AND e.userId=m.userId
    LEFT JOIN quotaExceptions c ON c.teamId=m.teamId AND c.userId=m.userId
    WHERE m.teamId=? ORDER BY m.createdAt,u.id`,teamId)
  return rows.map(({id,name,role,external,limitBytes,limitFiles,maxFileBytes})=>{
    const override=limitBytes==null?null:{limitBytes,limitFiles,maxFileBytes}
    return {id,name,role,external:!!external,override,...usage(override??defaults(policy),people.get(id))}
  })
}

function teamQuota(team:{id:string;name:string}):TeamQuota{
  const policy=policyFor(team.id)
  const {total,people}=usageFor(team.id)
  const uploads=all<TeamQuota['uploads'][number]>(`
    SELECT u.id,u.size,u.offset,u.updatedAt,COALESCE(u.userId,r.ownerId) ownerId,person.name ownerName
    FROM uploads u JOIN projects p ON p.id=u.projectId
    LEFT JOIN collectionReservations r ON r.uploadId=u.id
    LEFT JOIN users person ON person.id=COALESCE(u.userId,r.ownerId)
    WHERE p.teamId=? AND u.result IS NULL ORDER BY u.updatedAt DESC`,team.id)
  return {...team,...policy,...usage(policy,total),uploads,members:membersFor(team.id,policy,people)}
}

function value(raw:unknown,label:string,max=Number.MAX_SAFE_INTEGER){
  if(typeof raw!=='number'||!Number.isSafeInteger(raw)||raw<0||raw>max)
    fail(400,label+'应为 0 至 '+max+' 的整数')
  return raw
}
function checkLimits(body:Record<string,unknown>):Limits{
  return {limitBytes:value(body.limitBytes,'容量'),limitFiles:value(body.limitFiles,'原件份数'),
    maxFileBytes:value(body.maxFileBytes,'单文件字节数',100*1024**3)}
}

function validObject(raw:unknown):raw is Record<string,unknown>{
  return typeof raw==='object'&&raw!==null&&!Array.isArray(raw)
}

function ensureFits(used:Totals,limits:Limits,who:string){
  if(limits.limitBytes&&limits.limitBytes<used.bytes+used.reserved)
    fail(409,who+'的容量上限不能低于已用和预留之和')
  if(limits.limitFiles&&limits.limitFiles<used.files+used.reservedFiles)
    fail(409,who+'的原件份数上限不能低于已用和预留之和')
  if(limits.maxFileBytes&&limits.maxFileBytes<used.largestPending)
    fail(409,who+'有未完成上传超过新的单文件上限，请先完成或取消')
}

function savePolicy(teamId:string,body:unknown,adminId:string){
  ordinaryTeam(teamId)
  if(!validObject(body))fail(400,'请提供容量设置')
  const previous=policyFor(teamId)
  const legacy=Object.keys(body).every(key=>key==='limitBytes'||key==='previous')
  if(legacy?body.previous!==previous.limitBytes:body.revision!==previous.revision)
    fail(409,'设置已由其他管理员修改，请刷新后重试')
  const next:Policy=legacy?{...previous,limitBytes:value(body.limitBytes,'团队容量')}:
    {...checkLimits(body),memberBytes:value(body.memberBytes,'成员容量'),memberFiles:value(body.memberFiles,'成员原件份数'),revision:previous.revision}
  next.revision++
  const {total,people}=usageFor(teamId)
  ensureFits(total,{...next,maxFileBytes:0},'团队')
  const changes=body.overrides===undefined?[]:body.overrides
  if(!Array.isArray(changes))fail(400,'个人例外设置无效')
  const members=membersFor(teamId,previous,people)
  const pending=new Map<string,Limits|null>()
  for(const row of changes){
    if(!validObject(row)||typeof row.userId!=='string'||pending.has(row.userId)||
       (row.override!==null&&!validObject(row.override)))fail(400,'个人例外设置无效或重复')
    pending.set(row.userId,row.override===null?null:checkLimits(row.override))
  }
  for(const member of members){
    const changed=pending.has(member.id)
    const replacement=changed?pending.get(member.id):member.override
    const limits=replacement??defaults(next)
    if(limits.limitBytes!==member.limitBytes||limits.limitFiles!==member.limitFiles||limits.maxFileBytes!==member.maxFileBytes)
      ensureFits(people.get(member.id)??zero(),limits,member.name)
    if(!changed)continue
    pending.delete(member.id)
    if(!replacement){
      run('DELETE FROM quotaExceptions WHERE teamId=? AND userId=?',teamId,member.id)
    }else{
      run(`INSERT INTO quotaExceptions(teamId,userId,limitBytes,limitFiles,maxFileBytes) VALUES(?,?,?,?,?)
        ON CONFLICT(teamId,userId) DO UPDATE SET limitBytes=excluded.limitBytes,
        limitFiles=excluded.limitFiles,maxFileBytes=excluded.maxFileBytes`,teamId,member.id,
        replacement.limitBytes,replacement.limitFiles,replacement.maxFileBytes)
    }
  }
  if(pending.size)fail(409,'成员已变更，请刷新后重试')
  run('INSERT INTO quotas VALUES(?,?) ON CONFLICT(teamId) DO UPDATE SET limitBytes=excluded.limitBytes',teamId,next.limitBytes)
  run(`INSERT INTO quotaPolicies(teamId,revision,limitFiles,memberBytes,memberFiles,maxFileBytes) VALUES(?,?,?,?,?,?)
    ON CONFLICT(teamId) DO UPDATE SET revision=excluded.revision,limitFiles=excluded.limitFiles,
      memberBytes=excluded.memberBytes,memberFiles=excluded.memberFiles,maxFileBytes=excluded.maxFileBytes`,
    teamId,next.revision,next.limitFiles,next.memberBytes,next.memberFiles,next.maxFileBytes)
  audit(teamId,adminId,'调整团队容量','原件 '+(next.limitBytes?next.limitBytes+' 字节':'不限')+
    ' · 份数 '+(next.limitFiles||'不限')+' · 个人设置 '+changes.length+' 项')
  return {ok:true,revision:next.revision}
}

export function register(app:Express){
  app.get('/api/teams/:teamId/usage',(req,res)=>{
    const user=requireUser(req)
    const {teamId}=req.params
    role(user.id,teamId)
    ordinaryTeam(teamId)
    const limits=limitsFor(teamId,user.id,policyFor(teamId))
    res.json(usage(limits,usageFor(teamId).people.get(user.id)))
  })
  app.get('/api/admin/space',(req,res)=>{
    admin(req)
    const teams=all<{id:string;name:string}>('SELECT id,name FROM teams ORDER BY createdAt,id')
    res.json(teams.filter(team=>!isDemoTeam(team.id)).map(teamQuota))
  })
  app.patch('/api/admin/space/:teamId',(req,res)=>{
    const user=admin(req)
    res.json(tx(()=>savePolicy(req.params.teamId,req.body,user.id)))
  })
  app.delete('/api/admin/space/:teamId/:uploadId',async(req,res)=>{
    const user=admin(req)
    const {teamId,uploadId}=req.params
    ordinaryTeam(teamId)
    await clearReservation(teamId,uploadId)
    audit(teamId,user.id,'释放未完成的上传','已清理上传临时文件')
    res.json({ok:true})
  })
}
