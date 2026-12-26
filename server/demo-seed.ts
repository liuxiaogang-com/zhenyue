import { randomBytes } from 'node:crypto'
import { statSync } from 'node:fs'
import { setOverride, setPrivate } from './access.ts'
import { fail, id, one, run } from './core.ts'
import { localPath, sampleCatalog } from './storageFiles.ts'
import { defaultAccess } from '../shared/types.ts'
import type { Stroke } from '../shared/social.ts'

type People = { owner: string; editor: string; external: string }
type Note = {
  time?: number
  endTime?: number
  drawing?: Stroke[]
  parent?: string
  resolved?: boolean
  internal?: boolean
}

const secret = () => randomBytes(32).toString('base64url')

// The caller creates the demo space and members in the same SQLite transaction.
export function seedDemo(teamId: string, users: People): {assetId: string; projectId: string} {
  const now = Date.now()
  const ago = (minutes: number) => now - minutes * 60000
  const space = one<{expiresAt: number}>('SELECT expiresAt FROM demoSpaces WHERE teamId=?', teamId)
  if (!space || space.expiresAt <= now || one('SELECT 1 FROM projects WHERE teamId=?', teamId))
    fail(409, '只能在新建的体验空间初始化示例')
  const {owner, editor, external} = users
  function name(userId: string) {
    const member = one<{name: string}>(`SELECT u.name FROM users u JOIN members m ON m.userId=u.id
      WHERE m.teamId=? AND m.userId=?`, teamId, userId)
    return member?.name ?? fail(409, '体验成员未就绪')
  }
  function event(userId: string, action: string, detail: string, minutes: number) {
    run('INSERT INTO events VALUES(?,?,?,?,?,?)', id(), teamId, userId, action, detail, ago(minutes))
  }
  function project(title: string, color: string, minutes: number) {
    const projectId = id()
    run('INSERT INTO projects(id,teamId,name,color,createdAt) VALUES(?,?,?,?,?)', projectId, teamId, title, color, ago(minutes))
    return projectId
  }
  const film = project('越过地平线 · 自然短片', '#9fb5ff', 2880)
  const city = project('海港日暮 · 城市影像', '#ffad78', 2450)
  const sound = project('现场声音档案', '#62d4bb', 2150)
  setPrivate(sound, true)
  setOverride(external, film, {...defaultAccess('reviewer'), download: false})

  function folder(projectId: string, title: string, parentId: string | null = null) {
    const folderId = id()
    run('INSERT INTO folders(id,projectId,parentId,name,createdAt) VALUES(?,?,?,?,?)',
      folderId, projectId, parentId, title, ago(2100))
    return folderId
  }
  const footage = folder(film, '实拍素材')
  const locations: Record<string, [string, string | null]> = {
    'horizon.mp4': [film, null],
    'desert.mp4': [film, folder(film, '沙漠航拍', footage)],
    'meadow.mp4': [film, footage],
    'aurora.mp4': [film, footage],
    'skyline.jpg': [city, null],
    'coast.jpg': [city, folder(city, '海岸取景')],
    'pacific.mp3': [sound, null]
  }
  const posters = folder(film, '海报候选')
  const collection = folder(city, '摄影师交片')
  const {items, previews} = sampleCatalog()
  const assets: Record<string, string> = {}
  const versions: Record<string, string> = {}
  function version(assetId: string, file: string, label: string, number: number, by: string, minutes: number) {
    const info = previews[file]
    const size = statSync(localPath('sample', file)!).size
    const mime = file.endsWith('.mp4') ? 'video/mp4' : file.endsWith('.mp3') ? 'audio/mpeg' : 'image/jpeg'
    const versionId = id()
    versions[file] = versionId
    run(`INSERT INTO versions(id,assetId,number,name,size,mime,kind,width,height,fps,duration,status,qualities,
      createdAt,createdBy,storageKey) VALUES(?,?,?,?,?,?,?,?,?,?,?,'ready',?,?,?,?)`,
      versionId, assetId, number, label, size, mime, mime.split('/')[0], info.width, info.height, info.fps,
      info.duration, JSON.stringify(info.qualities), ago(minutes), by, JSON.stringify(['sample', file]))
    for (const output of info.files) {
      run('INSERT INTO media_outputs(versionId,variant,objectKey,ready) VALUES(?,?,?,1)',
        versionId, output.split('.')[0], 'previews/' + file + '/' + output)
    }
  }
  for (const [i, item] of items.entries()) {
    const [projectId, folderId] = locations[item.file] ?? [film, posters]
    const assetId = id()
    assets[item.file] = assetId
    const by = item.file === 'meadow.mp4' || item.file === 'skyline.jpg' ? editor : owner
    const minutes = item.previous ? 240 : 100 + i * 9
    run(`INSERT INTO assets(id,projectId,folderId,name,tags,createdAt,createdBy) VALUES(?,?,?,?,?,?,?)`,
      assetId, projectId, folderId, item.name, JSON.stringify(item.tags), ago(minutes), by)
    if (item.previous) {
      version(assetId, item.previous, item.name.replace('.mp4', ' · 初剪.mp4'), 1, by, minutes)
      version(assetId, item.file, item.name, 2, editor, 42)
    } else version(assetId, item.file, item.name, 1, by, minutes)
  }
  const assetId = assets['horizon.mp4']
  const cut = versions['horizon-v1.mp4']
  const filmV2 = versions['horizon.mp4']
  for (const [userId, favorite] of [[owner, assetId], [owner, assets['sand.jpg']], [editor, assets['skyline.jpg']], [external, assetId]]) {
    run('INSERT INTO favorites(userId,assetId) VALUES(?,?)', userId, favorite)
  }

  function comment(versionId: string, by: string, minutes: number, text: string, options: Note = {}) {
    const key = id()
    run(`INSERT INTO comments(id,versionId,parentId,authorId,authorName,text,time,endTime,drawing,resolved,createdAt)
      VALUES(?,?,?,?,?,?,?,?,?,?,?)`, key, versionId, options.parent ?? null, by, name(by), text, options.time ?? null,
      options.endTime ?? null, JSON.stringify(options.drawing ?? []), Number(!!options.resolved), ago(minutes))
    if (!options.internal) run('INSERT INTO project_comments(commentId) VALUES(?)', key)
    return key
  }
  comment(cut, editor, 205, '沙丘阴影和前一镜连起来偏灰，试试加一点冷色。', {time: 9, endTime: 12, resolved: true})
  comment(filmV2, external, 35, '右侧云层有点亮，还能看清下面的岩壁吗？', {
    time: 3.3, endTime: 5, drawing: [{tool: 'ellipse', color: '#ffd25c', points: [[0.58, 0.25], [0.91, 0.62]]}]
  })
  const resolved = comment(filmV2, owner, 31, '这条沙脊的暖色保留，和前一镜对上了。', {
    time: 12, resolved: true, drawing: [{tool: 'arrow', color: '#bafb64', points: [[0.23, 0.26], [0.45, 0.57]]}]
  })
  comment(filmV2, editor, 24, '已锁定沙丘段调色，后面只调整云海。', {parent: resolved})
  comment(filmV2, editor, 18, '极光和片尾之间留了半秒淡出，最后一帧再核对一次。', {
    time: 20.6, endTime: 22, internal: true
  })
  comment(filmV2, external, 10, '极光出现这一刻很漂亮，这段节奏可以保留。', {time: 15.8})
  comment(versions['meadow.mp4'], owner, 75, '等第二只也走进画面再切走。', {time: 10.4, endTime: 14.9, internal: true})
  comment(versions['ice.jpg'], external, 23, '这块留白适合放片名，想看看横版。', {
    drawing: [{tool: 'rect', color: '#ff865b', points: [[0.28, 0.08], [0.66, 0.31]]}]
  })
  comment(versions['pacific.mp3'], owner, 54, '海鸥这一声用在转场前。', {time: 1, endTime: 4.6, internal: true})

  function approval(versionId: string, author: string, voter: string, minutes: number, note: string,
    status: 'pending' | 'approved' | 'changes' = 'pending', reason = '') {
    const key = id()
    run('INSERT INTO approvals(id,versionId,creatorId,note,createdAt,status) VALUES(?,?,?,?,?,?)',
      key, versionId, author, note, ago(minutes), status)
    run('INSERT INTO approval_votes(approvalId,userId,name,decision,note,decidedAt) VALUES(?,?,?,?,?,?)',
      key, voter, name(voter), status, reason, status === 'pending' ? null : ago(minutes - 10))
    run('UPDATE versions SET approval=? WHERE id=?', status, versionId)
  }
  approval(cut, owner, editor, 210, '确认首轮剪辑和色彩。', 'changes', '重新调整沙丘的明暗层次。')
  approval(versions['desert.mp4'], owner, editor, 94, '确认航拍镜头选段。', 'approved', '镜头稳定，可以入剪。')
  approval(versions['meadow.mp4'], editor, owner, 83, '确认林间段落。', 'changes', '尾部多保留两秒。')
  approval(versions['ice.jpg'], owner, external, 26, '确认这张照片能否作为主海报。')
  approval(filmV2, editor, owner, 6, '已按初审意见调整色彩，请确认云海和片尾。')

  for (const mode of ['review', 'collect'] as const) {
    const link = id()
    const review = mode === 'review'
    const title = review ? '越过地平线 · 第二版审阅' : '海港日暮 · 摄影师交片'
    run(`INSERT INTO shares(id,token,title,projectId,folderId,assetId,mode,allowComment,allowDownload,
      authKey,creatorId,createdAt,expiresAt) VALUES(?,?,?,?,?,?,?,?,0,?,?,?,?)`,
      link, secret(), title, review ? film : city, review ? null : collection, review ? assetId : null,
      mode, Number(review), secret(), owner, ago(review ? 15 : 68), space.expiresAt)
    run('INSERT INTO share_options(shareId,versionId,allVersions,watermark,allowFeedback) VALUES(?,?,0,?,?)',
      link, review ? filmV2 : null, Number(review), Number(review))
    event(owner, review ? '创建分享' : '创建收集', title, review ? 15 : 68)
  }
  event(owner, '导入示例素材', items.length + ' 个文件', 100)
  event(editor, '上传新版本', '越过地平线 · 先导片.mp4 · V2', 42)
  event(external, '发表评论', '黑沙滩上的冰.jpg', 23)
  event(editor, '发起审批', '越过地平线 · 先导片.mp4 · V2', 6)
  return {assetId, projectId: film}
}
