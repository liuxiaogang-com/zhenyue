import {test} from 'node:test'
import {once} from 'node:events'
import assert from 'node:assert/strict'
import {randomBytes} from 'node:crypto'
import {mkdtempDisposableSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import express, {type ErrorRequestHandler} from 'express'
import {defaultAccess} from '../shared/types.ts'
import type {TeamQuota} from '../shared/quota.ts'

test('团队额度与个人额度',async t=>{
  const temp=mkdtempDisposableSync(join(tmpdir(),'yingge-limits-'))
  process.env.DATA_DIR=temp.path
  delete process.env.SETUP_TOKEN
  const {db,id,one,run}=await import('../server/core.ts')
  const {setOverride}=await import('../server/access.ts')
  const media=await import('../server/media.ts')
  const app=express()
  app.use(express.json())
  for(const mod of [await import('../server/auth.ts'),await import('../server/teams.ts'),await import('../server/storage.ts'),
    await import('../server/social.ts'),await import('../server/library.ts'),media,await import('../server/quota.ts')])mod.register(app)
  const errors:ErrorRequestHandler=(e,_req,res,_next)=>{res.status(e.status||500).json({message:e.message,code:e.code})}
  app.use(errors)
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
  const session=()=>{
    let cookie=''
    async function send(path:string,body?:unknown,method=body?'POST':'GET'){
      const binary=Buffer.isBuffer(body)
      const res=await fetch(base+path,{method,headers:{cookie,'content-type':binary?'application/octet-stream':'application/json'},
        body:binary?new Uint8Array(body):JSON.stringify(body)})
      if(!cookie)cookie=res.headers.get('set-cookie')?.split(';')[0]||''
      return {status:res.status,data:await res.json()}
    }
    async function request(path:string,body?:unknown,status=200,method?:string){
      const result=await send(path,body,method)
      assert.equal(result.status,status,result.data.message)
      return result.data
    }
    async function finish(uploadId:string,size:number,query=''){
      const path='uploads/'+uploadId
      await request(path+query+(query?'&':'?')+'offset=0',Buffer.alloc(size,1),200,'PUT')
      return request(path+'/finish'+query,{},201)
    }
    return {send,request,finish}
  }
  const random=()=>randomBytes(16).toString('hex')
  const admin=session(),external=session(),guest=session()
  const {teamId,user:owner}=await admin.request('auth/setup',{name:'测试',email:'owner@example.org',password:random(),seed:false})
  const projects=[id(),id()]
  for(const p of projects)run('INSERT INTO projects VALUES(?,?,?,?,?,0)',p,teamId,'测试项目','blue',Date.now())
  const permissions={...defaultAccess('viewer'),upload:true,version:true}
  const {token}=await admin.request('teams/'+teamId+'/invites',{role:'viewer',external:true,projectId:projects[0],permissions,days:7},201)
  const {user}=await external.request('auth/register',{email:'external@example.org',password:random(),name:'摄影',invite:token})
  setOverride(user.id,projects[1],permissions)
  const me='teams/'+teamId+'/usage'
  const path='admin/space/'+teamId
  const dashboard=async():Promise<TeamQuota[]>=>admin.request('admin/space')
  const policy={limitBytes:12,limitFiles:2,memberBytes:4,memberFiles:1,maxFileBytes:3,
    overrides:[{userId:user.id,override:{limitBytes:6,limitFiles:2,maxFileBytes:5}}]}
  const {revision}=await admin.request(path,{...policy,revision:0},200,'PATCH')
  const task=(size:number,projectId=projects[0])=>({uploadId:random(),size,name:'场记.txt',projectId})

  await t.test('跨项目并发预留按成员汇总，历史版本与回收站原件占用至永久删除',async ()=>{
    await admin.request(path,{...policy,revision:0},409,'PATCH')
    await external.request('admin/space',undefined,403)
    await admin.request('uploads',task(4),413)
    const attempts=projects.map(p=>task(5,p))
    const replies=await Promise.all(attempts.map(body=>external.send('uploads',body)))
    assert.deepEqual(replies.map(r=>r.status).sort(),[200,409])
    const accepted=attempts[replies.findIndex(r=>r.status===200)]
    const [team]=await dashboard()
    assert.equal(team.reserved,5)
    assert.equal(team.uploads[0].ownerId,user.id)
    assert.equal(team.members.find(m=>m.id===user.id)?.external,true)
    assert.deepEqual(await external.request(me),{...policy.overrides[0].override,bytes:0,files:0,reserved:5,reservedFiles:1})
    await admin.request(path,{...policy,revision,overrides:[{userId:user.id,override:null}]},409,'PATCH')
    const {assetId}=await external.finish(accepted.uploadId,accepted.size)
    const other=projects.find(p=>p!==accepted.projectId)!
    await external.request('uploads',task(2,other),409)
    const version={...task(1,accepted.projectId),assetId}
    await external.request('uploads',version)
    await external.finish(version.uploadId,1)
    assert.equal((await admin.request('uploads',task(1),409)).code,'FILE_COUNT_LIMIT')
    run('UPDATE assets SET deletedAt=? WHERE id=?',Date.now(),assetId)
    assert.deepEqual(await external.request(me),{...policy.overrides[0].override,bytes:6,files:2,reserved:0,reservedFiles:0})
    await admin.request('trash/asset/'+assetId,undefined,200,'DELETE')
    assert.equal((await external.request(me)).files,0)
  })

  await t.test('收集归属链接创建者，删除链接和过期回执不释放；体验空间隔离并强制本地保存',async ()=>{
    const link=await admin.request('teams/'+teamId+'/shares',{projectId:projects[0],mode:'collect',title:'投稿'})
    await guest.request('public/'+link.token+'/open',{})
    const query='?share='+link.token
    const uploadId=random()
    await guest.request('uploads'+query,{uploadId,size:3,name:'外拍.txt',guest:'投稿人'})
    assert.equal((await dashboard())[0].uploads[0].ownerId,owner.id)
    assert.equal((await admin.request('uploads',task(1),409)).code,'FILE_COUNT_LIMIT')
    const {versionId}=await guest.finish(uploadId,3,query)
    run('DELETE FROM uploads WHERE id=?',uploadId)
    run('DELETE FROM shares WHERE id=?',link.id)
    assert.equal(one('SELECT createdBy FROM versions WHERE id=?',versionId).createdBy,null)
    assert.deepEqual(await admin.request(me),{bytes:3,files:1,reserved:0,reservedFiles:0,limitBytes:4,limitFiles:1,maxFileBytes:3})
    assert.equal((await external.request(me)).bytes,0)
    const demo=id(),projectId=id(),actor=id()
    run('INSERT INTO teams VALUES(?,?,?)',demo,'体验',Date.now())
    run('INSERT INTO demoSpaces(teamId,createdAt,expiresAt) VALUES(?,?,?)',demo,Date.now(),Date.now()+3600000)
    run("INSERT INTO demoPolicy(id,token,enabled) VALUES(1,?,1) ON CONFLICT(id) DO UPDATE SET enabled=1",random())
    run('INSERT INTO users(id,name,createdAt) VALUES(?,?,?)',actor,'临时',Date.now())
    run("INSERT INTO members VALUES(?,?,'owner',?)",demo,actor,Date.now())
    run('INSERT INTO projects VALUES(?,?,?,?,?,0)',projectId,demo,'体验项目','blue',Date.now())
    run("UPDATE storage_policy SET policy=json_set(policy,'$.storageId','unconfigured')")
    const source=join(temp.path,'local.txt')
    writeFileSync(source,'1')
    const item=await media.ingest(source,'本机.txt',{projectId,userId:actor})
    assert.equal(JSON.parse(one('SELECT storageKey FROM versions WHERE id=?',item.versionId).storageKey)[0],'local')
    assert.deepEqual((await dashboard()).map(row=>row.id),[teamId])
    await admin.request('admin/space/'+demo,{previous:0,limitBytes:1000},404,'PATCH')
  })
})
