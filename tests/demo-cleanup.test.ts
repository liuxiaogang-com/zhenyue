import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { existsSync, mkdtempDisposableSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import express from 'express'

const fixture = mkdtempDisposableSync(join(tmpdir(), 'yingge-demo-cleanup-'))
process.env.DATA_DIR = fixture.path
const { db, id, one, run, tx } = await import('../server/core.ts')
const { setupStorage } = await import('../server/storageConfig.ts')
const { localPath, putFile } = await import('../server/storageFiles.ts')
const { seedDemo } = await import('../server/demo-seed.ts')
const { setExternal } = await import('../server/access.ts')
const { cleanDemos, closeDemo } = await import('../server/demo-cleanup.ts')
const app = express()
setupStorage()
for (const mod of [await import('../server/auth.ts'),await import('../server/teams.ts'),await import('../server/social.ts'),
  await import('../server/media.ts'),await import('../server/inbox.ts')]) mod.register(app)
after(() => { db.close(); fixture.remove() })

function demo() {
  return tx(() => {
    const teamId = id()
    const people = {owner:id(),editor:id(),external:id()}
    const now = Date.now()
    run("INSERT INTO teams VALUES(?,'体验',?)", teamId, now)
    run('INSERT INTO demoSpaces(teamId,createdAt,expiresAt) VALUES(?,?,?)', teamId, now, now + 3600000)
    for (const [slot,userId] of Object.entries(people)) {
      run('INSERT INTO users(id,name,createdAt) VALUES(?,?,?)',userId,slot,now)
      run('INSERT INTO demoUsers VALUES(?,?,?)',userId,teamId,slot)
      run('INSERT INTO members VALUES(?,?,?,?)',teamId,userId,slot==='external'?'viewer':slot,now)
      run('INSERT INTO authSessions VALUES(?,?,?)',userId,userId,now+60000)
    }
    setExternal(people.external,teamId,true)
    const {assetId,projectId} = seedDemo(teamId,people)
    run('UPDATE demoSpaces SET assetId=?,projectId=? WHERE teamId=?',assetId,projectId,teamId)
    return {teamId,projectId,assetId,...people}
  })
}

async function addLocal(projectId:string, userId:string, text:string) {
  const assetId = id(), version = id()
  const file = join(fixture.path,version)
  writeFileSync(file,text)
  const key = version + '/original'
  await putFile('local',key,file)
  await putFile('local',version+'/thumb.jpg',file)
  run("INSERT INTO assets(id,projectId,name,createdAt,createdBy) VALUES(?,?,'本地文件',0,?)",assetId,projectId,userId)
  const storageKey = JSON.stringify(['local',key])
  run(`INSERT INTO versions(id,assetId,number,name,size,mime,kind,status,createdAt,storageKey,createdBy)
    VALUES(?,?,1,'本地文件',?,'application/octet-stream','file','ready',0,?,?)`,version,assetId,text.length,storageKey,userId)
  run("INSERT INTO media_outputs VALUES(?,'thumb',?,1)",version,version+'/thumb.jpg')
  return {version,assetId,storageKey,path:localPath('local',key)!}
}

run("INSERT INTO teams VALUES('normal','正式',0)")
run("INSERT INTO users(id,name,email,isAdmin,createdAt) VALUES('admin','管理员','office@example.org',1,0)")
run("INSERT INTO members VALUES('normal','admin','owner',0)")
run("INSERT INTO projects VALUES('work','normal','正式项目','blue',0,0)")
const permanent = await addLocal('work','admin','permanent')

test('过期清理覆盖归档、回收、已离开成员、上传与关联记录，保留其他空间和共享样片', async () => {
  const media = localPath('sample','horizon.mp4')!
  const before = statSync(media).size
  const old = demo()
  const active = demo()
  const local = await addLocal(old.projectId,old.editor,'test')
  const guest = id()
  run("INSERT INTO users(id,name,createdAt) VALUES(?,'已离开',0)",guest)
  run("INSERT INTO demoUsers VALUES(?,?,'guest')",guest,old.teamId)
  run("INSERT INTO events VALUES(?,?,?,'离开','',0)",id(),old.teamId,guest)
  run('INSERT INTO authSessions VALUES(?,?,?)',guest,guest,Date.now()+60000)
  run('INSERT INTO quotas VALUES(?,256)',old.teamId)
  run('INSERT INTO quotaPolicies VALUES(?,1,100,32,8,16)',old.teamId)
  run('INSERT INTO quotaExceptions VALUES(?,?,16,4,16)',old.teamId,old.editor)
  run('INSERT INTO inbox_reads VALUES(?,?,?,?)',old.teamId,old.owner,id(),local.version)
  const invite = id()
  run("INSERT INTO teamInvites VALUES(?,?,'viewer',?,?,0,?)",invite,id(),old.teamId,old.owner,Date.now()+60000)
  const other = one('SELECT id FROM projects WHERE teamId=? AND id!=? LIMIT 1',old.teamId,old.projectId)
  run("INSERT INTO projectInvites VALUES(?,?,0,'{}')",invite,other.id)
  const uploadId = id().replaceAll('-','')
  run("INSERT INTO uploads(id,name,size,userId,projectId,updatedAt) VALUES(?,'上传',20,?,?,?)",
    uploadId,old.owner,old.projectId,Date.now())
  run('INSERT INTO upload_meta(id) VALUES(?)', uploadId)
  const part = join(fixture.path,'uploads',uploadId+'.part')
  writeFileSync(part,'part')
  run('UPDATE assets SET deletedAt=1 WHERE id=?',local.assetId)
  run('UPDATE projects SET archived=1 WHERE id=?',old.projectId)
  run('UPDATE demoSpaces SET expiresAt=1 WHERE teamId=?',old.teamId)
  closeDemo('normal')
  await Promise.all([cleanDemos(),cleanDemos()])
  assert.equal(one('SELECT 1 FROM teams WHERE id=?',old.teamId),undefined)
  for (const user of [old.owner,old.external,old.editor,guest]) {
    assert.equal(one('SELECT 1 FROM users WHERE id=?',user),undefined)
    assert.equal(one('SELECT 1 FROM authSessions WHERE userId=?',user),undefined)
  }
  for (const table of ['inbox_reads','quotaPolicies','quotaExceptions','quotas','teamInvites','events','projects']) {
    assert.equal(one('SELECT 1 FROM '+table+' WHERE teamId=?',old.teamId),undefined)
  }
  assert.equal(one('SELECT 1 FROM projectInvites WHERE inviteId=?',invite),undefined)
  assert.equal(one('SELECT 1 FROM uploads WHERE id=?',uploadId),undefined)
  assert(!existsSync(part))
  assert(!existsSync(join(fixture.path,'media',local.version)))
  assert.equal(statSync(media).size,before)
  assert(one('SELECT 1 FROM assets WHERE id=?',active.assetId))
  assert(one("SELECT 1 FROM users WHERE id='admin'"))
  assert.equal(readFileSync(permanent.path,'utf8'),'permanent')
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[])
})

