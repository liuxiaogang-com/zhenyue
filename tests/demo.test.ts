import {test} from 'node:test'
import {once} from 'node:events'
import assert from 'node:assert/strict'
import {randomBytes} from 'node:crypto'
import {mkdtempDisposableSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import express,{type ErrorRequestHandler} from 'express'
import type {DemoContext} from '../shared/demo.ts'

test('公开入口、独立体验和全站配额',async t=>{
  const temp=mkdtempDisposableSync(join(tmpdir(),'yingge-demo-'))
  process.env.DATA_DIR=temp.path
  delete process.env.SETUP_TOKEN
  const {db}=await import('../server/core.ts')
  const app=express()
  app.use(express.json())
  for(const mod of [await import('../server/auth.ts'),await import('../server/teams.ts'),await import('../server/storage.ts'),
    await import('../server/social.ts'),await import('../server/library.ts'),await import('../server/media.ts'),
    await import('../server/quota.ts'),await import('../server/inbox.ts'),await import('../server/download.ts'),
    await import('../server/demo.ts')])mod.register(app)
  const handler:ErrorRequestHandler=(e,_req,res,_next)=>{res.status(e.status||500).json({message:e.message,code:e.code})}
  app.use(handler)
  const server=app.listen(0,'127.0.0.1')
  await once(server,'listening')
  t.after(async()=>{
    await new Promise<void>(resolve=>server.close(()=>resolve()))
    db.close()
    temp.remove()
  })
  const address=server.address()
  assert(address&&typeof address!=='string')
  const base='http://127.0.0.1:'+address.port+'/api/'
  function client(){
    let cookie=''
    return async (path:string,body?:unknown,status=200,method=body?'POST':'GET')=>{
      const res=await fetch(base+path,{method,headers:{cookie,'content-type':'application/json'},body:JSON.stringify(body)})
      cookie=res.headers.get('set-cookie')?.split(';')[0]??cookie
      const data=await res.json()
      assert.equal(res.status,status,path.split('/')[0]+': '+(data.message??res.status))
      return data
    }
  }
  const admin=client(),a=client(),b=client(),mib=1024**2
  const random=()=>randomBytes(16).toString('hex')
  const {teamId}=await admin('auth/setup',{name:'正式用户',email:'qa@example.org',password:random(),seed:false})
  const config=await admin('admin/demo')
  assert.equal(config.settings.enabled,false)
  assert.equal(config.settings.limitBytes,1024**3)
  const token=config.link.split('/').pop()
  await a('demo/start',{token},410)
  const settings={...config.settings,enabled:true,limitBytes:2*mib,maxFileBytes:mib,totalBytes:3*mib,maxSpaces:2}
  const enabled=await admin('admin/demo',settings,200,'PATCH')
  await admin('admin/demo',settings,409,'PATCH')
  await admin('demo/start',{token},409)
  await a('demo/start',{token},201)
  await b('demo/start',{token},201)
  const first:DemoContext=await a('demo/context'),second:DemoContext=await b('demo/context')
  assert.equal(first.bytes,0)
  assert.notEqual(first.teamId,second.teamId)
  assert.equal((await a('demo/start',{token})).teamId,first.teamId)
  await client()('demo/start',{token},409)
  await a('admin/demo',undefined,403)
  await a('demo/role',{userId:second.roles[0].userId},403)
  await a('teams/'+teamId+'/library',undefined,403)
  await a('teams/'+second.teamId+'/library',undefined,403)
  const file=(who:DemoContext,size=mib)=>({projectId:who.projectId,name:'入镜.mov',uploadId:random(),size})
  await a('uploads',file(first,mib+1),413)
  await a('uploads',file(first))
  await a('demo/role',{userId:first.roles.find(r=>r.slot==='editor')!.userId})
  assert.equal((await a('demo/context')).slot,'editor')
  await a('uploads',file(first))
  assert.equal((await a('uploads',file(first,1),409)).code,'STORAGE_LIMIT')
  await b('uploads',file(second))
  assert.equal((await b('uploads',file(second,1),409)).code,'DEMO_TOTAL_LIMIT')
  assert.equal((await admin('admin/demo')).reserved,3*mib)
  const rotated=await admin('admin/demo/rotate',{revision:enabled.settings.revision})
  assert.notEqual(rotated.link,config.link)
  assert.equal((await a('demo/info/'+token)).canResume,false)
  await a('demo/start',{token},410)
  assert.equal((await a('demo/context')).pendingFiles,2)
  await admin('admin/demo',{...rotated.settings,enabled:false},200,'PATCH')
  await a('demo/context',undefined,401)
  await b('demo/context',undefined,401)
  assert.equal((await admin('teams'))[0].id,teamId)
})
