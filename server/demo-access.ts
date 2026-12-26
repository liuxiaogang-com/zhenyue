import type {Express,Request} from 'express'
import {createHash,randomBytes} from 'node:crypto'
import type {DemoSettings} from '../shared/demo.ts'
import {db,fail,one,run,tx} from './core.ts'
import {getUser,limit,startTemporarySession} from './auth.ts'
import {httpsOnly} from './auth-providers.ts'
import {demoConfig,demoRoom,readOnlyDemo} from './demo-policy.ts'
import {smsReady,phoneIdentifier,sendVerification,checkVerification} from './pnvs.ts'
import {puzzle} from './demo-puzzle.ts'

const minute=60000
const randomKey=()=>randomBytes(24).toString('base64url')
const browser=(req:Request)=>req.headers.cookie?.match(/(?:^|;\s*)zy_puzzle=([\w-]{32})(?:;|$)/)?.[1]
const binding=(req:Request,key:string)=>createHash('sha256').update(key+'|'+req.ip).digest('hex')
function available(){
  return demoConfig().enabled&&Boolean(one('SELECT 1 FROM users WHERE isAdmin=1'))
}

function checkCooldown(req:Request){
  const key=createHash('sha256').update('puzzle-fail:'+req.ip).digest('hex')
  if(one('SELECT 1 FROM authLimits WHERE key=? AND hits>=6 AND until>?',key,Date.now())){
    fail(429,'拼图尝试次数过多，请在 10 分钟后再试')
  }
}
function verifyPuzzle(req:Request){
  checkCooldown(req)
  const key=browser(req)
  const {challengeId,offset}=req.body??{}
  // Consume even a wrong guess. Only the issuing browser can consume the challenge.
  const check=key&&typeof challengeId==='string'&&challengeId.length===32
    ?one<{answer:number;issued:number}>('DELETE FROM demoChallenges WHERE id=? AND client=? RETURNING answer,issued',
      challengeId,binding(req,key)):undefined
  const age=Date.now()-(check?.issued??0)
  if(!check||age>3*minute||age<350||!Number.isInteger(offset)||Math.abs(check.answer-offset)>3){
    limit('puzzle-fail:'+req.ip,6,10*minute)
    fail(400,'拼图未对齐或已过期，请重新滑动','DEMO_PUZZLE')
  }
}

type CreateSpace=(name:string,settings:DemoSettings)=>{teamId:string;userId:string}
type Subscriber={owner:string;teamId:string}
function byPhone(key:string){
  return one<Subscriber>("SELECT p.teamId,u.userId owner FROM demoPhones p JOIN demoUsers u ON p.teamId=u.teamId WHERE u.slot='owner' AND p.phoneKey=?",key)
}

const hour=60*minute,day=24*hour
const smsCeiling=Number(process.env.DEMO_SMS_DAILY_LIMIT??50)
function expired():never{return fail(400,'验证码已失效，请重新获取','DEMO_SMS_EXPIRED')}

function phoneOf(req:Request){
  const phone=req.body?.phone
  if(typeof phone!=='string'||!/^1[3-9]\d{9}$/.test(phone))fail(400,'请填写中国大陆手机号')
  return phone
}

// Charge a reservation before contacting the provider. Failed or ambiguous sends still count.
export function reserveSms(phoneKey:string,source:string,now:number){
  tx(()=>{
    run('DELETE FROM demoSmsBudget WHERE createdAt<=?',now-day)
    const counts=one('SELECT count(*) total,count(*) FILTER(WHERE createdAt>?) recent,'+
      'count(*) FILTER(WHERE phoneKey=?) perPhone,count(*) FILTER(WHERE phoneKey=? AND createdAt>?) cooldown,'+
      'count(*) FILTER(WHERE source=? AND createdAt>?) perIp FROM demoSmsBudget',now-minute,phoneKey,phoneKey,now-minute,source,now-hour)!
    if(counts.cooldown||counts.perPhone>=5||counts.perIp>=8||counts.recent>=5||counts.total>=smsCeiling){
      fail(429,'短信发送已达限制，请稍后再试','DEMO_SMS_LIMIT')
    }
    run('INSERT INTO demoSmsBudget VALUES(?,?,?)',phoneKey,source,now)
  })
}

// Only called after the provider has verified the code and the matching request has been consumed.
export function verifiedOwner(key:string,masked:string,createSpace:CreateSpace){
  const account=byPhone(key)
  if(account){
    run('DELETE FROM authSessions WHERE userId IN (SELECT userId FROM demoUsers WHERE teamId=?)',account.teamId)
    run('UPDATE demoPhones SET verifiedAt=? WHERE teamId=?',Date.now(),account.teamId)
    return account
  }
  const settings=demoConfig()
  if(!demoRoom(settings))fail(409,'演示空间已满，请稍后再试')
  const created=createSpace('体验导演',settings)
  run('INSERT INTO demoPhones VALUES(?,?,?,?)',created.teamId,key,masked,Date.now())
  return {teamId:created.teamId,owner:created.userId}
}

