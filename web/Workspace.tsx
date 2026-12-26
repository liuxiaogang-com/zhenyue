import {useState,useRef,useEffect,useCallback,type ReactNode,type RefObject,type ComponentProps} from 'react'
import {Archive, ArchiveRestore, ArrowLeft, Check, ChevronRight, ChevronsUpDown, CloudUpload, Ellipsis, FileCheck2,
  Folder, FolderInput, FolderPlus, Presentation, History, LayoutGrid, Link2, MoreHorizontal, PanelLeftClose, PanelLeftOpen, Pencil,
  Plus, Search, Settings2, Share2, Star, Trash2, Upload, Users, X, ChevronDown, FolderUp, LockKeyhole, ShieldCheck, Download, LoaderCircle} from 'lucide-react'
import {Dialog} from 'radix-ui'
import {can,capabilities, type Asset,type Library,type Project,type User,type Team} from '../shared/types.ts'
import type {Panel} from './main.tsx'
import {demoAccept,demoFormatHint,filterDemoFiles,type TransferHandle} from './Transfers.tsx'
import {api,post,patch,publicDemo} from './api.ts'
import {Logo,SourceLink,Menu,Tip,useMobile,toast,confirmAction,Modal} from './ui.tsx'
import Inbox from './Inbox.tsx'
import ProjectMembers from './ProjectMembers.tsx'
import {downloadZip} from './download.ts'
import {selectFiles,readDrop,supportsFolders,folderPicker} from './Drop.ts'
import {ShareCenter,ApprovalCenter,ShareDialog} from './Sharing.tsx'
import Player from './Player.tsx'
import {Editor,directory,type Edit} from './WorkspaceActions.tsx'
import Gallery from './Gallery.tsx'
import {TrialPanel,roleNames} from './Demo.tsx'
import type {DemoContext} from '../shared/demo.ts'
import Usage,{checkUpload,proceedUpload,quotaSize,uploadWarning} from './Usage.tsx'

type Props={
  team:Team;teams:Team[];user:User;account:ReactNode;changeTeam:(id:string)=>void
  showPanel:(panel:Panel)=>void;updates:number;queue:RefObject<TransferHandle|null>;reloadTeams:()=>void
}
type Link=Omit<ComponentProps<typeof ShareDialog>,'team'|'onClose'>
const nav=[
  {key:'all',label:'全部素材',icon:LayoutGrid},
  {key:'favorites',label:'我的收藏',icon:Star},
  {key:'approvals',label:'审批中心',icon:FileCheck2},
  {key:'shares',label:'分享与收集',icon:Link2}
]
const empty:Library={projects:[],folders:[],assets:[],total:0,bytes:0,pending:0}
const accessLabels={view:'预览素材',comment:'参与评论',approve:'审批',upload:'上传与建目录',version:'上传新版本',
  download:'下载原件',history:'历史版本',edit:'编辑与移动',delete:'回收与还原',share:'分享链接',submit:'发起审批'}
const getParams=()=>Object.fromEntries(new URLSearchParams(location.search))
const getLibraryQuery=()=>{
  const q=new URLSearchParams(location.search)
  for(const field of ['view','asset','version','team','shTab','shLinks'])q.delete(field)
  return q.toString()
}
export type Route=(values:Record<string,string>,replace?:boolean,reset?:boolean)=>void

