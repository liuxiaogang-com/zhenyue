import express, {type Express,type Request,type Response} from 'express'
import {createHash,randomBytes} from 'node:crypto'
import {readFileSync} from 'node:fs'
import {all,db,fail,id,one,run} from './core.ts'
import {getUser,requireUser} from './auth.ts'
import {deviceInfo,errorInfo,filteredBatch} from './argus-filter.ts'
import {section,type Visits,type Lookup} from '../shared/diagnostics.ts'

const origin='https://argus.xiaoui.cn'
const day=86400000
const date=(time:number)=>new Date(time+8*3600000).toISOString().slice(0,10)
const hash=(s:string)=>createHash('sha256').update(s).digest('hex')
const guid=/^[a-f0-9-]{36}$/
const version:string=JSON.parse(readFileSync(new URL('../package.json',import.meta.url),'utf8')).version

function admin(req:Request){
  if(!requireUser(req).isAdmin)fail(403,'需要系统管理员权限')
}

function loadSdk(){
  try{
    const file=readFileSync('private-data/argus/argus-web.global.js')
    if(createHash('sha256').update(file).digest('hex')==='94de78e1a2761cf4e3d6b53ad3c417e497d74d238427a9f28135329e556ecf06')return file
  }catch{ /* The separately mounted SDK is optional. */ }
  return null
}

export function settings(env:NodeJS.ProcessEnv){
  const mode=env.ARGUS_MODE
  const live=mode==='production'
  const write=(live?env.ARGUS_WRITE_KEY:env.ARGUS_WRITE_KEY_DEV)??''
  const secret=(live?env.ARGUS_QUERY_KEY:env.ARGUS_QUERY_KEY_DEV)??''
  const channel:Visits['channel']=live?'release':'test'
  const url=env.PUBLIC_URL??''
  const validUrl=URL.canParse(url)&&new URL(url).origin===url&&url.startsWith('https://')
  const state:Visits['state']=!live&&mode!=='test'?'off':live&&!validUrl?'origin':
    /^ak_[\w-]{24,100}$/.test(write)?'ready':'missing'
  return {state,channel,write,query:/^qk_[\w-]{24,100}$/.test(secret)?secret:'',site:hash(channel+write).slice(0,20),
    source:validUrl?url:undefined}
}

function safeConfig(c:any){
  if(!c||typeof c!=='object')return
  return {enabled:c.enabled!==false,version:c.version,flushIntervalMs:c.flushIntervalMs,flushCount:c.flushCount,
    queueLimitBytes:c.queueLimitBytes,queryWhitelist:{}}
}

async function readArgus(path:string,secret:string){
  const response=await fetch(origin+'/v1/query/'+path,{headers:{Authorization:'Bearer '+secret},
    redirect:'error',signal:AbortSignal.timeout(4800)})
  if(!response.ok)throw Error('Argus query unavailable')
  return response.json()
}

async function lookup(site:string,secret:string,value:string):Promise<Lookup>{
  if(!value||value.length>254)fail(400,'请输入反馈码、诊断编号或完整账号')
  const row=one(`SELECT d.uid,d.support,u.name,u.email,u.phone,du.userId IS NOT NULL AS trial FROM diagnosticSubjects d
    JOIN users u ON d.userId=u.id LEFT JOIN demoUsers du ON du.userId=u.id
    WHERE d.site=? AND (d.support=? OR d.uid=? OR u.email=? OR u.phone=? OR u.id=?) LIMIT 1`,
    site,value.toUpperCase(),value,value.toLowerCase(),value,value)
  if(!row)fail(404,'没有找到该账号的诊断记录，请核对反馈码和环境')
  const contact=row.phone?'尾号 '+row.phone.slice(-4):row.email?.replace(/^(.).*@/,'$1***@')
  const result:Lookup={name:row.name,contact,trial:!!row.trial,code:row.support,remote:'missing',sessions:[],errors:[]}
  if(!secret)return result
  try{
    const from=new Date(Date.now()-7*day).toISOString()
    const [sessions,errors]=await Promise.all([
      readArgus('subjects/'+row.uid+'/sessions?limit=8&from='+from,secret),
      readArgus('events?type=error&uid='+row.uid+'&limit=100&from='+from,secret)
    ])
    result.sessions=sessions.sessions.slice(0,8).map((s:any)=>{
      const device=deviceInfo(s.device)
      return {at:s.startedAt??s.firstReceivedAt,version:String(s.appVersion??'').slice(0,32),count:Number(s.storedCount),
        browser:device.host??'浏览器',system:device.os??''}
    })
    result.errors=errors.events.filter((e:any)=>e.diagId===row.uid&&e.type==='error').slice(-10).reverse().map((e:any)=>{
      const data=errorInfo(e.data)
      return {at:e.at,name:data.name,code:data.code??data.kind,requestId:data.requestId}
    })
    result.remote='ok'
  }catch{result.remote='failed'}
  return result
}

