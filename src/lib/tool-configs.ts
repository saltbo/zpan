// Pure functions that build config fields for tool integrations.
// PicGo and uPic return field lists (for GUI field-by-field entry).
// ShareX returns a downloadable .sxcu JSON.
// Field labels come from the locale files (settings.ihost.tools.*), the same
// way the error messages in api.ts and eplist.ts resolve through i18next.
import i18next from 'i18next'

export interface ToolConfigParams {
  appHost: string
  apiKey: string
}

// Each field maps to a GUI input in the tool's settings panel.
export interface ToolConfigField {
  label: string
  value: string
}

export function buildPicGoFields(params: ToolConfigParams): ToolConfigField[] {
  const { appHost, apiKey } = params
  return [
    { label: i18next.t('settings.ihost.tools.picgo.fieldApiUrl'), value: `${appHost}/api/image-hosting/images` },
    { label: i18next.t('settings.ihost.tools.picgo.fieldParamName'), value: 'file' },
    { label: i18next.t('settings.ihost.tools.picgo.fieldJsonPath'), value: 'data.url' },
    {
      label: i18next.t('settings.ihost.tools.picgo.fieldCustomHeader'),
      value: JSON.stringify({ Authorization: `Bearer ${apiKey}` }),
    },
  ]
}

export function buildUPicFields(params: ToolConfigParams): ToolConfigField[] {
  const { appHost, apiKey } = params
  return [
    { label: i18next.t('settings.ihost.tools.upic.fieldApiUrl'), value: `${appHost}/api/image-hosting/images` },
    { label: i18next.t('settings.ihost.tools.upic.fieldMethod'), value: 'POST' },
    { label: i18next.t('settings.ihost.tools.upic.fieldFileField'), value: 'file' },
    { label: i18next.t('settings.ihost.tools.upic.fieldHeaderName'), value: 'Authorization' },
    { label: i18next.t('settings.ihost.tools.upic.fieldHeaderValue'), value: `Bearer ${apiKey}` },
    { label: i18next.t('settings.ihost.tools.upic.fieldResponseUrlPath'), value: '["data", "url"]' },
  ]
}

export function buildShareXConfig(params: ToolConfigParams): object {
  const { appHost, apiKey } = params
  return {
    Version: '15.0.0',
    Name: 'ZPan Image Host',
    DestinationType: 'ImageUploader, FileUploader',
    RequestMethod: 'POST',
    RequestURL: `${appHost}/api/image-hosting/images`,
    Headers: { Authorization: `Bearer ${apiKey}` },
    Body: 'MultipartFormData',
    FileFormName: 'file',
    URL: '{json:data.url}',
    ErrorMessage: '{json:error}',
  }
}

export function buildShareXConfigString(params: ToolConfigParams): string {
  return JSON.stringify(buildShareXConfig(params), null, 2)
}
