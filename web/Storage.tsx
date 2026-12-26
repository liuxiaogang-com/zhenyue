import {useEffect, useId, useRef, useState} from 'react'
import {RadioGroup, Tabs} from 'radix-ui'
import {Check, CirclePlay, Cloud, Database, Eye, EyeOff, HardDrive, LoaderCircle, RefreshCw, Server, ShieldCheck} from 'lucide-react'
import {api, ApiError, post} from './api.ts'
import {Modal, Select, Tip, confirmAction, toast} from './ui.tsx'
import {message, useLeaveWarning} from './sharing/common.tsx'
import './storage.css'

type Provider = 'local' | 's3' | 'oss' | 'cos'
type Bucket = {id: string; kind: Provider; region: string; bucket: string; endpoint: string; pathStyle: boolean}
type Application = {id: string; appId: number; signed: boolean}
type Policy = {
  storageId: string; vodId: string | null; buckets: Bucket[]; applications: Application[]
  heights: number[]; vodHeights: number[]; revision: number; allowHttp: boolean
}
type Jobs = {
  counts: {state: string; n: number}[]
  failures: {versionId: string; taskId: string | null; fileId: string | null; failure: string}[]
}
type FieldName = 'region' | 'bucket' | 'endpoint' | 'access' | 'secret' | 'appId' | 'playbackKey'
type Draft = Partial<Record<FieldName, string>> & {pathStyle?: boolean}
type Tab = 'source' | 'quality' | 'jobs'
const path = '/api/admin/storage'
const providers = {
  local: {label:'本机磁盘', icon:HardDrive, region:'', bucket:''},
  cos: {label:'腾讯云 COS', icon:Cloud, region:'ap-beijing', bucket:'studio-1250000000'},
  oss: {label:'阿里云 OSS', icon:Database, region:'cn-hangzhou', bucket:'studio-review'},
  s3: {label:'S3 兼容', icon:Server, region:'us-east-1', bucket:'studio-review'}
}

function Field({name, label, value, onChange, error, optional, hint, password, onCheck}: {
  name: FieldName; label: string; value?: string; onChange: (value:string) => void; error: string
  hint?: string; optional?: boolean; password?: boolean; onCheck: () => void
}) {
  const [visible, show] = useState(false)
  const field = useId()
  return <div className="field yg-st-field">
    <label htmlFor={field}>{label}{optional && <small>选填</small>}</label>
    <div>
      <input className="input" type={password && !visible ? 'password' : name === 'endpoint' ? 'url' : 'text'}
        autoComplete={password ? 'new-password' : 'off'} spellCheck={false} autoCapitalize="none"
        inputMode={name === 'appId' ? 'numeric' : undefined} id={field} name={name} placeholder={hint}
        value={value || ''} onChange={e => onChange(e.target.value)} onBlur={onCheck} aria-required={!optional}
        aria-invalid={!!error} aria-describedby={error ? field + '-error' : undefined} />
      {password && <Tip label={(visible ? '隐藏' : '显示') + label}><button type="button" className="icon-btn" onClick={() => show(!visible)}
        aria-label={(visible ? '隐藏' : '显示') + label}>
        {visible ? <EyeOff size={16}/> : <Eye size={16}/>}
      </button></Tip>}
    </div>
    {error && <span className="yg-st-alert" id={field + '-error'}>{error}</span>}
  </div>
}

function Levels({selected, update, label}: {selected:number[]; update:(list:number[])=>void; label:string}) {
  return <div role="group" className="yg-st-levels" aria-label={label}>
    {[360,540,720,1080].map(h => <button key={h} type="button" aria-pressed={selected.includes(h)}
      onClick={() => update(selected.includes(h) ? selected.filter(n => n !== h) : [...selected,h])}>
      {selected.includes(h) && <Check size={14}/>}{h}p
    </button>)}
  </div>
}

