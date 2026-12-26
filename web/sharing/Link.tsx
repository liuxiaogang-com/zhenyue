import {useId, useRef, useState, type FormEvent} from 'react'
import {CheckCheck, Clipboard, ExternalLink, FolderInput, Link2, LockKeyhole, Share2} from 'lucide-react'
import {RadioGroup} from 'radix-ui'
import type {ShareLink} from '../../shared/social.ts'
import {del, patch, post, publicDemo} from '../api.ts'
import {Modal, Select, confirmAction, toast} from '../ui.tsx'
import {dateTime, expires, message, useLeaveWarning} from './common.tsx'

export const active = (link: ShareLink) => !link.revoked && !link.unavailable && (!link.expiresAt || link.expiresAt > Date.now())
export const status = (link: ShareLink) => {
  if (link.revoked) return '已撤销'
  if (link.expiresAt && link.expiresAt <= Date.now()) return '已过期'
  if (link.unavailable) return '不可用'
  return link.mode === 'collect' ? '收集中' : '审阅中'
}
const address = (link: ShareLink) => location.origin + '/s/' + encodeURIComponent(link.token)
const day = 86400000
type Source = Pick<ShareLink, 'projectId' | 'assetId' | 'folderId' | 'targetName' | 'mode' | 'versions' | 'canShareHistory'>

