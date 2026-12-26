import {test} from 'node:test'
import assert from 'node:assert/strict'
import {createHash,randomBytes} from 'node:crypto'
import {mkdtempDisposableSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {once} from 'node:events'
import {setTimeout as wait} from 'node:timers/promises'
import express,{type ErrorRequestHandler} from 'express'

test('演示站拼图只可使用一次，未核验短信不能登录，同一认证标识绑定唯一空间并随空间过期',async t=>{
  const fixture=mkdtempDisposableSync(join(tmpdir(),'zhenyue-demo-login-'))
  process.env.DATA_DIR=fixture.path
  process.env.PUBLIC_DEMO='1'
  process.env.REGISTRATION='open'
  process.env.SETUP_TOKEN=randomBytes(24).toString('hex')
  delete process.env.PNVS_CONFIG_FILE
  process.env.DEMO_SMS_DAILY_LIMIT='4'
  const {db,one,run,tx}=await import('../server/core.ts')
  const {verifiedOwner,reserveSms}=await import('../server/demo-access.ts')
  const {createSpace}=await import('../server/demo.ts')
  const app=express()
  app.use(express.json())
  for(const mod of [await import('../server/auth.ts'),await import('../server/teams.ts'),await import('../server/storage.ts'),
    await import('../server/social.ts'),await import('../server/library.ts'),await import('../server/media.ts'),
    await import('../server/quota.ts'),await import('../server/inbox.ts'),await import('../server/download.ts'),
    await import('../server/demo.ts')])mod.register(app)
  const handler:ErrorRequestHandler=(err,_req,res,_next)=>{res.status(err.status||500).json({message:err.message})}
  app.use(handler)
  const server=app.listen(0,'127.0.0.1')
  await once(server,'listening')
  t.after(async()=>{
    await new Promise<void>(resolve=>server.close(()=>resolve()))
    db.close()
    fixture.remove()
  })
  const address=server.address()
  assert(address&&typeof address!=='string')
  function client(sid?:string){
    const cookies=new Map<string,string>()
    if(sid)cookies.set('yg_sid','yg_sid='+sid)
    const base='http://127.0.0.1:'+(typeof address==='object'&&address?.port)+'/api/'
    return async(path:string,body?:unknown,status=200)=>{
      const res=await fetch(base+path,{method:body?'POST':'GET',body:JSON.stringify(body),
        headers:{cookie:[...cookies.values()].join('; '),'Content-Type':'application/json'}})
      for(const value of res.headers.getSetCookie())cookies.set(value.split('=')[0],value.split(';')[0])
      const data=await res.json()
      assert.equal(res.status,status,path+' '+(data.message??''))
      return data
    }
  }
  const user=client(),other=client()
  const credentials={phone:'13000000000'}
  await client()('auth/setup',{email:'admin@example.org',password:randomBytes(16).toString('hex'),name:'管理员',token:process.env.SETUP_TOKEN,seed:false})
  await user('demo/challenge',{},403)
  run('UPDATE demoPolicy SET enabled=1')
  assert.equal((await user('demo/access')).enabled,true)
  assert.equal((await user('auth/options')).openSignup,false)
  for(const path of ['auth/register','auth/code','demo/start','demo/join','demo/signup'])await user(path,{},403)
  async function challenge(){
    const {id,background,piece,offset}=await user('demo/challenge',{})
    assert.equal(offset,undefined)
    for(const url of [background,piece])assert.match(url,/^data:image\/png;base64,iVBOR/)
    const row=one('SELECT answer FROM demoChallenges WHERE id=?',id)
    await wait(360)
    return {...credentials,challengeId:id,offset:row!.answer}
  }
  const first=await challenge()
  await user('demo/send',{...first,offset:0},400)
  await user('demo/send',first,400)
  const second=await challenge()
  await other('demo/send',second,400)
  await user('demo/send',second,503)
  await user('demo/send',second,400)
  await user('demo/login',second,400)
  assert.equal((await user('me')).user,null)
  assert.equal(one('SELECT * FROM demoPhones'),undefined)
  const now=Date.now()
  reserveSms('a','ip',now)
  assert.throws(()=>reserveSms('a','ip',now+59999),{status:429})
  for(const key of ['b','c','d'])reserveSms(key,'ip',now+60000)
  assert.throws(()=>reserveSms('e','other-ip',now+120000),{status:429})
  const identity=randomBytes(32).toString('hex')
  const enrolled=()=>tx(()=>verifiedOwner(identity,'130****0000',createSpace))
  const {teamId,owner}=enrolled()
  const sid=randomBytes(32).toString('hex')
  run('INSERT INTO authSessions VALUES(?,?,?)',createHash('sha256').update(sid).digest('hex'),owner,now+60000)
  const session=client(sid)
  assert.equal((await session('me')).user.trial.teamId,teamId)
  assert.equal((await session('demo/context')).roles.length,3)
  assert.equal((await session('demo/context')).phoneMasked,'130****0000')
  await session('teams/'+teamId+'/invites',{},403)
  assert.equal(enrolled().teamId,teamId)
  assert.equal((await session('me')).user,null)
  run('UPDATE demoSpaces SET expiresAt=0 WHERE teamId=?',teamId)
  assert.equal((await user('me')).user,null)
  await (await import('../server/demo-cleanup.ts')).cleanDemos()
  assert.equal(one('SELECT * FROM demoPhones'),undefined)
  assert.equal(one('SELECT count(*) n FROM users')!.n,1)
})
