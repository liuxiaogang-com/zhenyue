import {useState, useRef, useEffect, type ReactNode} from 'react'
import {Check, LoaderCircle, FolderOpen, FolderUp, LockKeyhole, UploadCloud, Users} from 'lucide-react'
import {Modal,Select,confirmAction,useMobile} from './ui.tsx'
import {fileLabel,folderPicker,isDirectory,readDrop,selectFiles,supportsFolders} from './Drop.ts'
import {patch,post,publicDemo} from './api.ts'
import {demoAccept,demoFormatHint,filterDemoFiles} from './Transfers.tsx'
import type {Asset,Folder,Library,Project,Team} from '../shared/types.ts'
import type {DemoUsage} from '../shared/demo.ts'
import {checkUpload,proceedUpload,quotaHint,uploadWarning,usePersonalUsage} from './Usage.tsx'

export type Item = Asset|Folder
export type Edit = {mode:'project';project?:Project}|{mode:'folder';project:Project;folderId:string|null}|
  {mode:'edit';item:Item}|{mode:'move'|'tags';items:Item[]}|{mode:'upload'|'collect';project?:Project;folderId?:string|null;files?:File[]}
export const identity=(item:Item)=>({type:'versions' in item?'asset':'folder',id:item.id})
export const fmtSize=(bytes:number)=>{
  if(bytes<1024)return bytes+' B'
  const e=Math.min(4,Math.floor(Math.log(bytes)/Math.log(1024)))
  return Number((bytes/Math.pow(1024,e)).toFixed(1))+' '+['B','KB','MB','GB','TB'][e]
}
export function directory(folders:Folder[],folderId:string|null){
  const path:Folder[]=[]
  let folder=folders.find(f=>f.id===folderId)
  while(folder){
    path.unshift(folder)
    const parent=folder.parentId
    folder=folders.find(f=>f.id===parent)
  }
  return path
}
const palette=['#9fb5ff','#62d4bb','#ffad78','#e79ead','#f9d96a','#bafb64','#b7a5e1']
export function Editor({edit,team,data,close,done,upload,collect,trialUsage}:{
  edit:Edit;team:Team;data:Library;close:()=>void;done:(projectId?:string)=>void
  trialUsage?:DemoUsage
  upload:(files:File[],projectId:string,folderId:string|null)=>void
  collect:(project:Project,folder?:Folder)=>void
}){
  const projects=data.projects.filter(p=>!p.archived&&(edit.mode==='upload'?p.access?.upload:edit.mode==='collect'?p.access?.share&&p.access.upload:true))
  const mobile=useMobile()
  const [restricted,setRestricted]=useState(false)
  const original=edit.mode==='edit'?edit.item.name:edit.mode==='project'?edit.project?.name??'':''
  const originalTags=edit.mode==='edit'&&'versions' in edit.item?edit.item.tags.join('，'):''
  const originalColor=edit.mode==='project'&&edit.project?edit.project.color:palette[projects.length%palette.length]
  const [name,setName]=useState(original),[color,setColor]=useState(originalColor)
  const [tags,setTags]=useState(originalTags),[error,setError]=useState('')
  const [projectId,setProjectId]=useState(edit.mode==='move'?edit.items[0].projectId:'project' in edit&&edit.project?edit.project.id:projects[0]?.id)
  const [folderId,setFolder]=useState('folderId' in edit?edit.folderId??'':'')
  const [files,setFiles]=useState<File[]>('files' in edit&&edit.files?edit.files:[])
  const personal=usePersonalUsage(edit.mode==='upload'&&!team.trial?team.id:undefined)
  const quota=team.trial?trialUsage&&{...trialUsage,limitFiles:trialUsage.maxFiles,reservedFiles:trialUsage.pendingFiles}:personal.usage
  const warning=quota&&uploadWarning(files,quota)
  const [busy,setBusy]=useState(false),lock=useRef(false)
  const dirty=name!==original||color!==originalColor||tags!==originalTags||restricted
  const title=edit.mode==='project'?edit.project?'编辑项目':'新建项目':edit.mode==='folder'?'新建文件夹':
    edit.mode==='tags'?'为 '+edit.items.length+' 份素材添加标签':edit.mode==='move'?'移动到文件夹':edit.mode==='collect'?'选择收集位置':edit.mode==='upload'?'上传素材':'编辑信息'
  const submitText=edit.mode==='upload'?'开始上传':edit.mode==='collect'?'下一步':edit.mode==='move'?'移动到这里':title.startsWith('新建')?'创建':'保存'
  const uploadInput=useRef<HTMLInputElement>(null)
  const directoryInput=useRef<HTMLInputElement>(null)
  const [reading,setReading]=useState(false)
  function saveFiles(next:File[]){
    if(next.length){setFiles(filterDemoFiles(next));setError('')}
  }
  function receive(el:HTMLInputElement){
    try{saveFiles(selectFiles(el.files))}
    catch(e){setError((e as Error).message)}
    finally{el.value=''}
  }
  useEffect(()=>{
    if(!dirty)return
    const warn=(e:BeforeUnloadEvent)=>e.preventDefault()
    window.addEventListener('beforeunload',warn)
    return ()=>window.removeEventListener('beforeunload',warn)
  },[dirty])
  async function cancel(){
    if(!busy&&(!dirty||await confirmAction('关闭后将丢失未保存的内容。','放弃修改')))close()
  }
  async function submit(){
    if(lock.current)return
    lock.current=true;setBusy(true);setError('')
    try{
      const base='/api/teams/'+team.id
      switch(edit.mode){
        case 'project':
          if(edit.project)await patch('/api/projects/'+edit.project.id,{name,color})
          else return done((await post<{id:string}>(base+'/projects',{name,color,private:restricted})).id)
          break
        case 'folder':
          await post('/api/projects/'+edit.project.id+'/folders',{name,parentId:edit.folderId})
          break
        case 'edit':
          await post(base+'/library',{action:'edit',items:[identity(edit.item)],name,tags:tags.split(/[,，]/).map(t=>t.trim()).filter(Boolean)})
          break
        case 'move':
          await post(base+'/library',{action:'move',items:edit.items.map(identity),folderId:folderId||null})
          break
        case 'tags':{
          const values=tags.split(/[,，]/).map(t=>t.trim()).filter(Boolean)
          if(!values.length)throw new Error('至少填写一个标签')
          await post(base+'/library',{action:'tags',items:edit.items.map(identity),tags:values})
          break
        }
        case 'upload':
          if(!projects.some(p=>p.id===projectId))throw new Error('项目权限已改变，请重新选择上传位置')
          if(!files.length){uploadInput.current?.click();return}
          if(!(await (quota?proceedUpload(warning):checkUpload(team,files))))return
          upload(files,projectId,folderId||null)
          return
        case 'collect':
          if(!projects.some(p=>p.id===projectId))throw new Error('项目权限已改变，请重新选择收集位置')
          return collect(projects.find(p=>p.id===projectId)!,data.folders.find(f=>f.id===folderId))
      }
      done()
    }catch(e){setError((e as Error).message)}
    finally{setBusy(false);lock.current=false}
  }
  let fields:ReactNode
  if(edit.mode==='tags'){
    fields=<label className="field">保留原标签，多个新标签用逗号分隔
      <input className="input" autoFocus value={tags} placeholder="例如，第二场，待调色" onChange={e=>{setTags(e.target.value);setError('')}}/>
    </label>
  }else if(edit.mode==='move'||edit.mode==='upload'||edit.mode==='collect'){
    const paths=data.folders.filter(f=>f.projectId===projectId).map(f=>directory(data.folders,f.id))
      .filter(path=>edit.mode!=='move'||!edit.items.some(item=>path.some(f=>f.id===item.id)))
      .map(path=>({value:path.at(-1)!.id,label:path.map(f=>f.name).join(' / ')}))
    fields=<>{edit.mode!=='move'&&<label className="field">项目<Select value={projectId} onChange={v=>{setProjectId(v);setFolder('')}}
      options={projects.map(p=>({value:p.id,label:p.name}))}/></label>}
      <label className="field">文件夹<Select value={folderId} onChange={setFolder} options={[{value:'',label:'项目根目录'},...paths]}/></label>
      {edit.mode==='upload'&&<>
        <input type="file" hidden multiple accept={publicDemo()?demoAccept:undefined} ref={uploadInput} onChange={e=>receive(e.target)}/>
        <input type="file" hidden multiple accept={publicDemo()?demoAccept:undefined} ref={node=>{folderPicker(node);directoryInput.current=node}} onChange={e=>receive(e.target)}/>
        <div className="drop-box" onDragOver={e=>e.preventDefault()} onDrop={e=>{
          e.preventDefault();e.stopPropagation()
          if(reading||!e.dataTransfer.types.includes('Files'))return
          setReading(true)
          void readDrop(e.dataTransfer).then(saveFiles).catch(err=>setError(err.message)).finally(()=>setReading(false))
        }}>
          {reading?<LoaderCircle className="spinning"/>:files.length?<FolderOpen/>:<UploadCloud/>}
          <b>{reading?'正在读取文件夹…':files.length?files.length===1?fileLabel(files[0]):'已选 '+files.filter(f=>!isDirectory(f)).length+' 个文件 · '+fmtSize(files.reduce((n,f)=>n+f.size,0)):mobile?'选择素材':'将文件或文件夹拖到这里'}</b>
          {publicDemo()&&<span>{demoFormatHint}</span>}
          <span>{quota?quotaHint(quota):personal.error?'暂时无法读取剩余额度，上传时会逐份核验。':
            team.trial?'按体验空间限额上传':'正在读取上传限额…'}</span>
          <div className="row">
            <button type="button" className="btn" disabled={reading} onClick={()=>uploadInput.current?.click()}>选择文件</button>
            {supportsFolders()&&<button type="button" className="btn" disabled={reading} onClick={()=>directoryInput.current?.click()}><FolderUp size={16}/>选择文件夹</button>}
          </div>
        </div>
        {warning&&<div className="quota-warning" role="alert">{warning.reason}
          {warning.blocked?'请重新选择文件或联系管理员。':'断点续传会优先核验已有预留。'}</div>}
        <small className="muted">保留文件夹层级。同名目录合并，重复文件自动编号，不会替换已有素材。</small>
      </>}
    </>
  }else fields=<>
    <label className="field">名称
      <input className="input" autoFocus required maxLength={180} value={name} placeholder={edit.mode==='project'?'例如，冬季品牌短片':'输入名称'}
        onChange={e=>{setName(e.target.value);setError('')}} onFocus={e=>e.target.select()}/>
    </label>
    {edit.mode==='project'&&<div className="row colors">{palette.map((c,i)=><button key={c} type="button" style={{background:c}} aria-label={'项目颜色 '+(i+1)} aria-pressed={color===c} onClick={()=>setColor(c)}>{c===color&&<Check size={17}/>}</button>)}</div>}
    {edit.mode==='project'&&!edit.project&&<div className="field">项目可见范围
      <div className="scope-choices">{[false,true].map(r=><button type="button" key={String(r)} aria-pressed={restricted===r} onClick={()=>setRestricted(r)}>
        {r?<LockKeyhole size={17}/>:<Users size={17}/>}<span>{r?'私密项目':'团队共享'}
          <small>{r?'限创建者、管理员和指定成员':'内部成员继承团队角色，外部成员需另行授权'}</small></span>
        {restricted===r&&<Check size={16}/>}</button>)}</div>
    </div>}
    {edit.mode==='edit'&&'versions' in edit.item&&<label className="field">标签（选填）
      <input className="input" placeholder="用逗号分隔多个标签" value={tags} onChange={e=>setTags(e.target.value)}/>
    </label>}
  </>
  return <Modal title={title} onClose={cancel} footer={<>
    <button className="btn" type="button" onClick={cancel}>取消</button>
    <button className="btn primary" type="submit" form="workspace-editor" disabled={busy||reading||warning?.blocked}>{busy&&<LoaderCircle size={16} className="spinning"/>}{submitText}</button>
  </>}>
    <form id="workspace-editor" className="stack" onSubmit={e=>{e.preventDefault();void submit()}} onKeyDown={e=>{if(e.key==='Enter'&&e.nativeEvent.isComposing)e.preventDefault()}}>
      {fields}
      {error&&<div className="form-error" role="alert">{error}</div>}
    </form>
  </Modal>
}
