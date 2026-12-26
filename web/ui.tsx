import {type ReactNode,type ReactElement,useState,useEffect,useSyncExternalStore,useRef} from 'react'
import { ContextMenu, Dialog, DropdownMenu, Popover, Tooltip } from 'radix-ui'
import { Activity, Copy, Code2, Check, ChevronDown, X } from 'lucide-react'
import {chooseDiagnostics,diagnosticState,subscribeDiagnostics} from './diagnostics.ts'
import { Toaster,toast as notify } from 'sonner'

export function Logo({compact=false}:{compact?:boolean}){
  return <img className="brand" alt="帧阅 ZhenYue" width={compact?28:96} height={compact?28:33}
    src={compact?'/zhenyue-symbol.svg':'/zhenyue.svg'}/>
}
export function SourceLink(){
  const [open,setOpen]=useState(false)
  const state=useSyncExternalStore(subscribeDiagnostics,diagnosticState)
  const source=<a className="source-link" href="/open-source/" target="_blank" rel="noopener noreferrer" aria-label="源码与许可" title="源码与许可">
    <Code2 size={15}/><span>源码与许可</span>
  </a>
  if(!state.available)return source
  return <div className="diagnostic-links">{source}
    <button className="source-link" type="button" title="使用诊断" aria-label="使用诊断" onClick={()=>setOpen(true)}>
      <Activity size={15} color={state.enabled?'var(--accent)':undefined}/><span>使用诊断</span>
    </button>
    {open&&<Modal title="使用诊断" onClose={()=>setOpen(false)} footer={
      <button type="button" className={state.enabled?'btn':'btn primary'} disabled={state.busy}
        onClick={()=>void chooseDiagnostics(!state.enabled)}>{state.busy?'正在保存…':state.enabled?'关闭诊断':'同意并开启诊断'}</button>
    }>
      <div className="diagnostic-consent stack">
        <strong aria-live="polite">{state.enabled?'此浏览器已开启诊断':'此浏览器未开启诊断'}</strong>
        {state.support&&<div className="row">反馈码 <code>{state.support}</code>
          <button type="button" className="icon-btn" title="复制反馈码" aria-label="复制反馈码"
            onClick={async()=>{try{await navigator.clipboard.writeText(state.support!);toast('反馈码已复制')}
              catch{toast('请选中反馈码手动复制','info')}}}><Copy size={16}/></button>
        </div>}
        <p>本服务在本机汇总各类页面的打开次数。开启诊断后，还会向 ARGUS（argus.xiaoui.cn）发送随机访客标识、浏览器与系统版本、页面类别、操作和异常记录，供运营者排查问题。</p>
        <p>登录时使用随机编号关联账号。系统管理员可凭反馈码或账号查看诊断摘要。不会发送姓名、联系方式、素材、批注内容或分享链接。</p>
        <p>选择对本浏览器生效，包含之后登录的账号。诊断队列可能暂存在浏览器。可随时关闭，关闭后停止后续上报，已发送的记录由运营者管理。</p>
        {state.error&&<p className="diagnostic-error" role="alert">{state.error}</p>}
      </div>
    </Modal>}
  </div>
}
const media=window.matchMedia('(max-width:767px)')
function subscribe(fn:()=>void){media.addEventListener('change',fn);return ()=>media.removeEventListener('change',fn)}
export function useMobile(){return useSyncExternalStore(subscribe,()=>media.matches)}

