import {useEffect, useRef, useState, type FormEvent} from 'react'
import {ChevronRight, Download, Eye, EyeOff, File, Film, FolderClosed, Image, Link2Off, LockKeyhole, Music2, RefreshCw} from 'lucide-react'
import type {PublicShare} from '../../shared/social.ts'
import type {Asset} from '../../shared/types.ts'
import {ApiError, api, post} from '../api.ts'
import Player from '../Player.tsx'
import {Logo, SourceLink, toast} from '../ui.tsx'
import {downloadZip} from '../download.ts'
import {expires, message} from './common.tsx'
import {Collection} from './Collection.tsx'

type SharedPage = PublicShare & {publicDemo?: boolean}

export function PublicPage({token}: {token: string}) {
  return <PublicGate key={token} token={token}/>
}

function PublicGate({token}: {token: string}) {
  const path = '/api/public/' + encodeURIComponent(token)
  const [data, setData] = useState<SharedPage>()
  const [code, setCode] = useState('')
  const [showCode, setShowCode] = useState(false)
  const [locked, setLocked] = useState(false)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(true)
  const [refreshError, setRefreshError] = useState('')
  const initial = useRef<Promise<PublicShare> | null>(null)
  const codeField = useRef<HTMLInputElement>(null)
  function failed(error: unknown, attempted: boolean) {
    const restricted = error instanceof ApiError && error.code === 'DEMO_SHARE_RESTRICTED'
    const passwordRequired = !restricted && error instanceof ApiError && error.status === 403
    setLocked(!restricted && (passwordRequired || attempted && !(error instanceof ApiError && [410, 404].includes(error.status))))
    setError(passwordRequired && !attempted ? '' : message(error))
    if (passwordRequired && attempted) codeField.current?.focus()
    setData(undefined)
  }
  useEffect(() => {
    let current = true
    initial.current ??= post<PublicShare>(path + '/open', {})
    void initial.current.then(result => {
      if (current) setData(result)
    }).catch(error => {
      if (current) failed(error, false)
    }).finally(() => {
      if (current) setBusy(false)
    })
    return () => { current = false }
  }, [path])
  async function open(event?: FormEvent) {
    event?.preventDefault()
    if (busy) return
    setBusy(true)
    setError('')
    setRefreshError('')
    try {
      const result = await post<PublicShare>(path + '/open', locked ? {password: code.trim()} : {})
      setCode('')
      setData(result)
    } catch (error) {
      failed(error, locked)
    } finally {
      setBusy(false)
    }
  }

  const fetching = useRef(false)
  const refresh = async () => {
    if (fetching.current) return
    fetching.current = true
    try {
      setData(await api<PublicShare>(path))
      setRefreshError('')
    } catch (e) {
      if (e instanceof ApiError && [403, 404, 410].includes(e.status)) failed(e, false)
      else setRefreshError(message(e))
    } finally {
      fetching.current = false
    }
  }
  useEffect(() => {
    if (data?.mode !== 'review') return
    const timer = setInterval(() => { if (!document.hidden) void refresh() }, 15000)
    return () => clearInterval(timer)
  }, [data?.mode, path])

  return <div className="sh-public">
    <header className="sh-top">
      <Logo/>
      <div className="sh-info">{data && <small>{data.publicDemo ? '仅限本体验空间' : data.mode === 'collect' ? '素材收集' : '分享审阅'} · {expires(data.expiresAt)}</small>}
        <SourceLink/>
      </div>
    </header>
    {data ? data.mode === 'collect' ? <Collection title={data.title} token={token} limit={data.maxFileBytes}/>
      : <PublicReview data={data} token={token} refresh={refresh} refreshError={refreshError}/> :
      locked ? <form className="sh-gate" onSubmit={open} onKeyDown={e => {
        if (e.key === 'Enter' && e.nativeEvent.isComposing) e.preventDefault()
      }}>
        <LockKeyhole size={30}/>
        <h1>请输入访问码</h1>
        <label className="field">
          <span>访问码</span>
          <span className="sh-password">
            <input className="input" ref={codeField} type={showCode ? 'text' : 'password'} autoComplete="off"
              autoFocus maxLength={64} required value={code} placeholder="向分享者获取"
              aria-invalid={Boolean(error)} aria-describedby={error ? 'sh-access-error' : undefined}
              onChange={e => { setCode(e.target.value); setError('') }}/>
          </span>
        </label>
        <button className="sh-reveal" type="button" onClick={() => setShowCode(!showCode)}>
          {showCode ? <EyeOff size={15}/> : <Eye size={15}/>}{showCode ? '隐藏' : '显示'}访问码
        </button>
        {error && <div id="sh-access-error" className="sh-error" role="alert">{error}</div>}
        <button type="submit" className="btn primary" disabled={busy}>{busy ? '正在验证…' : '打开链接'}</button>
      </form> : busy ? <div className="sh-gate sh-skeleton" aria-busy="true"><i/><i/></div>
      : <main className="sh-gate">
        <Link2Off size={30}/>
        <h1>无法打开链接</h1>
        <p role="alert">{error || '请联系分享者获取新链接'}</p>
        <button className="btn" type="button" onClick={() => void open()}><RefreshCw size={15}/>重试</button>
        <a href="/" className="sh-home">返回首页</a>
      </main>}
  </div>
}

