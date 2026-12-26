import {useEffect,useRef,useState,type ComponentProps,type ReactNode} from 'react'
import {Tabs} from 'radix-ui'
import {ArchiveRestore, ArrowDownWideNarrow, AudioLines, Check, ChevronDown, ChevronLeft, ChevronRight, Download, Ellipsis, File, Film, Folder as FolderIcon, FolderInput, FolderOpen, Image, LayoutGrid, List, LoaderCircle, MessageCircle, Pencil, Play, RefreshCw, SearchX, Share2, SlidersHorizontal, SquareCheck, Star, Trash2, Upload, X} from 'lucide-react'
import type {Asset,Folder,Library,Project,Team,Version} from '../shared/types.ts'
import {noAccess} from '../shared/types.ts'
import {downloadZip} from './download.ts'
import {post,del,patch} from './api.ts'
import {ContextActions,Menu,Tip,toast,confirmAction,useMobile} from './ui.tsx'
import {fmtSize,identity,type Item,type Edit} from './WorkspaceActions.tsx'
import type {ShareDialog} from './Sharing.tsx'
import type {Route} from './Workspace.tsx'
type Props={
  team:Team;data:Library;project?:Project;folder?:Folder;route:Record<string,string>;go:Route;refresh:()=>void
  open:(id:string)=>void;visit:(key:string,projectId?:string,folderId?:string)=>void;admin:boolean
  edit:(e:Edit)=>void;share:(o:Omit<ComponentProps<typeof ShareDialog>,'team'|'onClose'>)=>void;version:(a:Asset)=>void
}
const kinds=[['','全部'],['video','视频'],['image','图片'],['audio','音频'],['file','其他']]
const sorts=[['','最近更新'],['name','名称排序'],['size','文件大小']]
const statuses=[['','所有状态'],['none','未提交'],['pending','审批中'],['approved','已通过'],['changes','需修改']]
const icons={video:Film,image:Image,audio:AudioLines,file:File}
const duration=(n:number)=>[...(n>=3600?[Math.floor(n/3600)]:[]),Math.floor(n/60)%60,Math.floor(n%60)].map(x=>String(x).padStart(2,'0')).join(':')
const formatTime=(n:number)=>new Date(n).toLocaleDateString('zh-CN',{month:'numeric',day:'numeric'})
function Thumb({v}:{v:Version}){
  const [preview,setPreview]=useState(false)
  const [bad,setBad]=useState(false)
  const [pos,setPos]=useState(0)
  const timer=useRef<ReturnType<typeof setTimeout>|undefined>(undefined)
  const clip=useRef<HTMLVideoElement>(null)
  const waiting=v.status==='queued'||v.status==='processing'
  const hasThumb=!bad&&v.kind!=='file'&&(v.status==='ready'||(v.kind==='video'&&!!v.qualities.length))
  const Icon=icons[v.kind]
  useEffect(()=>()=>clearTimeout(timer.current),[])
  const quality=v.qualities.find(q=>/^\d+p$/.test(q))
  function seek(percent:number){
    const el=clip.current
    if(el&&el.readyState&&Number.isFinite(el.duration))el.currentTime=el.duration*percent
  }
  return <span className={'cover '+v.kind}
    onPointerEnter={e=>{if(e.pointerType==='mouse'&&quality&&v.kind==='video')timer.current=setTimeout(()=>setPreview(true),460)}}
    onPointerMove={e=>{
      if(!quality||e.pointerType!=='mouse')return
      const rect=e.currentTarget.getBoundingClientRect()
      const fraction=Math.max(0,Math.min(1,(e.clientX-rect.x)/rect.width))
      setPos(fraction)
      if(preview)seek(fraction)
    }}
    onPointerLeave={()=>{clearTimeout(timer.current);setPreview(false)}}>
    {hasThumb?<img loading="lazy" src={'/api/media/'+v.id+'/thumb'} alt="" onError={()=>setBad(true)}/>:<Icon size={32} strokeWidth={1.3}/>}
    {preview&&<><video muted playsInline ref={clip} src={'/api/media/'+v.id+'/'+quality} onLoadedMetadata={()=>seek(pos)}/><i className="scrub" style={{width:pos*100+'%'}}/></>}
    {v.number>1&&<small className="edition">V{v.number}</small>}
    {v.duration>0&&<small className="timecode">{v.kind==='video'?<Play size={10} fill="currentColor"/>:<AudioLines size={12}/>}{duration(v.duration)}</small>}
    {waiting&&<span className="pending"><LoaderCircle className="spinning" size={15}/>{v.status==='queued'?'等待处理':'正在转码'}</span>}
    {v.status==='failed'&&<span className="pending failed">预览失败</span>}
  </span>
}

