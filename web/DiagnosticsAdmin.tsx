import {useEffect,useState} from 'react'
import {Activity,RefreshCw,Search} from 'lucide-react'
import {api,post} from './api.ts'
import {Modal} from './ui.tsx'
import type {Lookup,Visits} from '../shared/diagnostics.ts'
import './diagnostics.css'

const endpoint='/api/admin/diagnostics'
const stamp=(s:string|number)=>new Date(s).toLocaleString('zh-CN',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'})
const help={
  off:'远程诊断与访问计数已关闭。部署时按 docs/argus.md 配置环境并挂载网页 SDK。',
  missing:'诊断组件未就绪。请检查写入密钥、SDK 文件指纹及数据目录权限。',
  origin:'正式环境需要配置 HTTPS 站点地址 PUBLIC_URL。'
}
const groups=[['home','工作区与登录'],['demo','体验入口'],['share','分享与收集'],['invite','邀请入口']] as const

function Results({data}:{data:Lookup}){
  return <section className="dg-result stack">
    <div className="dg-title"><strong>{data.name}</strong><span>{data.trial?'体验账号':'正式账号'} · {data.code}</span></div>
    {data.contact&&<p>{data.contact}</p>}
    {data.remote!=='ok'?<p role="alert">{data.remote==='missing'?'已找到账号，配置查询密钥后可查看远程记录。':'已找到账号，但无法读取 ARGUS。请检查网络、环境和查询密钥后重新查询。'}</p>:<>
      <h4>最近 7 天的异常</h4>
      {data.errors.length===0?<p>未收到异常记录。</p>:data.errors.map((e,i)=><div className="dg-event" key={i}>
        <time>{stamp(e.at)}</time><div>{e.name} · {e.code}{e.requestId&&<small>请求编号 <code>{e.requestId}</code></small>}</div>
      </div>)}
      <h4>最近会话</h4>
      {data.sessions.length===0?<p>还没有收到会话记录。浏览器会分批发送，请稍后重新查询。</p>:data.sessions.map((s,i)=><div className="dg-event" key={i}>
        <time>{stamp(s.at)}</time><div>{s.browser} {s.system} · v{s.version} · {s.count} 条记录</div>
      </div>)}
    </>}
  </section>
}

export default function DiagnosticsAdmin({onClose}:{onClose:()=>void}){
  const [data,setData]=useState<Visits>()
  const [loading,setLoading]=useState(true)
  const [error,setError]=useState('')
  const [revision,refresh]=useState(0)
  const [input,setInput]=useState('')
  const [result,setResult]=useState<Lookup>()
  const [busy,setBusy]=useState(false)
  const [problem,setProblem]=useState('')
  useEffect(()=>{
    const controller=new AbortController()
    setLoading(true);setError('')
    void api<Visits>(endpoint,{signal:controller.signal}).then(setData).catch(()=>{
      if(!controller.signal.aborted)setError('访问数据暂时不可用，请重试。')
    }).finally(()=>{if(!controller.signal.aborted)setLoading(false)})
    return ()=>controller.abort()
  },[revision])
  async function find(){
    if(busy||!input.trim())return
    setBusy(true);setProblem('')
    try{setResult(await post<Lookup>(endpoint+'/find',{value:input.trim()}))}
    catch(e){setProblem((e as Error).message)}
    finally{setBusy(false)}
  }
  return <Modal title="访问与诊断" width={640} onClose={onClose}>
    <div className="dg stack">
      <div className="dg-title"><strong><Activity size={16}/>最近 7 天</strong>
        {data&&data.state!=='off'&&<span>{data.channel==='release'?'正式环境':'测试环境'}</span>}
        <button type="button" className="icon-btn" aria-label="刷新访问统计" title="刷新访问统计" disabled={loading} onClick={()=>refresh(n=>n+1)}>
          <RefreshCw size={16} className={loading?'spinning':''}/>
        </button>
      </div>
      {loading&&!data&&<p role="status">正在加载统计…</p>}
      {error&&<p role="alert">{error}</p>}
      {data&&(data.state!=='ready'?<p>{help[data.state]}</p>:<>
        <div className="dg-totals">{groups.map(([key,label])=><div key={key}>
          <small>{label}</small><b>{data.days.reduce((sum,d)=>sum+d[key],0).toLocaleString()}</b>
        </div>)}</div>
        <p>按北京时间统计页面打开次数，包含刷新。授权用户的访客数、会话和操作时间线可在 ARGUS 查看。</p>
        <p>最近收到上报确认　{data.lastAccepted?stamp(data.lastAccepted):'本次启动后暂无'}
          {data.lastFailure&&data.lastFailure>(data.lastAccepted??0)&&<span className="diagnostic-error"> · {stamp(data.lastFailure)} 上报异常</span>}</p>
        <form onSubmit={e=>{e.preventDefault();void find()}}>
          <label htmlFor="dg-search">查找反馈人</label>
          <div className="row">
            <input id="dg-search" className="input" autoComplete="off" maxLength={254} type="search" value={input} readOnly={busy}
              placeholder="反馈码、诊断编号、邮箱或手机号" onChange={e=>{setInput(e.target.value);setProblem('');setResult(undefined)}}/>
            <button type="submit" className="btn primary" disabled={busy||!input.trim()}>{busy?<RefreshCw size={15} className="spinning"/>:<Search size={15}/>}查询</button>
          </div>
        </form>
        <div aria-live="polite">
          {problem&&<p role="alert">{problem}</p>}
          {result?<Results data={result}/>:!problem&&<p>{busy?'正在查询…':'登录成员开启“使用诊断”后可复制反馈码。仅用于排查使用问题。'}</p>}
        </div>
      </>)}
    </div>
  </Modal>
}
