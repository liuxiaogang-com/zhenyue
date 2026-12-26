import {readFileSync, realpathSync, statSync} from 'node:fs'
import {resolve} from 'node:path'

// Docker and the downloadable archive must see the same reviewed files.
export function sourceList(manifest:string){
  const lines=manifest.split(/\r?\n/).map(l=>l.trim()).filter(l=>l&&!l.startsWith('#'))
  if(lines.shift()!=='**')throw Error('The Docker context must be deny-by-default')
  const files=new Set<string>()
  for(const line of lines){
    const file=line.slice(1)
    if(!line.startsWith('!')||!/^[\p{L}\d_.\-/]+$/u.test(file)||
      file.split('/').some(part=>!part||part==='.'||part==='..')||
      (/^\./.test(file)&&!['.cnb.yml','.env.example','.dockerignore','.gitattributes','.gitignore','.github/workflows/ci.yml'].includes(file))||
      /\/\.|\.(?:sqlite.*|db|pem|key|p12|log|zip|tar)$|^(?:private-data|data|backup|backups|dist|node_modules|交付)\//i.test(file)||
      files.has(file))throw Error('Unsafe or repeated release entry: '+line)
    files.add(file)
  }
  for(const required of ['LICENSE','README.md','package.json','package-lock.json','Dockerfile','.dockerignore','compose.yaml','scripts/package-source.mjs','scripts/source-list.ts']){
    if(!files.has(required))throw Error('Missing release file: '+required)
  }
  return [...files].sort()
}

export function checkedSourceFiles(){
  const files=sourceList(readFileSync('.dockerignore','utf8'))
  const root=realpathSync('.')
  for(const file of files){
    const path=resolve(root,file)
    if(realpathSync(path)!==path||!statSync(path).isFile())throw Error('Expected a regular source file: '+file)
  }
  for(const file of files.filter(name=>!/\.(?:jpg|png|mp4|mp3|m4a)$/i.test(name))){
    if(/\b(?:ak|qk)_[a-zA-Z0-9_-]{24,}/.test(readFileSync(file,'utf8')))throw Error('Remove Argus credentials from '+file)
    if(/\bLTAI[\w-]{12,}|^\s*(?:ALIYUN_ACCESS_KEY_(?:ID|SECRET)|PNVS_(?:ACCESS_KEY_ID|ACCESS_KEY_SECRET|PHONE_KEY))\s*=\s*\S+/m.test(readFileSync(file,'utf8')))throw Error('Remove PNVS credentials from '+file)
  }
  for(const line of readFileSync('.env.example','utf8').split(/\r?\n/)){
    if(/^\s*ARGUS_\w*KEY\w*\s*=.+/.test(line))throw Error('Remove credentials from the public .env.example')
    if(/^(?:SETUP_TOKEN|STORAGE_KEY|SMTP_PASS|SMS_SECRET_ID|SMS_SECRET_KEY|WECHAT_APP_SECRET)=.+/.test(line))
      throw Error('Remove credentials from the public .env.example')
  }
  return files
}
