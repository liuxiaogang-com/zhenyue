import assert from 'node:assert/strict'
import {globSync,readFileSync} from 'node:fs'
import {relative,resolve} from 'node:path'
import {test} from 'node:test'
import {checkedSourceFiles,sourceList} from '../scripts/source-list.ts'

test('release includes the sources used to build and run this version',()=>{
  const files=new Set(checkedSourceFiles())
  for(const path of globSync(['{web,server,shared,scripts,tests}/**/*.{ts,tsx,mjs,css}', 'public/**/*.*', 'samples/**/*.*'],{withFileTypes:true})){
    if(!path.isFile())continue
    const file=relative('.',resolve(path.parentPath,path.name)).replaceAll('\\','/')
    assert.ok(files.has(file),'Review and list '+file+' in .dockerignore')
  }
  const pkg=JSON.parse(readFileSync('package.json','utf8'))
  const lock=JSON.parse(readFileSync('package-lock.json','utf8')).packages['']
  assert.equal(pkg.license,'AGPL-3.0-only')
  assert.deepEqual([pkg.name,pkg.version,pkg.license],[lock.name,lock.version,lock.license])
})

test('private paths and Docker globs cannot enter the source download',()=>{
  const manifest=readFileSync('.dockerignore','utf8')
  for(const path of ['.env','.env.production','data/secret','web/.env','web/../data/db','server/key.pem','web/**','../file','/file','.git/config','docs/db.sqlite-wal']){
    assert.throws(()=>sourceList(manifest+'\n!'+path))
  }
})
