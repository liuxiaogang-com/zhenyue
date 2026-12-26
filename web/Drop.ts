// Paths stay separate from the native File. In particular, do not mutate its read-only webkitRelativePath.
const paths = new WeakMap<File, string>()
const emptyFolders = new WeakSet<File>()
const ignored = /^(?:\.DS_Store|Thumbs\.db|ehthumbs\.db|desktop\.ini|__MACOSX|\.Spotlight-V100|\.Trashes|\$RECYCLE\.BIN|System Volume Information|\.AppleDouble|\._.*)$/i

export function supportsFolders() {
  return 'webkitdirectory' in document.createElement('input')
}

export function folderPicker(input: HTMLInputElement | null) {
  if (input) input.webkitdirectory = true
}

export const isDirectory = (file: File) => emptyFolders.has(file)
export const fileLabel = (file: File) => paths.get(file) || file.webkitRelativePath || file.name

export function uploadDirectory(file: File) {
  const path = fileLabel(file)
  return isDirectory(file) ? path : path.slice(0, Math.max(0, path.lastIndexOf('/')))
}

export function selectFiles(input: FileList | File[] | null) {
  if (!input?.length) return []
  const files = Array.from(input).filter(file => !fileLabel(file).split('/').some(name => ignored.test(name)))
  if (!files.length) throw new Error('已忽略系统文件，请选择可上传的素材')
  return files
}

async function visit(entry: FileSystemEntry, parent: string, output: File[]) {
  if (ignored.test(entry.name)) return
  const path = parent ? parent + '/' + entry.name : entry.name
  if (entry.isFile) {
    const file = await new Promise<File>((resolve, reject) => (entry as FileSystemFileEntry).file(resolve,
      () => reject(new Error('无法读取 ' + path + '，请确认文件可用或重新选择'))))
    paths.set(file, path)
    output.push(file)
    return
  }
  if (!entry.isDirectory) throw new Error('无法识别 ' + path + '，请使用文件选择器')
  if (path.split('/').length > 32) throw new Error('文件夹超过 32 层，请分批选择子目录')
  const reader = (entry as FileSystemDirectoryEntry).createReader()
  const count = output.length
  // Chromium exposes at most 100 entries per read. Drain the same reader until the empty batch.
  for (;;) {
    const batch = await new Promise<FileSystemEntry[]>((resolve, reject) => reader.readEntries(resolve,
      () => reject(new Error('无法读取文件夹 ' + path + '，请检查访问权限后重试'))))
    if (!batch.length) break
    for (const child of batch) await visit(child, path, output)
  }
  if (output.length === count) {
    // A directory-only item is sent to the folder endpoint, never as a zero-byte file.
    const folder = new File([], entry.name)
    emptyFolders.add(folder)
    paths.set(folder, path)
    output.push(folder)
  }
}

export async function readDrop(transfer: DataTransfer) {
  // Browsers revoke access to the drag data store after the synchronous part of the drop handler.
  const items = Array.from(transfer.items ?? []).filter(item => item.kind === 'file').map(item => {
    const api = item as DataTransferItem & {getAsEntry?: () => FileSystemEntry | null}
    return api.getAsEntry?.() ?? api.webkitGetAsEntry?.() ?? api.getAsFile()
  })
  if (!items.length) return selectFiles(transfer.files)
  const files: File[] = []
  for (const item of items) {
    if (!item) throw new Error('浏览器无法读取拖入的内容，请改用文件或文件夹选择器')
    if (item instanceof File) files.push(item)
    else await visit(item, '', files)
  }
  if (!files.length) throw new Error('未找到可上传的素材，系统文件已忽略')
  return selectFiles(files)
}
