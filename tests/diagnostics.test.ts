import assert from 'node:assert/strict'
import {test,after} from 'node:test'
import {mkdtempDisposableSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {randomUUID} from 'node:crypto'
import {once} from 'node:events'
import express,{type ErrorRequestHandler} from 'express'
import {filteredBatch} from '../server/argus-filter.ts'

const temp=mkdtempDisposableSync(join(tmpdir(),'zy-diagnostics-'))
process.env.DATA_DIR=temp.path
process.env.ARGUS_MODE='off'
const {db}=await import('../server/core.ts')
const {settings,register}=await import('../server/diagnostics.ts')
after(()=>{db.close();temp.remove()})

test('remote diagnostics stay off by default, never fall back to production and require an administrator for lookups',async()=>{
  const fake='ak_'+'x'.repeat(32)
  assert.equal(settings({ARGUS_WRITE_KEY:fake}).state,'off')
  assert.equal(settings({ARGUS_MODE:'test',ARGUS_WRITE_KEY:fake}).state,'missing')
  assert.equal(settings({ARGUS_MODE:'production',ARGUS_WRITE_KEY:fake}).state,'origin')
  assert.equal(settings({ARGUS_MODE:'test',ARGUS_WRITE_KEY_DEV:fake}).state,'ready')
  const app=express()
  register(app)
  const handler:ErrorRequestHandler=(err,_req,res,_next)=>res.sendStatus(err.status??500)
  app.use(handler)
  const server=app.listen(0,'127.0.0.1')
  try{
    await once(server,'listening')
    const target=server.address()
    assert.ok(target&&typeof target!=='string')
    const api='http://127.0.0.1:'+target.port+'/api/'
    assert.deepEqual(await (await fetch(api+'diagnostics')).json(),{available:false})
    assert.equal((await fetch(api+'diagnostics/start',{method:'POST'})).status,403)
    assert.equal((await fetch(api+'admin/diagnostics/find',{method:'POST'})).status,401)
  }finally{server.close()}
})

test('relay removes access tokens, arbitrary message text, personal fields and unverified identity',()=>{
  const uid=randomUUID(),requestId=randomUUID()
  const body={protocol:1,sdk:{name:'argus-web',version:'1.2.0'},batchId:randomUUID(),sentAt:Date.now(),
    session:{id:randomUUID(),visitorId:randomUUID(),platform:'web',device:{host:'Chrome',model:'private'},language:'private'},
    events:[{id:randomUUID(),uid,seq:1,t:Date.now(),type:'error',page:'/s/private?secret=private',
      data:{name:'上传失败',code:'HTTP_403',kind:'reported',requestId,message:'private',source:'/api/media/private',
        stack:'private /assets/index-Njbwl.js:45:1?private'}},
    {id:randomUUID(),uid:randomUUID(),seq:2,t:Date.now(),type:'custom',page:'/invite/private',data:{name:'private',props:{name:'private'}}}]}
  const safe=filteredBatch(body,uid,'1.4.0','test')
  assert.ok(safe)
  assert.doesNotMatch(JSON.stringify(safe),/private/)
  assert.equal(safe.events[0].uid,uid)
  assert.equal(safe.events[0].page,'/s')
  assert.equal(safe.events[1].uid,undefined)
  assert.equal(safe.events[1].page,'/invite')
  assert.ok(JSON.stringify(safe).includes(requestId))
  assert.equal(filteredBatch({...body,sdk:{name:'other'}},uid,'1.4.0','test'),undefined)
})