export function registerAccess(app:Express,createSpace:CreateSpace,showcase:()=>{userId:string;teamId:string}){
  if(!Number.isSafeInteger(smsCeiling)||smsCeiling<1||smsCeiling>5000)throw Error('请设置有效的 DEMO_SMS_DAILY_LIMIT')
  db.exec('CREATE TABLE IF NOT EXISTS demoPhones(teamId TEXT PRIMARY KEY REFERENCES demoSpaces(teamId) ON DELETE CASCADE,phoneKey TEXT UNIQUE NOT NULL,masked TEXT NOT NULL,verifiedAt INTEGER NOT NULL);'+
    'CREATE TABLE IF NOT EXISTS demoSmsBudget(phoneKey TEXT NOT NULL,source TEXT NOT NULL,createdAt INTEGER NOT NULL);'+
    'CREATE TABLE IF NOT EXISTS demoSms(id TEXT PRIMARY KEY,phoneKey TEXT NOT NULL UNIQUE,client TEXT NOT NULL,expires INTEGER NOT NULL,attempts INTEGER DEFAULT 0,lockedUntil INTEGER DEFAULT 0);'+
    'CREATE TABLE IF NOT EXISTS demoChallenges(id TEXT PRIMARY KEY,client TEXT NOT NULL,answer INTEGER NOT NULL,issued INTEGER NOT NULL);')
  function prune(){
    const now=Date.now()
    run('DELETE FROM demoSmsBudget WHERE createdAt<=?',now-day)
    run('DELETE FROM demoSms WHERE expires<=?',now)
    run('DELETE FROM demoChallenges WHERE issued<=?',now-3*minute)
  }
  prune()
  setInterval(prune,minute).unref()
  if(readOnlyDemo){
    // Public display credentials never authenticate a real user or the administrator.
    const preview={username:'demo',password:'zhenyue'}
    app.get('/api/demo/access',(_req,res)=>res.json({enabled:available(),preview}))
    app.post('/api/demo/preview',(req,res)=>{
      if(!available())fail(403,'演示站已暂停')
      limit('preview:'+req.ip,60,10*minute)
      if(req.body?.username!==preview.username||req.body?.password!==preview.password)
        fail(400,'请使用页面提供的演示账号和密码')
      const teamId=tx(()=>{
        const space=showcase()
        startTemporarySession(req,res,space.userId)
        return space.teamId
      })
      res.json({teamId})
    })
    return
  }
  app.post('/api/demo/signup',()=>fail(403,'演示站仅支持手机验证码登录'))
  app.get('/api/demo/access',(_req,res)=>{
    const settings=demoConfig()
    const {limitBytes,maxFileBytes,maxFiles,lifetimeHours}=settings
    res.json({limitBytes,maxFileBytes,maxFiles,lifetimeHours,smsReady,enabled:available(),full:!demoRoom(settings)})
  })
  app.post('/api/demo/challenge',(req,res)=>{
    if(!available())fail(403,'演示站已暂停')
    checkCooldown(req)
    limit('puzzle:'+req.ip,15,minute)
    limit('puzzle-all',90,minute)
    const key=browser(req)??randomKey()
    const {background,piece,offset}=puzzle()
    const id=randomKey(),now=Date.now()
    run('INSERT INTO demoChallenges VALUES(?,?,?,?)',id,binding(req,key),offset,now)
    res.cookie('zy_puzzle',key,{httpOnly:true,secure:httpsOnly||req.secure,sameSite:'strict',path:'/api/demo',maxAge:10*minute})
    res.json({id,background,piece})
  })
  app.use(['/api/demo/send','/api/demo/login'],(req,_res,next)=>{
    if(!available())fail(403,'演示站已暂停')
    if(getUser(req))fail(409,'已登录，请刷新页面或退出当前账号')
    limit('trial-verify:'+req.ip,20,minute)
    next()
  })
  app.post('/api/demo/send',async(req,res)=>{
    verifyPuzzle(req)
    const phone=phoneOf(req),key=phoneIdentifier(phone)
    if(!byPhone(key)&&!demoRoom(demoConfig()))fail(409,'演示空间已满，请稍后再试')
    const source=createHash('sha256').update('sms/'+req.ip).digest('hex')
    const requestId=randomKey(),issued=Date.now()
    reserveSms(key,source,issued)
    run('DELETE FROM demoSms WHERE phoneKey=?',key)
    await sendVerification(phone,requestId)
    run('INSERT INTO demoSms(id,phoneKey,client,expires) VALUES(?,?,?,?)',requestId,key,binding(req,browser(req)!),issued+5*minute)
    res.json({requestId,retryAfter:60,expiresIn:300})
  })
  app.post('/api/demo/login',async(req,res)=>{
    const {requestId,code}=req.body??{}
    const secret=browser(req)
    if(!secret||typeof requestId!=='string'||!/^[\w-]{32}$/.test(requestId)||typeof code!=='string'||!/^\d{6}$/.test(code))expired()
    const phone=phoneOf(req),key=phoneIdentifier(phone),client=binding(req,secret),now=Date.now()
    const active=one('UPDATE demoSms SET attempts=attempts+1,lockedUntil=? WHERE id=? AND phoneKey=? AND client=? AND expires>? AND attempts<5 AND lockedUntil<=? RETURNING attempts',
      now+30000,requestId,key,client,now,now)
    if(!active)expired()
    try{
      if(!await checkVerification(phone,code,requestId)){
        if(active.attempts>=5)expired()
        fail(400,'短信验证码有误，请核对后重试','DEMO_SMS_INVALID')
      }
      const teamId=tx(()=>{
        if(!run('DELETE FROM demoSms WHERE id=? AND phoneKey=? AND client=? AND expires>?',requestId,key,client,Date.now()).changes)expired()
        if(!available())fail(403,'演示站已暂停')
        const account=verifiedOwner(key,phone.slice(0,3)+'****'+phone.slice(-4),createSpace)
        startTemporarySession(req,res,account.owner)
        return account.teamId
      })
      res.json({teamId})
    }finally{
      run('UPDATE demoSms SET lockedUntil=0 WHERE id=?',requestId)
    }
  })
}