function PublicReview({data, token, refresh, refreshError}: {
  data: PublicShare
  token: string
  refresh: () => Promise<void>
  refreshError: string
}) {
  const read = () => {
    const params = new URLSearchParams(location.search)
    return {
      folder: params.get('folder') || data.folderId,
      asset: params.get('asset') ?? (params.has('grid') ? null : data.assetId),
    }
  }
  const [view, setView] = useState(read)
  const [packing, setPacking] = useState(false)
  useEffect(() => {
    const pop = () => setView(read())
    window.addEventListener('popstate', pop)
    return () => window.removeEventListener('popstate', pop)
  }, [data.folderId, data.assetId])

  const current = data.folders.find(f => f.id === view.folder)
  const folderId = current?.id ?? data.folderId
  const folders = data.folders.filter(f => f.parentId === folderId)
  const assets = data.assets.filter(a => data.assetId || a.folderId === folderId)
  const playing = data.assets.find(a => a.id === view.asset)
  const position = assets.findIndex(a => a.id === view.asset)
  async function pack() {
    if (packing || !data.allowDownload || data.assetId) return
    setPacking(true)
    try {
      await downloadZip({share: token, folderIds: current ? [current.id] : undefined})
    } catch (error) {
      toast(message(error), 'error')
    } finally {
      setPacking(false)
    }
  }
  const crumbs = [{id: data.folderId, name: data.title}]
  let parent = current
  while (parent && !crumbs.some(c => c.id === parent?.id)) {
    crumbs.splice(1, 0, parent)
    const id = parent.parentId
    parent = data.folders.find(f => f.id === id)
  }
  function navigate(folder: string | null, asset: string | null = null, replace = false) {
    const next = new URL(location.href)
    next.search = ''
    if (folder && folder !== data.folderId) next.searchParams.set('folder', folder)
    if (asset) next.searchParams.set('asset', asset)
    if (data.assetId && !asset) next.searchParams.set('grid', '1')
    if (replace) history.replaceState(history.state, '', next)
    else history.pushState({shPlayer: !!asset}, '', next)
    setView({folder, asset})
  }
  function target(index: number) {
    if (position < 0 || !assets[index]) return
    const asset = assets[index]
    return {name: asset.name, open: () => navigate(folderId, asset.id, true)}
  }
  return <main className="sh-public-review">
    <nav aria-label="分享目录">
      {crumbs.map((c, i) => <span key={c.id ?? 'root'}>
        {i > 0 && <ChevronRight size={17}/>}
        {i === crumbs.length - 1 ? <h1>{c.name}</h1> : <button type="button" onClick={() => navigate(c.id)}>{c.name}</button>}
      </span>)}
    </nav>
    <div className="sh-split sh-public-tools">
      <p className="muted">{folders.length} 个文件夹 · {assets.length} 个文件
        {data.allVersions ? ' · 含历史版本' : ''}{data.allowComment ? ' · 可评论' : ''}
        {data.allowFeedback ? ' · 可反馈' : ''}{data.allowDownload ? ' · 可下载原件' : ''}</p>
      {data.allowDownload && !data.assetId && (folders.length > 0 || assets.length > 0) &&
        <button type="button" className="btn" onClick={pack} disabled={packing}>
          <Download size={16}/>{packing ? '正在准备…' : data.allVersions ? '打包下载目录最新版' : '打包下载此目录'}
        </button>}
    </div>
    {refreshError && <p role="alert" className="sh-failure">
      {refreshError}<button type="button" className="btn" onClick={refresh}>重试</button>
    </p>}
    {folders.length > 0 && <div className="sh-gallery">
      {folders.map(f => <button key={f.id} type="button" className="sh-folder" onClick={() => navigate(f.id)}>
        <FolderClosed size={24}/><strong>{f.name}</strong><ChevronRight size={16}/>
      </button>)}
    </div>}
    {assets.length > 0 && <div className="sh-gallery">
      {assets.map(asset => <button type="button" key={asset.id} className="sh-asset" onClick={() => navigate(folderId, asset.id)}>
        <Cover asset={asset} token={token} mark={data.watermark ? data.watermarkText : ''}/>
        <strong>{asset.name}</strong>
      </button>)}
    </div>}
    {!folders.length && !assets.length && <div className="sh-empty"><FolderClosed size={32}/>文件夹为空</div>}
    {playing && <Player key={playing.id} asset={playing} share={token} publicShare={data} canComment={data.allowComment}
      navigation={{previous: target(position - 1), next: target(position + 1)}}
      canDownload={data.allowDownload} onChange={refresh}
      onClose={() => history.state?.shPlayer ? history.back() : navigate(folderId, null, true)}/>}
  </main>
}

function Cover({asset, token, mark}: {asset: Asset, token: string, mark: string}) {
  const version = asset.versions[0]
  const [failed, setFailed] = useState('')
  const Icon = ({video: Film, audio: Music2, file: File, image: Image})[version?.kind ?? 'file']
  return <span className="sh-cover">
    {version?.status === 'ready' && version.kind !== 'file' && failed !== version.id ?
      <img alt="" loading="lazy" src={'/api/media/' + version.id + '/thumb?share=' + encodeURIComponent(token)}
        onError={() => setFailed(version.id)}/> : <Icon size={36}/>}
    {mark && <span className="sh-watermark">{mark}</span>}
    <small>{version?.status === 'ready' ? 'V' + version.number : version?.status === 'failed' ? '预览失败' : '处理中'}</small>
  </span>
}
