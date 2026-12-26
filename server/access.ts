import { all, assetFor, fail, one, projectFor, role, run } from './core.ts'
import { can, defaultAccess, noAccess, validAccess, type Access, type Capability, type Role } from '../shared/types.ts'

export function isExternal(userId:string,teamId:string){
  return !!one('SELECT 1 FROM externalMembers WHERE teamId=? AND userId=?',teamId,userId)
}
export function isPrivate(projectId:string){
  return !!one('SELECT 1 FROM privateProjects WHERE projectId=?',projectId)
}
export function overrideFor(userId:string,projectId:string):Access|null{
  const record=one('SELECT rights FROM projectPermissions WHERE projectId=? AND userId=?',projectId,userId)
  return record?JSON.parse(record.rights):null
}
interface Grant {
  id:string
  role:Role
  external:number
  restricted:number
  rights:string|null
}
const grants=`SELECT p.id,m.role,(e.userId IS NOT NULL) AS external,(r.projectId IS NOT NULL) AS restricted,x.rights
  FROM projects p JOIN members m ON m.teamId=p.teamId AND m.userId=?
  LEFT JOIN externalMembers e ON e.teamId=p.teamId AND e.userId=m.userId
  LEFT JOIN privateProjects r ON r.projectId=p.id
  LEFT JOIN projectPermissions x ON x.projectId=p.id AND x.teamId=p.teamId AND x.userId=m.userId`

function effective(row?:Grant):Access{
  if(!row)return noAccess()
  if(!row.external&&can(row.role,'admin'))return defaultAccess(row.role)
  if(row.rights!==null){
    const value:unknown=JSON.parse(row.rights)
    return validAccess(value,!!row.external)?value:noAccess()
  }
  return row.restricted||row.external?noAccess():defaultAccess(row.role)
}
export function accessFor(userId:string,projectId:string){
  return effective(one<Grant>(grants+' WHERE p.id=?',userId,projectId))
}
export function projectScope(userId:string,teamId:string,cap:Capability='view'){
  return all<Grant>(grants+' WHERE p.teamId=? AND p.archived=0',userId,teamId)
    .filter(row=>effective(row)[cap]).map(row=>row.id)
}
export function requireAccess(userId:string,projectId:string,cap:Capability='view'){
  const access=accessFor(userId,projectId)
  if(!access.view||!access[cap])fail(403,'没有此项目的相应权限，请联系团队管理员','PROJECT_PERMISSION')
  projectFor(projectId)
  return access
}
export function requireVersionAccess(userId:string,versionId:string,cap:Capability='view'){
  const version=one<{assetId:string;number:number}>('SELECT assetId,number FROM versions WHERE id=?',versionId)??fail(404,'版本不存在')
  const asset=assetFor(version.assetId)
  const access=requireAccess(userId,asset.projectId,cap)
  if(!access.history&&one('SELECT 1 FROM versions WHERE assetId=? AND number>?',asset.id,version.number))
    fail(403,'当前权限只允许查看最新版本','VERSION_RESTRICTED')
  return access
}
export function setOverride(userId:string,projectId:string,access:Access|null){
  const project=projectFor(projectId)
  const member=role(userId,project.teamId)
  if(can(member,'admin'))fail(400,'管理员的项目权限由团队角色决定')
  if(access===null){
    run('DELETE FROM projectPermissions WHERE projectId=? AND userId=?',projectId,userId)
    return
  }
  if(!validAccess(access,isExternal(userId,project.teamId)))fail(400,'权限组合无效，请核对项目授权')
  run(`INSERT INTO projectPermissions(projectId,userId,teamId,rights) VALUES(?,?,?,?)
       ON CONFLICT(projectId,userId) DO UPDATE SET rights=excluded.rights`,projectId,userId,project.teamId,JSON.stringify(access))
}
export function setPrivate(projectId:string,value:boolean){
  if(value)run('INSERT OR IGNORE INTO privateProjects(projectId) VALUES(?)',projectId)
  else run('DELETE FROM privateProjects WHERE projectId=?',projectId)
}
export function setExternal(userId:string,teamId:string,value:boolean){
  if(value){
    if(role(userId,teamId)!=='viewer')fail(400,'外部成员须使用浏览者基础角色')
    run('INSERT OR IGNORE INTO externalMembers(teamId,userId) VALUES(?,?)',teamId,userId)
  }else run('DELETE FROM externalMembers WHERE teamId=? AND userId=?',teamId,userId)
}
