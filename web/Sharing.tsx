import {useState} from 'react'
import {ArrowUpRight, ChevronRight, Clock3, FileCheck2, FolderInput, Link2, LockKeyhole} from 'lucide-react'
import {defaultAccess, type Asset, type Folder, type Project, type Team, type User} from '../shared/types.ts'
import type {ApprovalItem, ShareLink} from '../shared/social.ts'
import {Group, Rows, dateTime, expires, useParam, useRows} from './sharing/common.tsx'
import {LinkDetails, LinkEditor, active, status} from './sharing/Link.tsx'
import {Modal,toast} from './ui.tsx'
import './sharing.css'
export {PublicPage} from './sharing/Public.tsx'

type DialogProps = {
  team: Team
  project: Project
  asset?: Asset
  versionId?: string
  folder?: Folder
  mode: 'share' | 'collect'
  onClose: () => void
}

function PreviewShare({title,projectId,assetId,folderId,versionId,collect,onClose}: {
  title:string; projectId:string; assetId?:string|null; folderId?:string|null; versionId?:string|null
  collect?:boolean; onClose:()=>void
}) {
  const [copied,setCopied] = useState(false)
  const url = new URL('/', location.origin)
  url.searchParams.set('page','project')
  url.searchParams.set('project',projectId)
  if (folderId) url.searchParams.set('folder',folderId)
  if (assetId) url.searchParams.set('asset',assetId)
  if (versionId) url.searchParams.set('version',versionId)
  async function copy() {
    try {
      await navigator.clipboard.writeText(url.href)
      setCopied(true)
      toast('分享链接已复制，可直接发给朋友','success')
    } catch { toast('浏览器未允许复制，请选中链接手动复制','error') }
  }
  return <Modal title={collect?'收集文件夹预览':'分享样例'} onClose={onClose} footer={<>
    <button className="btn" onClick={onClose}>关闭</button>
    <button className="btn primary" onClick={copy}><Link2 size={16}/>{copied?'已复制':'复制分享链接'}</button>
  </>}>
    <div className="stack">
      <strong>{title}</strong>
      <p className="muted">{collect?'收件人可以浏览交片目录，演示站不接收上传。':'对方用首页已填好的演示账号进入，就能直接查看这份样例。'}</p>
      <input className="input" aria-label="样例分享链接" readOnly value={url.href} onFocus={e=>e.currentTarget.select()}/>
      <small className="muted">链接指向公开的只读演示空间，其他样例也可浏览。</small>
    </div>
  </Modal>
}

export function ShareDialog({team, project, asset, versionId, folder, mode, onClose}: DialogProps) {
  const [saved, setSaved] = useState<{link: ShareLink, code: string}>()
  if (team.readOnly) return <PreviewShare title={asset?.name??folder?.name??project.name} projectId={project.id}
    assetId={asset?.id} folderId={folder?.id} versionId={versionId} onClose={onClose}/>
  const access = asset?.access ?? project.access ?? defaultAccess(team.role, team.external)
  if (!access.share || (mode === 'collect' && !access.upload)) return null
  if (saved) return <LinkDetails {...saved} created onClose={onClose}/>
  return <LinkEditor teamId={team.id} trial={team.trial} currentVersionId={versionId} source={{
    projectId: project.id,
    targetName: asset?.name ?? folder?.name ?? project.name,
    assetId: asset?.id ?? null,
    folderId: !asset && folder ? folder.id : null,
    canShareHistory: access.history,
    versions: access.history && asset ? asset.versions : [],
    mode: mode === 'share' ? 'review' : 'collect',
  }} onClose={onClose} onSaved={(link, code) => setSaved({link, code})}/>
}

type OpenAsset = (assetId: string, versionId?: string) => void
type CenterProps = {team: Team, user: User, onBrowse?: () => void, onOpen?: OpenAsset}

function Browse({onBrowse}: Pick<CenterProps, 'onBrowse'>) {
  return onBrowse && <button type="button" className="btn" onClick={onBrowse}>浏览项目<ArrowUpRight size={15}/></button>
}

