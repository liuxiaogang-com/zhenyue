import express, {type ErrorRequestHandler} from 'express'
import {randomUUID} from 'node:crypto'
import { resolve } from 'node:path'
import { db, fail } from './core.ts'
import * as auth from './auth.ts'
import * as teams from './teams.ts'
import * as social from './social.ts'
import * as library from './library.ts'
import * as storage from './storage.ts'
import * as media from './media.ts'
import * as quota from './quota.ts'
import * as inbox from './inbox.ts'
import * as download from './download.ts'
import * as demo from './demo.ts'
import * as diagnostics from './diagnostics.ts'

const app=express()
// Only enable on a private listener behind one proxy that appends the peer address.
if(process.env.TRUST_ONE_PROXY==='1')app.set('trust proxy',1)
app.disable('x-powered-by')
app.set('query parser','simple')
app.use((req,res,next)=>{
  res.set({'X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer','X-Frame-Options':'DENY',
    'Content-Security-Policy':"default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; object-src 'none'; frame-ancestors 'none'; base-uri 'none'"})
  if(req.path.startsWith('/api/'))res.set({'Cache-Control':'private, no-store','X-Request-Id':randomUUID()})
  if(!['GET','HEAD','OPTIONS'].includes(req.method)){
    const origin=req.get('origin')
    if(req.get('sec-fetch-site')==='cross-site' ||
      (origin && (!URL.canParse(origin) || (new URL(origin).host!==req.get('host') && origin!==process.env.PUBLIC_URL))))
      fail(403,'不允许跨站操作，请从当前站点重试')
  }
  next()
})
app.use(express.json({limit:'2mb'}))
app.get('/api/health',(_req,res)=>res.json({ok:true}))
for(const mod of [auth,teams,storage,social,library,media,quota,inbox,download,demo,diagnostics]) mod.register(app)
app.use('/api',()=>fail(404,'接口不存在'))
app.use(express.static('dist'))
app.get('/{*route}',(_req,res)=>res.sendFile(resolve('dist/index.html')))
const handler:ErrorRequestHandler=(error,_req,res,next)=>{
  if(res.headersSent)return next(error)
  if(error.type==='entity.parse.failed')return res.status(400).json({message:'请求格式错误'})
  if(error.type==='entity.too.large')return res.status(413).json({message:'内容太大，请缩短后提交'})
  if(!error.expose)console.error('request failed',res.get('X-Request-Id'),error.name,error.code,error.stack?.split('\n').slice(1,4))
  const message=error.expose?error.message:'服务暂时不可用，请联系管理员'
  res.status(error.expose?error.status:500).json({message,error:message,code:error.expose?error.code:undefined})
}
app.use(handler)
const host=process.env.HOST||'127.0.0.1',port=Number(process.env.PORT||3278)
const server=app.listen(port,host,()=>console.log('帧阅 ZhenYue 服务已启动 http://'+host+':'+port))
for(const signal of ['SIGTERM','SIGINT']) process.once(signal,()=>{
  server.close(()=>{db.close();process.exit(0)})
  setTimeout(()=>process.exit(1),25000).unref()
})
