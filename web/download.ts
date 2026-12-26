import { post } from './api.ts'
import { toast as notify } from 'sonner'
import { confirmAction, toast } from './ui.tsx'

export interface DownloadTarget {
  projectId?: string
  assetIds?: string[]
  folderIds?: string[]
  share?: string
}

interface ArchiveTicket {ticket:string; name:string; bytes:number}
type Picker = (options:{suggestedName:string})=>Promise<FileSystemFileHandle>
const smallBundle = 48 * 1024 ** 2

// Some desktop download managers take over attachment navigations without the browser session.
// Read the authenticated response directly where possible, with bounded memory for small archives.
export async function downloadZip(target: DownloadTarget): Promise<void> {
  const {ticket,name,bytes} = await post<ArchiveTicket>('/api/downloads', target)
  const url = '/api/downloads/' + encodeURIComponent(ticket)
  let handle:FileSystemFileHandle|undefined
  if (bytes > smallBundle) {
    const picker = (window as Window & {showSaveFilePicker?:Picker}).showSaveFilePicker
    if (!picker || !window.isSecureContext) {
      window.location.assign(url)
      toast('已请求浏览器接收大文件，请查看下载列表','info')
      return
    }
    if (!navigator.userActivation?.isActive && !await confirmAction('压缩包已准备好，请选择保存位置。','选择位置')) return
    try {
      handle = await picker.call(window, {suggestedName:name})
    } catch (e) {
      if (e instanceof DOMException && e.name === 'AbortError') return
      throw new Error('无法打开保存窗口，请允许浏览器保存文件后重试')
    }
  }
  const controller = new AbortController()
  const status = notify.loading('正在接收 '+name, {action:{label:'取消',onClick:()=>controller.abort()}})
  const warn = (e:BeforeUnloadEvent)=>e.preventDefault()
  window.addEventListener('beforeunload',warn)
  try {
    const response = await fetch(url,{headers:{Accept:'application/zip'},signal:controller.signal})
    if (response.status !== 200 || !response.body || !response.headers.get('Content-Type')?.startsWith('application/zip')) {
      const error = response.headers.get('Content-Type')?.includes('application/json') ? await response.json() : null
      throw new Error(error?.message || '没有收到压缩包，请检查网络和浏览器下载设置')
    }
    const announced = Number(response.headers.get('Content-Length'))
    let received = 0
    const checked = response.body.pipeThrough(new TransformStream<Uint8Array,Uint8Array>({
      transform(chunk,stream) {
        received += chunk.byteLength
        if (!handle && received > 64 * 1024 ** 2) throw new Error('目录内容已变化，请重新选择下载')
        stream.enqueue(chunk)
      },
      flush() {
        if (received < 22 || (announced && received !== announced)) throw new Error('压缩包传输不完整，请重试')
      }
    }))
    if (handle) {
      await checked.pipeTo(await handle.createWritable(),{signal:controller.signal})
      toast('已保存 '+name)
    } else {
      const blob = await new Response(checked,{headers:{'Content-Type':'application/zip'}}).blob()
      const link = document.createElement('a')
      link.href = URL.createObjectURL(blob)
      link.download = name
      document.body.append(link)
      try { link.click() } finally {
        link.remove()
        window.setTimeout(()=>URL.revokeObjectURL(link.href),60000)
      }
    }
  } catch (e) {
    if (controller.signal.aborted) return
    if (e instanceof TypeError) throw new Error('压缩包传输中断，请检查连接后重试')
    throw e
  } finally {
    controller.abort()
    notify.dismiss(status)
    window.removeEventListener('beforeunload',warn)
  }
}
