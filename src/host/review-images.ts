import sharp from 'sharp'
import { reviewImageLimit } from '../shared/review-posts.js'

export interface ReviewImage {
  image: Uint8Array
  thumbnail: Uint8Array
}

const inputPixels = 24_000_000

export async function normalizeReviewImage(input: Buffer): Promise<ReviewImage> {
  if (!input.length || input.length >= reviewImageLimit) throw new Error('图片必须小于 5 MiB')

  // 先判断容器，再启用解码，避免将上传内容交给其他格式的加载器。
  const png = input.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
  const jpeg = input[0] === 0xff && input[1] === 0xd8 && input[2] === 0xff
  const webp = input.toString('ascii', 0, 4) === 'RIFF' && input.toString('ascii', 8, 12) === 'WEBP'
  if (!(png || jpeg || webp)) throw new Error('请选择 PNG、JPEG 或 WebP 图片')

  try {
    const source = sharp(input, { limitInputPixels: inputPixels, failOn: 'warning' })
    const { format, width, height, pages } = await source.metadata()
    const expectedFormat = png ? 'png' : jpeg ? 'jpeg' : 'webp'
    if (format !== expectedFormat || !width || !height || width * height > inputPixels || (pages ?? 1) > 1) {
      throw new Error('invalid image metadata')
    }
    const image = await source.autoOrient().resize(2400, 2400, { fit: 'inside', withoutEnlargement: true })
      .webp({ quality: 90 }).toBuffer()
    const thumbnail = await sharp(image).resize(640, 640, { fit: 'inside', withoutEnlargement: true })
      .webp({ quality: 78 }).toBuffer()
    return { image, thumbnail }
  } catch {
    throw new Error('图片无法解码，请上传有效的静态图片（最多 2,400 万像素）')
  }
}
