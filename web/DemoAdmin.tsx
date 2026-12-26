import {useEffect,useRef,useState} from 'react'
import {Switch,Tabs} from 'radix-ui'
import {Copy,Link2,LoaderCircle,RefreshCw,RotateCw,Trash2,Users} from 'lucide-react'
import type {DemoAdmin,DemoSettings} from '../shared/demo.ts'
import {api,ApiError,del,patch,post,publicDemo} from './api.ts'
import {Modal,Select,Tip,confirmAction,toast} from './ui.tsx'
import {quotaSize as size} from './Usage.tsx'
import './demoAdmin.css'

const endpoint='/api/admin/demo'
const MiB=1024**2,GiB=1024**3
const date=new Intl.DateTimeFormat('zh-CN',{month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hour12:false})
type Space=DemoAdmin['spaces'][number]
type Field=Exclude<keyof DemoSettings,'revision'|'enabled'>
const fields:Record<Field,{label:string;unit?:string;max?:number}>={
  limitBytes:{label:'每个空间容量'},
  maxFileBytes:{label:'单文件上限'},
  maxFiles:{label:'文件份数上限',unit:'份',max:10000},
  lifetimeHours:{label:'新建空间有效期',unit:'小时',max:168},
  totalBytes:{label:'全部空间共享容量'},
  maxSpaces:{label:'同时存在的空间上限',unit:'个',max:500},
}
const groups:{title:string;keys:Field[];hint:string}[]=[
  {title:'单个体验空间',keys:['limitBytes','maxFileBytes','maxFiles','lifetimeHours'],
    hint:'每个版本计一份。收集文件、归档、回收站和上传预留都计入额度，示例素材不占额度。'},
  {title:'全站体验额度',keys:['totalBytes','maxSpaces'],
    hint:'空间按实际用量共享总容量。达到任一上限后，访客暂时无法新建空间。'},
]
const keys=groups.flatMap(g=>g.keys)
const unitOptions=[{value:String(MiB),label:'MiB'},{value:String(GiB),label:'GiB'}]
type Values=Partial<Record<Field,string>>
type Scales=Partial<Record<Field,number>>
const scaleOf=(settings:DemoSettings,key:Field,scales:Scales)=>
  scales[key]??(fields[key].max?1:key==='maxFileBytes'||settings[key]<GiB?MiB:GiB)

function calculate(settings:DemoSettings,edits:Values,scales:Scales){
  const next={...settings},errors:Values={},display:Values={}
  for(const key of keys){
    const field=fields[key]
    const scale=scaleOf(settings,key,scales)
    const text=edits[key]??String(settings[key]/scale)
    display[key]=text
    const n=Math.round(Number(text)*scale)
    if(field.max){
      if(!/^\d+$/.test(text)||n<1||n>field.max)errors[key]='请输入 1 到 '+field.max+' 的整数'
    }else if(!/^(\d+\.?\d*|\.\d+)$/.test(text)||!Number.isSafeInteger(n)||n<MiB){
      errors[key]='请输入至少 1 MiB 的有效容量'
    }
    next[key]=n
  }
  if(!errors.maxFileBytes&&next.maxFileBytes>100*GiB)errors.maxFileBytes='单文件不能超过 100 GiB'
  if(!errors.limitBytes&&!errors.maxFileBytes&&next.maxFileBytes>next.limitBytes)errors.maxFileBytes='单文件不能超过每个空间的容量'
  if(!errors.limitBytes&&!errors.totalBytes&&next.limitBytes>next.totalBytes)errors.limitBytes='每个空间的容量不能超过全站总容量'
  return {next,errors,display,dirty:keys.some(key=>!!errors[key]||next[key]!==settings[key])}
}

