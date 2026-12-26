import {copyFileSync,createWriteStream,readFileSync,renameSync} from 'node:fs'
import {pipeline} from 'node:stream/promises'
import {ZipFile} from 'yazl'
import {checkedSourceFiles} from './source-list.ts'

const files=checkedSourceFiles()
const target='dist/open-source'
const pkg=JSON.parse(readFileSync('package.json','utf8'))
const zip=new ZipFile()
const out=createWriteStream(target+'/source.tmp')
zip.on('error',error=>out.destroy(error))
for(const file of files){
  zip.addFile(file,file,{
    compress:!(/\.(?:jpg|png|mp4|mp3|m4a)$/i.test(file)),
    mtime:new Date(2000,0,1),forceDosTimestamp:true,mode:0o100644
  })
}
const writing=pipeline(zip.outputStream,out)
zip.end()
await writing
renameSync(target+'/source.tmp',target+'/source.zip')
copyFileSync('LICENSE',target+'/license.txt')
copyFileSync('samples/SOURCES.md',target+'/media.txt')
console.log(pkg.name,pkg.version,'·',files.length,'source files in',target+'/source.zip')
