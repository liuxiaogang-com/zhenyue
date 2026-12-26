import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import { resolve, join } from 'node:path'
import { mkdirSync } from 'node:fs'
import { can, type Role, type Project, type Folder, type AssetRow, type Asset, type Version } from '../shared/types.ts'
import { vodQualities } from './storage.ts'
import { accessFor, isExternal } from './access.ts'
import { visibleCommentCount } from './social.ts'

export const dataDir = resolve(process.env.DATA_DIR || './data')
mkdirSync(dataDir, {recursive:true,mode:0o700})
export const db = new DatabaseSync(join(dataDir,'yingge.sqlite'))
export const id = randomUUID
export function fail(status:number,message:string,code?:string):never {
  throw Object.assign(new Error(message),{status,code,expose:true})
}
export function one<T=any>(sql:string,...params:SQLInputValue[]) {
  return db.prepare(sql).get(...params) as T|undefined
}
export function all<T=any>(sql:string,...params:SQLInputValue[]) {
  return db.prepare(sql).all(...params) as T[]
}
export function run(sql:string,...params:SQLInputValue[]){
  return db.prepare(sql).run(...params)
}
export function tx<T>(fn:()=>T):T{
  db.exec('BEGIN IMMEDIATE')
  try {
    const value=fn()
    db.exec('COMMIT')
    return value
  } catch(e){
    db.exec('ROLLBACK')
    throw e
  }
}

db.exec(`
PRAGMA journal_mode=WAL;
PRAGMA busy_timeout=5000;
PRAGMA foreign_keys=ON;
CREATE TABLE IF NOT EXISTS users(
 id TEXT PRIMARY KEY, name TEXT NOT NULL, email TEXT UNIQUE COLLATE NOCASE, phone TEXT UNIQUE, wechat TEXT UNIQUE,
 passwordHash TEXT, isAdmin INTEGER NOT NULL DEFAULT 0, createdAt INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS teams(id TEXT PRIMARY KEY,name TEXT NOT NULL,createdAt INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS demoSpaces(
 teamId TEXT PRIMARY KEY REFERENCES teams(id) ON DELETE CASCADE,createdAt INTEGER NOT NULL,
 expiresAt INTEGER NOT NULL,assetId TEXT,projectId TEXT,closing INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS demo_expiration ON demoSpaces(expiresAt);
CREATE TABLE IF NOT EXISTS demoUsers(
 userId TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,teamId TEXT NOT NULL REFERENCES demoSpaces(teamId) ON DELETE CASCADE,
 slot TEXT NOT NULL CHECK(slot IN ('owner','editor','external','guest'))
);
CREATE INDEX IF NOT EXISTS demo_user_team ON demoUsers(teamId);
CREATE TABLE IF NOT EXISTS demoShowcase(
 id INTEGER PRIMARY KEY CHECK(id=1),userId TEXT UNIQUE NOT NULL REFERENCES demoUsers(userId) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS demoPolicy(
 id INTEGER PRIMARY KEY CHECK(id=1),token TEXT NOT NULL,enabled INTEGER NOT NULL DEFAULT 0,revision INTEGER NOT NULL DEFAULT 1,
 limitBytes INTEGER NOT NULL DEFAULT 1073741824,maxFileBytes INTEGER NOT NULL DEFAULT 268435456,
 maxFiles INTEGER NOT NULL DEFAULT 500,lifetimeHours INTEGER NOT NULL DEFAULT 24,
 maxSpaces INTEGER NOT NULL DEFAULT 20,totalBytes INTEGER NOT NULL DEFAULT 10737418240
);
CREATE TABLE IF NOT EXISTS members(
 teamId TEXT NOT NULL REFERENCES teams(id),userId TEXT NOT NULL REFERENCES users(id),
 role TEXT NOT NULL CHECK(role IN ('owner','admin','editor','reviewer','viewer')),createdAt INTEGER NOT NULL,
 PRIMARY KEY(teamId,userId)
);
CREATE INDEX IF NOT EXISTS by_user ON members(userId);
CREATE TABLE IF NOT EXISTS events(
 id TEXT PRIMARY KEY,teamId TEXT NOT NULL REFERENCES teams(id),userId TEXT REFERENCES users(id),
 action TEXT NOT NULL,detail TEXT NOT NULL,createdAt INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS team_events ON events(teamId,createdAt);
CREATE TABLE IF NOT EXISTS projects(
 id TEXT PRIMARY KEY,teamId TEXT NOT NULL REFERENCES teams(id),name TEXT NOT NULL,color TEXT NOT NULL,
 createdAt INTEGER NOT NULL,archived INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS by_team ON projects(teamId);
CREATE TABLE IF NOT EXISTS externalMembers(
 teamId TEXT NOT NULL,userId TEXT NOT NULL,PRIMARY KEY(teamId,userId),
 FOREIGN KEY(teamId,userId) REFERENCES members(teamId,userId) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS privateProjects(projectId TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE);
CREATE TABLE IF NOT EXISTS projectPermissions(
 projectId TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,userId TEXT NOT NULL,
 teamId TEXT NOT NULL, rights TEXT NOT NULL,PRIMARY KEY(projectId,userId),
 FOREIGN KEY(teamId,userId) REFERENCES members(teamId,userId) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS project_role_user ON projectPermissions(teamId,userId);
CREATE TABLE IF NOT EXISTS quotas(teamId TEXT PRIMARY KEY REFERENCES teams(id) ON DELETE CASCADE,
 limitBytes INTEGER NOT NULL CHECK(limitBytes>=0));
CREATE TABLE IF NOT EXISTS folders(
 id TEXT PRIMARY KEY,projectId TEXT NOT NULL REFERENCES projects(id),
 parentId TEXT REFERENCES folders(id) ON DELETE CASCADE,name TEXT NOT NULL,createdAt INTEGER NOT NULL,deletedAt INTEGER
);
CREATE INDEX IF NOT EXISTS folder_items ON folders(projectId,parentId);
CREATE INDEX IF NOT EXISTS folder_parent ON folders(parentId,deletedAt);
CREATE TABLE IF NOT EXISTS assets(
 id TEXT PRIMARY KEY,projectId TEXT NOT NULL REFERENCES projects(id),
 folderId TEXT REFERENCES folders(id) ON DELETE CASCADE,name TEXT NOT NULL,tags TEXT NOT NULL DEFAULT '[]',
 createdAt INTEGER NOT NULL,createdBy TEXT REFERENCES users(id),deletedAt INTEGER
);
CREATE INDEX IF NOT EXISTS project_assets ON assets(projectId,folderId);
CREATE TABLE IF NOT EXISTS versions(
 id TEXT PRIMARY KEY,assetId TEXT NOT NULL REFERENCES assets(id) ON DELETE CASCADE,number INTEGER NOT NULL,
 name TEXT NOT NULL,size INTEGER NOT NULL,mime TEXT NOT NULL,kind TEXT NOT NULL,width INTEGER NOT NULL DEFAULT 0,
 height INTEGER NOT NULL DEFAULT 0,fps REAL NOT NULL DEFAULT 0,duration REAL NOT NULL DEFAULT 0,status TEXT NOT NULL DEFAULT 'queued',
 error TEXT,qualities TEXT NOT NULL DEFAULT '[]',createdAt INTEGER NOT NULL,createdBy TEXT REFERENCES users(id),
 storageKey TEXT NOT NULL,approval TEXT NOT NULL DEFAULT 'none',uploaderName TEXT,UNIQUE(assetId,number)
);
CREATE TABLE IF NOT EXISTS favorites(
 userId TEXT NOT NULL REFERENCES users(id),assetId TEXT NOT NULL REFERENCES assets(id) ON DELETE CASCADE,PRIMARY KEY(userId,assetId)
);
CREATE VIEW IF NOT EXISTS liveFolders AS
 WITH RECURSIVE visible AS (
   SELECT * FROM folders WHERE parentId IS NULL AND deletedAt IS NULL
   UNION ALL SELECT f.* FROM folders f JOIN visible v ON f.parentId=v.id WHERE f.deletedAt IS NULL
 ) SELECT * FROM visible;
`)

