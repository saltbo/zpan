export const ALLOWED_IMAGE_MIMES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'] as const
export type AllowedImageMime = (typeof ALLOWED_IMAGE_MIMES)[number]

export const IMAGE_UPLOAD_FORMATS = ALLOWED_IMAGE_MIMES.map((mime) => mime.slice('image/'.length).toUpperCase()).join(
  ', ',
)

export const IMAGE_UPLOAD_TYPE_MESSAGE = {
  en: 'Only images are accepted. Supported formats: {formats}.',
  zh: '仅支持上传图片。支持的格式：{formats}。',
} as const
