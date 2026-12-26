import assert from 'node:assert/strict'
import {test} from 'node:test'
import {once} from 'node:events'
import {randomBytes} from 'node:crypto'
import {mkdtempDisposableSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import express,{type ErrorRequestHandler} from 'express'

test('公开只读账号隔离原体验空间，支持并发浏览、分享样例，拒绝上传和业务写入', async t=>{
  const dir=mkdtempDisposableSync(join(tmpdir(),'zy-showcase-'))
  process.env.DATA_DIR=dir.path
  process.env.PUBLIC_DEMO='1'
  process.env.DEMO_READONLY='1'
  process.env.SETUP_TOKEN=randomBytes(24).toString('hex')
  delete process.env.PNVS_CONFIG_FILE
  const {db,one,run,tx}=await import('../server/core.ts')
  const demo=await import('../server/demo.ts')
  const {demoConfig}=await import('../server/demo-policy.ts')
  const app=express()
  app.use(express.json())
  for(const mod of [await import('../server/auth.ts'),await import('../server/teams.ts'),await import('../server/storage.ts'),
    await import('../server/social.ts'),await import('../server/library.ts'),await import('../server/media.ts'),
    await import('../server/quota.ts'),await import('../server/inbox.ts'),await import('../server/download.ts'),demo])mod.register(app)
  const errors:ErrorRequestHandler=(error,_req,res,_next)=>{res.status(error.status||500).json({code:error.code,message:error.message})}
  app.use(errors)
  const server=app.listen(0,'127.0.0.1')
  await once(server,'listening')
  t.after(async()=>{
    await new Promise<void>(resolve=>server.close(()=>resolve()))
    db.close()
    dir.remove()
  })
  const address=server.address()
  assert(address&&typeof address!=='string')
  const base='http://127.0.0.1:'+address.port+'/api/'
  function client(){
    let cookie=''
    return async(path:string,body?:unknown,status=200,method=body?'POST':'GET')=>{
      const res=await fetch(base+path,{method,body:JSON.stringify(body),headers:{cookie,'Content-Type':'application/json'}})
      cookie=res.headers.get('set-cookie')?.split(';')[0]??cookie
      const data=await res.json()
      assert.equal(res.status,status,path+' '+(data.message??''))
      return data
    }
  }
  const admin=client(),a=client(),b=client()
  await admin('auth/setup',{email:'admin@example.org',password:randomBytes(16).toString('hex'),name:'管理员',token:process.env.SETUP_TOKEN,seed:false})
  run('UPDATE demoPolicy SET enabled=1')
  const previous=tx(()=>demo.createSpace('原体验空间',demoConfig()))
  const {preview}=await a('demo/access')
  assert.deepEqual(preview,{username:'demo',password:'zhenyue'})
  await a('demo/preview',{...preview,password:'wrong'},400)
  const [{teamId},second]=await Promise.all([a('demo/preview',preview),b('demo/preview',preview)])
  assert.equal(teamId,second.teamId)
  assert.notEqual(teamId,previous.teamId)
  const team='teams/'+teamId
  assert.equal((await a('me')).user.isAdmin,false)
  assert.equal((await a('teams'))[0].role,'viewer')
  await a('teams/'+previous.teamId+'/members',undefined,403)
  await a('admin/demo',undefined,403)
  const lib=await a(team+'/library')
  assert.equal(lib.projects.length,3)
  assert.ok(lib.projects.every((p:{access:Record<string,boolean>})=>
    p.access.view&&p.access.history&&!p.access.download&&!p.access.upload&&!p.access.edit&&!p.access.comment))
  const {assetId}=await a('demo/context')
  const asset=await b('assets/'+assetId)
  assert.equal(asset.versions.length,2)
  const version=asset.versions[0].id
  assert.ok((await a('versions/'+version+'/review')).comments.length>0)
  assert.ok((await a(team+'/approvals')).length>0)
  assert.equal((await a(team+'/members')).length,4)
  const links=await a(team+'/shares')
  assert.equal(links.length,2)
  assert.ok(links.every((l:{token:string;canManage:boolean})=>!l.token&&!l.canManage))
  await a('media/'+version+'/original',undefined,403)
  for(const [method,path] of [['POST','demo/send'],['POST','demo/role'],['POST','uploads'],['PUT','uploads/chunk'],
    ['PATCH','profile'],['PATCH','auth/password'],['POST',team+'/shares'],['POST','versions/'+version+'/approvals'],
    ['PATCH','assets/'+assetId+'/favorite'],['DELETE','admin/demo/'+teamId],['POST','public/abc/open']]){
    const error=await a(path,{},403,method)
    assert.equal(error.code,'DEMO_READONLY',path)
  }
  assert.equal(one('SELECT count(*) n FROM uploads').n,0)
  await a('logout',{})
  assert.equal((await a('me')).user,null)
  assert.equal((await b('me')).user.trial.readOnly,true)
  const settings=(await admin('admin/demo')).settings
  await admin('admin/demo',{...settings,enabled:false},200,'PATCH')
  assert.equal((await b('me')).user,null)
  await b('demo/preview',preview,403)
})
