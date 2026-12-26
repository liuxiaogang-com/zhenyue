import { execFile } from 'node:child_process'
import { open, type FileHandle } from 'node:fs/promises'
import { extname } from 'node:path'
import { promisify } from 'node:util'
import { demoExtensions } from '../shared/demo.ts'
import { fail } from './core.ts'

type Extension = typeof demoExtensions[number]
const allowed = new Set<string>(demoExtensions)
const execute = promisify(execFile)
const maxDuration = 30 * 60
const imagePixels = 8192 * 4096
const videoPixels = 4096 * 2160
const mov = 'mov,mp4,m4a,3gp,3g2,mj2'
const formats: Record<Extension,string> = {
  mp4: mov, mov, m4a: mov, webm: 'matroska,webm', wav: 'wav', mp3: 'mp3',
  jpg: 'jpeg_pipe', jpeg: 'jpeg_pipe', png: 'png_pipe', webp: 'webp_pipe'
}

export function demoExtension(name: string) {
  const ext = extname(name).slice(1).toLowerCase()
  if (!allowed.has(ext)) fail(415, '公开演示仅支持 ' + demoExtensions.join('、').toUpperCase() + ' 格式', 'DEMO_MEDIA_TYPE')
  const stem = name.slice(0, -ext.length - 1)
  if (!stem || /^[.\s]|[.\s]$|[\p{Cc}\p{Cf}\p{Cs}<>:"/\\|?*]/u.test(stem) ||
    /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(stem) ||
    /\.(?:exe|cmd|bat|com|scr|msi|lnk|ps1|js|vbs|php|html?|svg|m3u8?|mpd)(?:\.|$)/i.test(stem)) {
    fail(400, '请使用不含隐藏字符或特殊后缀的文件名', 'DEMO_MEDIA_NAME')
  }
  return ext as Extension
}

function invalid(message = '文件内容与格式不符或媒体损坏，请选择有效的本地媒体文件'): never {
  fail(422, message, 'DEMO_MEDIA_INVALID')
}

async function readAt(file: FileHandle, offset: number, length: number) {
  const buffer = Buffer.alloc(length)
  if ((await file.read(buffer, 0, length, offset)).bytesRead !== length) invalid()
  return buffer
}

// Check the self-contained data references, without reading the media payload into memory.
async function checkMovie(file: FileHandle, size: number) {
  const parents = ['moov', 'trak', 'mdia', 'minf', 'dinf']
  let boxes = 0, references = 0, media = false
  async function walk(start: number, end: number, depth: number) {
    for (let at = start; at < end;) {
      if (++boxes > 1024 || end - at < 8) invalid()
      const box = await readAt(file, at, Math.min(end - at, 32))
      const type = box.toString('latin1', 4, 8)
      let length = box.readUInt32BE(0) || end - at
      const header = length === 1 ? 16 : 8
      if (header === 16) {
        if (box.length < header) invalid()
        length = Number(box.readBigUInt64BE(8))
      }
      if (length < header || length > end - at || type === 'rmra' || type === 'cmov') invalid()
      if (type === parents[depth]) await walk(at + header, at + length, depth + 1)
      if (!depth && type === 'mdat' && length > header) media = true
      if (type === 'dref') {
        // One local URL/alias entry with the self-contained flag, and no locator.
        if (depth !== parents.length || length !== 28 || header !== 8 || box.readUInt32BE(12) !== 1 ||
          box.readUInt32BE(16) !== 12 || !['url ', 'alis'].includes(box.toString('latin1', 20, 24)) ||
          box.readUInt32BE(24) !== 1) invalid('演示站不接受引用外部素材的媒体，请先导出独立文件')
        references++
      }
      at += length
    }
  }
  await walk(0, size, 0)
  if (!references || !media) invalid()
}

async function signature(path: string, size: number, ext: Extension) {
  if (size < 24) invalid()
  const file = await open(path, 'r')
  try {
    const head = await readAt(file, 0, Math.min(128, size))
    const text = head.toString('latin1')
    const riff = text.startsWith('RIFF') && head.readUInt32LE(4) + 8 === size
    switch (ext) {
      case 'mp4': case 'mov': case 'm4a': {
        const brand = text.slice(8, 12)
        const mp4 = /^(?:isom|iso[2-9]|mp4[12]|avc1|M4V |MSNV)$/.test(brand)
        if (text.slice(4, 8) !== 'ftyp' || head.readUInt32BE(0) < 16 ||
          !(ext === 'mov' ? brand === 'qt  ' : mp4 || (ext === 'm4a' && brand === 'M4A '))) invalid()
        await checkMovie(file, size)
        break
      }
      case 'webm':
        if (head.readUInt32BE(0) !== 0x1a45dfa3 || !text.includes('\x42\x82\x84webm')) invalid()
        break
      case 'wav':
        if (!riff || text.slice(8, 12) !== 'WAVE') invalid()
        break
      case 'mp3':
        if (!text.startsWith('ID3') && (head.readUInt16BE(0) & 0xffe6) !== 0xffe2) invalid()
        break
      case 'webp':
        if (!riff || !/^WEBPVP8[ LX]/.test(text.slice(8)) || (text.slice(12, 16) === 'VP8X' && head[20] & 2)) invalid()
        break
      case 'png':
        if (!text.startsWith('\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR') ||
          (await readAt(file, size - 12, 12)).toString('hex') !== '0000000049454e44ae426082') invalid()
        break
      case 'jpg': case 'jpeg':
        if (!text.startsWith('\xff\xd8\xff') || (await readAt(file, size - 2, 2)).readUInt16BE(0) !== 0xffd9) invalid()
    }
  } finally {
    await file.close()
  }
}

interface Stream {
  codec_type: string
  codec_name: string
  width?: number
  height?: number
  avg_frame_rate?: string
  r_frame_rate?: string
  duration?: string
  sample_rate?: string
  channels?: number
  nb_read_frames?: string
  disposition?: { attached_pic?: number }
}
interface Probe {
  format: {format_name: string; duration?: string}
  streams: Stream[]
}

function rate(value?: string) {
  const [n,d] = (value || '').split('/').map(Number)
  return n > 0 && d > 0 ? n/d : 0
}

function checkStreams({format, streams}: Probe, ext: Extension) {
  const image = formats[ext].endsWith('_pipe')
  const audioOnly = ['mp3','m4a','wav'].includes(ext)
  if (format?.format_name !== formats[ext] || !streams?.length || streams.length > 8) invalid()
  if (!image && !(Number(format.duration) > 0 && Number(format.duration) <= maxDuration)) {
    invalid('无法读取时长或时长超过 30 分钟，请剪短后再上传')
  }
  const visual = streams.filter(s => s.codec_type === 'video' && !s.disposition?.attached_pic)
  const audio = streams.filter(s => s.codec_type === 'audio')
  if (visual.length !== (audioOnly ? 0 : 1) || (audioOnly && !audio.length) ||
    (image && streams.length !== 1) || !(Number((audioOnly ? audio[0] : visual[0])?.nb_read_frames) > 0)) invalid()
  for (const s of streams) {
    if (Number(s.duration) > maxDuration) invalid('演示站仅支持 30 分钟内的媒体')
    if (s.codec_type === 'audio') {
      if (!(Number(s.sample_rate) > 0 && Number(s.sample_rate) <= 192000 && s.channels && s.channels <= 8)) invalid()
      if ((ext === 'mp3' && s.codec_name !== 'mp3') || (ext === 'webm' && !['opus','vorbis'].includes(s.codec_name)) ||
        !/^(?:aac|alac|mp3|opus|vorbis|ac3|eac3|flac|pcm_[a-z0-9]+)$/.test(s.codec_name)) invalid()
    } else if (s.codec_type === 'video') {
      const {width:w, height:h} = s
      const still = image || s.disposition?.attached_pic
      if (!w || !h || Math.max(w,h) > (still ? 8192 : 4096) || w*h > (still ? imagePixels : videoPixels)) {
        invalid('图片最长边限 8192 像素、总像素限 3355 万，视频最高支持 4K')
      }
      if (still) {
        const codec = ext === 'jpg' || ext === 'jpeg' ? 'mjpeg' : ext
        if (image ? s.codec_name !== codec || Number(s.nb_read_frames) !== 1 : !['mjpeg','png'].includes(s.codec_name)) invalid()
      } else {
        const fps = rate(s.avg_frame_rate) || rate(s.r_frame_rate)
        if (!fps || fps > 120) invalid('演示站仅支持 120 帧/秒以内的视频')
        const codecs = ext === 'webm' ? ['vp8','vp9','av1'] : ['h264','hevc','av1','vp9','mpeg4','mjpeg','prores','dnxhd']
        if (!codecs.includes(s.codec_name)) invalid()
      }
    } else invalid('请导出仅含音视频轨道的独立文件')
  }
}

export async function validateDemoMedia(path: string, name: string, size: number) {
  const ext = demoExtension(name)
  await signature(path, size, ext)
  const format = formats[ext]
  let info: Probe
  try {
    // Force a single demuxer, disable external tracks and decode a bounded packet sample.
    const {stdout, stderr} = await execute('ffprobe', [
      '-v', 'error', '-max_alloc', '134217728', '-threads', '1', '-max_streams', '8',
      '-max_pixels', String(format.endsWith('_pipe') ? imagePixels : videoPixels),
      '-protocol_whitelist', 'file', '-format_whitelist', format, '-f', format.split(',')[0],
      ...(format === mov ? ['-enable_drefs','0','-use_absolute_path','0'] : []),
      '-probesize', '8388608', '-analyzeduration', '5000000', '-read_intervals', '%+#32', '-count_frames',
      '-show_entries', 'format=format_name,duration:stream=codec_type,codec_name,width,height,avg_frame_rate,r_frame_rate,duration,sample_rate,channels,nb_read_frames:stream_disposition=attached_pic',
      '-of', 'json', '-i', path
    ], { windowsHide: true, timeout: 12_000, killSignal: 'SIGKILL', maxBuffer: 128 * 1024 })
    if (stderr.trim()) invalid()
    info = JSON.parse(stdout)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') fail(503, '演示站媒体校验服务不可用，请联系管理员')
    invalid()
  }
  checkStreams(info, ext)
}