export function register(app:Express){
  const options=settings(process.env)
  const {site,channel,write,query,source}=options
  const sdk=options.state==='ready'?loadSdk():null
  let state:Visits['state']=options.state==='ready'&&!sdk?'missing':options.state
  let lastAccepted:number|null=null,lastFailure:number|null=null
  let pending=0,minute=0,hits=0,starts=0
  const enabled=(req:Request)=>state==='ready'&&(channel==='test'||(source&&req.get('host')===new URL(source).host))
  const active=(req:Request)=>{if(!enabled(req))fail(403,'当前站点未开启远程诊断')}
  const quota=(start=false)=>{
    const now=Math.floor(Date.now()/60000)
    if(now!==minute){minute=now;hits=0;starts=0}
    if((start?++starts>120:++hits>900)||pending>=16)fail(429,'诊断请求过于频繁，请稍后重试')
  }
  if(state!=='off'){
    try{
      db.exec(`CREATE TABLE IF NOT EXISTS diagnosticSubjects(
        site TEXT NOT NULL,userId TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        uid TEXT UNIQUE NOT NULL,support TEXT UNIQUE NOT NULL,PRIMARY KEY(site,userId));
        CREATE TABLE IF NOT EXISTS diagnosticClients(
        digest TEXT PRIMARY KEY,site TEXT NOT NULL,uid TEXT REFERENCES diagnosticSubjects(uid) ON DELETE SET NULL,expires INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS diagnosticVisits(
        channel TEXT NOT NULL,day TEXT NOT NULL,home INTEGER DEFAULT 0,share INTEGER DEFAULT 0,
        demo INTEGER DEFAULT 0,invite INTEGER DEFAULT 0,PRIMARY KEY(channel,day));`)
      run('DELETE FROM diagnosticClients WHERE expires<?',Date.now())
      run('DELETE FROM diagnosticVisits WHERE day<?',date(Date.now()-89*day))
    }catch{state='missing';console.warn('诊断存储不可用，已暂停采集')}
  }
  // Only count successful HTML navigations, never their paths, query strings, addresses or cookies.
  if(state==='ready')app.get(['/', '/demo/:token','/s/:token','/invite/:token'],(req,res,next)=>{
    if(req.method==='GET'&&enabled(req)&&req.get('accept')?.includes('text/html')&&!req.get('sec-purpose')?.includes('prefetch')){
      const column={'/':'home','/demo':'demo','/s':'share','/invite':'invite'}[section(req.path)]
      res.once('finish',()=>{
        if(res.statusCode!==200&&res.statusCode!==304)return
        try{
          run(`INSERT INTO diagnosticVisits(channel,day,${column}) VALUES(?,?,1)
            ON CONFLICT(channel,day) DO UPDATE SET ${column}=${column}+1`,channel,date(Date.now()))
        }catch{lastFailure=Date.now()}
      })
    }
    next()
  })
  app.get('/api/diagnostics',(req,res)=>{
    res.json(enabled(req)?{available:true,site,channel,version}:{available:false})
  })
  app.get('/api/diagnostics/sdk.js',(req,res)=>{
    active(req)
    res.type('application/javascript').send(sdk)
  })
  app.post('/api/diagnostics/start',(req,res)=>{
    active(req);quota(true)
    const previous=req.body?.key
    const anonymous=req.body?.anonymous===true
    const user=anonymous?null:getUser(req)
    const now=Date.now()
    run('DELETE FROM diagnosticClients WHERE expires<?',now)
    const key=typeof previous==='string'&&guid.test(previous)&&one('SELECT 1 FROM diagnosticClients WHERE digest=? AND site=?',hash(previous),site)?previous:id()
    if(user)run(`INSERT INTO diagnosticSubjects(site,userId,uid,support) VALUES(?,?,?,?) ON CONFLICT(site,userId) DO NOTHING`,
      site,user.id,id(),'ZY-'+randomBytes(6).toString('hex').toUpperCase())
    const subject=user?one('SELECT uid,support FROM diagnosticSubjects WHERE site=? AND userId=?',site,user.id):null
    run(`INSERT INTO diagnosticClients(digest,site,uid,expires) VALUES(?,?,?,?)
      ON CONFLICT(digest) DO UPDATE SET uid=CASE WHEN ? THEN diagnosticClients.uid ELSE excluded.uid END,expires=excluded.expires`,
      hash(key),site,subject?.uid??null,now+30*day,Number(anonymous))
    res.json({key,...subject})
  })
  app.post('/api/diagnostics/stop',(req,res)=>{
    if(state==='ready'&&typeof req.body?.key==='string')run('DELETE FROM diagnosticClients WHERE digest=? AND site=?',hash(req.body.key),site)
    res.sendStatus(204)
  })
  function client(req:Request,key:unknown){
    active(req);quota()
    if(typeof key!=='string')fail(403,'诊断未开启')
    const anonymous=key.startsWith('public.')
    const token=anonymous?key.slice(7):key
    if(!guid.test(token))fail(403,'诊断未开启')
    const row=one('SELECT uid FROM diagnosticClients WHERE digest=? AND site=? AND expires>?',hash(token),site,Date.now())??fail(403,'诊断已关闭')
    return anonymous?{uid:null}:row
  }
  async function forward(res:Response,path:string,batch?:unknown){
    pending++
    try{
      const headers:Record<string,string>={}
      if(source)headers.Origin=source
      if(batch)headers['Content-Type']='application/json'
      const response=await fetch(origin+'/v1/'+path,{method:batch?'POST':'GET',body:batch?JSON.stringify(batch):undefined,
        headers,signal:AbortSignal.timeout(4000),redirect:'error'})
      if(!response.ok){
        lastFailure=Date.now()
        res.status(response.status).json({message:'诊断服务暂不可用'})
        return
      }
      const data=await response.json()
      if(!batch){res.json(safeConfig(data));return}
      if(typeof data?.stored!=='number')throw Error('Invalid diagnostic receipt')
      if(data.stored>0)lastAccepted=Date.now()
      if(data.rejected?.length)lastFailure=Date.now()
      res.json({protocol:1,stored:data.stored,duplicates:data.duplicates,rejected:data.rejected?.map((r:any)=>({id:r.id})),config:safeConfig(data.config)})
    }catch{lastFailure=Date.now();res.sendStatus(503)}
    finally{pending--}
  }
  app.get('/api/diagnostics/v1/config',async(req,res)=>{
    client(req,req.query.key)
    await forward(res,'config?'+new URLSearchParams({key:write,sdk:'1.2.0',v:version,ch:channel}))
  })
  app.post('/api/diagnostics/v1/ingest',express.text({limit:'256kb'}),async(req,res)=>{
    if(typeof req.body!=='string')fail(400,'需要 SDK 批次')
    let body
    try{body=JSON.parse(req.body)}catch{fail(400,'诊断批次格式错误')}
    const scope=client(req,body?.key)
    const batch=filteredBatch(body,scope.uid??undefined,version,channel)
    if(!batch)fail(400,'诊断批次无效')
    await forward(res,'ingest',{...batch,key:write})
  })
  app.get('/api/admin/diagnostics',(req,res)=>{
    admin(req)
    const days=state==='ready'?all('SELECT day,home,share,demo,invite FROM diagnosticVisits WHERE channel=? AND day>=? ORDER BY day DESC',channel,date(Date.now()-6*day)):[]
    res.json({state,channel,query:!!query,days,lastAccepted,lastFailure} satisfies Visits)
  })
  app.post('/api/admin/diagnostics/find',async(req,res)=>{
    admin(req);active(req);quota()
    pending++
    try{res.json(await lookup(site,query,typeof req.body?.value==='string'?req.body.value.trim():''))}
    finally{pending--}
  })
}