type Action={label:string;icon?:ReactNode;onClick:()=>void;danger?:boolean}
export default function Gallery({team,data,project,folder,route,go,refresh,open,visit,admin,edit,share,version}:Props){
  const trash=route.page==='trash'
  const mobile=useMobile()
  const list=route.view==='list'
  const [selection,select]=useState<string[]>([])
  const [selecting,setSelecting]=useState(false)
  const [waiting,setWaiting]=useState(false)
  const lock=useRef(false)
  const anchor=useRef(''),dragging=useRef<Item[]>([])
  const [destination,setDestination]=useState('')
  const reset=()=>{select([]);setSelecting(false);anchor.current=''}
  useEffect(reset,[route.project,route.folder,route.page,route.q,route.kind,route.approval,route.offset])
  const offset=Number(route.offset)||0
  const folders=trash?data.folders:project&&!route.kind&&!route.approval?data.folders.filter(f=>f.projectId===project.id&&
    (route.q?f.name.toLowerCase().includes(route.q.toLowerCase()):f.parentId===(folder?.id||null))):[]
  const items:Item[]=[...folders,...data.assets]
  const access=(a:Item)=>data.projects.find(p=>p.id===a.projectId)?.access??noAccess()
  const canSelect=(a:Item)=>trash?access(a).delete:access(a).edit||access(a).delete||access(a).download
  const selectable=items.filter(canSelect)
  const selected=selectable.filter(a=>selection.includes(a.id))
  const multi=selecting||selected.length>0
  function choose(id:string,range=false){
    const ids=selectable.map(i=>i.id)
    const start=ids.indexOf(anchor.current),end=ids.indexOf(id)
    if(end<0)return
    if(range&&start>=0)select(s=>[...new Set([...s,...ids.slice(Math.min(start,end),Math.max(start,end)+1)])])
    else select(s=>s.includes(id)?s.filter(x=>x!==id):[...s,id])
    anchor.current=id
  }
  const filtered=!!(route.kind||route.approval||route.q)
  const resetFilters=()=>go({kind:'',q:'',approval:''},true)
  async function act(fn:()=>Promise<unknown>,message?:string){
    if(lock.current)return
    lock.current=true;setWaiting(true)
    try{await fn();refresh();if(message)toast(message);reset()}
    catch(e){toast((e as Error).message,'error')}
    finally{lock.current=false;setWaiting(false)}
  }
  async function remove(rows:Item[],purge=false){
    const what=rows.length>1?rows.length+' 项内容':'“'+rows[0].name+'”'
    if(purge){
      if(!await confirmAction('将永久删除'+what+'及其所有版本、子文件和批注，无法恢复。','永久删除'))return
      const {id,type}=identity(rows[0])
      return act(()=>del('/api/trash/'+type+'/'+id),'已永久删除')
    }
    if(!trash&&!await confirmAction(what+'将移到回收站，关联的分享将暂停。','移到回收站'))return
    await act(()=>post('/api/teams/'+team.id+'/library',{items:rows.map(identity),action:trash?'restore':'trash'}),trash?'已还原':'已移到回收站')
  }
  const favorite=(a:Asset)=>act(()=>patch('/api/assets/'+a.id+'/favorite',{favorite:!a.favorite}),a.favorite?'已取消收藏':'已添加到收藏')
  function zip(rows:Item[]){
    return act(()=>downloadZip({projectId:rows[0].projectId,assetIds:rows.filter(i=>'versions' in i).map(i=>i.id),
      folderIds:rows.filter(i=>!('versions' in i)).map(i=>i.id)}))
  }
  function movable(item:Item){
    const active=!!project&&!mobile&&!trash&&access(item).edit&&(!multi||selected.includes(item))
    return {draggable:active,onDragStart:(e:React.DragEvent)=>{
      if(!active){e.preventDefault();return}
      dragging.current=multi?selected:[item]
      e.dataTransfer.effectAllowed='move'
      e.dataTransfer.setData('application/x-yingge',item.id)
    },onDragEnd:()=>{dragging.current=[];setDestination('')}}
  }
  function actions(item:Item):Action[]{
    const asset='versions' in item?item:undefined
    const folder=asset?undefined:item as Folder
    const p=data.projects.find(p=>p.id===item.projectId)!
    const rights=access(item)
    const menu:Action[]=[]
    if(trash){
      menu.push({label:'还原',icon:<ArchiveRestore/>,onClick:()=>remove([item])})
      if(admin)menu.push({label:'永久删除',icon:<Trash2/>,danger:true,onClick:()=>remove([item],true)})
      return menu
    }
    if(asset){
      const v=asset.versions[0]
      if(v.status==='failed'&&rights.edit)menu.push({label:'重试转码',icon:<RefreshCw/>,onClick:()=>act(()=>post('/api/media/'+v.id+'/retry'),'已加入转码队列')})
      if(!team.readOnly)menu.push({label:asset.favorite?'取消收藏':'添加到收藏',icon:<Star/>,onClick:()=>favorite(asset)})
      if(rights.version)menu.push({label:'上传新版本',icon:<Upload/>,onClick:()=>version(asset)})
      if(rights.download)menu.push({label:'下载原件',icon:<Download/>,onClick:()=>{location.href='/api/media/'+v.id+'/original?download=1'}})
    }
    if(folder&&rights.download)menu.push({label:'打包下载',icon:<Download/>,onClick:()=>zip([item])})
    if(rights.share||team.readOnly){
      menu.push({label:'分享审阅',icon:<Share2/>,onClick:()=>share({project:p,asset,folder,mode:'share'})})
      if(folder&&rights.upload)menu.push({label:'收集素材',icon:<FolderInput/>,onClick:()=>share({project:p,folder,mode:'collect'})})
    }
    if(rights.edit){
      menu.push({label:asset?'编辑名称和标签':'重命名',icon:<Pencil/>,onClick:()=>edit({mode:'edit',item})},
        {label:'移动到',icon:<FolderOpen/>,onClick:()=>edit({mode:'move',items:[item]})})
    }
    if(rights.delete)menu.push({label:'移到回收站',icon:<Trash2/>,danger:true,onClick:()=>remove([item])})
    return menu
  }
  function more(item:Item){
    const menu=actions(item)
    return menu.length?<Menu trigger={<button className="icon-btn card-more" aria-label={item.name+'的操作'}><Ellipsis size={18}/></button>} items={menu}/>:null
  }
  function toggle(item:Item){
    return canSelect(item)&&<button className={'choice'+(selection.includes(item.id)?' checked':'')} aria-label={'选择 '+item.name}
      aria-pressed={selection.includes(item.id)} onClick={e=>choose(item.id,e.shiftKey)}>{selection.includes(item.id)&&<Check size={14}/>}</button>
  }
  const sortLabel=sorts.find(s=>s[0]===(route.sort||''))?.[1]
  const statusLabel=statuses.find(s=>s[0]===(route.approval||''))?.[1]
  return <>
    <div className="tools">
      <Tabs.Root value={route.kind||''} onValueChange={kind=>go({kind},true)}>
        <Tabs.List className="kinds" aria-label="文件类型">{kinds.map(([k,label])=><Tabs.Trigger key={k} value={k}>{label}</Tabs.Trigger>)}</Tabs.List>
      </Tabs.Root>
      <div className="tools-right">
        {!!selectable.length&&<Tip label="批量选择"><button className={'icon-btn select-toggle'+(multi?' active':'')} aria-label="批量选择" onClick={()=>multi?reset():setSelecting(true)}><SquareCheck size={17}/></button></Tip>}
        <Menu trigger={<button className={'sort'+(route.approval?' filtered':'')} aria-label="审批筛选"><SlidersHorizontal size={16}/><span>{route.approval?statusLabel:'筛选'}</span></button>}
          items={statuses.map(([value,label])=>({label,onClick:()=>go({approval:value},true),icon:(route.approval||'')===value?<Check/>:null}))}/>
        <Menu trigger={<button className="sort" aria-label="排序"><ArrowDownWideNarrow size={17}/><span>{sortLabel}</span><ChevronDown className="sort-down" size={13}/></button>}
          items={sorts.map(([value,label])=>({label,onClick:()=>go({sort:value},true),icon:(route.sort||'')===value?<Check/>:null}))}/>
        <div className="view-switch">
          <button aria-label="网格视图" title="网格视图" aria-pressed={!list} onClick={()=>go({view:''},true)}><LayoutGrid size={16}/></button>
          <button aria-label="列表视图" title="列表视图" aria-pressed={list} onClick={()=>go({view:'list'},true)}><List size={17}/></button>
        </div>
      </div>
    </div>
    {route.q&&<div className="results">“{route.q}” 的搜索结果 <button className="btn" onClick={resetFilters}>清除筛选</button></div>}
    {(!project&&route.page==='project')?<div className="empty-state">项目已归档或不存在<button className="btn" onClick={()=>visit('all')}>查看全部素材</button></div>:
      !items.length?<div className="empty-state">{filtered?<SearchX/>:trash?<Trash2/>:route.page==='favorites'?<Star/>:<FolderOpen/>}
        <strong>{filtered?'没有匹配的素材':trash?'回收站为空':route.page==='favorites'?'还没有收藏':'还没有素材'}</strong>
        {filtered?<button className="btn" onClick={resetFilters}>清除筛选</button>:
          route.page==='favorites'?<button className="btn" onClick={()=>visit('all')}>浏览全部素材</button>:
          !trash&&<span>{(project?project.access?.upload:data.projects.some(p=>p.access?.upload))?
            mobile?'点击上方的上传按钮':'拖入文件或文件夹，或使用右上角的上传按钮':!data.projects.length&&admin?'创建项目后即可上传文件':'请联系项目管理员添加素材或分配权限'}</span>}</div>:<>
        {!!folders.length&&<div className={'dir-grid'+(multi?' selecting':'')}>
          {folders.map(f=><ContextActions key={f.id} items={mobile||multi?[]:actions(f)}>
            <div className={'dir'+(destination===f.id?' drop-target':'')} {...movable(f)} onDragOver={e=>{
              if(!dragging.current.length||dragging.current.some(i=>i.id===f.id))return
              e.preventDefault();e.dataTransfer.dropEffect='move';setDestination(f.id)
            }} onDragLeave={e=>{if(!e.currentTarget.contains(e.relatedTarget as Node|null))setDestination('')}}
              onDrop={e=>{
                if(!dragging.current.length)return
                e.preventDefault();e.stopPropagation();setDestination('')
                const rows=dragging.current
                dragging.current=[]
                if(!rows.some(i=>i.id===f.id))void act(()=>post('/api/teams/'+team.id+'/library',{items:rows.map(identity),action:'move',folderId:f.id}),'已移动到 '+f.name)
              }}>
            <button className="dir-open" title={f.name} onClick={e=>multi||e.shiftKey||e.ctrlKey||e.metaKey?choose(f.id,e.shiftKey):trash?remove([f]):visit('project',f.projectId,f.id)}>
              <FolderIcon size={28} fill="currentColor" strokeWidth={1.2}/><span>{f.name}{f.childCount!=null&&<small>{f.childCount} 项</small>}</span>
            </button>
            {multi?toggle(f):more(f)}
          </div></ContextActions>)}
        </div>}
        <div className={(list?'list':'grid')+(multi?' selecting':'')}>
          {data.assets.map(a=>{
            const v=a.versions[0],Icon=icons[v.kind]
            const projectName=data.projects.find(p=>p.id===a.projectId)?.name
            const approval=statuses.find(([s])=>s===v.approval)?.[1]
            return <ContextActions key={a.id} items={mobile||multi?[]:actions(a)}>
              <article className={'media-card'+(selection.includes(a.id)?' chosen':'')} {...movable(a)}>
              <button className="media-open" title={a.name} onClick={e=>multi||e.shiftKey||e.ctrlKey||e.metaKey?choose(a.id,e.shiftKey):trash?remove([a]):open(a.id)}>
                <Thumb v={v} key={v.id}/>
                <span className="metadata">
                  <span className="filename"><Icon className={'type-'+v.kind} size={15}/><b>{a.name}</b></span>
                  <span className="details">
                    <span>{project||trash?list?a.tags.join(' · '):fmtSize(v.size):projectName}</span>
                    <span>{formatTime(trash?a.deletedAt!:v.createdAt)}</span>
                    {a.comments>0&&<span><MessageCircle size={12}/>{a.comments}</span>}
                  </span>
                </span>
                {list&&<span className="list-size">{fmtSize(v.size)}</span>}
                {v.approval!=='none'&&<span className={'state '+v.approval}>{approval}</span>}
              </button>
              {!multi&&more(a)}
              {toggle(a)}
              {!team.readOnly&&!trash&&!multi&&!list&&<button aria-label={(a.favorite?'取消收藏 ':'收藏 ')+a.name} className={'star'+(a.favorite?' saved':'')} onClick={()=>favorite(a)}>
                <Star size={16} fill={a.favorite?'currentColor':'none'}/></button>}
            </article></ContextActions>
          })}
        </div>
      </>}
    {data.total>60&&<div className="pagination">
      <button className="icon-btn" disabled={!offset} onClick={()=>go({offset:String(offset-60)})} aria-label="上一页"><ChevronLeft/></button>
      {Math.floor(offset/60)+1} / {Math.ceil(data.total/60)} · 共 {data.total} 项
      <button className="icon-btn" disabled={data.total<=offset+60} onClick={()=>go({offset:String(offset+60)})} aria-label="下一页"><ChevronRight/></button>
    </div>}
    {multi&&<div className="batch">
      <button onClick={()=>select(selected.length===selectable.length?[]:selectable.map(x=>x.id))}>{selected.length===selectable.length?'取消全选':'本页全选'} · {selected.length}</button>
      {!trash&&selected.length>0&&selected.every(x=>access(x).download)&&<button disabled={waiting} onClick={()=>zip(selected)}>打包下载</button>}
      {!trash&&selected.length>0&&selected.every(x=>access(x).edit&&'versions' in x)&&<button disabled={selected.length>300} onClick={()=>{edit({mode:'tags',items:selected});reset()}}>加标签</button>}
      {!trash&&selected.length>0&&selected.every(x=>x.projectId===selected[0].projectId&&access(x).edit)&&<button disabled={selected.length>300} onClick={()=>{edit({mode:'move',items:selected});reset()}}>移动</button>}
      {selected.length>0&&selected.every(x=>access(x).delete)&&<button disabled={selected.length>300||waiting} onClick={()=>remove(selected)}>{trash?'还原':'回收'}</button>}
      {selected.length>300&&<small>批量修改每次最多 300 项</small>}
      <button aria-label="退出批量选择" onClick={reset}><X size={17}/></button>
    </div>}
  </>
}