export function role(userId:string,teamId:string):Role{
  return one<{role:Role}>('SELECT role FROM members WHERE userId=? AND teamId=?',userId,teamId)?.role ?? fail(403,'你不是该团队的成员')
}
export function requireRole(userId:string,teamId:string,min:Role){
  const current=role(userId,teamId)
  if(!can(current,min)) fail(403,'权限不足，请联系团队管理员')
  return current
}
export function audit(teamId:string,userId:string|null,action:string,detail:string){
  run('INSERT INTO events VALUES(?,?,?,?,?,?)',id(),teamId,userId,action,detail,Date.now())
}
export function projectFor(projectId:string){
  return one<Project>('SELECT * FROM projects WHERE id=? AND archived=0',projectId) ?? fail(404,'项目不存在或已归档')
}
export function folderFor(folderId:string){
  const folder=one<Folder>('SELECT * FROM liveFolders WHERE id=?',folderId) ?? fail(404,'文件夹不存在或已移除')
  projectFor(folder.projectId)
  return folder
}
export function assetFor(assetId:string){
  const asset=one<AssetRow>('SELECT * FROM assets WHERE id=? AND deletedAt IS NULL',assetId) ?? fail(404,'素材不存在或已移除')
  if(asset.folderId) folderFor(asset.folderId)
  else projectFor(asset.projectId)
  return asset
}
export function toVersion(row:any):Version{
  const {storageKey,qualities,...version}=row
  return {...version,qualities:[...JSON.parse(qualities),...vodQualities(row.id)]}
}
export function toAsset(row:AssetRow,userId:string,project?:Project):Asset{
  const access=project?.access??accessFor(userId,row.projectId)
  if(!access.view)fail(403,'此项目未向你开放')
  const outside=isExternal(userId,project?.teamId??projectFor(row.projectId).teamId)
  const versions=all('SELECT * FROM versions WHERE assetId=? ORDER BY number DESC LIMIT ?',row.id,access.history?-1:1).map(toVersion)
  if(outside)for(const version of versions){
    version.createdBy=null
    version.uploaderName=null
    if(!access.approve||!one(`SELECT 1 FROM approval_votes WHERE userId=? AND approvalId=(
      SELECT id FROM approvals WHERE versionId=? ORDER BY createdAt DESC,rowid DESC LIMIT 1)`,userId,version.id))
      version.approval='none'
  }
  const favorite=!!one('SELECT 1 FROM favorites WHERE assetId=? AND userId=?',row.id,userId)
  const comments=versions.length?visibleCommentCount(userId,versions[0].id):0
  return {...row,createdBy:outside?null:row.createdBy,tags:JSON.parse(row.tags),versions,favorite,comments,access}
}
