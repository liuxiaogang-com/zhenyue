import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readdir, rm, stat } from 'node:fs/promises'
import { extname, join } from 'node:path'
import { promisify } from 'node:util'
import { dataDir, db, fail, one, run, all } from './core.ts'
import { copyToFile, deleteFile, localPath, purgeVod, putFile, transcodeHeights } from './storage.ts'
import type { Version } from '../shared/types.ts'

export type MediaRow = Omit<Version, 'qualities'> & { storageKey: string; qualities: string }
const execute = promisify(execFile)
const deleting = new Set<string>()
let running: string | null = null
let started = false

// No playlists, scripts, network sources or external demuxers supplied by uploaders.
const demuxers = [
  'mov,mp4,m4a,3gp,3g2,mj2', 'avi', 'matroska,webm', 'asf', 'mpeg', 'mpegts', 'flv', 'mxf',
  'aac', 'ac3', 'aiff', 'ape', 'flac', 'mp3', 'ogg', 'wav', 'w64', 'wv', 'mpegvideo',
  // FFmpeg may detect a single JPEG as image2. Input filenames are generated, never user patterns.
  'image2', 'bmp_pipe', 'gif', 'jpeg_pipe', 'jpegxl_pipe', 'png_pipe', 'apng', 'tiff_pipe', 'webp_pipe'
]
const input = [
  '-protocol_whitelist', 'file', '-format_whitelist', demuxers.join(','), '-max_streams', '64',
  '-max_pixels', '104857600', '-threads', '3'
]

interface Stream {
  index: number
  codec_type: string
  width?: number
  height?: number
  sample_aspect_ratio?: string
  avg_frame_rate?: string
  r_frame_rate?: string
  duration?: string
  disposition?: { attached_pic?: number }
  side_data_list?: { rotation?: number }[]
}

function ratio(value?: string): number {
  const [a, b] = (value || '').split(/[/:]/).map(Number)
  return a > 0 && b > 0 ? a / b : 0
}

async function probe(path: string, kind: MediaRow['kind']) {
  const { stdout } = await execute('ffprobe', [
    '-v', 'error', ...input, '-show_entries',
    'stream=index,codec_type,width,height,avg_frame_rate,r_frame_rate,duration,sample_aspect_ratio:stream_disposition=attached_pic:stream_side_data=rotation:format=duration',
    '-of', 'json', '-i', path
  ], { windowsHide: true, timeout: 120_000 })
  const info: { streams: Stream[]; format: { duration?: string } } = JSON.parse(stdout)
  const video = info.streams.find(s => s.codec_type === 'video' && !s.disposition?.attached_pic)
  const audio = info.streams.find(s => s.codec_type === 'audio')
  if (kind === 'audio' ? !audio : !video?.width || !video.height) throw new Error('invalid tracks')
  const rotation = video?.side_data_list?.find(s => s.rotation)?.rotation || 0
  const rotated = Math.abs(rotation) % 180 === 90
  const w = video?.width || 0
  const h = video?.height || 0
  const sar = ratio(video?.sample_aspect_ratio) || 1
  const duration = Number(info.format?.duration) || Number(video?.duration) || Number(audio?.duration) || 0
  const fps = ratio(video?.avg_frame_rate) || ratio(video?.r_frame_rate)
  return {
    videoIndex: video?.index || 0,
    audioIndex: audio?.index,
    width: rotated ? h : w, height: rotated ? w : h,
    aspect: rotated ? h / (w * sar) : w * sar / h,
    fps: kind === 'video' ? fps : 0, duration: kind === 'image' ? 0 : Math.max(0, duration)
  }
}

class PreviewBudgetExceeded extends Error {}

