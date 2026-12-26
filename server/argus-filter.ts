import {actions,section} from '../shared/diagnostics.ts'

// Rebuild the SDK envelope by allowlist. Never forward browser strings, stack traces or URLs verbatim.
const uuid=/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i
const valid=(value:unknown,pattern:RegExp)=>typeof value==='string' && pattern.test(value) ? value : undefined
const number=(value:unknown)=>typeof value==='number'&&Number.isSafeInteger(value)&&value>=0?value:undefined
const known=(value:unknown,names:readonly string[])=>typeof value==='string'&&names.includes(value)?value:undefined
const browsers=['Chrome','Edge','Safari','Firefox','Opera','WeChat']
const systems=['Windows','macOS','Android','iOS','Linux']
export function deviceInfo(device:any){
  return {host:known(device?.host,browsers),os:known(device?.os,systems),
    hostVersion:valid(device?.hostVersion,/^[0-9._]{1,24}$/),osVersion:valid(device?.osVersion,/^[0-9._]{1,24}$/)}
}
export function errorInfo(data:any){
  const kind=known(data?.kind,['reported','js','resource','promise','unhandledrejection','runtime','error','caught'])??'js'
  const name=known(data?.name,actions)??(kind==='resource'?'资源加载异常':'页面异常')
  const code=valid(data?.code,/^(HTTP_[1-5]\d\d|NETWORK|INVALID_RESPONSE|MEDIA_[0-4]|REACT)$/)
  const requestId=valid(data?.requestId,uuid)
  // Keep only built asset locations and numeric positions for symbolication.
  const frames=typeof data?.stack==='string' ? data.stack.slice(0,4096).match(/\/assets\/[a-zA-Z0-9_-]{1,50}\.js:\d{1,8}:\d{1,8}/g) : null
  return {kind,name,code,requestId,message:name,stack:frames?.slice(0,6).join('\n'),line:number(data?.line),column:number(data?.column)}
}
function eventData(type:unknown,d:any){
  switch(type){
    case 'error':return errorInfo(d)
    case 'app':return {action:known(d.action,['launch','show','hide','foreground','background','exit']),cold:d.cold===true}
    case 'identity':return {action:known(d.action,['login','logout'])}
    case 'page':return {action:known(d.action,['enter','leave']),stayMs:number(d.stayMs),resume:d.resume===true}
    case 'tap':return {label:known(d.label,actions),element:known(d.element,['button','input','select','a','img','video','textarea','other','div','span','label'])}
    case 'custom':return {name:known(d.name,actions)??'操作'}
  }
}
export function filteredBatch(body:any,uid:string|undefined,version:string,channel:string){
  const s=body?.session
  if(body?.protocol!==1||body.sdk?.name!=='argus-web'||body.sdk?.version!=='1.2.0'||s?.platform!=='web'||
    !valid(s.id,uuid)||!valid(s.visitorId,uuid)||!valid(body.batchId,uuid)||!Array.isArray(body.events)||body.events.length>100)return
  const events=[]
  for(const e of body.events){
    const data=eventData(e?.type,e?.data??{})
    if(!data||!valid(e.id,uuid)||!number(e.seq)||!number(e.t))return
    events.push({id:e.id,t:e.t,seq:e.seq,type:e.type,uid:uid&&e.uid===uid?uid:undefined,
      page:section(typeof e.page==='string'?e.page:'/'),data})
  }
  return {protocol:1,sdk:{name:'argus-web',version:'1.2.0'},batchId:body.batchId,sentAt:number(body.sentAt),
    lastSeq:number(body.lastSeq),configVersion:number(body.configVersion),
    session:{id:s.id,visitorId:s.visitorId,startedAt:number(s.startedAt),platform:'web',
      app:{version:valid(s.app?.version,/^\d+\.\d+\.\d+$/)??version,channel},device:deviceInfo(s.device)},events}
}
