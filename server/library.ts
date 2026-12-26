import type { Express } from 'express'
import type { AssetRow, Folder, Project, Role } from '../shared/types.ts'
import { can, defaultAccess } from '../shared/types.ts'
import { all, one, run, audit, id, tx, fail, requireRole, projectFor, assetFor, folderFor, toAsset } from './core.ts'
import {checkDemoFolder,demoMeter,isDemoTeam} from './demo-policy.ts'
import { requireUser } from './auth.ts'
import { checkPurge, purgeVersion } from './media.ts'
import { accessFor,isPrivate,isExternal,requireAccess,setPrivate,setOverride } from './access.ts'
import { spaceUsage } from './quota.ts'

function nameOf(value:unknown){
  if(typeof value!=='string'||!value.trim()||value.length>180||/[\\/\p{Cc}]/u.test(value))
    fail(400,'名称应为 1 至 180 个字，不能包含斜杠或换行')
  return value.trim()
}
function key(value:unknown){
  if(typeof value!=='string'||!value||value.length>80) fail(400,'请选择有效的项目或文件')
  return value
}
function parent(projectId:string,value:unknown){
  if(!value)return null
  const folder=folderFor(key(value))
  if(folder.projectId!==projectId)fail(400,'文件夹不属于此项目')
  return folder.id
}
function colorOf(value:unknown){
  return typeof value==='string'&&/^#[0-9a-f]{6}$/i.test(value)?value:'#86afff'
}
function checkFolderName(projectId:string,parentId:string|null,name:string,exceptId=''){
  if(one('SELECT 1 FROM folders WHERE projectId=? AND parentId IS ? AND name=? AND id!=? AND deletedAt IS NULL',projectId,parentId,name,exceptId))
    fail(409,'当前目录已有同名文件夹')
}
function newFolder(projectId:string,parentId:string|null,name:string){
  const folderId=id()
  checkFolderName(projectId,parentId,name)
  run('INSERT INTO folders(id,projectId,parentId,name,createdAt) VALUES(?,?,?,?,?)',folderId,projectId,parentId,name,Date.now())
  return folderId
}
const activeParent='(x.folderId IS NULL OR x.folderId IN (SELECT id FROM liveFolders))'
const isLive='x.deletedAt IS NULL AND '+activeParent

