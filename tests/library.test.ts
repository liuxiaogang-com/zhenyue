import assert from 'node:assert/strict'
import { once } from 'node:events'
import { test } from 'node:test'
import { randomBytes } from 'node:crypto'
import { mkdtempDisposableSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import express, { type ErrorRequestHandler } from 'express'

test('项目内筛选包含子目录，回收与还原整棵目录，永久删除清理各版预览',async t=>{
  const temp=mkdtempDisposableSync(join(tmpdir(),'yingge-folders-'))
  process.env.DATA_DIR=temp.path
  delete process.env.SETUP_TOKEN
  const {db,one}=await import('../server/core.ts')
  const app=express()
  app.use(express.json())
  for(const mod of [await import('../server/auth.ts'),await import('../server/storage.ts'),
    await import('../server/social.ts'),await import('../server/library.ts'),await import('../server/media.ts')])mod.register(app)
  const errors:ErrorRequestHandler=(e,_req,res,_next)=>{res.status(e.status??500).json({message:e.message})}
  app.use(errors)
  const listener=app.listen(0,'127.0.0.1')
  t.after(async()=>{
    await new Promise<void>(r=>listener.close(()=>r()))
    db.close()
    temp.remove()
  })
  await once(listener,'listening')
  const address=listener.address()
  assert(address&&typeof address!=='string')
  let cookie=''
  const call=async(path:string,body?:unknown,status=200,method=body?'POST':'GET')=>{
    const res=await fetch('http://127.0.0.1:'+address.port+'/api/'+path,{
      method,headers:{cookie,'Content-Type':'application/json'},body:JSON.stringify(body)
    })
    if(!cookie)cookie=res.headers.get('set-cookie')?.split(';')[0]||''
    const data=await res.json()
    assert.equal(res.status,status,data.message)
    return data
  }
  const {teamId}=await call('auth/setup',{name:'林川',email:'review@example.org',password:randomBytes(16).toString('hex'),seed:true})
  const library='teams/'+teamId+'/library'
  const {assets,projects}=await call(library)
  assert.equal(assets.length,10)
  assert.equal(assets[0].versions.length,2)
  assert(assets.every((a:{versions:{status:string}[]})=>a.versions.every(v=>v.status==='ready')))
  const project=projects[0].id
  const root='projects/'+project+'/folders'
  const {id}=await call(root,{name:'总目录'})
  const {id:child}=await call(root,{name:'嵌套',parentId:id})
  const items=[{type:'folder',id}]
  await call(library,{items,action:'move',folderId:child},400)
  await call(library,{action:'move',items:[{type:'asset',id:assets[0].id}],folderId:child})
  const filter=library+'?page=project&project='+project+'&folder='+id+'&kind=video'
  assert.equal((await call(filter)).total,1)
  await call(library,{items,action:'trash'})
  assert.equal((await call(library)).total,9)
  await call('assets/'+assets[0].id,undefined,404)
  await call(library,{items,action:'restore'})
  assert.equal((await call(filter)).total,1)
  await call(library,{items,action:'trash'})
  await call('trash/folder/'+id,undefined,200,'DELETE')
  assert.equal(one('SELECT id FROM assets WHERE id=?',assets[0].id),undefined)
  for(const v of assets[0].versions)assert.equal(one('SELECT 1 FROM media_outputs WHERE versionId=?',v.id),undefined)
})