type ModalProps={title:string;onClose:()=>void;children:ReactNode;footer?:ReactNode;width?:number;description?:string}
const sheets:{close:()=>void;marker:number}[]=[]
let popping=false
window.addEventListener('popstate',()=>{
  if(popping){popping=false;return}
  const top=sheets.at(-1)
  if(!top||top.marker===history.state?.sheet)return
  top.close()
  queueMicrotask(()=>{
    if(sheets.at(-1)===top)history.pushState({...history.state,sheet:top.marker},'')
  })
})
export function Modal({title,onClose,children,footer,width=450,description}:ModalProps){
  const mobile=useMobile()
  const close=useRef(onClose)
  close.current=onClose
  useEffect(()=>{
    if(!mobile)return
    const existing=history.state?.sheet
    const inherit=existing && !sheets.some(s=>s.marker===existing)
    const marker=inherit?existing:Math.random()
    const sheet={close:()=>close.current(),marker}
    sheets.push(sheet)
    if(!inherit)history.pushState({...history.state,sheet:marker},'')
    return ()=>{
      sheets.splice(sheets.indexOf(sheet),1)
      queueMicrotask(()=>{
        if(!popping&&history.state?.sheet===marker&&!sheets.some(s=>s.marker===marker)){
          popping=true
          history.back()
        }
      })
    }
  },[mobile])
  return <Dialog.Root open onOpenChange={open=>{if(!open)onClose()}}>
    <Dialog.Portal>
      <Dialog.Overlay className="ui-shade">
        <Dialog.Content className="ui-dialog" style={{width}} {...(!description?{'aria-describedby':undefined}:{})}
          onPointerDownOutside={e=>{if(footer)e.preventDefault()}}>
          <div className="ui-dialog-head"><Dialog.Title>{title}</Dialog.Title>
            <Dialog.Close asChild><button className="icon-btn" type="button" aria-label="关闭" title="关闭"><X size={18}/></button></Dialog.Close>
          </div>
          <div className="ui-dialog-body">
            {description&&<Dialog.Description className="muted">{description}</Dialog.Description>}
            {children}
          </div>
          {footer&&<div className="ui-dialog-foot">{footer}</div>}
        </Dialog.Content>
      </Dialog.Overlay>
    </Dialog.Portal>
  </Dialog.Root>
}
export function toast(message:string,kind:'error'|'success'|'info'='success'){
  notify[kind](message,{id:message,duration:kind==='error'?6400:3000})
}
type Confirmation={message:string;title:string;done:(value:boolean)=>void}
export function confirmAction(message:string,title='确认操作'){
  return new Promise<boolean>(done=>window.dispatchEvent(new CustomEvent('yg-confirm',{detail:{message,title,done}})))
}
export function Feedback(){
  const [confirm,setConfirm]=useState<Confirmation>()
  useEffect(()=>{
    const handle=(e:Event)=>setConfirm((e as CustomEvent<Confirmation>).detail)
    window.addEventListener('yg-confirm',handle)
    return ()=>window.removeEventListener('yg-confirm',handle)
  },[])
  const finish=(ok:boolean)=>{confirm?.done(ok);setConfirm(undefined)}
  return <><Toaster theme="dark" position="top-center" offset={45} closeButton/>
    {confirm&&<Modal title={confirm.title} onClose={()=>finish(false)} width={390} footer={<>
      <button type="button" className="btn" autoFocus onClick={()=>finish(false)}>取消</button>
      <button type="button" className="btn danger" onClick={()=>finish(true)}>{confirm.title.replace(/[？?]$/,'').length>7?'确认':confirm.title.replace(/[？?]$/,'')}</button>
    </>}><div className="ui-warning">{confirm.message}</div></Modal>}</>
}
export function Tip({label,children}:{label:string;children:ReactElement}){
  if(media.matches)return children
  return <Tooltip.Root delayDuration={350}><Tooltip.Trigger asChild>{children}</Tooltip.Trigger>
    <Tooltip.Portal><Tooltip.Content className="ui-tip" sideOffset={6}>{label}</Tooltip.Content></Tooltip.Portal></Tooltip.Root>
}
type Option={label:string;icon?:ReactNode;onClick:()=>void;danger?:boolean;disabled?:boolean}
export function ContextActions({children,items}:{children:ReactElement;items:Option[]}){
  if(!items.length)return children
  return <ContextMenu.Root><ContextMenu.Trigger asChild>{children}</ContextMenu.Trigger>
    <ContextMenu.Portal><ContextMenu.Content className="ui-menu" collisionPadding={10}>
      {items.map((item,i)=><ContextMenu.Item key={i} className={'ui-item'+(item.danger?' danger':'')}
        disabled={item.disabled} onSelect={item.onClick}>{item.icon}<span>{item.label}</span></ContextMenu.Item>)}
    </ContextMenu.Content></ContextMenu.Portal>
  </ContextMenu.Root>
}
export function Menu({trigger,items}:{trigger:ReactElement;items:Option[]}){
  const mobile=useMobile()
  const [open,setOpen]=useState(false)
  const choices=items.map((item,i)=>{
    const props={className:'ui-item'+(item.danger?' danger':''),disabled:item.disabled}
    const label=<>{item.icon}<span>{item.label}</span></>
    return mobile?<button type="button" {...props} key={i} onClick={()=>{setOpen(false);item.onClick()}}>{label}</button>:
      <DropdownMenu.Item key={i} {...props} onSelect={item.onClick}>{label}</DropdownMenu.Item>
  })
  if(mobile)return <Dialog.Root open={open} onOpenChange={setOpen}><Dialog.Trigger asChild>{trigger}</Dialog.Trigger>
    <Dialog.Portal><Dialog.Overlay className="ui-shade">
      <Dialog.Content className="ui-dialog ui-sheet" aria-describedby={undefined}>
        <Dialog.Title className="sr-only">更多操作</Dialog.Title><div>{choices}</div>
        <Dialog.Close asChild><button className="btn">取消</button></Dialog.Close>
      </Dialog.Content></Dialog.Overlay></Dialog.Portal></Dialog.Root>
  return <DropdownMenu.Root><DropdownMenu.Trigger asChild>{trigger}</DropdownMenu.Trigger>
    <DropdownMenu.Portal><DropdownMenu.Content className="ui-menu" sideOffset={6} collisionPadding={10} align="end">
      {choices}
    </DropdownMenu.Content></DropdownMenu.Portal></DropdownMenu.Root>
}
type Choice={value:string;label:string}
type SelectProps={value:string;onChange:(v:string)=>void;options:Choice[];disabled?:boolean;placeholder?:string}
export function Select({value,onChange,options,disabled,placeholder}:SelectProps){
  const [open,setOpen]=useState(false),[q,setQ]=useState('')
  const mobile=useMobile()
  const text=options.find(o=>o.value===value)?.label||placeholder||'请选择'
  const trigger=<button className="input ui-select" type="button" disabled={disabled}><span>{text}</span><ChevronDown size={16}/></button>
  const matches=options.filter(o=>o.label.toLowerCase().includes(q.toLowerCase()))
  const content=<>{options.length>15&&<input type="search" className="input" aria-label="搜索选项" placeholder="搜索" value={q} onChange={e=>setQ(e.target.value)}/>}
    {!matches.length&&<p className="muted">没有匹配的选项</p>}
    {matches.map(o=><button type="button" key={o.value} className="ui-item" aria-pressed={value===o.value}
      onClick={()=>{onChange(o.value);setOpen(false);setQ('')}}><span>{o.label}</span>{value===o.value&&<Check size={15}/>}</button>)}</>
  if(mobile)return <><button className="input ui-select" type="button" disabled={disabled} onClick={()=>setOpen(true)}>{text}<ChevronDown size={16}/></button>
    {open&&<Modal title={placeholder||'请选择'} onClose={()=>setOpen(false)}>{content}</Modal>}</>
  return <Popover.Root open={open} onOpenChange={v=>{setOpen(v);setQ('')}} modal>
    <Popover.Trigger asChild>{trigger}</Popover.Trigger><Popover.Portal>
      <Popover.Content className="ui-menu ui-options" sideOffset={5} collisionPadding={10}>{content}</Popover.Content>
    </Popover.Portal></Popover.Root>
}
