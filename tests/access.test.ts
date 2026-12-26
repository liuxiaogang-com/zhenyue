import { test } from 'node:test'
import { once } from 'node:events'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtempDisposableSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import express, {type ErrorRequestHandler} from 'express'
import {defaultAccess, type Library} from '../shared/types.ts'

test('项目授权同时作用于搜索、原件、历史版本、容量和撤权后的列表',async t=>{
  const temp=mkdtempDisposableSync(join(tmpdir(),'yingge-access-'))
  process.env.DATA_DIR=temp.path
  delete process.env.SETUP_TOKEN
  const {db}=await import('../server/core.ts')
  const app=express()
  app.use(express.json())
  for(const mod of [await import('../server/auth.ts'),await import('../server/teams.ts'),await import('../server/storage.ts'),
    await import('../server/social.ts'),await import('../server/library.ts'),await import('../server/media.ts'),await import('../server/quota.ts')])mod.register(app)
  const errors:ErrorRequestHandler=(e,_req,res,_next)=>{res.status(e.status??500).json({message:e.message})}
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
    return async(path:string,body?:unknown,status=200,method=body?'POST':'GET')=>{
      const res=await fetch(base+path,{method,headers:{cookie,'content-type':'application/json'},body:JSON.stringify(body)})
      if(!cookie)cookie=res.headers.get('set-cookie')?.split(';')[0]||''
      const data=await res.json()
      assert.equal(res.status,status,method+' '+path+' '+(data.message||''))
      return data
    }
  }
  const admin=session(),visitor=session()
  const password=()=>randomBytes(16).toString('hex')
  const {teamId}=await admin('auth/setup',{name:'测试',email:'admin@example.org',password:password(),seed:true})
  const path='teams/'+teamId+'/library'
  const initial:Library=await admin(path)
  const asset=initial.assets.find(a=>a.versions.length>1)!
  const projectId=asset.projectId
  const other=initial.assets.find(a=>a.projectId!==projectId)!
  const {token}=await admin('teams/'+teamId+'/invites',{role:'viewer',external:true,projectId,permissions:{...defaultAccess('viewer'),upload:true},days:7},201)
  const {user}=await visitor('auth/register',{email:'guest@example.org',password:password(),name:'协作人',invite:token})
  const library:Library=await visitor(path)
  assert.deepEqual(library.projects.map(p=>p.id),[projectId])
  assert.equal(library.total,initial.assets.filter(a=>a.projectId===projectId).length)
  assert(library.folders.every(f=>f.projectId===projectId))
  assert.equal(library.bytes,0)
  assert.equal((await visitor(path+'?q='+encodeURIComponent(other.name))).total,0)
  assert.equal((await visitor('assets/'+asset.id)).versions.length,1)
  await visitor('media/'+asset.versions[0].id+'/original',undefined,403)
  await visitor('media/'+asset.versions[1].id+'/thumb',undefined,403)
  await visitor('admin/space',undefined,403)
  await admin('admin/space/'+teamId,{previous:0,limitBytes:initial.bytes+5},200,'PATCH')
  const uploadId=password()
  await visitor('uploads',{projectId,name:'场记.txt',size:5,uploadId})
  await visitor('uploads',{projectId,name:'收音.txt',size:1,uploadId:password()},409)
  await admin('admin/space/'+teamId,{previous:initial.bytes+5,limitBytes:initial.bytes},409,'PATCH')
  await admin('projects/'+projectId+'/access/'+user.id,{override:'deny'},200,'PATCH')
  assert.equal((await visitor(path)).total,0)
  await visitor('assets/'+asset.id,undefined,403)
  await admin('admin/space/'+teamId+'/'+uploadId,undefined,200,'DELETE')
  assert.equal((await admin(path)).reserved,0)
})
