import type { PhotonImage } from '@cf-wasm/photon'

// Loaded on first use so the 1.6 MB WASM module doesn't add to every request's startup.
type Photon = typeof import('@cf-wasm/photon')
let photonPromise: Promise<Photon> | undefined
const loadPhoton = () => (photonPromise ??= import('@cf-wasm/photon'))

/** Every hosted image is normalized to this size (16:9, for tvOS/iOS event cards). */
export const IMAGE_WIDTH = 1920
export const IMAGE_HEIGHT = 1080
export const IMAGE_MAX_SOURCE_BYTES = 20 * 1024 * 1024
/** Decoded RGBA must fit comfortably in a Worker's 128 MB. */
export const IMAGE_MAX_SOURCE_PIXELS = 16_000_000
const JPEG_QUALITY = 85

export type ImageFit = 'auto' | 'cover' | 'contain'
export type ImageAnchor = 'center' | 'top' | 'bottom' | 'left' | 'right'

export class ImageError extends Error {}

/** Read width/height from a PNG / JPEG / GIF / WebP header without decoding. */
export function imageSize(b: Uint8Array): { width: number; height: number; format: string } | null {
  const u16be = (o: number) => (b[o] << 8) | b[o + 1]
  const u16le = (o: number) => b[o] | (b[o + 1] << 8)
  const u24le = (o: number) => b[o] | (b[o + 1] << 8) | (b[o + 2] << 16)
  const u32be = (o: number) => ((b[o] << 24) >>> 0) + (b[o + 1] << 16) + (b[o + 2] << 8) + b[o + 3]
  const ascii = (o: number, n: number) => String.fromCharCode(...b.subarray(o, o + n))
  if (b.length >= 24 && b[0] === 0x89 && ascii(1, 3) === 'PNG') return { width: u32be(16), height: u32be(20), format: 'png' }
  if (b.length >= 10 && ascii(0, 3) === 'GIF') return { width: u16le(6), height: u16le(8), format: 'gif' }
  if (b.length >= 30 && ascii(0, 4) === 'RIFF' && ascii(8, 4) === 'WEBP') {
    const chunk = ascii(12, 4)
    if (chunk === 'VP8 ') return { width: u16le(26) & 0x3fff, height: u16le(28) & 0x3fff, format: 'webp' }
    if (chunk === 'VP8L') {
      const bits = b[21] | (b[22] << 8) | (b[23] << 16) | (b[24] << 24)
      return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1, format: 'webp' }
    }
    if (chunk === 'VP8X') return { width: u24le(24) + 1, height: u24le(27) + 1, format: 'webp' }
    return null
  }
  if (b.length >= 4 && b[0] === 0xff && b[1] === 0xd8) {
    let o = 2
    while (o + 9 < b.length) {
      if (b[o] !== 0xff) return null
      const marker = b[o + 1]
      if (marker === 0xff) {
        o++
        continue
      }
      // SOF0-SOF15, except DHT (C4), JPG (C8), DAC (CC)
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return { width: u16be(o + 7), height: u16be(o + 5), format: 'jpeg' }
      }
      o += 2 + u16be(o + 2)
    }
    return null
  }
  return null
}

/** Pick cover (crop to fill) or contain (fit inside a blurred backdrop) for 'auto'. */
export function resolveFit(fit: ImageFit, width: number, height: number): 'cover' | 'contain' {
  if (fit !== 'auto') return fit
  const ratio = width / height / (IMAGE_WIDTH / IMAGE_HEIGHT)
  // close to 16:9 (roughly 4:3 .. 2.4:1): crop; tall posters / squares: letterbox over a blurred backdrop
  return ratio >= 0.75 && ratio <= 1.35 ? 'cover' : 'contain'
}

/** Scale + crop window for a cover fit: the scaled size and the crop offset inside it. */
export function coverLayout(width: number, height: number, anchor: ImageAnchor = 'center', W = IMAGE_WIDTH, H = IMAGE_HEIGHT) {
  const scale = Math.max(W / width, H / height)
  const sw = Math.max(W, Math.round(width * scale))
  const sh = Math.max(H, Math.round(height * scale))
  const cx = anchor === 'left' ? 0 : anchor === 'right' ? sw - W : Math.round((sw - W) / 2)
  const cy = anchor === 'top' ? 0 : anchor === 'bottom' ? sh - H : Math.round((sh - H) / 2)
  return { sw, sh, x: cx, y: cy }
}

/** Scaled size + offset for a contain fit (whole image visible, centered). */
export function containLayout(width: number, height: number, W = IMAGE_WIDTH, H = IMAGE_HEIGHT) {
  const scale = Math.min(W / width, H / height)
  const sw = Math.min(W, Math.max(1, Math.round(width * scale)))
  const sh = Math.min(H, Math.max(1, Math.round(height * scale)))
  return { sw, sh, x: Math.round((W - sw) / 2), y: Math.round((H - sh) / 2) }
}

function coverImage(p: Photon, src: PhotonImage, W: number, H: number, anchor: ImageAnchor, filter: number) {
  const l = coverLayout(src.get_width(), src.get_height(), anchor, W, H)
  const scaled = p.resize(src, l.sw, l.sh, filter)
  if (l.sw === W && l.sh === H) return scaled
  const out = p.crop(scaled, l.x, l.y, l.x + W, l.y + H)
  scaled.free()
  return out
}

