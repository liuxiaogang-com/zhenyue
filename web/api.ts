import {recordApi} from './diagnostics.ts'

let demoSite=false
export const publicDemo=()=>demoSite

export class ApiError extends Error {
  status:number
  code?:string
  constructor(message:string,status:number,code?:string){
    super(message)
    this.status=status
    this.code=code
  }
}
export async function api<T=void>(path:string,options:RequestInit={}):Promise<T>{
  const headers=new Headers(options.headers)
  if(typeof options.body==='string' && !headers.has('Content-Type')) headers.set('Content-Type','application/json')
  let response:Response
  try {
    response=await fetch(path,{...options,headers})
  } catch(e) {
    if(options.signal?.aborted) throw e
    recordApi(path,options.method,'NETWORK')
    throw new ApiError('连接中断，请检查网络后重试',0)
  }
  const data=await response.text()
  let result
  const requestId=response.headers.get('X-Request-Id')??undefined
  try { result=data?JSON.parse(data):undefined } catch {
    recordApi(path,options.method,'INVALID_RESPONSE',requestId)
    throw new ApiError('服务暂时不可用，请稍后重试',response.status)
  }
  recordApi(path,options.method,response.ok?undefined:'HTTP_'+response.status,requestId)
  if(!response.ok) {
    if(response.status===401 && result?.code==='SESSION_REQUIRED') window.dispatchEvent(new Event('sessionexpired'))
    throw new ApiError(result?.message || result?.error || '操作失败，请稍后重试',response.status,result?.code)
  }
  if(path==='/api/me')demoSite=result?.publicDemo===true
  return result
}
const method=(method:string)=><T=void>(path:string,body?:unknown)=>api<T>(path,{method,body:JSON.stringify(body)})
export const post=method('POST'),patch=method('PATCH'),del=method('DELETE')
