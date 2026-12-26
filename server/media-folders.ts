import { extname } from 'node:path'
import { fail, id, one, projectFor, run } from './core.ts'
import { checkDemoFolder } from './demo-policy.ts'

const ignored = /^(?:\.DS_Store|Thumbs\.db|ehthumbs\.db|desktop\.ini|__MACOSX|\.Spotlight-V100|\.Trashes|\$RECYCLE\.BIN|System Volume Information|\.AppleDouble|\._.*)$/i

export function checkName(raw: unknown, limit = 255) {
  if (typeof raw !== 'string') fail(400, '请使用有效的文件或文件夹名称')
  const name = raw.normalize('NFC').trim()
  if (!name || name.length > limit || /^[.]+$/.test(name) || /^[a-z]:/i.test(name) ||
    /[\p{Cc}/\\]/u.test(name) || ignored.test(name)) {
    fail(400, '名称无效或为系统文件，单段最长 ' + limit + ' 个字符')
  }
  return name
}

export function checkDirectory(raw: unknown) {
  if (raw === undefined || raw === '') return ''
  if (typeof raw !== 'string' || raw.length > 2048) fail(400, '上传相对路径无效或超过 2048 个字符')
  const names = raw.split('/')
  if (names.length > 32) fail(400, '文件夹超过 32 层，请分批上传')
  return names.map(name => checkName(name, 180)).join('/')
}

function folder(projectId: string, parent: string | null, name: string) {
  return one<{id:string}>(
    'SELECT id FROM folders WHERE projectId=? AND parentId IS ? AND name=? AND deletedAt IS NULL ORDER BY createdAt,id LIMIT 1',
    projectId, parent, name)
}

function asset(projectId: string, parent: string | null, name: string) {
  return one('SELECT 1 FROM assets WHERE projectId=? AND folderId IS ? AND name=? AND deletedAt IS NULL LIMIT 1',
    projectId, parent, name)
}

function suffix(name: string, n: number, isFolder: boolean) {
  const limit = isFolder ? 180 : 255
  const ext = isFolder ? '' : extname(name)
  const marker = ' (' + n + ')'
  const stem = name.slice(0, name.length - ext.length)
  const ending = ext.length + marker.length < limit ? ext : ''
  return (ending ? stem : name).slice(0, limit - ending.length - marker.length).replace(/[\uD800-\uDBFF]$/, '') + marker + ending
}

// Called in the same SQLite transaction as the asset insert. Resolve names only underneath
// the authorized root; a client never supplies the ID of a directory discovered during traversal.
export function resolveFolder(projectId: string, root: string | null, directory: string) {
  if (!directory) return root
  let parent = root
  for (const segment of directory.split('/')) {
    let name = segment
    let n = 1
    let match = folder(projectId, parent, name)
    while (!match && asset(projectId, parent, name)) {
      name = suffix(segment, ++n, true)
      match = folder(projectId, parent, name)
    }
    if (match) {
      parent = match.id
    } else {
      checkDemoFolder(projectFor(projectId).teamId)
      const child = id()
      run('INSERT INTO folders(id,projectId,parentId,name,createdAt) VALUES(?,?,?,?,?)', child, projectId, parent, name, Date.now())
      parent = child
    }
  }
  return parent
}

export function uniqueAssetName(projectId: string, parent: string | null, original: string) {
  let name = original
  let n = 1
  while (asset(projectId, parent, name) || folder(projectId, parent, name)) {
    name = suffix(original, ++n, false)
  }
  return name
}
