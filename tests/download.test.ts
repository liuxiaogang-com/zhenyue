import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempDisposableSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import express, { type ErrorRequestHandler } from 'express'

const fixture = mkdtempDisposableSync(join(tmpdir(), 'yingge-zip-'))
process.env.DATA_DIR = fixture.path
const { db, run, one } = await import('../server/core.ts')
const { register: auth } = await import('../server/auth.ts')
const { setupStorage } = await import('../server/storageConfig.ts')
const { putFile } = await import('../server/storage.ts')
const { register: social } = await import('../server/social.ts')
const { register } = await import('../server/download.ts')
const app = express()
app.use(express.json())
setupStorage()
auth(app)
social(app)
register(app)
const errors: ErrorRequestHandler = (e, _req, res, _next) => {
  res.status(e.status ?? 500).json({message:e.message})
}
app.use(errors)
const server = app.listen(0, '127.0.0.1')
await new Promise<void>(resolve => server.once('listening', resolve))
after(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()))
  db.close()
  fixture.remove()
})
const address = server.address()
assert.ok(address && typeof address !== 'string')
const root = 'http://127.0.0.1:' + address.port + '/api'

run("INSERT INTO teams VALUES('studio','影像',0),('other','他组',0)")
for (const role of ['owner','reviewer','viewer']) {
  run('INSERT INTO users(id,name,createdAt) VALUES(?,?,0)', role, role)
  run("INSERT INTO members VALUES('studio',?,?,0)", role, role)
  run('INSERT INTO authSessions VALUES(?,?,?)', createHash('sha256').update(role).digest('hex'), role, Date.now() + 300000)
}
run("INSERT INTO members VALUES('other','owner','owner',0)")
run("INSERT INTO projects VALUES('a','studio','首映','blue',0,0),('b','studio','花絮','red',0,0),('c','other','他组','red',0,0)")
run("INSERT INTO privateProjects VALUES('b')")
run("INSERT INTO folders VALUES('f','a',NULL,'样片',0,NULL),('g','a','f','嵌套',0,NULL),('z','a','f','空目录',0,NULL)")
run("INSERT INTO assets(id,projectId,folderId,name,createdAt) VALUES ('1','a','g','镜头.mov',1),('2','a','g','镜头.mov',2),('3','a',NULL,'CON.mp4',3),('4','b',NULL,'备份',4),('5','c',NULL,'外部',5)")
for (const [asset,number] of [['1',1],['1',2],['2',1],['3',1],['4',1],['5',1]] as const) {
  const version = asset + '-v' + number
  const file = join(fixture.path, version)
  writeFileSync(file, version)
  await putFile('local', version, file)
  run("INSERT INTO versions(id,assetId,number,name,size,mime,kind,createdAt,storageKey) VALUES(?,?,?,'原件',?,'video/mp4','video',?,?)",
    version, asset, number, version.length, Date.now(), JSON.stringify(['local',version]))
}

async function call(route: string, cookie: string, body?: unknown, status=200) {
  const result = await fetch(root + route, {
    method: body ? 'POST' : 'GET', headers:{cookie, 'Content-Type':'application/json'}, body:JSON.stringify(body)
  })
  assert.equal(result.status, status, route)
  return result
}

async function handle(body: unknown, who='yg_sid=owner') {
  const result = await (await call('/downloads', who, body)).json()
  return '/downloads/' + result.ticket
}

// Inspect names and the stored bytes via each central directory record in this small fixture.
async function entries(route:string, who='yg_sid=owner') {
  const response = await call(route, who)
  assert.equal(response.headers.get('content-type'), 'application/zip')
  const bytes = Buffer.from(await response.arrayBuffer())
  assert.equal(Number(response.headers.get('content-length')), bytes.length)
  const end = bytes.length - 22
  assert.equal(bytes.readUInt32LE(end), 0x06054b50)
  let offset = bytes.readUInt32LE(end + 16)
  const files: Record<string,string> = {}
  while (offset < end) {
    assert.equal(bytes.readUInt32LE(offset), 0x02014b50)
    assert.equal(bytes.readUInt16LE(offset + 10), 0)
    const size = bytes.readUInt32LE(offset + 24)
    const length = bytes.readUInt16LE(offset + 28)
    const key = bytes.toString('utf8',offset + 46,offset + 46 + length)
    assert.ok(!Object.hasOwn(files,key))
    const local = bytes.readUInt32LE(offset + 42)
    const start = local + 30 + bytes.readUInt16LE(local + 26) + bytes.readUInt16LE(local + 28)
    files[key] = bytes.toString('utf8',start,start + size)
    offset += 46 + length + bytes.readUInt16LE(offset + 30) + bytes.readUInt16LE(offset + 32)
  }
  return files
}

test('按项目权限合并选择，保留层级与同名文件，隔离其他团队', async () => {
  const route = await handle({projectId:'a'})
  await call(route, 'yg_sid=reviewer', undefined, 403)
  assert.deepEqual(await entries(route), {
    '样片/嵌套/镜头.mov':'1-v2','样片/嵌套/镜头 (2).mov':'2-v1','样片/空目录/':'','_CON.mp4':'3-v1'
  })
  await call(route, 'yg_sid=owner', undefined, 410)
  const target = {projectId:'a',folderIds:['g'],assetIds:['1','4']}
  assert.deepEqual(await entries(await handle(target)), {
    '首映/嵌套/镜头.mov':'1-v2','首映/嵌套/镜头 (2).mov':'2-v1','花絮/备份':'4-v1'
  })
  await call('/downloads','yg_sid=viewer',{projectId:'a'},403)
  await call('/downloads','yg_sid=reviewer',target,403)
  await call('/downloads','yg_sid=owner',{projectId:'a',assetIds:['1','5']},403)
  await call('/downloads','yg_sid=owner',{projectId:'a',folderIds:[]},400)
})

test('外链只打包授权范围及锁定版本，变更权限后旧票据失效', async () => {
  async function share(target: object) {
    const link = await (await call('/teams/studio/shares','yg_sid=owner',{
      mode:'review', title:'客户审阅', projectId:'a', allowDownload:true, ...target
    })).json()
    const opened = await call('/public/' + link.token + '/open', '', {})
    return {id:link.id, input:{share:link.token}, cookie:opened.headers.get('set-cookie')!.split(';')[0]}
  }
  const folder = await share({folderId:'f'})
  await call('/downloads', folder.cookie, {...folder.input, assetIds:['3']}, 403)
  assert.deepEqual(await entries(await handle(folder.input,folder.cookie),folder.cookie), {
    '嵌套/镜头.mov':'1-v2','嵌套/镜头 (2).mov':'2-v1','空目录/':''
  })
  assert.equal(one('SELECT downloads FROM shares WHERE id=?',folder.id).downloads,1)
  const locked = await share({assetId:'1',versionId:'1-v1'})
  assert.deepEqual(await entries(await handle(locked.input,locked.cookie),locked.cookie), {'镜头.mov':'1-v1'})
  const route = await handle(locked.input,locked.cookie)
  run('UPDATE shares SET allowDownload=0 WHERE id=?',locked.id)
  await call(route,locked.cookie,undefined,403)
})