function library(teamId:string,userId:string,role:Role,query:Record<string,unknown>){
  const view=query.page, trash=view==='trash'
  const external=isExternal(userId,teamId)
  const projects=all<Project>('SELECT * FROM projects WHERE teamId=? ORDER BY createdAt,id',teamId)
    .map(p=>({...p,access:accessFor(userId,p.id),private:isPrivate(p.id)}))
    .filter(p=>p.access.view&&(!p.archived||can(role,'admin')))
  const active=projects.filter(p=>!p.archived)
  const allowed=active.filter(p=>!trash||p.access.delete)
  if(trash && !can(role,'admin') && !allowed.length)fail(403,'当前没有可管理的回收站')
  const scope=JSON.stringify(allowed.map(p=>p.id))
  const folders=all<Folder>(`SELECT f.*,
    ((SELECT count(*) FROM folders c WHERE c.parentId=f.id AND c.deletedAt IS NULL)+
     (SELECT count(*) FROM assets a WHERE a.projectId=f.projectId AND a.folderId=f.id AND a.deletedAt IS NULL)) childCount
    FROM folders f WHERE f.projectId IN (SELECT value FROM json_each(?))
    AND (f.parentId IS NULL OR f.parentId IN (SELECT id FROM liveFolders))
    AND f.deletedAt IS ${trash?'NOT ':''}NULL ORDER BY f.name`,scope)
  const where=['p.id IN (SELECT value FROM json_each(?))',trash?'x.deletedAt IS NOT NULL AND '+activeParent:isLive]
  const params:(string|number|null)[]=[scope]
  if(view==='favorites'){
    where.push('x.id IN (SELECT assetId FROM favorites WHERE userId=?)')
    params.push(userId)
  }
  if(view==='project'){
    where.push('x.projectId=?')
    params.push(key(query.project))
    if(!query.q&&!query.kind&&!query.approval){
      where.push('x.folderId IS ?')
      params.push(query.folder?key(query.folder):null)
    } else if(query.folder&&!query.q){
      where.push('x.folderId IN (WITH RECURSIVE nested(id) AS (SELECT ? UNION SELECT f.id FROM folders f JOIN nested n ON f.parentId=n.id) SELECT id FROM nested)')
      params.push(key(query.folder))
    }
  }
  if(typeof query.q==='string' && query.q.trim()){
    where.push('(instr(lower(x.name),lower(?))>0 OR instr(lower(x.tags),lower(?))>0)')
    const term=query.q.trim().slice(0,180)
    params.push(term,term)
  }
  if(typeof query.kind==='string' && query.kind) { where.push('v.kind=?');params.push(query.kind) }
  if(typeof query.approval==='string' && query.approval){
    if(external){
      where.push(`CASE WHEN p.id IN (SELECT value FROM json_each(?)) AND EXISTS(
        SELECT 1 FROM approval_votes WHERE userId=? AND approvalId=(
          SELECT id FROM approvals WHERE versionId=v.id ORDER BY createdAt DESC,rowid DESC LIMIT 1))
        THEN v.approval ELSE 'none' END=?`)
      params.push(JSON.stringify(allowed.filter(p=>p.access.approve).map(p=>p.id)),userId,query.approval)
    }else{where.push('v.approval=?');params.push(query.approval)}
  }
  const order=query.sort==='name'?'x.name COLLATE NOCASE':query.sort==='size'?'v.size DESC':trash?'x.deletedAt DESC':'v.createdAt DESC'
  const base=` FROM assets x JOIN projects p ON x.projectId=p.id
    JOIN versions v ON v.id=(SELECT id FROM versions WHERE assetId=x.id ORDER BY number DESC LIMIT 1)
    WHERE ${where.join(' AND ')}`
  const offset=Math.max(0,Number.parseInt(String(query.offset))||0)
  const projectMap=new Map(allowed.map(p=>[p.id,p]))
  const assets=all<AssetRow>('SELECT x.*'+base+' ORDER BY '+order+',x.id LIMIT 60 OFFSET ?',...params,offset)
    .map(a=>toAsset(a,userId,projectMap.get(a.projectId)))
  const total=one('SELECT COUNT(*) n'+base,...params).n
  const storage=can(role,'admin')?(isDemoTeam(teamId)?demoMeter(teamId):spaceUsage(teamId)):{bytes:0}
  const reviewable=active.filter(p=>p.access.approve).map(p=>p.id)
  const pending=reviewable.length?one(`SELECT count(*) n FROM approvals a JOIN approval_votes av ON av.approvalId=a.id
    JOIN versions v ON v.id=a.versionId JOIN assets x ON v.assetId=x.id JOIN projects p ON p.id=x.projectId
    WHERE p.id IN (SELECT value FROM json_each(?)) AND av.userId=? AND a.status='pending' AND av.decision='pending' AND ${isLive}`,
    JSON.stringify(reviewable),userId).n:0
  return {projects,folders,assets,total,...storage,pending,role,external}
}

const purging=new Set<string>()
function rawResource(type:string,resourceId:string){
  const table=type==='folder'?'folders':'assets'
  return one<Folder|AssetRow>('SELECT * FROM '+table+' WHERE id=?',resourceId) ?? fail(404,'未找到资源')
}
function rejectBusy(resourceId:string){
  if(purging.has(resourceId))fail(409,'文件正在清理，请稍后再试')
}