function Usage({data}:{data:DemoAdmin}){
  const {bytes,reserved,settings,spaces}=data
  const used=bytes+reserved,remaining=Math.max(0,settings.totalBytes-used)
  const full=remaining===0||spaces.length>=settings.maxSpaces
  return <div className="da-usage">
    <div className="da-pair"><strong>已分配 {size(used)} <span>/ {size(settings.totalBytes)}</span></strong>
      <span className={!remaining?'form-error':''}>剩余 {size(remaining)}</span></div>
    <progress value={Math.min(used,settings.totalBytes)} max={settings.totalBytes} aria-label="全站体验容量使用情况"/>
    <div className="da-pair"><small>已用 {size(bytes)} · 上传预留 {size(reserved)}</small>
      <small className={full?'form-error':''}>空间 {spaces.length} / {settings.maxSpaces} · {full?'暂不可新建':'剩余 '+(settings.maxSpaces-spaces.length)+' 个名额'}</small>
    </div>
  </div>
}

export default function DemoAdminPanel({onClose}:{onClose:()=>void}){
  const [data,setData]=useState<DemoAdmin>()
  const [pending,setPending]=useState('load')
  const [error,setError]=useState('')
  const [stale,setStale]=useState(false)
  const [edits,setEdits]=useState<Values>({})
  const [scales,setScales]=useState<Scales>({})
  const [touched,setTouched]=useState<Set<Field>>(new Set())
  const [tab,setTab]=useState('settings')
  const linkInput=useRef<HTMLInputElement>(null)
  const form=useRef<HTMLFormElement>(null)
  const busy=!!pending
  const values=data&&calculate(data.settings,edits,scales)
  const dirty=!!values?.dirty
  const link=data?new URL(data.link,location.origin).href:''
  const enabled=data?.settings.enabled
  const spinner=<LoaderCircle size={16} className="spinning" aria-hidden/>

  useEffect(()=>{
    const controller=new AbortController()
    api<DemoAdmin>(endpoint,{signal:controller.signal}).then(result=>{
      if(!controller.signal.aborted)setData(result)
    }).catch(e=>{if(!controller.signal.aborted)setError(e.message)})
      .finally(()=>{if(!controller.signal.aborted)setPending('')})
    return ()=>controller.abort()
  },[])
  useEffect(()=>{
    if(!dirty)return
    const warn=(e:BeforeUnloadEvent)=>{e.preventDefault();e.returnValue=true}
    window.addEventListener('beforeunload',warn)
    return ()=>window.removeEventListener('beforeunload',warn)
  },[dirty])

  function reset(){
    setEdits({});setScales({});setTouched(new Set())
  }
  async function close(){
    if(busy&&pending!=='load')return
    if(!dirty||await confirmAction('未保存的额度修改将丢失。已经生效的开关和链接不受影响。','放弃修改'))onClose()
  }
  async function run(action:string,work:()=>Promise<void>){
    if(busy)return
    setPending(action);setError('')
    try{await work()}
    catch(e){
      const unknown=e instanceof ApiError&&e.status===0&&action!=='refresh'
      if(unknown||(e instanceof ApiError&&e.status===409))setStale(true)
      setError(unknown?'连接中断，操作结果未确认。请刷新后检查。':(e as Error).message)
    }finally{setPending('')}
  }
  async function refresh(){
    const next=await api<DemoAdmin>(endpoint)
    if(next.settings.revision!==data?.settings.revision){
      if(dirty&&!await confirmAction('服务器上的设置已变化。载入最新设置会丢弃当前未保存的额度修改。','载入最新设置')){
        setStale(true);setError('设置已变化，请先刷新并载入最新设置。');return
      }
      reset()
    }
    setData(next);setStale(false)
  }
  async function copy(){
    if(!enabled||busy||stale)return
    try{await navigator.clipboard.writeText(link);toast('已复制体验链接')}
    catch{
      linkInput.current?.focus();linkInput.current?.select()
      toast('浏览器不允许自动复制，请手动复制选中的链接','info')
    }
  }
  async function toggle(){
    if(!data||busy||stale)return
    if(enabled&&!await confirmAction('所有体验空间和它们的外链将立即暂停访问。空间会保留至原到期时间，暂停期间仍会计时。','暂停公开体验'))return
    if(!enabled&&dirty&&!await confirmAction('将按已保存的额度立即开放体验。下方尚未保存的修改不会生效。','开启公开体验'))return
    await run('toggle',async()=>{
      setData(await patch<DemoAdmin>(endpoint,{...data.settings,enabled:!enabled}))
      toast(enabled?'公开体验已暂停':'公开体验已开启')
    })
  }
  async function rotate(){
    if(!data||busy||stale||!await confirmAction('旧入口链接将立即失效。已创建的体验空间会保留，当前开放状态不变。','重置体验链接'))return
    await run('rotate',async()=>{
      setData(await post<DemoAdmin>(endpoint+'/rotate',{revision:data.settings.revision}))
      toast(enabled?'链接已重置，请重新复制后分享':'链接已重置，公开体验仍处于暂停状态')
    })
  }
  async function remove(space:Space){
    if(busy||space.closing||!await confirmAction('“'+space.name+'”于 '+date.format(space.createdAt)+' 创建的体验空间及其外链将立即停止访问。所有文件将排队永久清理，无法恢复。','关闭并清理'))return
    await run(space.teamId,async()=>{
      await del(endpoint+'/'+encodeURIComponent(space.teamId))
      setData(current=>current&&({...current,spaces:current.spaces.map(s=>s.teamId===space.teamId?{...s,closing:true}:s)}))
      toast('体验空间已关闭，正在等待清理')
      try{await refresh()}catch(e){setError('空间已关闭，列表刷新失败。'+(e as Error).message)}
    })
  }
  async function save(){
    if(!values||!dirty||busy||stale)return
    const invalid=keys.find(key=>values.errors[key])
    if(invalid){
      setTouched(new Set(keys))
      requestAnimationFrame(()=>form.current?.querySelector<HTMLInputElement>('[name="'+invalid+'"]')?.focus())
      return
    }
    await run('save',async()=>{
      setData(await patch<DemoAdmin>(endpoint,values.next));reset();toast('体验额度已保存')
    })
  }
  const reload=<Tip label="刷新设置与用量"><button className="icon-btn" aria-label="刷新设置与用量" disabled={busy} onClick={()=>run('refresh',refresh)}>
    {pending==='refresh'?spinner:<RefreshCw size={16}/>}</button></Tip>
  return <Modal title="公开体验管理" width={660} onClose={close} footer={<>
    <button className="btn" disabled={busy&&pending!=='load'} onClick={close}>关闭</button>
    {data&&tab==='settings'&&<button type="submit" form="da-settings" className="btn primary" disabled={busy||!dirty||stale}>{pending==='save'&&spinner}保存额度</button>}
  </>}>
    {!data&&busy&&<div className="row muted" role="status">{spinner}正在读取体验设置…</div>}
    {error&&<div className="da-error form-error" role="alert"><span>{error}</span><button className="btn" disabled={busy} onClick={()=>run('refresh',refresh)}>刷新</button></div>}
    {data&&values&&<Tabs.Root className="yg-demo-admin" value={tab} onValueChange={setTab}>
      <div className="da-pair">
        <Tabs.List className="da-tabs" aria-label="公开体验管理">
          <Tabs.Trigger value="settings">开放与额度{dirty&&<span title="未保存" aria-label="未保存" className="da-dot"/>}</Tabs.Trigger>
          <Tabs.Trigger value="spaces">体验空间 · {data.spaces.length}</Tabs.Trigger>
        </Tabs.List>
        {reload}
      </div>
      <Tabs.Content value="settings" className="da-content" forceMount>
        <Switch.Root className="da-switch" checked={enabled} aria-label="允许公开体验" disabled={busy||stale} onCheckedChange={toggle}>
          <span><strong>{enabled?'已开启公开体验':'公开体验已暂停'}</strong>
            <small>{enabled?data.readOnly?'访客共享只读样例，关闭后立即暂停所有体验访问。':'持有链接的访客可以创建独立空间，关闭后立即暂停所有体验访问。':'体验入口、已有空间及其外链均不可访问，到期时间不变。'}</small></span>
          {pending==='toggle'&&spinner}
          <span className="da-track"><Switch.Thumb className="da-thumb"/></span>
        </Switch.Root>
        <div className="da-link">
          <div className="da-url"><Link2 size={15}/><input ref={linkInput} readOnly aria-label="体验入口链接" value={link} onClick={e=>e.currentTarget.select()} disabled={!enabled||stale}/></div>
          <button className="btn" onClick={copy} disabled={!enabled||busy||stale}><Copy size={15}/>复制链接</button>
          {!publicDemo()&&<button className="btn" onClick={rotate} disabled={busy||stale}>{pending==='rotate'?spinner:<RotateCw size={15}/>}重置链接</button>}
        </div>
        {enabled&&<small className="da-note">{data.readOnly?'只读演示已停用短信和上传。以下额度仅适用于独立注册模式。':publicDemo()?'访客通过首页注册临时账号。每个账号独立体验，邀请已关闭，分享和收集仅供本人登录预览。':['localhost','127.0.0.1','[::1]'].includes(location.hostname)
          ?'当前链接仅限本机。可在无痕窗口试用，对外发送前请从公开域名进入并重新复制。'
          :'每位访客独立体验。要一起审同一份素材，请在空间内创建邀请或分享链接。'}</small>}
        <Usage data={data}/>
        <form id="da-settings" ref={form} onSubmit={e=>{e.preventDefault();void save()}} onKeyDown={e=>{if(e.key==='Enter'&&e.nativeEvent.isComposing)e.preventDefault()}}>
          {groups.map(group=><section key={group.title} className="da-group">
            <h3>{group.title}</h3>
            <div className="da-grid">{group.keys.map(key=>{
              const {label,max,unit}=fields[key]
              const message=touched.has(key)&&values.errors[key]
              const id='da-'+key
              const scale=scaleOf(data.settings,key,scales)
              return <div className="field" key={key}>
                <label htmlFor={id}>{label}</label>
                <div className="da-value">
                  <input id={id} name={key} className="input" inputMode={max?'numeric':'decimal'} disabled={busy}
                    value={values.display[key]} aria-invalid={!!message} aria-describedby={message?id+'-error':undefined}
                    onChange={e=>setEdits({...edits,[key]:e.currentTarget.value})}
                    onBlur={()=>setTouched(old=>new Set(old).add(key))}/>
                  {unit?<span>{unit}</span>:<Select placeholder={label+'单位'} disabled={busy} value={String(scale)} options={unitOptions}
                    onChange={v=>{setScales({...scales,[key]:Number(v)});setEdits({...edits,[key]:values.display[key]})}}/>}
                </div>
                {message&&<small className="form-error" id={id+'-error'}>{message}</small>}
              </div>
            })}</div>
            <small>{group.hint}</small>
          </section>)}
          <p>有效期仅适用于新建空间。其他限额保存后立即生效，已有文件不会被删除。</p>
        </form>
      </Tabs.Content>
      <Tabs.Content value="spaces" className="da-content" forceMount>
        <Usage data={data}/>
        <small>{enabled?'':'公开体验已暂停。'}空间到期后自动清理，清理完成后释放容量和名额。</small>
        {!data.spaces.length&&<div className="da-empty"><Users size={30}/><strong>还没有体验空间</strong><small>{enabled?'访客通过体验链接创建空间后会显示在这里。':'开启公开体验后，可复制入口链接邀请访客。'}</small></div>}
        {data.spaces.map(s=><div key={s.teamId} className="da-space">
          <div>
            <strong>{s.name}{s.phoneMasked?' · '+s.phoneMasked:''}</strong>
            <small>{date.format(s.createdAt)} 创建 · {date.format(s.expiresAt)} 到期</small>
            <small>已用 {size(s.bytes)} · 预留 {size(s.reserved)} · 共 {s.files+s.pendingFiles} 份{s.pendingFiles>0?'（含预留 '+s.pendingFiles+' 份）':''}</small>
          </div>
          {s.closing?<small>清理中</small>:<button className="btn" disabled={busy} aria-label={'关闭并清理 '+s.name+' 的体验空间'} onClick={()=>remove(s)}>
            {pending===s.teamId?spinner:<Trash2 size={15}/>}关闭并清理</button>}
        </div>)}
      </Tabs.Content>
    </Tabs.Root>}
  </Modal>
}
