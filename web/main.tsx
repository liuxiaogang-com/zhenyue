import './base.css'
import './workspace.css'
import {createRoot} from 'react-dom/client'
import {Tooltip} from 'radix-ui'
import {useEffect,useState,useRef,lazy,Suspense,type ComponentProps} from 'react'
import {Activity,Building2, LogOut, Settings, UserRound, Plus, RefreshCw,HardDrive,Presentation} from 'lucide-react'
import {accountChanged,startDiagnostics} from './diagnostics.ts'
import {api,post,publicDemo} from './api.ts'
import {Feedback,Logo,SourceLink,toast,Menu} from './ui.tsx'
import Auth from './Auth.tsx'
import {TeamPanel} from './Team.tsx'
import {PublicPage} from './Sharing.tsx'
import Workspace from './Workspace.tsx'
import Transfers,{type TransferHandle} from './Transfers.tsx'
import type {User,Team} from '../shared/types.ts'
import type {DemoContext} from '../shared/demo.ts'
import {DemoEntry} from './Demo.tsx'
const Storage=lazy(()=>import('./Storage.tsx'))
const Space=lazy(()=>import('./Space.tsx'))
const DemoAdmin=lazy(()=>import('./DemoAdmin.tsx'))
const DiagnosticsAdmin=lazy(()=>import('./DiagnosticsAdmin.tsx'))
const DemoAccess=lazy(()=>import('./DemoAccess.tsx'))