async function processMedia(v: MediaRow, dir: string, trial: boolean) {
  const [storage, source]: [string, string] = JSON.parse(v.storageKey)
  const local = localPath(storage, source)
  const path = local ?? join(dir, 'source' + extname(source))
  if (!local) await copyToFile(storage, source, path)

  const { videoIndex, audioIndex, width, height, aspect, fps, duration } = await probe(path, v.kind)
  run('UPDATE versions SET width=?,height=?,fps=?,duration=? WHERE id=?', width, height, fps, duration, v.id)
  const qualities = new Set<string>(JSON.parse(v.qualities))
  const existing = new Set(all<{ variant: string }>(
    'SELECT variant FROM media_outputs WHERE versionId=? AND ready=1', v.id
  ).map(row => row.variant))

  async function render(variant: string, extension: string, args: string[], start = 0) {
    if (existing.has(variant)) return
    const file = join(dir, variant + extension)
    const key = v.id + '/' + variant + extension
    // Bound temporary and permanent derivatives for public uploads. Never publish a truncated preview.
    const maxBytes = Math.min(512 * 1024 ** 2, Math.max(2 * 1024 ** 2, 2 * v.size))
    await execute('ffmpeg', [
      '-nostdin', '-hide_banner', '-loglevel', 'error', '-y', '-filter_threads', '2',
      '-filter_complex_threads', '2', ...input, ...(start ? ['-ss', String(start)] : []), '-i', path,
      '-map_metadata', '-1', '-map_chapters', '-1', '-sn', '-dn', ...args, '-threads', '3',
      ...(trial ? ['-fs', String(maxBytes)] : []), file
    ], { windowsHide: true, timeout: trial ? 600_000 : 12 * 3600_000, maxBuffer: 1024 * 1024, killSignal: 'SIGKILL' })
    if (trial && (await stat(file)).size >= maxBytes) throw new PreviewBudgetExceeded()
    // Record the deterministic destination before I/O so even partial attempts are purgeable.
    run('INSERT OR REPLACE INTO media_outputs (versionId,variant,objectKey,ready) VALUES (?,?,?,0)', v.id, variant, key)
    await putFile(storage, key, file)
    if (variant !== 'thumb' && variant !== 'wave') {
      qualities.add(variant)
      run('UPDATE versions SET qualities=? WHERE id=?', JSON.stringify([...qualities]), v.id)
    }
    run('UPDATE media_outputs SET ready=1 WHERE versionId=? AND variant=?', v.id, variant)
    await rm(file, { force: true })
  }

  const audio = ['-c:a', 'aac', '-ac', '2', '-b:a', '160k', '-movflags', '+faststart']
  if (v.kind === 'audio') {
    await render('preview', '.m4a', ['-map', '0:' + audioIndex, '-vn', ...audio])
    for (const [name, size] of [['wave', '1920x360'], ['thumb', '640x220']]) {
      await render(name, '.png', [
        '-filter_complex', '[0:' + audioIndex + ']aformat=channel_layouts=mono,aresample=4000,apad=whole_len=1920,' +
          'showwavespic=s=' + size + ':colors=0xa9b4c6:scale=sqrt:filter=peak:draw=full[w]',
        '-map', '[w]', '-frames:v', '1'
      ])
    }
    return
  }

  const image = ['-map', '0:' + videoIndex, '-an', '-frames:v', '1', '-q:v', '3', '-vf']
  const fit = (max: number) =>
    'scale=w=min(iw\\,' + max + '):h=min(ih\\,' + max + '):force_original_aspect_ratio=decrease,setsar=1'
  await render('thumb', '.jpg', [...image, fit(640)], v.kind === 'video' && duration > 1 ? Math.min(duration * 0.2, 10) : 0)
  if (v.kind === 'image') {
    await render('preview', '.jpg', [...image, fit(3200)])
    return
  }

  // A single privacy-safe proxy remains available even with the resolution ladder disabled.
  const heights = transcodeHeights()
  const ladder = heights.length ? heights : [1080]
  const even = (n: number) => Math.max(2, Math.round(n / 2) * 2)
  const short = Math.min(width, height, trial ? 720 : Infinity)
  const sizes = [...new Set(ladder.map(p => even(Math.min(p, short))))].sort((a, b) => a - b)
  for (const p of sizes) {
    const w = aspect > 1 ? even(Math.min(p * aspect, 4096)) : p
    const h = aspect > 1 ? p : even(Math.min(p / aspect, 4096))
    await render(p + 'p', '.mp4', [
      '-map', '0:' + videoIndex, '-map', '0:a:0?', '-vf', 'scale=' + w + ':' + h + ',setsar=1',
      '-pix_fmt', 'yuv420p', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '21',
      '-force_key_frames', 'expr:gte(t,n_forced*2)', ...audio
    ])
  }
}

