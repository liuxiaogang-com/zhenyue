import {section,type Action,type DiagnosticGrant,type DiagnosticStatus} from '../shared/diagnostics.ts'

interface WebSdk {
  init(options:{endpoint:string;key:string;app:{version:string;channel:string};pageName:(url:URL)=>string}):void
  track(action:Action):void
  fail(action:Action,extra:{code:string;requestId?:string}):void
  identify(uid:string):void
  reset():void
}
type State={available:boolean;enabled:boolean;busy:boolean;support?:string;error?:string}
let state:State={available:false,enabled:false,busy:false}
let options:DiagnosticStatus={available:false}
let sdk:WebSdk|undefined
let user:string|undefined
let hydrated=false
let activeKey=''
let revision=0
const listeners=new Set<()=>void>()
const root='/api/diagnostics'
const preference=()=>'zy.diagnostics.'+options.site
export const diagnosticState=()=>state
export function subscribeDiagnostics(listener:()=>void){
  listeners.add(listener)
  return ()=>{listeners.delete(listener)}
}
function update(next:Partial<State>){
  state={...state,...next}
  for(const callback of listeners)callback()
}
function request(path:string,data?:unknown){
  return fetch(root+path,{method:data?'POST':'GET',headers:data?{'Content-Type':'application/json'}:undefined,
    body:data?JSON.stringify(data):undefined,signal:AbortSignal.timeout(5500),cache:'no-store'}).then(response=>{
    if(!response.ok)throw Error('诊断服务暂不可用')
    return response.status===204?null:response.json()
  })
}
function loadSdk():Promise<WebSdk>{
  return new Promise((resolve,reject)=>{
    const script=document.createElement('script')
    const timer=setTimeout(()=>reject(Error('诊断脚本加载超时')),6000)
    script.async=true
    script.onload=()=>{
      clearTimeout(timer)
      const mod=(window as Window & {argus?:WebSdk}).argus
      if(mod)resolve(mod)
      else reject(Error('诊断脚本不可用'))
    }
    script.onerror=()=>{clearTimeout(timer);reject(Error('诊断脚本加载失败'))}
    script.src=root+'/sdk.js'
    document.head.append(script)
  })
}
export function track(action:Action){
  try{sdk?.track(action)}catch{ /* Telemetry never controls a business operation. */ }
}
export function report(action:Action,code:string,requestId?:string){
  try{sdk?.fail(action,{code,requestId})}catch{ /* Best effort only. */ }
}
function reset(){
  try{sdk?.reset()}catch{ /* An exhausted SDK must not block logout. */ }
}
function forget(){
  revision++
  sdk=undefined
  activeKey=''
  update({enabled:false,busy:false,support:undefined,error:undefined})
}
async function sync(key:string){
  const current=++revision
  update({busy:true,error:undefined,support:undefined})
  try{
    const route=section(location.pathname)
    const anonymous=route==='/s'||route==='/demo'
    const grant:DiagnosticGrant=await request('/start',{key,anonymous})
    if(current!==revision)return
    const fresh=!sdk||activeKey!==grant.key
    const mod=fresh?await loadSdk():sdk!
    if(current!==revision)return
    localStorage.setItem(preference(),grant.key)
    // Public tabs use a separate SDK store so a private tab's identity cannot carry over.
    if(fresh)mod.init({endpoint:location.origin+root,key:anonymous?'public.'+grant.key:grant.key,
      app:{version:options.version!,channel:options.channel!},pageName:url=>section(url.pathname)})
    activeKey=grant.key
    sdk=mod
    if(grant.uid)mod.identify(grant.uid)
    else if(fresh&&!anonymous&&key)reset()
    if(fresh&&route==='/demo')track('访问体验页')
    if(fresh&&route==='/s')track('打开分享')
    if(grant.uid)track('进入工作区')
    update({enabled:true,busy:false,support:grant.support})
  }catch{
    if(current===revision)update({busy:false,error:'暂时无法连接诊断服务。请检查网络和浏览器存储后重试。'})
  }
}
export async function chooseDiagnostics(enable:boolean){
  if(state.busy||!options.available)return
  try{
    if(enable){await sync(localStorage.getItem(preference())??'');return}
    const key=activeKey||localStorage.getItem(preference())
    revision++
    update({busy:true,error:undefined})
    if(key)await request('/stop',{key})
    localStorage.removeItem(preference())
    forget()
  }catch{update({busy:false,error:'未能保存设置，请检查网络后重试。'})}
}
export function accountChanged(next?:string){
  if(!hydrated){hydrated=true;user=next;return}
  if(next===user)return
  user=next
  if(!sdk)return
  reset()
  void sync(activeKey)
}
export async function startDiagnostics(){
  try{
    options=await request('')
    if(!options.available)return
    update({available:true})
    window.addEventListener('storage',event=>{
      if(event.key===null||event.key===preference()&&!event.newValue)forget()
    })
    const key=localStorage.getItem(preference())
    if(key)await sync(key)
  }catch{ /* Disabled by default, including when the site is offline. */ }
}

function category(path:string):Action{
  const url=path.split('?')[0]
  if(url.startsWith('/api/uploads'))return '上传失败'
  if(url.startsWith('/api/auth/'))return '登录请求'
  if(/\/(comments|approvals|review|versions)\b/.test(url))return '审阅请求'
  if(/\/(teams|projects|demo|shares|public)\b/.test(url))return '协作请求'
  if(url.startsWith('/api/assets'))return '素材请求'
  return '服务请求'
}

export function recordApi(path:string,method:string|undefined,code?:string,requestId?:string){
  if(!sdk||path.startsWith(root)||path.startsWith('/api/admin/diagnostics'))return
  if(code){report(category(path),code,requestId);return}
  if(method!=='POST')return
  const url=path.split('?')[0]
  if(url==='/api/demo/start')track('进入体验')
  else if(url==='/api/demo/role')track('切换体验身份')
  else if(url==='/api/logout')track('退出登录')
  else if(/^\/api\/auth\/(login|verify|setup|register)$/.test(url))track('登录')
  else if(url.endsWith('/shares'))track('创建分享')
  else if(url.endsWith('/projects'))track('新建项目')
  else if(url.endsWith('/comments'))track('发送批注')
  else if(url.endsWith('/approvals'))track('发起审批')
  else if(url.endsWith('/decide'))track('处理审批')
}
