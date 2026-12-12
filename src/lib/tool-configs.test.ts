import { beforeAll, describe, expect, it } from 'vitest'
import i18n, { i18nReady } from '@/i18n'
import { buildPicGoFields, buildShareXConfig, buildShareXConfigString, buildUPicFields } from './tool-configs'

const paramsWithKey = { appHost: 'https://zpan.example.com', apiKey: 'test-key-123' }
const paramsNoKey = { appHost: 'https://zpan.example.com', apiKey: '<apiKey>' }

// The field labels resolve through i18next, so the suite needs the i18n
// instance initialized before the build functions run (same pattern as api.test.ts).
beforeAll(async () => {
  await i18nReady
  await i18n.changeLanguage('en')
})

describe('buildPicGoFields', () => {
  it('returns 4 fields for picgo-plugin-web-uploader GUI', () => {
    const fields = buildPicGoFields(paramsWithKey)
    expect(fields).toHaveLength(4)
  })

  it('includes URL, paramName, jsonPath, and customHeader', () => {
    const fields = buildPicGoFields(paramsWithKey)
    const labels = fields.map((f) => f.label)
    expect(labels).toContain('API URL')
    expect(labels).toContain('POST parameter name (paramName)')
    expect(labels).toContain('JSON path (jsonPath)')
    expect(labels).toContain('Custom request header (customHeader)')
  })

  it('injects appHost into URL field', () => {
    const fields = buildPicGoFields(paramsWithKey)
    const urlField = fields.find((f) => f.label === 'API URL')
    expect(urlField?.value).toBe('https://zpan.example.com/api/image-hosting/images')
  })

  it('injects apiKey into customHeader', () => {
    const fields = buildPicGoFields(paramsWithKey)
    const headerField = fields.find((f) => f.label === 'Custom request header (customHeader)')
    expect(headerField?.value).toContain('test-key-123')
  })

  it('uses placeholder when key is not set', () => {
    const fields = buildPicGoFields(paramsNoKey)
    const headerField = fields.find((f) => f.label === 'Custom request header (customHeader)')
    expect(headerField?.value).toContain('<apiKey>')
  })
})

describe('buildUPicFields', () => {
  it('returns 6 fields for uPic Custom Host GUI', () => {
    const fields = buildUPicFields(paramsWithKey)
    expect(fields).toHaveLength(6)
  })

  it('includes URL, method, file field, header name/value, and response URL path', () => {
    const fields = buildUPicFields(paramsWithKey)
    const labels = fields.map((f) => f.label)
    expect(labels).toContain('API URL')
    expect(labels).toContain('Request method')
    expect(labels).toContain('File field name')
    expect(labels).toContain('Header name')
    expect(labels).toContain('Header value')
    expect(labels).toContain('Response URL path')
  })

  it('header value uses Bearer format', () => {
    const fields = buildUPicFields(paramsWithKey)
    const headerValue = fields.find((f) => f.label === 'Header value')
    expect(headerValue?.value).toBe('Bearer test-key-123')
  })

  it('response URL path uses array notation', () => {
    const fields = buildUPicFields(paramsWithKey)
    const urlPath = fields.find((f) => f.label === 'Response URL path')
    expect(urlPath?.value).toBe('["data", "url"]')
  })

  it('uses placeholder when key is not set', () => {
    const fields = buildUPicFields(paramsNoKey)
    const headerValue = fields.find((f) => f.label === 'Header value')
    expect(headerValue?.value).toContain('<apiKey>')
  })
})

describe('buildShareXConfig', () => {
  it('returns a plain object', () => {
    const result = buildShareXConfig(paramsWithKey)
    expect(typeof result).toBe('object')
    expect(result).not.toBeNull()
  })

  it('matches snapshot with key', () => {
    expect(buildShareXConfig(paramsWithKey)).toMatchInlineSnapshot(`
      {
        "Body": "MultipartFormData",
        "DestinationType": "ImageUploader, FileUploader",
        "ErrorMessage": "{json:error}",
        "FileFormName": "file",
        "Headers": {
          "Authorization": "Bearer test-key-123",
        },
        "Name": "ZPan Image Host",
        "RequestMethod": "POST",
        "RequestURL": "https://zpan.example.com/api/image-hosting/images",
        "URL": "{json:data.url}",
        "Version": "15.0.0",
      }
    `)
  })

  it('serialises to valid JSON string', () => {
    const str = buildShareXConfigString(paramsWithKey)
    expect(() => JSON.parse(str)).not.toThrow()
  })

  it('uses placeholder when key is not set', () => {
    const str = buildShareXConfigString(paramsNoKey)
    expect(str).toContain('<apiKey>')
  })
})

describe('localized field labels', () => {
  it('renders the original Chinese labels in the zh locale', async () => {
    await i18n.changeLanguage('zh')
    try {
      const picgoLabels = buildPicGoFields(paramsWithKey).map((f) => f.label)
      const upicLabels = buildUPicFields(paramsWithKey).map((f) => f.label)
      expect(picgoLabels).toContain('API地址 (URL)')
      expect(picgoLabels).toContain('POST参数名 (paramName)')
      expect(upicLabels).toContain('请求方式 (Method)')
      expect(upicLabels).toContain('URL 路径 (Response URL Path)')
    } finally {
      await i18n.changeLanguage('en')
    }
  })
})