const workDir = () => join(dataDir, 'transcoding')

async function processNext() {
  if (!started || running) return
  const v = one<MediaRow & { trial: number }>(
    `SELECT v.*, d.teamId IS NOT NULL AS trial FROM versions v JOIN assets a ON v.assetId=a.id
      JOIN projects p ON p.id=a.projectId LEFT JOIN demoSpaces d ON d.teamId=p.teamId
      WHERE v.status='queued' AND a.deletedAt IS NULL
      AND (d.teamId IS NULL OR (d.closing=0 AND d.expiresAt>? AND (SELECT enabled FROM demoPolicy WHERE id=1)=1))
      AND (a.folderId IS NULL OR a.folderId IN (SELECT id FROM liveFolders))
      ORDER BY d.teamId IS NOT NULL,v.createdAt LIMIT 1`, Date.now()
  )
  if (!v || deleting.has(v.id)) return
  running = v.id
  let dir: string | undefined
  try {
    run("UPDATE versions SET status='processing', error=NULL WHERE id=?", v.id)
    if (v.kind !== 'file') {
      dir = await mkdtemp(join(workDir(), 'job-'))
      await processMedia(v, dir, !!v.trial)
    }
    run("UPDATE versions SET status='ready' WHERE id=?", v.id)
  } catch (error) {
    const missing = (error as NodeJS.ErrnoException).code === 'ENOENT'
    console.error('媒体任务失败', v.id, (error as NodeJS.ErrnoException).code || 'media')
    const message = error instanceof PreviewBudgetExceeded ? '预览文件超过体验空间的转码限制，请使用更短或压缩后的素材' :
      missing ? '未找到媒体文件或 FFmpeg，请联系管理员检查存储和转码环境' : '生成预览失败，请检查原文件格式和存储状态后重试'
    run("UPDATE versions SET status='failed', error=? WHERE id=?", message, v.id)
  } finally {
    running = null
    if (dir) await rm(dir, { recursive: true, force: true })
    queueMedia()
  }
}

export function queueMedia() {
  setImmediate(() => processNext().catch(error => console.error('调度转码失败', error)))
}

export function startMediaQueue() {
  db.exec('CREATE TABLE IF NOT EXISTS media_outputs (versionId TEXT NOT NULL REFERENCES versions(id) ON DELETE CASCADE,variant TEXT NOT NULL,objectKey TEXT NOT NULL,ready INTEGER NOT NULL,PRIMARY KEY(versionId,variant))')
  db.exec("UPDATE versions SET status='queued' WHERE status='processing'")
  const init = async () => {
    await mkdir(workDir(), { recursive: true })
    for (const entry of await readdir(workDir())) {
      if (/^job-[a-zA-Z0-9]{6}$/.test(entry)) await rm(join(workDir(), entry), { recursive: true, force: true })
    }
    started = true
    queueMedia()
    setInterval(queueMedia, 30_000).unref()
  }
  init().catch(error => console.error('无法初始化转码目录', error))
}

export function checkPurge(versionIds: string[]) {
  if (versionIds.some(id => id === running || deleting.has(id))) {
    fail(409, '素材正在处理，请稍后重试')
  }
  const ids = new Set(versionIds)
  if (all<{versionId:string}>("SELECT versionId FROM vod_jobs WHERE state IN ('sending','poll')").some(job => ids.has(job.versionId))) {
    fail(409, '云点播仍在处理此视频，请稍后再删除')
  }
}

export async function purgeVersion(versionId: string) {
  checkPurge([versionId])
  const version = one<{ storageKey: string }>('SELECT storageKey FROM versions WHERE id=?', versionId)
  if (!version) return
  deleting.add(versionId)
  try {
    const [storage, key]: [string, string] = JSON.parse(version.storageKey)
    await purgeVod(versionId)
    for (const row of all<{ objectKey: string }>('SELECT objectKey FROM media_outputs WHERE versionId=?', versionId)) {
      await deleteFile(storage, row.objectKey)
    }
    await deleteFile(storage, key)
  } finally {
    deleting.delete(versionId)
  }
}
