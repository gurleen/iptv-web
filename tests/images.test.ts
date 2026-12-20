import { PhotonImage } from '@cf-wasm/photon'
import { describe, expect, it } from 'vitest'
import { ImageError, containLayout, coverLayout, decodeBase64, imageSize, processImage, resolveFit } from '../src/server/lib/images'

function makeImage(w: number, h: number) {
  const px = new Uint8Array(w * h * 4)
  for (let i = 0; i < w * h; i++) px.set([(i * 7) % 255, (i * 13) % 255, 120, 255], i * 4)
  return new PhotonImage(px, w, h)
}

describe('imageSize', () => {
  it('reads PNG, JPEG and WebP headers', () => {
    const img = makeImage(321, 123)
    expect(imageSize(img.get_bytes())).toEqual({ width: 321, height: 123, format: 'png' })
    expect(imageSize(img.get_bytes_jpeg(80))).toEqual({ width: 321, height: 123, format: 'jpeg' })
    expect(imageSize(img.get_bytes_webp())).toMatchObject({ width: 321, height: 123, format: 'webp' })
    img.free()
  })
  it('rejects unknown data', () => {
    expect(imageSize(new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"/>'))).toBeNull()
  })
})

describe('layouts', () => {
  it('picks cover for landscape and contain for posters', () => {
    expect(resolveFit('auto', 1920, 1080)).toBe('cover')
    expect(resolveFit('auto', 1600, 1200)).toBe('cover')
    expect(resolveFit('auto', 1000, 1500)).toBe('contain')
    expect(resolveFit('auto', 1000, 1000)).toBe('contain')
    expect(resolveFit('cover', 1000, 1500)).toBe('cover')
  })
  it('cover crops a 4:3 image to 16:9', () => {
    const l = coverLayout(1600, 1200, 'center')
    expect(l.sw).toBe(1920)
    expect(l.sh).toBe(1440)
    expect(l.y).toBe(180)
    expect(coverLayout(1600, 1200, 'top').y).toBe(0)
    expect(coverLayout(1600, 1200, 'bottom').y).toBe(360)
  })
  it('contain centers a poster', () => {
    expect(containLayout(1000, 1500)).toEqual({ sw: 720, sh: 1080, x: 600, y: 0 })
  })
})

describe('processImage', () => {
  it('normalizes a tall poster to 1920x1080 JPEG', async () => {
    const img = makeImage(400, 600)
    const out = await processImage(img.get_bytes_jpeg(90))
    img.free()
    expect(out.fit).toBe('contain')
    expect(imageSize(out.bytes)).toEqual({ width: 1920, height: 1080, format: 'jpeg' })
    expect(out).toMatchObject({ sourceWidth: 400, sourceHeight: 600, sourceFormat: 'jpeg' })
  })
  it('normalizes a 4:3 PNG to 1920x1080 by cropping', async () => {
    const img = makeImage(800, 600)
    const out = await processImage(img.get_bytes(), { anchor: 'top' })
    img.free()
    expect(out.fit).toBe('cover')
    expect(imageSize(out.bytes)).toEqual({ width: 1920, height: 1080, format: 'jpeg' })
  })
  it('refuses non-images', async () => {
    await expect(processImage(new TextEncoder().encode('hello'))).rejects.toThrow(ImageError)
  })
  it('decodes base64 and data URLs', () => {
    expect([...decodeBase64('data:image/png;base64,AAEC')]).toEqual([0, 1, 2])
  })
})