function VodJobs() {
  const [jobs, setJobs] = useState<Jobs>()
  const [failure, setFailure] = useState('')
  const [busy, setBusy] = useState('')
  const [request, refresh] = useState(0)
  const lock = useRef(false)
  useEffect(() => {
    const controller = new AbortController()
    let loading = false
    async function load() {
      if (loading || document.hidden) return
      loading = true
      try {
        const data = await api<Jobs>(path + '/jobs', {signal: controller.signal})
        setJobs(data)
        setFailure('')
      } catch (e) {
        if (!controller.signal.aborted) setFailure(message(e))
      } finally { loading = false }
    }
    void load()
    const timer = setInterval(load, 15000)
    return () => {controller.abort(); clearInterval(timer)}
  }, [request])
  async function retry(job: Jobs['failures'][number]) {
    if (lock.current) return
    lock.current = true
    try {
      if (!job.taskId && !await confirmAction('请先在云点播控制台核对处理记录。再次上传或提交转码可能产生重复费用。','重新提交云端任务？')) return
      setBusy(job.versionId)
      await post(path + '/jobs/' + job.versionId + '/retry')
      toast('已重新加入点播队列','success')
      refresh(n => n + 1)
    } catch (e) { setFailure(message(e)) }
    finally { lock.current = false; setBusy('') }
  }
  const count = (state:string) => jobs?.counts.find(c => c.state === state)?.n ?? 0
  const pending = ['upload','submit','sending','poll'].reduce((n,state) => n + count(state), 0)
  return <div className="yg-st-section">
    {failure && <p className="yg-st-alert" role="alert">{failure}
      <button type="button" className="btn" onClick={() => refresh(n => n + 1)}>刷新</button></p>}
    {!jobs && !failure && <Skeleton/>}
    {jobs && (jobs.counts.length ? <>
      <p>处理中 {pending}　已完成 {count('ready')}　失败 {count('failed')}</p>
      <p className="muted">点播任务每 15 秒更新。云端处理失败时仍可查看已生成的本机预览。</p>
      {jobs.failures.map(job => <div key={job.versionId} className="yg-st-job">
        <div>{job.failure}<small>版本 {job.versionId.slice(0,8)}{job.fileId && ' · FileId ' + job.fileId}</small></div>
        <button type="button" className="btn" disabled={!!busy} onClick={() => void retry(job)}>
          {busy === job.versionId && <LoaderCircle className="yg-st-spin" size={14}/>}{job.taskId ? '重新查询' : '重试'}
        </button>
      </div>)}
      {count('failed') > jobs.failures.length && <small>仅显示最近 20 条失败记录</small>}
    </> : <div className="yg-st-empty"><CirclePlay size={26}/>暂无云点播任务</div>)}
  </div>
}

function Skeleton() {
  return <div aria-busy="true" aria-label="加载中" className="yg-st-skeleton"><i/><i/><i/></div>
}