export default function Workspace({team,teams,user,changeTeam,showPanel,account,queue,updates,reloadTeams}:Props){
  const [route,setRoute]=useState(getParams)
  const [library,setLibrary]=useState<Library>()
  const [error,setError]=useState('')
  const [tick,setTick]=useState(0)
  const [share,setShare]=useState<Link>()
  const [edit,setEdit]=useState<Edit>()
  const [drawer,setDrawer]=useState(false)
  const [slim,setSlim]=useState(localStorage.getItem('slim')==='true')
  const [asset,setAsset]=useState<Asset>()
  const [drag,setDrag]=useState(false)
  const [reading,setReading]=useState(false)
  const [members,setMembers]=useState(false)
  const [myAccess,setMyAccess]=useState(false)
  const [trial,setTrial]=useState<DemoContext>()
  const [guide,setGuide]=useState(false)
  const [trialError,setTrialError]=useState('')
  const [zipping,setZipping]=useState(false)
  const [query,setQuery]=useState(route.q||'')
  const [ime,setIme]=useState(false)
  const [searching,setSearching]=useState(!!route.q)
  const mobile=useMobile()
  const main=useRef<HTMLElement>(null),input=useRef<HTMLInputElement>(null),searchBox=useRef<HTMLInputElement>(null)
  const versionTarget=useRef<Asset|undefined>(undefined)
  const folderInput=useRef<HTMLInputElement>(null)
  const admin=!team.external&&can(team.role,'admin')
  const preview=!!team.readOnly
  const canCreate=!team.external&&can(team.role,'editor')
  const canCreateTeam=!user.trial&&(user.isAdmin||teams.some(t=>!t.external))
  const page=route.page||'all',data=library||empty
  const projects=data.projects.filter(p=>!p.archived)
  const project=page==='project'?projects.find(p=>p.id===route.project):undefined
  const path=project?directory(data.folders,route.folder):[]
  const folder=path.at(-1)
  const anyUpload=projects.some(p=>p.access?.upload)
  const canUpload=page==='all'?anyUpload:!!project?.access?.upload
  const canCollect=page==='all'?projects.some(p=>p.access?.upload&&p.access.share):canUpload&&project?.access?.share
  const canShare=preview||admin||projects.some(p=>p.access?.share)
  const canTrash=admin||projects.some(p=>p.access?.delete)
  const canReview=preview||admin||projects.some(p=>p.access?.approve||p.access?.submit)
  const links=nav.filter(n=>n.key==='shares'?canShare:n.key==='approvals'?canReview:true)
  const gallery=['all','favorites','project','trash'].includes(page)
  const libraryKey=getLibraryQuery()
  const refresh=useCallback(()=>setTick(t=>t+1),[])
  const go:Route=useCallback((values,replace=false,reset=false)=>{
    const params=reset?new URLSearchParams({team:team.id}):new URLSearchParams(location.search)
    for(const [k,v] of Object.entries(values))if(v)params.set(k,v);else params.delete(k)
    if(reset||['sort','kind','approval','q'].some(k=>k in values))params.delete('offset')
    const next='/?'+params.toString()
    if(history.state?.sheet)history.replaceState({player:!!values.asset},'',next)
    else if(replace)history.replaceState(history.state,'',next)
    else history.pushState({player:!!values.asset},'',next)
    setRoute(getParams())
    if('q' in values)setQuery(values.q)
    if(reset){setSearching(false);setQuery('')}
    if(reset||'offset' in values||'q' in values||'kind' in values||'approval' in values)main.current?.scrollTo(0,0)
    setDrawer(false)
  },[team.id])
  const visit=(key:string,projectId='',folderId='')=>go({page:key,project:projectId,folder:folderId},false,true)
  const home=()=>visit('all')
  useEffect(()=>{
    if(!user.trial)return
    const controller=new AbortController()
    let loading=false
    async function sync(){
      if(loading||document.hidden)return
      loading=true
      try{
        const info=await api<DemoContext>('/api/demo/context',{signal:controller.signal})
        if(controller.signal.aborted)return
        if(info.teamId!==team.id||info.slot!==user.trial?.slot){reloadTeams();return}
        setTrial(info)
        setTrialError('')
      }catch(e){
        if(!controller.signal.aborted)setTrialError((e as Error).message)
      }finally{loading=false}
    }
    void sync()
    document.addEventListener('visibilitychange',sync)
    const timer=setInterval(sync,15000)
    return ()=>{controller.abort();clearInterval(timer);document.removeEventListener('visibilitychange',sync)}
  },[team.id,user.id,tick,updates,guide])
  useEffect(()=>{
    function pop(){
      const params=getParams()
      setRoute(params)
      setQuery(params.q||'')
      setDrawer(false)
    }
    window.addEventListener('popstate',pop)
    return ()=>window.removeEventListener('popstate',pop)
  },[])
  useEffect(()=>{
    if(ime||query===(route.q||''))return
    const timer=setTimeout(()=>go({q:query},true),250)
    return ()=>clearTimeout(timer)
  },[query,ime,route.q,go])
  useEffect(()=>{
    let live=true,timer:ReturnType<typeof setTimeout>
    const load=async()=>{
      let delay=15000
      try{
        const next=await api<Library>('/api/teams/'+team.id+'/library?'+libraryKey)
        if(!live)return
        setLibrary(next)
        if(next.role!==team.role||!!next.external!==!!team.external||(team.external&&!next.projects.length))reloadTeams()
        if(route.project&& !next.projects.some(p=>p.id===route.project&&!p.archived)){
          setEdit(undefined);setShare(undefined);setMembers(false);go({page:'all'},true,true)
        }else if(route.folder&&!next.folders.some(f=>f.id===route.folder&&f.projectId===route.project)){
          go({folder:''},true)
        }
        setError('')
        if(!next.assets.length&&Number(route.offset)>0)go({offset:String(Math.floor(Math.max(next.total-1,0)/60)*60)},true)
        if(next.assets.some(a=>['processing','queued'].includes(a.versions[0].status)))delay=2200
        else if(!admin)delay=6500
      }catch(e){
        if(!live)return
        setError((e as Error).message)
        if((e as {status?:number}).status===403){setLibrary(undefined);reloadTeams();go({page:'all'},true,true)}
      }
      if(live)timer=setTimeout(load,delay)
    }
    void load()
    return ()=>{live=false;clearTimeout(timer)}
  },[libraryKey,team.id,team.role,team.external,tick,updates,go])
  const open=(id:string,versionId?:string)=>go({asset:id,version:versionId||''})
  const closePlayer=useCallback(()=>{
    if(history.state?.player)history.back()
    else go({asset:'',version:''},true)
  },[go])
  useEffect(()=>{
    if(!route.asset){setAsset(undefined);return}
    let live=true,timer:ReturnType<typeof setTimeout>
    const load=async()=>{
      try{
        const row=await api<Asset>('/api/assets/'+encodeURIComponent(route.asset)+'?team='+team.id)
        if(!live)return
        setAsset(row)
        timer=setTimeout(load,row.versions.some(v=>['processing','queued'].includes(v.status))?2100:6000)
      }catch(e){
        if(!live)return
        toast((e as Error).message,'error')
        if([401,403,404].includes((e as {status:number}).status))closePlayer()
        else timer=setTimeout(load,6000)
      }
    }
    void load()
    return ()=>{live=false;clearTimeout(timer)}
  },[route.asset,updates,tick,closePlayer])
  const choose=(target?:Asset)=>{
    versionTarget.current=target
    const element=input.current!
    element.multiple=!target
    element.value=''
    element.click()
  }
  async function upload(files:File[]=[],target?:Asset){
    if(files.length){
      files=filterDemoFiles(files)
      if(!files.length)return
    }
    if(files.length&&(target||project&&canUpload)){
      const allowed=trial?await proceedUpload(uploadWarning(files,{...trial,limitFiles:trial.maxFiles,reservedFiles:trial.pendingFiles}))
        :await checkUpload(team,files)
      if(!allowed)return
    }
    if(target)return queue.current?.add(files,{projectId:target.projectId,assetId:target.id,folderId:target.folderId})
    if(!canUpload){toast('当前位置没有上传权限','error');return}
    if(!project||page!=='project')return setEdit({mode:'upload',files})
    if(files.length)queue.current?.add(files,{projectId:project.id,folderId:folder?.id})
    else choose()
  }
  function receive(el:HTMLInputElement,target?:Asset){
    try{
      const files=selectFiles(el.files)
      if(files.length)upload(files,target)
    }catch(e){toast((e as Error).message,'error')}
    finally{el.value=''}
  }
  function chooseDirectory(){versionTarget.current=undefined;folderInput.current?.click()}
  async function drop(dt:DataTransfer){
    setDrag(false)
    if(!dt.types.includes('Files')||reading)return
    if(!canUpload){toast(preview?'只读演示不支持上传':'当前目录不可上传，请选择有上传权限的项目','error');return}
    setReading(true)
    try{await upload(await readDrop(dt))}
    catch(e){toast((e as Error).message,'error')}
    finally{setReading(false)}
  }
  async function downloadProject(p:Project){
    if(zipping)return
    setZipping(true)
    try{
      await downloadZip({projectId:p.id,folderIds:folder?[folder.id]:undefined})
    }catch(e){toast((e as Error).message,'error')}
    finally{setZipping(false)}
  }
  function collect(){
    if(project)setShare({project,folder,mode:'collect'})
    else if(!projects.length)setEdit({mode:'project'})
    else setEdit({mode:'collect'})
  }
  async function archive(p:Project){
    if(!p.archived&&!(await confirmAction('归档后，项目内素材将从工作区隐藏，项目外链也会暂停访问。可在已归档项目中恢复。','归档项目')))return
    try{
      await patch('/api/projects/'+p.id,{archived:!p.archived})
      toast(p.archived?'已恢复项目':'已归档项目')
      if(!p.archived)home()
      refresh()
    }catch(e){toast((e as Error).message,'error')}
  }
  function panel(key:Panel){setDrawer(false);showPanel(key)}
  const projectMenu=(p:Project)=>[
    ...(admin?[{label:'项目成员与权限',icon:<Users/>,onClick:()=>setMembers(true)}]:
      [{label:'我的项目权限',icon:<ShieldCheck/>,onClick:()=>setMyAccess(true)}]),
    ...(p.access?.edit?[{label:'编辑项目',icon:<Pencil/>,onClick:()=>setEdit({mode:'project',project:p})}]:[]),
    ...(preview||p.access?.share?[{label:folder?'分享当前文件夹':'分享项目',icon:<Share2/>,onClick:()=>setShare({project:p,folder,mode:'share'})}]:[]),
    ...(p.access?.download?[{label:folder?'下载当前文件夹':'下载整个项目',icon:<Download/>,disabled:zipping,onClick:()=>downloadProject(p)}]:[]),
    ...(admin?[{label:'归档项目',icon:<Archive/>,onClick:()=>archive(p)}]:[])
  ]
  const sideItem=(key:string,label:string,icon:ReactNode,fn:()=>void,badge=0)=>
    <button key={key} className={'side-link'+(key===page?' active':'')} title={label} onClick={fn}>{icon}<span>{label}</span>{badge>0&&<b>{badge}</b>}</button>
  const sidebar=<>
    <div className="side-top"><button className="brand-home" aria-label="帧阅首页" onClick={home}><Logo/></button>
      <button className="icon-btn collapse" aria-label={mobile?'关闭导航':slim?'展开导航':'收起导航'} onClick={()=>{
        if(mobile)setDrawer(false)
        else{localStorage.setItem('slim',String(!slim));setSlim(!slim)}
      }}>{mobile?<X size={20}/>:slim?<PanelLeftOpen size={18}/>:<PanelLeftClose size={18}/>}</button>
    </div>
    <Menu trigger={<button className="team-switch" title={'切换团队 · '+team.name}>
        <i>{Array.from(team.name)[0]}</i><span>{team.name}{team.external&&<small>外部成员</small>}</span><ChevronsUpDown size={15}/>
      </button>} items={[...teams.map(t=>({label:t.name,icon:t.id===team.id?<Check/>:<Users/>,onClick:()=>{setDrawer(false);if(t.id!==team.id)changeTeam(t.id)}})),
        ...(canCreateTeam?[{label:'创建团队',icon:<Plus/>,onClick:()=>panel('create')}]:[])]}/>
    <div className="side-scroll">
      <nav>{links.map(n=>sideItem(n.key,n.label,<n.icon/>,()=>visit(n.key),n.key==='approvals'?data.pending:0))}</nav>
      <div className="side-title"><span>{team.external?'与我协作的项目':'团队项目'}</span>{canCreate&&<Tip label="新建项目"><button className="icon-btn" aria-label="新建项目" onClick={()=>{setDrawer(false);setEdit({mode:'project'})}}><Plus size={17}/></button></Tip>}</div>
      <nav>{projects.map(p=><button key={p.id} title={p.name} className={'side-link'+(p.id===project?.id?' active':'')} onClick={()=>visit('project',p.id)}>
        <Folder color={p.color} fill={p.color} fillOpacity={.22}/><span>{p.name}</span>{p.private&&<LockKeyhole className="private-lock" aria-label="私密项目"/>}
      </button>)}
      {library&&projects.length===0&&<small className="muted no-projects">暂无项目</small>}
      {data.projects.some(p=>p.archived)&&sideItem('archive','已归档项目',<Archive/>,()=>visit('archive'))}
      </nav>
    </div>
    <nav className="side-bottom">
      {canTrash&&sideItem('trash','回收站',<Trash2/>,()=>visit('trash'))}
      {(admin||preview)&&mobile&&sideItem('activity','团队动态',<History/>,()=>panel('activity'))}
      {preview&&sideItem('settings','团队成员',<Users/>,()=>panel('settings'))}
      {admin&&sideItem('settings','团队设置',<Settings2/>,()=>panel('settings'))}
      {!team.trial&&<Usage team={team} updates={updates+tick} onManage={user.isAdmin?()=>panel('space'):undefined}/>}
      <SourceLink/>
    </nav>
  </>
  const activeAsset=route.asset&&asset?.id===route.asset?asset:undefined
  const index=activeAsset&&gallery?data.assets.findIndex(a=>a.id===activeAsset.id):-1
  const adjacent=(pos:number)=>{
    const item=index>=0&&data.assets[pos]
    if(!item)return
    return {name:item.name,open:()=>go({asset:item.id,version:''},true)}
  }
  const displayedTitle=page==='trash'?'回收站':project?.name||nav.find(n=>n.key===page)?.label||'素材库'
  const toolItems=[
    ...(mobile&&canUpload&&project?[{label:'新建文件夹',icon:<FolderPlus/>,onClick:()=>setEdit({mode:'folder',project,folderId:folder?.id||null})}]:[]),
    ...(mobile&&canCollect?[{label:'收集素材',icon:<FolderInput/>,onClick:collect}]:[]),
    ...(project?projectMenu(project):[])
  ]
  return <div className={'workspace'+(slim?' slim':'')}>
    {!mobile?<aside className="sidebar">{sidebar}</aside>:<Dialog.Root open={drawer} onOpenChange={setDrawer}>
      <Dialog.Portal><Dialog.Overlay className="ui-shade"><Dialog.Content className="sidebar mobile-side" aria-describedby={undefined}>
        <Dialog.Title className="sr-only">团队与项目</Dialog.Title>{sidebar}
      </Dialog.Content></Dialog.Overlay></Dialog.Portal>
    </Dialog.Root>}
    <section className="work-area">
      <div className={'topbar'+(searching?' searching':'')}>
        {mobile&&<button className="mobile-brand" aria-label="团队与项目" onClick={()=>setDrawer(true)}><Logo compact/><span>{team.name}</span><ChevronsUpDown size={15}/></button>}
        {gallery&&<label className="searchbox">
          <Search size={17}/>
          <input ref={searchBox} type="search" aria-label="搜索素材" placeholder={project?'搜索项目内的文件或标签':'搜索文件名或标签'} value={query}
            onCompositionStart={()=>setIme(true)} onCompositionEnd={()=>setIme(false)} onChange={e=>setQuery(e.target.value)}/>
          {(query||mobile)&&<button type="button" className="icon-btn" aria-label="清除搜索" onClick={e=>{e.preventDefault();setQuery('');setSearching(false)}}><X size={15}/></button>}
        </label>}
        <div className="top-actions">
          {mobile&&gallery&&<button className="icon-btn" aria-label="搜索" onClick={()=>{setSearching(true);setTimeout(()=>searchBox.current?.focus())}}><Search size={19}/></button>}
          {anyUpload&&<Tip label="传输列表"><button className="icon-btn" aria-label="传输列表" onClick={()=>queue.current?.open()}><CloudUpload size={20}/></button></Tip>}
          {(preview||admin)&&!mobile&&<Tip label="团队动态"><button className="icon-btn" aria-label="团队动态" onClick={()=>panel('activity')}><History size={19}/></button></Tip>}
          <Inbox key={team.id} team={team} user={user} onOpen={open}/>
          {(preview||admin)&&<Tip label="团队成员"><button className="icon-btn people" aria-label="团队成员" onClick={()=>panel('settings')}><Users size={19}/></button></Tip>}
          {account}
        </div>
      </div>
      {preview?<button className="trial-bar" onClick={()=>{
        if(trial?.assetId)open(trial.assetId)
        else {if(trialError)toast(trialError,'error');refresh()}
      }}>
        <Presentation size={16}/><strong>只读演示</strong>
        <span>可以浏览和分享样例，上传与修改已关闭</span>
        <b>{trialError?'重试':'查看短片与逐帧批注'}</b><ChevronRight size={15}/>
      </button>:user.trial&&<button className="trial-bar" aria-label="体验空间指南" onClick={()=>{
        if(trial)setGuide(true)
        else {if(trialError)toast(trialError,'error');refresh()}
      }}>
        <Presentation size={16}/><strong>体验空间 · {roleNames[user.trial.slot]}</strong>
        {trial&&<span>{quotaSize(trial.bytes+trial.reserved)} / {quotaSize(trial.limitBytes)} · {trial.files+trial.pendingFiles} / {trial.maxFiles} 份</span>}
        <b>{!trial?(trialError?'重试':'载入中…'):user.trial.slot==='guest'?'查看额度':'体验指南与身份切换'}</b><ChevronRight size={15}/>
      </button>}
      <main ref={main} className="work-content"
        onDragOver={e=>{if(e.dataTransfer.types.includes('Files')){e.preventDefault();setDrag(true)}}}
        onDragLeave={e=>{if(!e.currentTarget.contains(e.relatedTarget as Node|null))setDrag(false)}}
        onDrop={e=>{e.preventDefault();void drop(e.dataTransfer)}}>
        {(drag||reading)&&<div className="drop-layer">{reading?<><LoaderCircle className="spinning"/>正在读取目录结构…</>:canUpload?<><FolderUp size={38}/>{project?'上传到 '+(folder?.name||project.name):'松开后选择项目与目录'}<small>{publicDemo()?demoFormatHint:'保留文件夹结构 · 同名文件自动编号'}</small></>:'此处不可上传'}</div>}
        {error&&<div className="request-error">{error}<button className="btn" onClick={refresh}>重试</button></div>}
        {page==='approvals'?<ApprovalCenter team={team} user={user} onOpen={open} onBrowse={home}/>:
          page==='shares'?<ShareCenter team={team} user={user} onOpen={open} onBrowse={home}/>:
          page==='archive'?<><h1 className="page-title">已归档项目</h1>
            {data.projects.filter(p=>p.archived).map(p=><div key={p.id} className="archived"><Folder color={p.color}/>{p.name}
              {admin&&<button className="btn" onClick={()=>archive(p)}><ArchiveRestore size={16}/>恢复项目</button>}</div>)}</>:
          <>
            <div className="heading">
              <div className="crumbs">
                {mobile&&project&&<button className="icon-btn" aria-label="返回上级" onClick={()=>folder?visit('project',project.id,folder.parentId||''):home()}><ArrowLeft size={20}/></button>}
                {!mobile&&project&&path.length>0&&<>{path.length>2?<Menu trigger={<button className="icon-btn" aria-label="上级目录"><Ellipsis size={17}/></button>}
                  items={[{label:project.name,onClick:()=>visit('project',project.id)},...path.slice(0,-2).map(f=>({label:f.name,onClick:()=>visit('project',project.id,f.id)}))]}/>:
                  <button onClick={()=>visit('project',project.id)}>{project.name}</button>}<ChevronRight size={15}/>
                  {path.slice(-2,-1).map(f=><button key={f.id} onClick={()=>visit('project',project.id,f.id)}>{f.name}<ChevronRight size={15}/></button>)}</>}
                <h1 title={folder?.name||displayedTitle}>{folder?.name||displayedTitle}</h1>
                {!!library&&!project&&<span className="item-count">{data.total}</span>}
                {!!toolItems.length&&<Menu trigger={<button className="icon-btn" aria-label="项目操作"><Ellipsis size={18}/></button>} items={toolItems}/>}
              </div>
              <div className="head-actions">
                {preview&&projects.length>0&&<button className="btn primary" onClick={()=>{
                  const target=project??projects.find(p=>p.id===trial?.projectId)??projects[0]
                  setShare({project:target,folder,mode:'share'})
                }}><Share2 size={16}/>{project?'分享':'分享样例'}</button>}
                {project&&!mobile&&(admin?<button className="btn" onClick={()=>setMembers(true)}><Users size={16}/>项目成员</button>:
                  <button className="btn" onClick={()=>setMyAccess(true)}><ShieldCheck size={16}/>我的权限</button>)}
                {project&&canUpload&&!mobile&&<Tip label="新建文件夹"><button className="icon-btn" aria-label="新建文件夹" onClick={()=>setEdit({mode:'folder',project,folderId:folder?.id||null})}><FolderPlus size={20}/></button></Tip>}
                {canCollect&&!mobile&&<button className="btn" onClick={collect}><FolderInput size={17}/>收集素材</button>}
                {canUpload?<div className="upload-split">
                  <button className="btn primary" title={publicDemo()?demoFormatHint:undefined} onClick={()=>upload()}><Upload size={16}/>{mobile?'上传':'上传素材'}</button>
                  {supportsFolders()&&<Menu trigger={<button className="btn primary" aria-label="更多上传方式" title="上传文件夹"><ChevronDown size={15}/></button>}
                    items={[{label:'上传文件',icon:<Upload/>,onClick:()=>choose()},{label:'上传文件夹',icon:<FolderUp/>,onClick:chooseDirectory}]}/>}
                </div>:canCreate&&page==='all'&&library&&<button className="btn primary" onClick={()=>setEdit({mode:'project'})}><Plus size={16}/>新建项目</button>}
              </div>
            </div>
            {library?<Gallery {...{team,data,project,folder,route,go,refresh,open,visit,admin}}
              edit={setEdit} share={setShare} version={choose}/>:!error&&<div className="grid skeleton">{Array.from({length:8},(_,i)=><i key={i}/>)}</div>}
          </>}
      </main>
      {mobile&&<div className="mobile-tabs">
        {links.filter(n=>n.key!=='favorites'||links.length<=3).map(n=>
          <button className={page===n.key?'active':''} key={n.key} onClick={()=>visit(n.key)}><n.icon size={20}/>{n.key==='all'?'素材库':n.key==='favorites'?'收藏':n.key==='shares'?'分享':'审批'}</button>)}
        <button className={['project','trash'].includes(page)||page==='favorites'&&links.length>3?'active':''} onClick={()=>setDrawer(true)}><Folder size={20}/>项目</button>
      </div>}
    </section>
    <input type="file" hidden accept={publicDemo()?demoAccept:undefined} ref={input} onChange={e=>receive(e.target,versionTarget.current)}/>
    <input type="file" hidden multiple accept={publicDemo()?demoAccept:undefined} ref={node=>{folderPicker(node);folderInput.current=node}} onChange={e=>receive(e.target)}/>
    {activeAsset&&<Player key={activeAsset.id} asset={activeAsset} team={team} user={user} versionId={route.version} initialTab={page==='approvals'?'approval':'comments'}
      navigation={{previous:adjacent(index-1),next:adjacent(index+1)}}
      onClose={closePlayer} onChange={refresh} onVersion={activeAsset.access?.version?()=>choose(activeAsset):undefined}
      onShare={preview||activeAsset.access?.share?(versionId)=>{const p=projects.find(p=>p.id===activeAsset.projectId);if(p)setShare({asset:activeAsset,project:p,versionId,mode:'share'})}:undefined}/>}
    {share&&projects.some(p=>p.id===share.project.id&&(preview||p.access?.share))&&<ShareDialog {...share} team={team} onClose={()=>setShare(undefined)}/>}
    {members&&project&&admin&&<ProjectMembers {...{project,team,user}} onClose={()=>setMembers(false)} onChange={refresh}/>}
    {myAccess&&project&&<Modal title="我的项目权限" onClose={()=>setMyAccess(false)}>
      <div className="stack"><b>{project.name} · {team.external?'外部成员':'内部成员'}</b>
        <div className="rights-grid">{capabilities.map(k=><div key={k} className={project.access?.[k]?'available':''}>
          {project.access?.[k]?<Check size={15}/>:<X size={15}/>}{accessLabels[k]}</div>)}</div>
        <p className="muted">{preview?'可以复制样例链接。演示账号无法创建对外授权或修改项目。':publicDemo()?'切换到管理员身份，即可在项目成员中调整权限。':'如需调整，请联系邀请人或团队管理员。'}</p></div>
    </Modal>}
    {trial&&guide&&<TrialPanel context={trial} onClose={()=>setGuide(false)} onOpen={open} onVisit={visit}/>}
    {edit&&<Editor trialUsage={trial} edit={edit} team={team} data={data} close={()=>setEdit(undefined)}
      done={newId=>{setEdit(undefined);refresh();toast('已保存');if(newId)visit('project',newId)}}
      upload={(files,projectId,folderId)=>{queue.current?.add(files,{projectId,folderId});setEdit(undefined)}}
      collect={(project,folder)=>{setEdit(undefined);setShare({project,folder,mode:'collect'})}}/>}
  </div>
}
