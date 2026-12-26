export const actions = [
  '进入体验','切换体验身份','打开审阅','对比版本','上传素材','上传新版本','收集素材','播放媒体',
  '创建分享','新建项目','发送批注','发起审批','处理审批','登录','退出登录','进入工作区','打开分享','访问体验页',
  '播放失败','渲染异常','上传失败','审阅请求','登录请求','协作请求','素材请求','服务请求','网络请求'
] as const
export type Action = typeof actions[number]
export const routes = ['/', '/demo', '/invite', '/s'] as const
export function section(path:string){
  return routes.find(r=>r!=='/' && (path===r || path.startsWith(r+'/'))) ?? '/'
}
export type DiagnosticStatus = {
  available:boolean
  site?:string
  channel?:'test'|'release'
  version?:string
}
export type DiagnosticGrant = {key:string;uid?:string;support?:string}
export type Visits = {
  state:'off'|'ready'|'missing'|'origin'
  query:boolean
  channel:'test'|'release'
  days:{day:string;home:number;share:number;demo:number;invite:number}[]
  lastAccepted:number|null
  lastFailure:number|null
}
export type Lookup = {
  name:string
  contact?:string
  trial:boolean
  code:string
  remote:'ok'|'missing'|'failed'
  sessions:{at:string;browser:string;system:string;version:string;count:number}[]
  errors:{at:string;name:string;code:string;requestId?:string}[]
}
