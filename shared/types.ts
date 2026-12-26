export type Role = 'owner'|'admin'|'editor'|'reviewer'|'viewer'
const levels:Record<Role,number> = {owner:4,admin:3,editor:2,reviewer:1,viewer:0}
export const can = (role:Role,min:Role) => levels[role] >= levels[min]
export const capabilities=['view','upload','version','download','comment','approve','edit','delete','share','submit','history'] as const
export type Capability=typeof capabilities[number]
export type Access=Record<Capability,boolean>
export function noAccess():Access{
  return {view:false,upload:false,version:false,download:false,comment:false,approve:false,edit:false,delete:false,share:false,submit:false,history:false}
}
export function defaultAccess(role:Role,external=false):Access {
  if(external)return noAccess()
  const edit=can(role,'editor'),review=can(role,'reviewer')
  return {view:true,upload:edit,version:edit,download:review,comment:review,approve:review,edit,delete:edit,share:edit,submit:edit,history:review}
}
export function validAccess(value:unknown,external:boolean):value is Access{
  if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).length!==capabilities.length)return false
  const a=value as Access
  if(!capabilities.every(k=>Object.hasOwn(a,k)&&typeof a[k]==='boolean'))return false
  if(!a.view&&capabilities.some(k=>a[k]))return false
  if(external&&(a.edit||a.delete||a.share||a.submit))return false
  return (!a.share||a.download)&&(!a.version||a.upload)&&(!a.approve||a.history)
}
export interface User {id:string;name:string;email:string|null;phone:string|null;isAdmin:boolean;hasPassword:boolean;trial?:import('./demo.ts').DemoIdentity}
export interface Team {id:string;name:string;role:Role;external?:boolean;trial?:boolean;readOnly?:boolean}
export interface Member {id:string;name:string;role:Role;external?:boolean}
export interface Project {id:string;teamId:string;name:string;color:string;createdAt:number;archived:number;private?:boolean;access?:Access}
export interface Folder {id:string;projectId:string;parentId:string|null;name:string;createdAt:number;deletedAt:number|null;childCount?:number}
export interface AssetRow {id:string;projectId:string;folderId:string|null;name:string;tags:string;createdAt:number;createdBy:string|null;deletedAt:number|null}
export interface Version {
  id:string;assetId:string;number:number;name:string;size:number;mime:string
  kind:'video'|'audio'|'image'|'file';width:number;height:number;fps:number;duration:number
  status:'queued'|'processing'|'ready'|'failed';error:string|null;qualities:string[]
  createdAt:number;createdBy:string|null;uploaderName:string|null;approval:'none'|'pending'|'approved'|'changes'
}
export interface Asset extends Omit<AssetRow,'tags'> {tags:string[];versions:Version[];favorite:boolean;comments:number;access?:Access}
export interface Library {projects:Project[];folders:Folder[];assets:Asset[];bytes:number;pending:number;total:number;limitBytes?:number;reserved?:number;role?:Role;external?:boolean}
export interface SpaceUsage {bytes:number;reserved:number;limitBytes:number}
export interface TeamUsage extends SpaceUsage {id:string;name:string;uploads:{id:string;updatedAt:number;size:number;offset:number}[]}
