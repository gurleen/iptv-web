import { z } from '@hono/zod-openapi'
import { bumpVersion } from '../../db'
import { IMAGE_HEIGHT, IMAGE_WIDTH, ImageError, decodeBase64, fetchImage, storeImage } from '../../lib/images'
import { baseUrl } from '../../output/lineup'
import { HttpError, IdParam, newRouter, notFound, route, valid } from '../hono'

const app = newRouter()
const T = ['Images']

export const ImageInput = z
  .object({
    url: z.string().optional().openapi({ description: 'http(s) URL to download the source image from' }),
    data: z.string().optional().openapi({ description: 'Source image as base64 (a data: URL is fine). Use instead of url.' }),
    fit: z.enum(['auto', 'cover', 'contain']).optional().openapi({
      description:
        'cover = scale and crop to fill; contain = whole image over a blurred backdrop; auto (default) = cover when the source is roughly landscape (about 4:3 to 2.4:1), else contain',
    }),
    anchor: z.enum(['center', 'top', 'bottom', 'left', 'right']).optional().openapi({ description: 'Which part to keep when cover crops (default center)' }),
  })
  .openapi('ImageInput')

export const HostedImage = z
  .object({
    url: z.string().openapi({ description: 'Public URL (no token needed); use it as an event image' }),
    key: z.string(),
    width: z.number(),
    height: z.number(),
    bytes: z.number(),
    contentType: z.string(),
    fit: z.enum(['cover', 'contain']),
    sourceWidth: z.number(),
    sourceHeight: z.number(),
    sourceFormat: z.string(),
  })
  .openapi('HostedImage')

const SIZE_NOTE = `Every image is normalized to exactly ${IMAGE_WIDTH}x${IMAGE_HEIGHT} JPEG (16:9). Sources: JPEG, PNG, WebP or GIF, max 20 MB / 16 MP.`

async function host(c: any, b: z.infer<typeof ImageInput>) {
  if (!b.url === !b.data) throw new HttpError(400, 'pass exactly one of url or data')
  try {
    const input = b.url ? await fetchImage(b.url) : decodeBase64(b.data!)
    const r = await storeImage(c.env, input, { fit: b.fit, anchor: b.anchor, sourceUrl: b.url })
    const { path, ...rest } = r
    return { url: `${baseUrl(c.env, c.req.raw)}${path}`, ...rest }
  } catch (e) {
    if (e instanceof ImageError) throw new HttpError(422, e.message)
    throw e
  }
}

app.openapi(
  route({
    method: 'post',
    path: '/images',
    tags: T,
    summary: 'Host an image',
    description: `Downloads (url) or takes (data) an image, resizes/crops it and stores it. ${SIZE_NOTE} Returns a public URL.`,
    body: ImageInput,
    response: HostedImage,
    status: 201,
  }),
  async (c) => c.json(await host(c, valid(c, 'json')), 201),
)

app.openapi(
  route({
    method: 'post',
    path: '/events/{id}/image',
    tags: T,
    summary: "Host an image and set it as an event's image",
    description: `Like POST /images, then sets the event's \`image\` to the hosted URL. ${SIZE_NOTE} Does not lock the event (rules keep an existing image).`,
    params: IdParam,
    body: ImageInput,
    response: z.object({ eventId: z.string(), image: HostedImage }),
    status: 201,
  }),
  async (c) => {
    const { id } = valid(c, 'param') as { id: string }
    const exists = await c.env.DB.prepare('SELECT 1 FROM events WHERE id = ?').bind(id).first()
    if (!exists) throw notFound('event')
    const image = await host(c, valid(c, 'json'))
    await c.env.DB.prepare('UPDATE events SET image = ?, updated_at = ? WHERE id = ?').bind(image.url, Date.now(), id).run()
    await bumpVersion(c.env, 'events_version')
    return c.json({ eventId: id, image }, 201)
  },
)

export default app
