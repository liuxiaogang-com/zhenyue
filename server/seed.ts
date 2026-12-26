import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { one, run, id, audit } from './core.ts'
import { ingest } from './media.ts'
import type { PreparedPreview } from './media-upload.ts'

interface Sample {name:string;file:string;previous?:string;tags:string[]}
export async function seed(teamId:string,userId:string) {
  const manifest:Sample[]=JSON.parse(await readFile(resolve('samples/index.json'),'utf8'))
  const previews:Record<string,PreparedPreview>=JSON.parse(await readFile(resolve('samples/previews.json'),'utf8'))
  const now=Date.now()
  const projects=['山海之间 · 自然短片','城市影像计划','声音档案'].map((name,i)=>{
    const key=id()
    run('INSERT INTO projects(id,teamId,name,color,createdAt) VALUES(?,?,?,?,?)',
      key,teamId,name,['#9fb5ff','#ffad78','#62d4bb'][i],now+i)
    return key
  })
  const folders=['成片交付','拍摄素材','海报与剧照'].map((name,i)=>{
    const key=id()
    run('INSERT INTO folders (id,projectId,name,createdAt) VALUES(?,?,?,?)',key,projects[0],name,now+i)
    return key
  })
  const author=one('SELECT name FROM users WHERE id=?',userId).name
  for(const [index,entry] of manifest.entries()){
    const projectId=projects[entry.file.includes('skyline')?1:/\.(mp3|wav)$/.test(entry.file)?2:0]
    const folderId=projectId===projects[0]?folders[entry.previous?0:entry.file.endsWith('mp4')?1:2]:null
    const target={projectId,userId,folderId}
    const previous=entry.previous?await ingest(resolve('samples',entry.previous),entry.name.replace('.mp4',' · 初剪.mp4'),target,previews[entry.previous]):null
    const {assetId,versionId}=await ingest(resolve('samples',entry.file),entry.name,{...target,assetId:previous?.assetId},previews[entry.file])
    run('UPDATE assets SET name=?,tags=? WHERE id=?',entry.name,JSON.stringify(entry.tags),assetId)
    run('UPDATE versions SET createdAt=? WHERE id=?',now-index*840000,versionId)
    if(previous){
      run('INSERT INTO favorites VALUES(?,?)',userId,assetId)
      for(const [time,text] of [[3.3,'云海这段的高光再压一点，保留远山的轮廓。'],[12,'沙丘的光影很好，建议这个镜头多停半秒。']] as const)
        run('INSERT INTO comments(id,versionId,authorId,authorName,text,time,createdAt) VALUES(?,?,?,?,?,?,?)',
          id(),versionId,userId,author,text,time,Date.now())
    }
  }
  audit(teamId,userId,'导入示例素材',manifest.length+' 个文件')
}