export default function Storage({onClose}: {onClose:()=>void}) {
  const [config, setConfig] = useState<Policy>()
  const [heights, setHeights] = useState<number[]>([])
  const [vodHeights, setVodHeights] = useState<number[]>([])
  const [storage, setStorage] = useState('local')
  const [vod, setVod] = useState('')
  const [request, reload] = useState(0)
  const [failure, setFailure] = useState('')
  useEffect(() => {
    const controller = new AbortController()
    setFailure('')
    api<Policy>(path, {signal:controller.signal}).then(data => {
      setConfig(data)
      setHeights(data.heights)
      setVodHeights(data.vodHeights)
      setStorage(data.storageId)
      setVod(data.vodId || '')
    }).catch(e => {
      if (!controller.signal.aborted) setFailure(message(e))
    })
    return () => controller.abort()
  }, [request])
  const [tab, setTab] = useState<Tab>('source')
  const [drafts, setDrafts] = useState<Record<string, Draft>>({})
  const [touched, setTouched] = useState<Record<string,boolean>>({})
  const [busy, setBusy] = useState(false)
  const lock = useRef(false)
  const asking = useRef(false)
  const formId = useId()
  const dirty = !!config && (storage !== config.storageId || vod !== (config.vodId || '') || heights !== config.heights ||
    vodHeights !== config.vodHeights || !!Object.keys(drafts).length)
  useLeaveWarning(dirty)
  if (!config) return <Modal title="存储与转码" onClose={onClose} width={610}>
    {failure ? <div className="yg-st-empty" role="alert">{failure}
      <button className="btn" type="button" onClick={() => reload(n=>n+1)}><RefreshCw size={15}/>重试</button>
    </div> : <Skeleton/>}
  </Modal>
  const initial = config
  const current = initial.buckets.find(b => b.id === storage)
  const cloud = initial.applications.find(a => a.id === vod)
  const kind: Provider = current?.kind || (storage as Provider)
  const info = providers[kind]
  const matching = initial.buckets.filter(b => b.kind === kind)
  const local = kind === 'local'
  const s3 = kind === 's3'

  async function close() {
    if (lock.current || asking.current) return
    asking.current = true
    try {
      if (!dirty || await confirmAction('尚未保存的存储位置和转码设置将丢失。','放弃修改？')) onClose()
    } finally { asking.current = false }
  }
  function edit(id:string, data:Draft) {
    setFailure('')
    setDrafts(prev => ({...prev, [id]:{...prev[id],...data}}))
  }
  function validation(id:string, field:FieldName, optional=false) {
    const draft = drafts[id] ?? {}
    const value = draft[field]?.trim() || ''
    if (!value) {
      if (field === 'access' && draft.secret) return '请同时填写密钥 ID'
      if (field === 'secret' && draft.access) return '请同时填写密钥'
      return optional ? '' : '此项必填'
    }
    if (field === 'region' && !/^[a-z0-9][a-z0-9-]+$/.test(value)) return '请使用地域代码'
    if (field === 'bucket' && kind === 'cos' && !/-\d+$/.test(value)) return '请包含数字 APPID 后缀'
    if (field === 'appId' && !/^[1-9]\d*$/.test(value)) return '请填写数字应用 ID'
    if (field === 'endpoint') {
      try {
        const url = new URL(value)
        if (url.protocol !== 'https:' && !(initial.allowHttp && url.protocol === 'http:')) return '请使用 HTTPS 地址'
        if (url.search || url.hash || url.pathname !== '/' || url.username || url.password) return '地址仅包含协议、主机和端口'
      } catch { return '请填写有效的网址' }
    }
    return ''
  }
  function field(id:string, name:FieldName, label:string, hint?:string, optional=false, password=false) {
    return <Field key={id+name} {...{name,label,hint,optional,password}} value={drafts[id]?.[name]}
      error={touched[id+name] || touched.all ? validation(id,name,optional) : ''}
      onCheck={() => setTouched(prev => ({...prev,[id+name]:true}))} onChange={value => edit(id,{[name]:value})}/>
  }
  function keys(id:string, saved:boolean, tencent:boolean) {
    return <>
      {saved && <small>凭据已加密保存。更新时请同时填写两项，留空沿用原凭据。</small>}
      <div className="yg-st-pair">
        {field(id,'access',tencent ? 'SecretId' : 'Access Key ID',undefined,saved)}
        {field(id,'secret',tencent ? 'SecretKey' : 'Access Key Secret',undefined,saved,true)}
      </div>
    </>
  }
  function invalid(id:string, saved:boolean, fields:FieldName[]) {
    return (!saved && fields.some(f => validation(id,f))) || validation(id,'access',saved) || validation(id,'secret',saved)
  }
  async function save() {
    if (lock.current) return
    setFailure('')
    setTouched({all:true})
    const badSource = !local && (invalid(storage,!!current,['bucket','region']) ||
      (!current && s3 && validation(storage,'endpoint',true)))
    const badCloud = vod && invalid(vod,!!cloud,['appId'])
    if (badSource || badCloud) {
      setTab(badSource ? 'source' : 'quality')
      requestAnimationFrame(() => document.getElementById(formId)?.querySelector<HTMLInputElement>('[aria-invalid=true]')?.focus())
      return
    }
    if (vod && !vodHeights.length) {
      setTab('quality')
      setFailure('请至少选择一种点播清晰度')
      return
    }
    lock.current = true
    setBusy(true)
    try {
      await post(path, {
        revision:initial.revision, heights, vodHeights,
        bucket:{id:local || current ? storage : 'new',kind,...drafts[storage]},
        vod:{id:vod,...drafts[vod]}
      })
      toast('已保存存储与转码设置','success')
      onClose()
    } catch (e) {
      setFailure(e instanceof ApiError && e.status === 0 ?
        '连接中断，保存结果未确认。请重新打开设置查看。' : message(e))
    } finally { lock.current = false; setBusy(false) }
  }

  return <Modal title="存储与转码" onClose={() => void close()} width={610} footer={<>
    <button type="button" className="btn" disabled={busy} onClick={() => void close()}>取消</button>
    <button className="btn primary" type="submit" form={formId} disabled={busy}>
      {busy && <LoaderCircle size={15} className="yg-st-spin"/>}{local && !vod ? '保存设置' : '校验并保存'}
    </button>
  </>}>
    <form className="yg-st" noValidate id={formId} onSubmit={e => {e.preventDefault(); void save()}}
      onKeyDown={e => { if (e.key === 'Enter' && e.nativeEvent.isComposing) e.preventDefault() }}>
      <fieldset disabled={busy}>
        <Tabs.Root value={tab} onValueChange={value => setTab(value as Tab)}>
          <Tabs.List className="yg-st-tabs" aria-label="存储设置">
            <Tabs.Trigger value="source">存储位置</Tabs.Trigger>
            <Tabs.Trigger value="quality">自动转码</Tabs.Trigger>
            <Tabs.Trigger value="jobs">点播任务</Tabs.Trigger>
          </Tabs.List>
          <Tabs.Content value="source" className="yg-st-section">
            <RadioGroup.Root className="yg-st-provider" aria-label="新上传文件的存储位置" value={kind}
              onValueChange={k => {setStorage(initial.buckets.find(b => b.kind === k)?.id || k); setFailure('')}}>
              {Object.entries(providers).map(([k,{label,icon:Icon}]) => <RadioGroup.Item key={k} value={k}>
                <Icon size={19}/>{label}<RadioGroup.Indicator><Check size={13}/></RadioGroup.Indicator>
              </RadioGroup.Item>)}
            </RadioGroup.Root>
            <p className="muted">适用于所有团队的新上传。已有素材和预览仍在原位置，请保留原存储和访问权限。</p>
            {local ? <div className="yg-st-local">
              <HardDrive size={20}/><div><strong>服务器数据目录</strong>
                <small>原件和预览写入持久化目录下的 media 文件夹，可挂载 NAS 数据卷。</small></div>
            </div> : <>
              {!!matching.length && <div className="field"><span>存储配置</span>
                <Select value={storage} onChange={setStorage} options={[
                  ...matching.map(b => ({label:b.bucket + ' · ' + b.region,value:b.id})),
                  {value:kind,label:'添加其他存储桶'}
                ]}/></div>}
              {!current && <>
                <div className="yg-st-pair">
                  {field(storage,'bucket','存储桶',info.bucket)}
                  {field(storage,'region','地域',info.region)}
                </div>
                {s3 && <>
                  {field(storage,'endpoint','服务地址','https://s3.example.com',true)}
                  <label className="yg-st-check">
                    <input type="checkbox" checked={!!drafts[storage]?.pathStyle}
                      onChange={e => edit(storage,{pathStyle:e.target.checked})}/>使用路径风格访问
                  </label>
                  <small>使用 AWS S3 可留空服务地址。MinIO 等自建服务通常使用路径风格。</small>
                </>}
              </>}
              {current?.endpoint && <small>{current.endpoint}{current.pathStyle && ' · 路径风格'}</small>}
              {keys(storage,!!current,kind === 'cos')}
              <small>请使用私有桶。保存时会在 yingge/check/ 写入、读取并删除约 5 MB 测试对象，可能产生费用。</small>
            </>}
          </Tabs.Content>
          <Tabs.Content value="quality" className="yg-st-section">
            <strong>本机 FFmpeg</strong>
            <Levels label="本机清晰度" selected={heights} update={setHeights}/>
            <small>短边不会超出原片。全部取消时仍生成最高 1080p 的单档预览，便于浏览器播放。</small>
            <label className="yg-st-check">
              <input type="checkbox" checked={!!vod}
                onChange={e => setVod(e.target.checked ? initial.vodId || initial.applications[0]?.id || 'new' : '')}/>
              同时启用腾讯云点播
            </label>
            <small>开启后，所有团队新上传的视频原件都会另传至云点播标准版。转码、存储和流量由腾讯云计费。关闭后已有副本和排队任务保留。</small>
            {vod && <>
              {!!initial.applications.length && <div className="field"><span>点播应用</span>
                <Select value={vod} onChange={setVod} options={[
                  ...initial.applications.map(a => ({value:a.id,label:'AppID ' + a.appId})),
                  {value:'new',label:'添加其他应用'}
                ]}/></div>}
              {!cloud && field(vod,'appId','应用 ID','SubAppId')}
              {keys(vod,!!cloud,true)}
              {field(vod,'playbackKey','Key 防盗链密钥',cloud?.signed ? '已配置，留空沿用原密钥' : '与点播默认分发域名设置一致',true,true)}
              <small>请启用 HTTPS 和 Key 防盗链。未启用防盗链时，持有云端地址的人可绕过团队权限访问。</small>
              <strong>云点播清晰度</strong>
              <Levels label="云端清晰度" selected={vodHeights} update={h => {setVodHeights(h); setFailure('')}}/>
            </>}
          </Tabs.Content>
          <Tabs.Content value="jobs"><VodJobs/></Tabs.Content>
        </Tabs.Root>
      </fieldset>
      {failure && <p role="alert" className="yg-st-alert">{failure}</p>}
      {busy && <p role="status" className="yg-st-status"><ShieldCheck size={16}/>正在校验并保存，请稍候…</p>}
    </form>
  </Modal>
}