export function LinkEditor({source, teamId, trial, currentVersionId, onClose, onSaved}: {
  source: Source | ShareLink
  teamId: string
  trial?: boolean
  currentVersionId?: string
  onClose: () => void
  onSaved: (link: ShareLink, password: string) => void
}) {
  const link = 'id' in source ? source : undefined
  const collect = source.mode === 'collect'
  const restricted = publicDemo()
  const title = link?.title ?? source.targetName.slice(0, 120)
  const defaultPeriod = link ? 'keep' : trial ? '0' : '7'
  const versions = source.versions.map(v => ({value: v.id, label: '固定 V' + v.number}))
  const selectedVersion = versions.find(v => v.value === currentVersionId)
  const initialScope = link?.allVersions ? 'all' : link?.versionId ?? selectedVersion?.value ?? 'latest'
  const options = [{value: 'latest', label: '跟随最新'}, ...versions, {value: 'all', label: '全部版本'}]
  const [name, setName] = useState(title)
  const [period, setPeriod] = useState(defaultPeriod)
  const [scope, setScope] = useState(initialScope)
  const [comment, setComment] = useState(Boolean(link?.allowComment))
  const [download, setDownload] = useState(Boolean(link?.allowDownload))
  const [feedback, setFeedback] = useState(Boolean(link?.allowFeedback))
  const [watermark, setWatermark] = useState(Boolean(link?.watermark))
  const [locked, setLocked] = useState(Boolean(link?.protected))
  const [code, setCode] = useState('')
  const [submitted, setSubmitted] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const formId = useId()
  const form = useRef<HTMLFormElement>(null)
  const dirty = name !== title || period !== defaultPeriod || comment !== Boolean(link?.allowComment)
    || download !== Boolean(link?.allowDownload) || locked !== Boolean(link?.protected) || Boolean(code)
    || feedback !== Boolean(link?.allowFeedback) || watermark !== Boolean(link?.watermark) || scope !== initialScope
  useLeaveWarning(dirty)
  const close = async () => {
    if (busy) return
    if (!dirty || await confirmAction('关闭后不会保存刚才的设置。', '放弃修改？')) onClose()
  }
  const invalidName = !name.trim()
  const invalidCode = locked && (!link?.protected || code !== '') && code.trim().length < 4
  const invalidPeriod = period === 'keep' && link?.expiresAt != null && link.expiresAt <= Date.now()
  const save = async (event: FormEvent) => {
    event.preventDefault()
    if (busy) return
    setSubmitted(true)
    if (invalidName || invalidCode || invalidPeriod) {
      form.current?.querySelector<HTMLElement>(invalidName ? '[name=title]' : invalidCode ? '[name=password]' : '[role=radio]')?.focus()
      return
    }
    setBusy(true)
    setError('')
    const settings = {
      title: name.trim(),
      allowComment: !collect && comment,
      allowDownload: !collect && download,
      allowFeedback: !collect && feedback,
      watermark: !collect && watermark,
      allVersions: !collect && source.canShareHistory && scope === 'all',
      versionId: !collect && source.canShareHistory && scope !== 'latest' && scope !== 'all' ? scope : null,
      password: locked ? (code.trim() || undefined) : link?.protected ? '' : undefined,
      expiresAt: period === 'keep' ? undefined : period === '0' ? null :
        Date.now() + (period === 'hour' ? day / 24 : day * Number(period)),
    }
    try {
      const result = link ? await patch<ShareLink>('/api/shares/' + link.id, settings)
        : await post<ShareLink>('/api/teams/' + teamId + '/shares', {
          ...settings, mode: source.mode, projectId: source.projectId, assetId: source.assetId, folderId: source.folderId,
        })
      onSaved(result, settings.password ?? '')
    } catch (e) {
      setError(message(e))
    } finally {
      setBusy(false)
    }
  }
  const periods = trial ? [['hour', '1 小时'], ['0', '随体验结束']] :
    [['1', '1 天'], ['7', '7 天'], ['30', '30 天'], ['0', '长期']]
  if (link) periods.unshift(['keep', '不变'])
  return <Modal title={link ? '编辑链接' : collect ? '收集素材' : '分享审阅'} onClose={close} width={504}
    footer={<>
      <button type="button" disabled={busy} className="btn" onClick={close}>取消</button>
      <button className="btn primary" type="submit" form={formId} disabled={busy}>{busy ? '保存中…' : link ? '保存设置' : '创建链接'}</button>
    </>}>
    <form className="sh-fields" id={formId} ref={form} onSubmit={save} noValidate
      onKeyDown={e => { if (e.key === 'Enter' && e.nativeEvent.isComposing) e.preventDefault() }}>
      <div className="sh-source">
        {collect ? <FolderInput size={20}/> : <Link2 size={20}/>}
        <div><strong>{source.targetName}</strong>
          <p>{restricted ? (collect
            ? '仅限当前体验空间的已登录成员试用收集页面，无法向外部访客收取文件。'
            : '仅限当前体验空间的已登录成员预览审阅页面，外部访客无法打开。')
            : collect ? '访客无需登录即可上传文件和文件夹，不能查看或下载其他文件。'
            : source.assetId ? '持链接者无需登录即可查看分享的版本。'
            : '持链接者可查看此目录及子目录下的文件，包括后续新增的文件。'}</p>
        </div>
      </div>
      <label className="field">
        <span className="sh-split">链接标题<small>{name.length} / 120</small></span>
        <input className="input" name="title" value={name} maxLength={120}
          aria-invalid={submitted && invalidName} aria-describedby={submitted && invalidName ? 'sh-title-error' : undefined}
          onChange={e => setName(e.target.value)}/>
        {submitted && invalidName && <small id="sh-title-error" className="sh-error">请填写链接标题</small>}
      </label>
      {!collect && source.canShareHistory && <div className="field">
        <span>分享版本</span>
        {options.length <= 5 ? <RadioGroup.Root className="sh-periods sh-scopes" aria-label="分享版本" value={scope} onValueChange={setScope}>
          {options.map(({value, label}) => <RadioGroup.Item key={value} value={value}>{label}</RadioGroup.Item>)}
        </RadioGroup.Root> : <Select value={scope} options={options} onChange={setScope} placeholder="分享版本"/>}
        <small>{scope === 'all' ? '访客可查看历史版本及后续新增的版本。'
          : scope === 'latest' ? '上传新版后，访客只看到最新版本。' : '后续上传的新版不会通过此链接公开。'}</small>
      </div>}
      <div className="field">
        <span className="sh-split">有效期{link && <small>{expires(link.expiresAt)}</small>}</span>
        <RadioGroup.Root className="sh-periods" aria-label="有效期" value={period} onValueChange={setPeriod}>
          {periods.map(([value, text]) => <RadioGroup.Item key={value} value={value}>{text}</RadioGroup.Item>)}
        </RadioGroup.Root>
        {trial && <small>链接最迟随体验空间到期，空间提前关闭后也将无法访问。</small>}
        {invalidPeriod && <small className="sh-error">此链接已过期，请重新选择有效期</small>}
      </div>
      {!collect && <div>
        <div className="sh-checks">
          <label><input type="checkbox" checked={comment} onChange={e => setComment(e.target.checked)}/>允许评论</label>
          <label><input type="checkbox" checked={feedback} onChange={e => setFeedback(e.target.checked)}/>允许提交审阅结论</label>
          <label><input type="checkbox" checked={download} onChange={e => setDownload(e.target.checked)}/>允许下载原件</label>
          <label><input type="checkbox" checked={watermark} onChange={e => setWatermark(e.target.checked)}/>显示动态水印</label>
        </div>
        <small className="muted">{watermark ? '动态水印仅在预览时显示，' : ''}{download
          ? restricted ? '本空间成员可通过预览页下载原件。' : '访客可下载和转发原件。'
          : '关闭下载仍无法防止录屏或复制预览内容。'}</small>
        {feedback && <small className="sh-hint">访客可选择通过或需修改，结论不影响团队内部审批。</small>}
      </div>}
      <div className="sh-code">
        <label><input type="checkbox" checked={locked} onChange={e => setLocked(e.target.checked)}/>访问码</label>
        {locked && <input className="input" name="password" aria-label="访问码" value={code} autoComplete="off" spellCheck={false}
          placeholder={link?.protected ? '留空保留原码' : '4 至 64 个字符'} maxLength={64}
          aria-invalid={submitted && invalidCode} aria-describedby={submitted && invalidCode ? 'sh-code-error' : undefined}
          onChange={e => setCode(e.target.value)}/>}
      </div>
      {submitted && invalidCode && <small id="sh-code-error" className="sh-error">访问码至少 4 个字符，首尾空格不计</small>}
      {error && <div className="sh-error" role="alert">{error}</div>}
    </form>
  </Modal>
}