export function ShareCenter(props: CenterProps) {
  if (props.team.external) return <div className="sh-empty">仅团队内部成员可管理分享链接。</div>
  return <ShareRows key={props.team.id} {...props}/>
}

function ShareRows({team, user, onBrowse, onOpen}: CenterProps) {
  const {rows, error, reload, replace} = useRows<ShareLink>('/api/teams/' + team.id + '/shares')
  const [tab, change] = useParam('shLinks', 'all')
  const [details, setDetails] = useState<{link: ShareLink, code?: string, editing?: boolean}>()
  const feedback = rows?.flatMap(link => link.feedback.map(item => ({link, item})))
    .sort((a,b) => b.item.createdAt - a.item.createdAt)
  const showFeedback = tab === 'feedback'
  const displayed = details && rows?.find(link => link.id === details.link.id)
  const filtered = rows?.filter(row => {
    if (tab === 'disabled') return !active(row)
    if (tab === 'review' || tab === 'collect') return row.mode === tab && active(row)
    return true
  })
  const close = () => setDetails(undefined)
  return <section className="sh-center">
    <h1 className="page-title">分享与收集</h1>
    {team.readOnly ? <p className="sh-note">以下为示例记录。点开后可复制只读链接，接收方可以浏览样例，不能上传或提交反馈。</p>
      : user.trial?.publicDemo && <p className="sh-note">演示站的链接仅限本体验空间已登录的成员使用，无法发给其他人审阅或收集素材。</p>}
    <Group value={tab} label="链接类型" onChange={change}
      items={[['all', '全部'], ['review', '审阅中'], ['collect', '收集中'], ['feedback', '访客反馈'], ['disabled', '已失效']]}/>
    {showFeedback ? <Rows error={error} loading={!rows} retry={reload} empty={!feedback?.length && <>
      <p>还没有访客反馈</p>
      <small>创建或编辑审阅链接时，勾选「允许提交审阅结论」。</small>
      <button type="button" className="btn" onClick={() => change('all')}>查看全部链接</button>
    </>}>
      {feedback?.map(({item, link}) => <article className="sh-feedback-row" key={item.id}>
        <div className="sh-feedback">
          <div className="sh-inline">
            <strong>{item.assetName} · V{item.versionNumber}</strong>
            <span className={'sh-decision ' + item.decision}>{item.decision === 'changes' ? '需修改' : '已通过'}</span>
          </div>
          <small>{item.guestName}{item.visitorCode && ' · ' + item.visitorCode} · {dateTime(item.createdAt)} · {link.title}</small>
          {item.note && <p>{item.note}</p>}
        </div>
        <div className="sh-inline">
          <button type="button" className="btn" onClick={() => setDetails({link})}>链接详情</button>
          {onOpen && !link.unavailable && <button type="button" className="btn" onClick={() => onOpen(item.assetId, item.versionId)}>
            查看版本<ArrowUpRight size={15}/>
          </button>}
        </div>
      </article>)}
    </Rows> : <Rows error={error} loading={!rows} retry={reload} empty={!filtered?.length && (rows?.length ?
      <><p>没有符合条件的链接</p><button type="button" className="btn" onClick={() => change('all')}>查看全部</button></>
      : <><p>还没有链接</p><small>在项目中分享文件，或选择文件夹收集素材。</small><Browse onBrowse={onBrowse}/></>)}>
      {filtered?.map(link => {
        const collect = link.mode === 'collect'
        const enabled = active(link)
        return <button className="sh-item" type="button" key={link.id} onClick={() => setDetails({link})}>
          <span className={'sh-mark ' + (!enabled ? 'inactive' : collect ? 'collect' : 'review')}>
            {collect ? <FolderInput size={21}/> : <Link2 size={21}/>}
          </span>
          <span className="sh-main">
            <span className="sh-name">
              <strong>{link.title}</strong>
              {link.protected && <LockKeyhole aria-label="设有访问码" size={14}/>}
            </span>
            <small>{link.projectName}{link.versionNumber ? ' · 固定 V' + link.versionNumber : link.allVersions ? ' · 全部版本' : ''}
              {link.feedback.length ? ' · ' + link.feedback.length + ' 条反馈' : ' · ' + link.creatorName + ' 创建'}</small>
          </span>
          <span className="sh-counter">
            <span>{link.visits} 次访问</span>
            <small>{collect ? link.uploads + ' 个上传' : link.downloads + ' 次下载'}</small>
          </span>
          <span className="sh-flags">
            <span className={enabled ? 'sh-live' : 'muted'}>{status(link)}</span>
            <small>{link.revoked ? dateTime(link.createdAt) + ' 创建' : expires(link.expiresAt)}</small>
          </span>
          <ChevronRight className="muted" size={17}/>
        </button>
      })}
    </Rows>}
    {details && displayed && (team.readOnly ? <PreviewShare {...displayed} collect={displayed.mode==='collect'} onClose={close}/>
      : details.editing && displayed.canManage ? <LinkEditor source={details.link} teamId={team.id} trial={team.trial}
      onClose={() => setDetails({...details, editing: false})}
      onSaved={(link, code) => {
        replace(row => row.id === link.id, link)
        setDetails({link, code})
        reload()
        toast('链接设置已更新', 'success')
      }}/> :
      <LinkDetails link={displayed} code={details.code} onClose={close} edit={() => setDetails({...details, link: displayed, editing: true})}
        onRevoked={() => { close(); reload() }}/>)}
  </section>
}