export function register(app:Express){
  app.get('/api/teams/:teamId/library',(req,res)=>{
    const user=requireUser(req)
    const {teamId}=req.params
    res.json(library(teamId,user.id,requireRole(user.id,teamId,'viewer'),req.query))
  })
  app.get('/api/assets/:id',(req,res)=>{
    const user=requireUser(req),row=assetFor(req.params.id)
    requireAccess(user.id,row.projectId)
    if(req.query.team&&projectFor(row.projectId).teamId!==req.query.team)fail(403,'请切换到素材所属团队')
    res.json(toAsset(row,user.id))
  })
  app.post('/api/teams/:teamId/projects',(req,res)=>{
    const user=requireUser(req),{teamId}=req.params
    const authorRole=requireRole(user.id,teamId,'editor')
    const name=nameOf(req.body?.name),projectId=id()
    tx(()=>{
      if(user.trial&&one('SELECT count(*) n FROM projects WHERE teamId=?',teamId).n>=30)
        fail(409,'体验空间最多创建 30 个项目，含已归档项目')
      run('INSERT INTO projects(id,teamId,name,color,createdAt) VALUES(?,?,?,?,?)',projectId,teamId,name,colorOf(req.body.color),Date.now())
      if(req.body.private===true){
        setPrivate(projectId,true)
        if(!can(authorRole,'admin'))setOverride(user.id,projectId,defaultAccess(authorRole))
      }
      audit(teamId,user.id,'创建项目',name)
    })
    res.json({id:projectId})
  })
  app.patch('/api/projects/:id',(req,res)=>{
    const user=requireUser(req)
    const project=one<Project>('SELECT * FROM projects WHERE id=?',req.params.id) ?? fail(404,'项目不存在')
    if(req.body?.archived!==undefined)requireRole(user.id,project.teamId,'admin')
    else requireAccess(user.id,project.id,'edit')
    const name=req.body?.name!==undefined?nameOf(req.body.name):project.name
    const archived=typeof req.body?.archived==='boolean'?Number(req.body.archived):project.archived
    tx(()=>{
      run('UPDATE projects SET name=?,color=?,archived=? WHERE id=?',name,colorOf(req.body?.color??project.color),archived,project.id)
      audit(project.teamId,user.id,project.archived===archived?'修改项目':archived?'归档项目':'恢复项目',name)
    })
    res.json({ok:true})
  })
  app.post('/api/projects/:id/folders',(req,res)=>{
    const user=requireUser(req),project=projectFor(req.params.id)
    requireAccess(user.id,project.id,'upload')
    const name=nameOf(req.body?.name),parentId=parent(project.id,req.body?.parentId)
    const folderId=tx(()=>{
      checkDemoFolder(project.teamId)
      const value=newFolder(project.id,parentId,name)
      audit(project.teamId,user.id,'创建文件夹',name)
      return value
    })
    res.json({id:folderId})
  })
  app.patch('/api/assets/:id/favorite',(req,res)=>{
    const user=requireUser(req),asset=assetFor(req.params.id)
    requireAccess(user.id,asset.projectId)
    if(req.body?.favorite===true)run('INSERT OR IGNORE INTO favorites VALUES(?,?)',user.id,asset.id)
    else run('DELETE FROM favorites WHERE userId=? AND assetId=?',user.id,asset.id)
    res.json({ok:true})
  })

  app.post('/api/teams/:teamId/library',(req,res)=>{
    const user=requireUser(req),{teamId}=req.params
    requireRole(user.id,teamId,'viewer')
    const {action,items}=req.body??{}
    if(!Array.isArray(items)||!items.length||items.length>300)fail(400,'请一次选择 1 到 300 个文件')
    const now=Date.now()
    tx(()=>{
      for(const item of items){
        const resourceId=key(item?.id),isFolder=item.type==='folder',table=isFolder?'folders':'assets'
        rejectBusy(resourceId)
        const row=rawResource(item.type,resourceId)
        if(projectFor(row.projectId).teamId!==teamId)fail(403,'资源不在本团队')
        requireAccess(user.id,row.projectId,action==='restore'||action==='trash'?'delete':'edit')
        const owner='parentId' in row?row.parentId:row.folderId
        if(owner)folderFor(owner)
        if(action==='restore'){
          if(!row.deletedAt)fail(409,'文件已还原')
          if(isFolder)checkFolderName(row.projectId,owner,row.name,resourceId)
          run('UPDATE '+table+' SET deletedAt=NULL WHERE id=?',resourceId)
          audit(teamId,user.id,'还原',row.name)
          continue
        }
        if(row.deletedAt)fail(409,'文件已移到回收站')
        if(action==='trash'){
          run('UPDATE '+table+' SET deletedAt=? WHERE id=?',now,resourceId)
          audit(teamId,user.id,'移到回收站',row.name)
        } else if(action==='edit'){
          const name=nameOf(req.body.name)
          if(isFolder)checkFolderName(row.projectId,owner,name,resourceId)
          run('UPDATE '+table+' SET name=? WHERE id=?',name,resourceId)
          if(!isFolder && Array.isArray(req.body.tags)){
            const tags=[...new Set(req.body.tags.map(nameOf))]
            if(tags.length>20)fail(400,'最多添加 20 个标签')
            run('UPDATE assets SET tags=? WHERE id=?',JSON.stringify(tags),resourceId)
          }
          audit(teamId,user.id,'编辑',name)
        } else if(action==='tags'&&!isFolder&&Array.isArray(req.body.tags)){
          const tags=[...new Set([...JSON.parse((row as AssetRow).tags),...req.body.tags.map(nameOf)])]
          if(tags.length>20)fail(400,'每份素材最多 20 个标签，请减少本次添加数量')
          run('UPDATE assets SET tags=? WHERE id=?',JSON.stringify(tags),resourceId)
          audit(teamId,user.id,'添加标签',row.name)
        } else if(action==='move'){
          const dest=parent(row.projectId,req.body.folderId)
          if(isFolder){
            checkFolderName(row.projectId,dest,row.name,resourceId)
            let ancestor=dest
            while(ancestor){
              if(ancestor===resourceId)fail(400,'不能移入自身或子文件夹')
              ancestor=folderFor(ancestor).parentId
            }
          }
          run('UPDATE '+table+' SET '+(isFolder?'parentId':'folderId')+'=? WHERE id=?',dest,resourceId)
          audit(teamId,user.id,'移动',row.name)
        } else fail(400,'未知操作')
      }
    })
    res.json({ok:true})
  })

  app.delete('/api/trash/:type/:id',async(req,res)=>{
    const user=requireUser(req)
    const {type,id:resourceId}=req.params
    const row=rawResource(type,resourceId)
    const teamId=projectFor(row.projectId).teamId
    requireRole(user.id,teamId,'admin')
    if(!row.deletedAt)fail(409,'请先移入回收站')
    const parentId='parentId' in row?row.parentId:row.folderId
    if(parentId)folderFor(parentId)
    rejectBusy(resourceId)
    const versions=all<{id:string}>(type==='folder'?`
      WITH RECURSIVE tree(id) AS (SELECT ? UNION ALL SELECT f.id FROM folders f JOIN tree t ON f.parentId=t.id)
      SELECT v.id FROM versions v JOIN assets a ON a.id=v.assetId WHERE a.folderId IN (SELECT id FROM tree)`
      :'SELECT id FROM versions WHERE assetId=?',resourceId).map(v=>v.id)
    checkPurge(versions)
    purging.add(resourceId)
    try{
      for(const version of versions)await purgeVersion(version)
      tx(()=>{
        run('DELETE FROM '+(type==='folder'?'folders':'assets')+' WHERE id=?',resourceId)
        audit(teamId,user.id,'永久删除',row.name)
      })
      res.json({ok:true})
    } finally {purging.delete(resourceId)}
  })
}