export type ProcessedImage = {
  bytes: Uint8Array
  contentType: 'image/jpeg'
  width: number
  height: number
  sourceWidth: number
  sourceHeight: number
  sourceFormat: string
  fit: 'cover' | 'contain'
}

/** Decode, then crop/letterbox to exactly IMAGE_WIDTH x IMAGE_HEIGHT and encode as JPEG. */
export async function processImage(input: Uint8Array, opts: { fit?: ImageFit; anchor?: ImageAnchor } = {}): Promise<ProcessedImage> {
  if (input.length > IMAGE_MAX_SOURCE_BYTES) throw new ImageError(`image too large (${input.length} bytes, max ${IMAGE_MAX_SOURCE_BYTES})`)
  const size = imageSize(input)
  if (!size) throw new ImageError('unsupported image format (use JPEG, PNG, WebP or GIF)')
  if (size.width * size.height > IMAGE_MAX_SOURCE_PIXELS) {
    throw new ImageError(`image is ${size.width}x${size.height}; max ${IMAGE_MAX_SOURCE_PIXELS / 1e6} megapixels`)
  }
  const p = await loadPhoton()
  const { SamplingFilter } = p
  let src: PhotonImage
  try {
    src = p.PhotonImage.new_from_byteslice(input)
  } catch (e) {
    throw new ImageError(`could not decode image: ${e instanceof Error ? e.message : String(e)}`)
  }
  const W = IMAGE_WIDTH
  const H = IMAGE_HEIGHT
  const sourceWidth = src.get_width()
  const sourceHeight = src.get_height()
  const fit = resolveFit(opts.fit ?? 'auto', sourceWidth, sourceHeight)
  let out: PhotonImage
  try {
    if (fit === 'cover') {
      out = coverImage(p, src, W, H, opts.anchor ?? 'center', SamplingFilter.CatmullRom)
    } else {
      // backdrop: tiny cover crop, blurred, scaled back up (cheap), then the whole image on top
      const small = coverImage(p, src, W / 20, H / 20, 'center', SamplingFilter.Triangle)
      p.gaussian_blur(small, 6)
      p.dec_brightness(small, 60)
      out = p.resize(small, W, H, SamplingFilter.Triangle)
      small.free()
      const l = containLayout(sourceWidth, sourceHeight, W, H)
      const fg = p.resize(src, l.sw, l.sh, SamplingFilter.CatmullRom)
      p.watermark(out, fg, BigInt(l.x), BigInt(l.y))
      fg.free()
    }
    const bytes = out.get_bytes_jpeg(JPEG_QUALITY)
    out.free()
    return { bytes, contentType: 'image/jpeg', width: W, height: H, sourceWidth, sourceHeight, sourceFormat: size.format, fit }
  } finally {
    src.free()
  }
}

/** Decode base64 (optionally a data: URL) to bytes. */
export function decodeBase64(data: string): Uint8Array {
  const s = data.replace(/^data:[^,]*,/, '').replace(/\s+/g, '')
  let bin: string
  try {
    bin = atob(s)
  } catch {
    throw new ImageError('data is not valid base64')
  }
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

/** Download an image (http/https), enforcing the size cap while streaming. */
export async function fetchImage(url: string): Promise<Uint8Array> {
  let u: URL
  try {
    u = new URL(url)
  } catch {
    throw new ImageError('invalid url')
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new ImageError('url must be http(s)')
  const res = await fetch(u, {
    headers: {
      'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15',
      accept: 'image/avif,image/webp,image/png,image/jpeg,image/*;q=0.8,*/*;q=0.5',
    },
    redirect: 'follow',
  }).catch((e) => {
    throw new ImageError(`could not fetch image: ${e instanceof Error ? e.message : String(e)}`)
  })
  if (!res.ok || !res.body) throw new ImageError(`could not fetch image: HTTP ${res.status}`)
  const declared = Number(res.headers.get('content-length') || 0)
  if (declared > IMAGE_MAX_SOURCE_BYTES) throw new ImageError(`image too large (${declared} bytes)`)
  const chunks: Uint8Array[] = []
  let total = 0
  const reader = res.body.getReader()
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.length
    if (total > IMAGE_MAX_SOURCE_BYTES) {
      await reader.cancel()
      throw new ImageError(`image too large (over ${IMAGE_MAX_SOURCE_BYTES} bytes)`)
    }
    chunks.push(value)
  }
  const out = new Uint8Array(total)
  let o = 0
  for (const c of chunks) {
    out.set(c, o)
    o += c.length
  }
  return out
}

export async function sha256Hex(bytes: Uint8Array, len = 32) {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes as Uint8Array<ArrayBuffer>))
  return [...d].map((x) => x.toString(16).padStart(2, '0')).join('').slice(0, len)
}

/** Process and store in R2 under a content-addressed key; returns the public path + details. */
export async function storeImage(env: Env, input: Uint8Array, opts: { fit?: ImageFit; anchor?: ImageAnchor; sourceUrl?: string } = {}) {
  const img = await processImage(input, opts)
  const key = `images/${await sha256Hex(img.bytes)}.jpg`
  await env.BUCKET.put(key, img.bytes, {
    httpMetadata: { contentType: img.contentType, cacheControl: 'public, max-age=31536000, immutable' },
    customMetadata: { sourceUrl: (opts.sourceUrl ?? '').slice(0, 1000), fit: img.fit },
  })
  const { bytes, ...info } = img
  return { key, path: `/${key}`, bytes: bytes.length, ...info }
}