export function LinkDetails({link, code = '', created, edit, onClose, onRevoked}: {
  link: ShareLink
  code?: string
  created?: boolean
  edit?: () => void
  onClose: () => void
  onRevoked?: () => void
}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [manual, setManual] = useState(false)
  const value = useRef<HTMLInputElement>(null)
  const enabled = active(link)
  const restricted = publicDemo()
  const collect = link.mode === 'collect'
  const url = address(link)
  const revoke = async () => {
    if (busy || !await confirmAction('「' + link.title + '」将永久失效，已上传的素材和评论会保留。', '撤销链接？')) return
    setBusy(true)
    setError('')
    try {
      await del('/api/shares/' + link.id)
      toast('链接已撤销', 'success')
      onRevoked?.()
    } catch (e) {
      setError(message(e))
    } finally {
      setBusy(false)
    }
  }
  const copy = async () => {
    if (busy) return
    setBusy(true)
    setManual(false)
    try {
      await navigator.clipboard.writeText(url)
      toast('链接已复制', 'success')
    } catch {
      value.current?.focus()
      value.current?.select()
      setManual(true)
    } finally {
      setBusy(false)
    }
  }
  const send = async () => {
    if (busy) return
    setBusy(true)
    try {
      await navigator.share({title: link.title, url})
    } catch (e) {
      if (!(e instanceof DOMException && e.name === 'AbortError')) setError('无法调起系统分享，请复制链接')
    } finally {
      setBusy(false)
    }
  }
  return <Modal width={480} title={created ? '链接已创建' : collect ? '收集链接' : '审阅链接'}
    onClose={() => { if (!busy) onClose() }} footer={<>
      {onRevoked && link.canManage && !link.revoked && <button type="button" disabled={busy} onClick={revoke} className="btn danger sh-revoke">撤销链接</button>}
      {edit && link.canManage && !link.revoked && <button type="button" className="btn" disabled={busy} onClick={edit}>编辑</button>}
      {enabled && restricted ? <a className="btn primary" href={url} target="_blank" rel="noreferrer"><ExternalLink size={16}/>{collect ? '预览收集页' : '预览审阅页'}</a>
        : enabled ? <button type="button" className="btn primary" disabled={busy} onClick={copy}><Clipboard size={16}/>复制链接</button>
        : <button type="button" className="btn" disabled={busy} onClick={onClose}>关闭</button>}
    </>}>
    <div className="sh-fields">
      <div className="sh-source">
        {created ? <CheckCheck size={22}/> : collect ? <FolderInput size={22}/> : <Link2 size={22}/>}
        <div>
          <strong>{link.title}</strong>
          <p>{enabled ? expires(link.expiresAt) : status(link)}</p>
        </div>
      </div>
      {!link.revoked && link.unavailable && <p className="sh-note">项目或素材暂不可用。请检查项目是否归档、素材是否移动或已移入回收站。</p>}
      {enabled && restricted && <p className="sh-note">仅限当前体验空间的已登录成员预览。其他空间或未登录的浏览器无法访问。</p>}
      {enabled && restricted && link.protected && <p className="sh-note"><LockKeyhole size={15}/>
        {code ? '预览访问码「' + code + '」仅显示一次，请妥善保存。' : '预览时需输入已设置的访问码。'}</p>}
      {enabled && !restricted && <>
        <label className="field">访问地址<input className="input" ref={value} value={url} readOnly onClick={e => e.currentTarget.select()}/></label>
        {manual && <p className="sh-error" role="alert">浏览器无法自动复制，请手动复制选中的链接。</p>}
        <div className="sh-inline">
          <a href={url} className="btn" target="_blank" rel="noreferrer"><ExternalLink size={15}/>查看页面</a>
          {typeof navigator.share === 'function' && <button type="button" className="btn" disabled={busy} onClick={send}><Share2 size={15}/>系统分享</button>}
        </div>
        {link.protected && <p className="sh-note"><LockKeyhole size={15}/>
          {code ? '访问码「' + code + '」仅此处展示，请单独保存并发送。' : '已开启访问码，请单独发送给访客。'}</p>}
        {['localhost', '127.0.0.1', '[::1]'].includes(location.hostname) &&
          <p className="sh-note">当前地址仅本机可用。对外分享时，请通过其他设备可访问的地址打开系统后复制链接。</p>}
      </>}
      <dl className="sh-props">
        <dt>{collect ? '收集到' : '分享内容'}</dt><dd>{link.projectName === link.targetName ? link.targetName : link.projectName + ' / ' + link.targetName}</dd>
        {!collect && <><dt>分享版本</dt><dd>{link.versionNumber ? '固定 V' + link.versionNumber : link.allVersions ? '全部版本' : '跟随最新'}</dd></>}
        <dt>访客权限</dt><dd>{collect ? '仅可上传' : ['预览', link.allowComment && '评论', link.allowFeedback && '提交审阅结论', link.allowDownload && '下载原件'].filter(Boolean).join('、')}</dd>
        {!collect && <><dt>动态水印</dt><dd>{link.watermark ? '已开启' : '未开启'}</dd></>}
        <dt>创建人</dt><dd>{link.creatorName} · {dateTime(link.createdAt)}</dd>
        <dt>链接统计</dt><dd>{link.visits} 次访问 · {collect ? link.uploads + ' 个上传' : link.downloads + ' 次下载'}</dd>
      </dl>
      {link.feedback.length > 0 && <div className="sh-link-feedback">
        <strong>访客反馈 · {link.feedback.length}</strong>
        {link.feedback.map(item => <article className="sh-feedback" key={item.id}>
          <div className="sh-inline">
            <span className={'sh-decision ' + item.decision}>{item.decision === 'changes' ? '需修改' : '已通过'}</span>
            <strong>{item.assetName} · V{item.versionNumber}</strong>
          </div>
          <small>{item.guestName}{item.visitorCode && ' · ' + item.visitorCode} · {dateTime(item.createdAt)}</small>
          {item.note && <p>{item.note}</p>}
        </article>)}
      </div>}
      {error && <div className="sh-error" role="alert">{error}</div>}
    </div>
  </Modal>
}
