import {randomBytes} from 'node:crypto'
import type {DemoIdentity,DemoSettings,DemoUsage} from '../shared/demo.ts'
import {all,fail,one,run} from './core.ts'

export const publicDemo=process.env.PUBLIC_DEMO==='1'
export const readOnlyDemo=publicDemo&&process.env.DEMO_READONLY==='1'

export function isDemoTeam(teamId:string){
  return !!one('SELECT 1 FROM demoSpaces WHERE teamId=?',teamId)
}
export function demoIdentity(userId:string):DemoIdentity|undefined{
  const identity=one<DemoIdentity>(`SELECT d.teamId,d.expiresAt,u.slot FROM demoUsers u
    JOIN demoSpaces d ON d.teamId=u.teamId WHERE u.userId=?`,userId)
  if(!identity)return
  const preview=identity.slot==='guest'&&!!one('SELECT 1 FROM demoShowcase WHERE userId=?',userId)
  return {...identity,...(publicDemo&&{publicDemo:true}),...(preview&&{readOnly:true})}
}
export function demoConfig(){
  let row=one<DemoSettings&{token:string}>('SELECT * FROM demoPolicy WHERE id=1')
  if(!row){
    run('INSERT OR IGNORE INTO demoPolicy(id,token) VALUES(1,?)',randomBytes(24).toString('base64url'))
    row=one<DemoSettings&{token:string}>('SELECT * FROM demoPolicy WHERE id=1')!
  }
  const {token,enabled,revision,limitBytes,maxFileBytes,maxFiles,lifetimeHours,maxSpaces,totalBytes}=row
  return {token,enabled:!!enabled,revision,limitBytes,maxFileBytes,maxFiles,lifetimeHours,maxSpaces,totalBytes}
}
export function checkDemoActive(teamId:string){
  const space=one('SELECT expiresAt,closing FROM demoSpaces WHERE teamId=?',teamId)
  if(!space)return
  if(space.closing||space.expiresAt<=Date.now())fail(410,'此体验空间已结束，请通过原体验链接重新进入','DEMO_ENDED')
  if(!demoConfig().enabled)fail(410,'公开体验已暂停，请联系分享人','DEMO_DISABLED')
}
export function demoUsage(teamId?:string,skipUploadId=''){
  const filter=teamId?' AND d.teamId=?':'',args=teamId?[teamId]:[]
  const actual=one<{bytes:number;files:number}>(`SELECT COALESCE(sum(v.size),0) bytes,count(*) files
    FROM demoSpaces d JOIN projects p ON p.teamId=d.teamId JOIN assets a ON a.projectId=p.id JOIN versions v ON v.assetId=a.id
    WHERE json_extract(v.storageKey,'$[0]')!='sample'${filter}`,...args)!
  const pending=one<{reserved:number;pendingFiles:number}>(`SELECT COALESCE(sum(u.size),0) reserved,count(*) pendingFiles
    FROM demoSpaces d JOIN projects p ON p.teamId=d.teamId JOIN uploads u ON u.projectId=p.id
    WHERE u.result IS NULL AND u.id!=?${filter}`,skipUploadId,...args)!
  return {...actual,...pending}
}
export function demoMeter(teamId:string,skipUploadId=''):DemoUsage{
  const {limitBytes,maxFileBytes,maxFiles}=demoConfig()
  return {limitBytes,maxFileBytes,maxFiles,...demoUsage(teamId,skipUploadId)}
}
export function assertDemoCapacity(teamId:string,additionalBytes:number,skipUploadId=''){
  if(!isDemoTeam(teamId))return
  checkDemoActive(teamId)
  const {maxFileBytes,limitBytes,bytes,reserved,files,pendingFiles,maxFiles}=demoMeter(teamId,skipUploadId)
  if(additionalBytes>maxFileBytes)fail(413,'文件超过体验单文件上限 '+Math.floor(maxFileBytes/1024**2)+' MiB，请选小一些的文件','FILE_LIMIT')
  if(files+pendingFiles>=maxFiles)fail(409,'体验空间文件份数已满，历史版本和上传中的文件也计入上限','FILE_COUNT_LIMIT')
  if(bytes+reserved+additionalBytes>limitBytes)fail(409,'体验空间额度不足，请取消未完成传输或永久清理回收站','STORAGE_LIMIT')
  const total=demoUsage(undefined,skipUploadId)
  if(total.bytes+total.reserved+additionalBytes>demoConfig().totalBytes)
    fail(409,'站点的体验总容量已满，请稍后再试','DEMO_TOTAL_LIMIT')
}
export function listDemoSpaces(){
  return all<{teamId:string;name:string;createdAt:number;expiresAt:number;closing:number}>(
    `SELECT d.teamId,COALESCE(u.name,t.name) name,d.createdAt,d.expiresAt,d.closing
     FROM demoSpaces d JOIN teams t ON d.teamId=t.id LEFT JOIN demoUsers o ON d.teamId=o.teamId AND o.slot='owner'
     LEFT JOIN users u ON o.userId=u.id ORDER BY d.createdAt DESC`)
    .map(s=>({...s,closing:!!s.closing||s.expiresAt<=Date.now(),...demoUsage(s.teamId)}))
}
export function demoRoom(settings:DemoSettings){
  if(one('SELECT count(*) n FROM demoSpaces').n>=settings.maxSpaces)return false
  const {bytes,reserved}=demoUsage()
  return bytes+reserved<settings.totalBytes
}
export function checkDemoFolder(teamId:string){
  if(isDemoTeam(teamId)&&one(`SELECT count(*) n FROM folders f JOIN projects p ON p.id=f.projectId WHERE p.teamId=?`,teamId).n>=1500)
    fail(409,'体验空间的文件夹已达上限，请清理后重试')
}
