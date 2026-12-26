import type {Express,Request} from 'express'
import {createHash,randomBytes} from 'node:crypto'
import {resolve} from 'node:path'
import type {DemoAdmin,DemoContext,DemoPage,DemoSettings} from '../shared/demo.ts'
import {getUser,requireUser,startTemporarySession} from './auth.ts'
import {all,fail,id,one,run,tx} from './core.ts'
import {accessFor,setExternal,setOverride} from './access.ts'
import {defaultAccess} from '../shared/types.ts'
import {checkDemoActive,demoConfig,demoIdentity,demoMeter,demoRoom,listDemoSpaces,publicDemo,readOnlyDemo} from './demo-policy.ts'
import {registerAccess} from './demo-access.ts'
import {seedDemo} from './demo-seed.ts'
import {closeDemo,startDemoCleanup} from './demo-cleanup.ts'

function admin(req:Request){
  if(!requireUser(req).isAdmin)fail(403,'仅系统管理员可以管理体验链接')
}
function contact(teamId:string){
  if(!publicDemo)return {}
  return one<{phoneMasked:string}>('SELECT masked phoneMasked FROM demoPhones WHERE teamId=?',teamId)??{}
}
function overview():DemoAdmin{
  const {token,...settings}=demoConfig()
  const spaces=listDemoSpaces().map(space=>({...space,...contact(space.teamId)}))
  return {settings,link:publicDemo?'/':'/demo/'+token,spaces,...(readOnlyDemo&&{readOnly:true}),
    bytes:spaces.reduce((n,s)=>n+s.bytes,0),reserved:spaces.reduce((n,s)=>n+s.reserved,0)}
}
function checked(value:unknown,min:number,max:number,label:string){
  if(typeof value!=='number'||!Number.isSafeInteger(value)||value<min||value>max)fail(400,'请检查'+label+'的限制范围')
  return value
}
function update(body:DemoSettings){
  if(typeof body?.enabled!=='boolean')fail(400,'请指定是否启用体验')
  const total=checked(body.totalBytes,1024**2,Number.MAX_SAFE_INTEGER,'体验总容量')
  const limit=checked(body.limitBytes,1024**2,total,'单个体验空间容量')
  const single=checked(body.maxFileBytes,1024**2,Math.min(limit,100*1024**3),'单文件大小')
  const count=checked(body.maxFiles,1,10000,'文件份数')
  const hours=checked(body.lifetimeHours,1,168,'体验时长')
  const max=checked(body.maxSpaces,1,500,'同时体验人数')
  run(`UPDATE demoPolicy SET enabled=?,limitBytes=?,maxFileBytes=?,maxFiles=?,lifetimeHours=?,maxSpaces=?,totalBytes=?,
    revision=revision+1 WHERE id=1`,Number(body.enabled),limit,single,count,hours,max,total)
}
function validToken(value:unknown){
  const settings=demoConfig()
  return settings.enabled&&typeof value==='string'&&settings.token===value
}
export function createSpace(name:string,settings:DemoSettings){
  const now=Date.now(),teamId=id(),expiresAt=now+settings.lifetimeHours*3600000
  const users={owner:id(),editor:id(),external:id()}
  run('INSERT INTO teams VALUES(?,?,?)',teamId,'北岸影像 · 体验空间',now)
  run('INSERT INTO demoSpaces(teamId,createdAt,expiresAt) VALUES (?,?,?)',teamId,now,expiresAt)
  const names={owner:name||'体验导演',editor:'夏舟 · 剪辑',external:'陈予安 · 客户'}
  for(const slot of ['owner','editor','external'] as const){
    run('INSERT INTO users(id,name,createdAt) VALUES(?,?,?)',users[slot],names[slot],now)
    run('INSERT INTO demoUsers(userId,teamId,slot) VALUES(?,?,?)',users[slot],teamId,slot)
    run('INSERT INTO members(teamId,userId,role,createdAt) VALUES(?,?,?,?)',teamId,users[slot],slot==='external'?'viewer':slot,now)
  }
  setExternal(users.external,teamId,true)
  const {assetId,projectId}=seedDemo(teamId,users)
  run('UPDATE demoSpaces SET assetId=?,projectId=? WHERE teamId=?',assetId,projectId,teamId)
  return {teamId,userId:users.owner}
}
// A separate sample team is shared by viewers. Never select a phone subscriber's space.
function showcase(){
  const current=one<{teamId:string;userId:string}>(`SELECT u.teamId,u.userId FROM demoShowcase s
    JOIN demoUsers u ON u.userId=s.userId JOIN members m ON m.userId=u.userId AND m.teamId=u.teamId
    WHERE s.id=1 AND u.slot='guest' AND m.role='viewer'`)
  if(current)return current
  const {teamId,userId:owner}=createSpace('林岚 · 导演',{...demoConfig(),lifetimeHours:365*24})
  const userId=id(),now=Date.now()
  run('INSERT INTO users(id,name,createdAt) VALUES(?,?,?)',userId,'Demo · 访客',now)
  run("INSERT INTO demoUsers(userId,teamId,slot) VALUES(?,?,'guest')",userId,teamId)
  run("INSERT INTO members(teamId,userId,role,createdAt) VALUES(?,?,'viewer',?)",teamId,userId,now)
  run('INSERT INTO demoShowcase(id,userId) VALUES(1,?)',userId)
  for(const project of all<{id:string}>('SELECT id FROM projects WHERE teamId=?',teamId))
    setOverride(userId,project.id,{...defaultAccess('viewer'),history:true})
  run('INSERT INTO favorites(userId,assetId) SELECT ?,assetId FROM favorites WHERE userId=?',userId,owner)
  return {teamId,userId}
}
function context(req:Request):DemoContext{
  const user=requireUser(req)
  const identity=user.trial??fail(403,'仅供体验空间使用')
  const {teamId,slot}=identity
  checkDemoActive(teamId)
  const roles:DemoContext['roles']=slot==='guest'?[]:all(`SELECT u.id AS userId,u.name,d.slot FROM demoUsers d
    JOIN users u ON d.userId=u.id JOIN members m ON m.userId=u.id AND m.teamId=d.teamId
    WHERE d.teamId=? AND d.slot!='guest' ORDER BY CASE d.slot WHEN 'owner' THEN 0 WHEN 'editor' THEN 1 ELSE 2 END`,teamId)
  const entry=one<{assetId:string;projectId:string}>(`SELECT a.id assetId, p.id projectId FROM demoSpaces d
    JOIN projects p ON p.teamId=d.teamId JOIN assets a ON a.projectId=p.id
    WHERE d.teamId=? AND p.archived=0 AND a.deletedAt IS NULL AND
    (a.folderId IS NULL OR a.folderId IN (SELECT id FROM liveFolders))
    ORDER BY a.id=d.assetId DESC,p.id=d.projectId DESC,a.createdAt LIMIT 1`,teamId)
  const link=entry&&accessFor(user.id,entry.projectId).view?entry:{}
  return {...identity,...demoMeter(teamId),...contact(teamId),roles,...link}
}
export function register(app:Express){
  demoConfig()
  startDemoCleanup()
  if(publicDemo)registerAccess(app,createSpace,showcase)
  app.get('/api/admin/demo',(req,res)=>{admin(req);res.json(overview())})
  for(const rotate of [false,true]){
    if(rotate&&publicDemo)continue
    const save=(req:Request)=>{
      admin(req)
      tx(()=>{
        if(demoConfig().revision!==req.body?.revision)fail(409,'设置已发生变化，请刷新后重新操作')
        if(rotate)run('UPDATE demoPolicy SET token=?,revision=revision+1 WHERE id=1',randomBytes(24).toString('base64url'))
        else update(req.body)
      })
      return overview()
    }
    if(rotate)app.post('/api/admin/demo/rotate',(req,res)=>res.json(save(req)))
    else app.patch('/api/admin/demo',(req,res)=>res.json(save(req)))
  }
  app.delete('/api/admin/demo/:teamId',(req,res)=>{
    admin(req)
    if(!one('SELECT 1 FROM demoSpaces WHERE teamId=?',req.params.teamId))fail(404,'未找到该体验空间')
    closeDemo(req.params.teamId)
    res.json({ok:true})
  })
  app.get('/api/demo/poster',(_req,res)=>res.sendFile(resolve('samples','ice.jpg')))
  app.get('/api/demo/info/:token',(req,res)=>{
    if(publicDemo)fail(403,'请从演示站首页注册或登录')
    const {lifetimeHours,maxFiles,limitBytes,maxFileBytes}=demoConfig()
    const available=validToken(req.params.token)
    const user=getUser(req)
    const page:DemoPage={lifetimeHours,maxFiles,limitBytes,maxFileBytes,available,
      full:available&&!demoRoom(demoConfig()),canResume:available&&!!user?.trial,signedIn:!!user}
    res.json(page)
  })
  app.post('/api/demo/start',(req,res)=>{
    if(publicDemo)fail(403,'请从演示站首页注册或登录')
    if(!validToken(req.body?.token))fail(410,'体验入口已暂停或链接已更新，请联系分享人')
    const current=getUser(req)
    if(current?.trial)return res.json({teamId:current.trial.teamId})
    if(current)fail(409,'当前已登录正式账号，请在未登录窗口打开体验链接')
    const raw=req.body?.name??''
    if(typeof raw!=='string'||raw.trim().length>24||/\p{Cc}/u.test(raw))fail(400,'请填写 24 个字以内的昵称')
    const teamId=tx(()=>{
      const settings=demoConfig()
      if(!demoRoom(settings))fail(409,'体验名额或容量已满，请稍后再试')
      const now=Date.now()
      const rate=createHash('sha256').update('demo:'+req.ip).digest('hex')
      run('DELETE FROM authLimits WHERE until<=?',now)
      const hit=run(`INSERT INTO authLimits(key,hits,until) VALUES(?,1,?)
        ON CONFLICT(key) DO UPDATE SET hits=hits+1 WHERE hits<30`,rate,now+600000)
      if(!hit.changes)fail(429,'体验请求较多，请稍后再试')
      const space=createSpace(raw.trim(),settings)
      startTemporarySession(req,res,space.userId)
      return space.teamId
    })
    res.status(201).json({teamId})
  })
  app.get('/api/demo/context',(req,res)=>res.json(context(req)))
  app.post('/api/demo/role',(req,res)=>{
    const identity=requireUser(req).trial
    if(!identity||identity.slot==='guest')fail(403,'没有切换体验身份的权限')
    const userId=req.body?.userId
    const target=typeof userId==='string'?demoIdentity(userId):undefined
    if(!target||target.teamId!==identity.teamId||target.slot==='guest')fail(403,'此体验身份不可用')
    startTemporarySession(req,res,userId)
    res.json({teamId:identity.teamId})
  })
}