test('关闭先封存，等待处理结束，遇跨空间账号或存储引用则不删除任何一方', async () => {
  const target = demo()
  const local = await addLocal(target.projectId,target.owner,'temporary')
  run("UPDATE versions SET status='processing' WHERE id=?",local.version)
  closeDemo(target.teamId)
  assert.equal(one('SELECT closing FROM demoSpaces WHERE teamId=?',target.teamId).closing,1)
  await cleanDemos()
  assert(existsSync(local.path))
  run("UPDATE versions SET status='ready',storageKey=? WHERE id=?",permanent.storageKey,local.version)
  await cleanDemos()
  assert(existsSync(local.path))
  assert.equal(readFileSync(permanent.path,'utf8'),'permanent')
  run('UPDATE versions SET storageKey=? WHERE id=?',local.storageKey,local.version)
  run("INSERT INTO favorites VALUES('admin',?)",local.assetId)
  await cleanDemos()
  assert(one('SELECT 1 FROM demoSpaces WHERE teamId=? AND closing=1',target.teamId))
  assert(existsSync(local.path))
  run("DELETE FROM favorites WHERE userId='admin' AND assetId=?",local.assetId)
  await cleanDemos()
  assert.equal(one('SELECT 1 FROM teams WHERE id=?',target.teamId),undefined)
  assert(!existsSync(local.path))
  assert.equal(readFileSync(permanent.path,'utf8'),'permanent')
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[])
})