const approvalLabels = {pending: '审批中', changes: '需修改', approved: '已通过', cancelled: '已撤回'}

export function ApprovalCenter({team, user, onOpen, onBrowse}: CenterProps & {
  onOpen: (assetId: string, versionId?: string) => void
}) {
  const {rows, error, reload} = useRows<ApprovalItem>('/api/teams/' + team.id + '/approvals')
  const [tab, change] = useParam('shApproval', team.readOnly ? 'all' : 'pending')
  const count = rows?.filter(row => row.canDecide).length ?? 0
  const filtered = rows?.filter(row => {
    if (team.readOnly) return tab === 'all' || row.status === tab
    if (tab === 'pending') return row.canDecide
    if (tab === 'sent') return row.creatorId === user.id
    if (tab === 'done') return row.reviewers.some(r => r.id === user.id && r.decision !== 'pending')
    return true
  })
  return <section className="sh-center">
    <h1 className="page-title">审批中心</h1>
    <Group value={tab} label="审批范围" onChange={change}
      items={team.readOnly ? [['all','全部'],['pending','审批中'],['approved','已通过'],['changes','需修改']]
        : [['pending', '待我审批' + (count ? ' · ' + count : '')], ['sent', '我发起的'], ['done', '我已审批'], ['all', '全部']]}/>
    <Rows error={error} loading={!rows} retry={reload} empty={!filtered?.length && <>
      <p>{tab === 'pending' ? '没有待你审批的素材' : '暂无审批记录'}</p>
      {rows?.length && tab !== 'all' ?
        <button type="button" className="btn" onClick={() => change('all')}>查看全部审批</button> :
        <><Browse onBrowse={onBrowse}/></>}
    </>}>
      {filtered?.map(item => <button className="sh-item sh-approval" type="button" key={item.id}
        onClick={() => onOpen(item.assetId, item.versionId)}>
        <span className={'sh-mark ' + item.status}>
          {item.status === 'pending' ? <Clock3 size={20}/> : <FileCheck2 size={20}/>}
        </span>
        <span className="sh-main">
          <span className="sh-name"><strong>{item.assetName}</strong><small>V{item.versionNumber}</small></span>
          <small>{item.projectName} · {item.creatorName} 发起{item.note ? ' · ' + item.note : ''}</small>
        </span>
        <span className="sh-counter">
          <span>{item.reviewers.filter(r => r.decision !== 'pending').length} / {item.reviewers.length} 人已处理</span>
          <small>{item.reviewers.map(r => r.name).join('、')}</small>
        </span>
        <span className="sh-flags">
          <span className={'sh-decision ' + item.status}>{item.canDecide ? '待我审批' : approvalLabels[item.status]}</span>
          <small>{dateTime(item.createdAt)}</small>
        </span>
        <ChevronRight className="muted" size={17}/>
      </button>)}
    </Rows>
  </section>
}