export type Panel=ComponentProps<typeof TeamPanel>['mode']|'storage'|'space'|'demo'|'diagnostics'
type Session={user:User|null;setup:boolean}
const publicToken=location.pathname.match(/^\/s\/([^/]+)$/)?.[1]
const trialToken=location.pathname.match(/^\/demo\/([^/]+)\/?$/)?.[1]
const invite=()=>location.pathname.match(/^\/invite\/([^/]+)$/)?.[1]
const activeTeam=()=>new URLSearchParams(location.search).get('team')||localStorage.getItem('lastTeam')
function Account(){
  const [session,setSession]=useState<Session>()
  const [teams,setTeams]=useState<Team[]>([])
  const [selected,setSelected]=useState(activeTeam)
  const [panel,setPanel]=useState<Panel|undefined>(invite()?'invite':undefined)
  const [error,setError]=useState('')
  const [rev,setRev]=useState(0)
  const [loggingOut,setLoggingOut]=useState(false)
  const [ended,setEnded]=useState(false)
  const queue=useRef<TransferHandle>(null)
  const [updates,refresh]=useState(0)
  const debounce=useRef<ReturnType<typeof setTimeout>|undefined>(undefined)
  const team=teams.find(t=>t.id===selected)??teams[0]
  const user=session?.user
  useEffect(()=>{if(session)accountChanged(user?.id)},[session,user?.id])
  const reload=()=>setRev(v=>v+1)
  useEffect(()=>{
    let live=true
    async function load(){
      try{
        const me=await api<Session>('/api/me')
        if(publicDemo()&&invite()) {location.replace('/');return}
        const rows=me.user?await api<Team[]>('/api/teams'):[]
        if(!live)return
        if(me.user?.trial)sessionStorage.setItem('trialTeam',me.user.trial.teamId)
        else if(me.user)sessionStorage.removeItem('trialTeam')
        setEnded(!me.user&&!invite()&&!!activeTeam()&&activeTeam()===sessionStorage.getItem('trialTeam'))
        setSession(me)
        setTeams(rows)
        setError('')
        if(!invite())setPanel(v=>v==='invite'?undefined:v)
      }catch(e){if(live)setError((e as Error).message)}
    }
    void load()
    return ()=>{live=false}
  },[rev])
  useEffect(()=>{
    function pop(){setSelected(activeTeam())}
    function sync(){
      if(!user||document.hidden)return
      void api<Team[]>('/api/teams').then(next=>{
        setTeams(current=>JSON.stringify(current)===JSON.stringify(next)?current:next)
      }).catch(e=>{if(e.status!==401)toast(e.message,'error')})
    }
    function expired(){setEnded(!!user?.trial);setSession({user:null,setup:false});setTeams([]);setPanel(undefined)}
    window.addEventListener('popstate',pop)
    window.addEventListener('sessionexpired',expired)
    document.addEventListener('visibilitychange',sync)
    const timer=setInterval(sync,18000)
    return ()=>{window.removeEventListener('popstate',pop);window.removeEventListener('sessionexpired',expired)
      document.removeEventListener('visibilitychange',sync);clearInterval(timer);clearTimeout(debounce.current)}
  },[user?.id])
  useEffect(()=>{
    if(!team||!user||invite())return
    localStorage.setItem('lastTeam',team.id)
    const url=new URL(location.href)
    url.searchParams.set('team',team.id)
    history.replaceState(history.state,'',url)
  },[team?.id,user?.id])
  function changeTeam(id:string){
    if(history.state?.sheet)history.replaceState(null,'','/?team='+id)
    else history.pushState(null,'','/?team='+id)
    setPanel(undefined)
    setSelected(id)
  }
  function changed(id?:string){
    if(id)changeTeam(id)
    reload()
    refresh(i=>i+1)
  }
  async function logout(){
    if(loggingOut)return
    setLoggingOut(true)
    try{
      await post('/api/logout')
      sessionStorage.removeItem('trialTeam')
      history.replaceState(null,'','/')
      setPanel(undefined)
      setTeams([])
      setSession({user:null,setup:false})
    }catch(e){toast((e as Error).message,'error')}
    finally{setLoggingOut(false)}
  }
  async function restoreOwner(){
    try{
      const state=await api<DemoContext>('/api/demo/context')
      const owner=state.roles.find(r=>r.slot==='owner')
      if(!owner)throw Error('当前体验身份不可用，请重新打开体验链接')
      await post('/api/demo/role',{userId:owner.userId})
      location.replace('/?team='+state.teamId)
    }catch(e){toast((e as Error).message,'error')}
  }
  if(error)return <div className="centered empty-state"><Logo/>{error}<button className="btn" onClick={reload}><RefreshCw size={16}/>重试</button><SourceLink/></div>
  if(!session)return <div className="centered boot"><Logo/></div>
  if(!user&&publicDemo()&&location.pathname!=='/admin')return <Suspense fallback={<div className="centered boot"><Logo/></div>}>
    <DemoAccess onSuccess={reload}/>
  </Suspense>
  if(!user&&ended)return <div className="centered empty-state"><Logo/><strong>本次体验已结束或暂停</strong>
    <span>请重新打开收到的体验链接，或联系分享者。</span>
    <button className="btn" onClick={()=>{sessionStorage.removeItem('trialTeam');setEnded(false)}}>返回登录</button><SourceLink/>
  </div>
  if(!user)return <Auth setup={session.setup} onSuccess={reload}/>
  const account=<Menu trigger={<button className="avatar" aria-label="账号菜单" title={user.name}>{Array.from(user.name)[0].toUpperCase()}</button>}
    items={[
      {label:'个人资料',icon:<UserRound/>,onClick:()=>setPanel('profile')},
      ...(user.isAdmin?[{label:'存储与转码',icon:<Settings/>,onClick:()=>setPanel('storage')},
        {label:'团队容量管理',icon:<HardDrive/>,onClick:()=>setPanel('space')},
        {label:'公开体验',icon:<Presentation/>,onClick:()=>setPanel('demo')},
        {label:'访问与诊断',icon:<Activity/>,onClick:()=>setPanel('diagnostics')}]:[]),
      {label:'退出登录',icon:<LogOut/>,onClick:logout,danger:true}
    ]}/>
  return <>
    {team?<Workspace key={team.id+user.id} {...{user,team,teams,changeTeam,account,updates,queue}} showPanel={setPanel} reloadTeams={reload}/>:
      <div className="centered empty-state"><Logo/><Building2/><strong>还没有加入团队</strong><div className="row">
        {user.trial&&user.trial.slot!=='guest'?<button className="btn primary" onClick={restoreOwner}>切回体验管理员</button>:
          user.isAdmin?<button className="btn primary" onClick={()=>setPanel('create')}><Plus size={16}/>创建团队</button>:
          <span>请通过邀请链接加入，或联系管理员分配项目</span>}{account}
      </div><SourceLink/></div>}
    {panel==='storage'||panel==='space'||panel==='demo'||panel==='diagnostics'?user.isAdmin&&<Suspense fallback={<div className="ui-shade">正在加载设置…</div>}>
      {panel==='diagnostics'?<DiagnosticsAdmin onClose={()=>setPanel(undefined)}/>:
        panel==='demo'?<DemoAdmin onClose={()=>setPanel(undefined)}/>:panel==='space'?<Space active={team?.id} onClose={()=>setPanel(undefined)} onChange={()=>refresh(i=>i+1)}/>:<Storage onClose={()=>setPanel(undefined)}/>}
    </Suspense>:panel&&
      <TeamPanel mode={panel} team={team??null} user={user} token={invite()} onChange={changed} onClose={()=>{
        if(panel==='invite')history.replaceState(null,'','/')
        setPanel(undefined)
      }}/>}
    <Transfers ref={queue} onChange={()=>{
      if(!debounce.current)debounce.current=setTimeout(()=>{debounce.current=undefined;refresh(i=>i+1)},350)
    }}/>
  </>
}

document.addEventListener('touchstart',()=>{}, {passive:true})
void startDiagnostics()
createRoot(document.getElementById('root')!).render(<Tooltip.Provider>
  {publicToken?<PublicPage token={publicToken}/>:trialToken?<DemoEntry token={trialToken}/>:<Account/>}
  <Feedback/>
</Tooltip.Provider>)
