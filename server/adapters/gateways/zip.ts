import { Inflate, unzipSync, Zip, ZipDeflate, ZipPassThrough, type Zippable, zipSync } from 'fflate'
import type {
  CompressionSourceDirectory,
  StreamingZipExtraction,
  StreamingZipFile,
  ValidatedZip,
  ZipDirectoryEntry,
  ZipDirectoryPlan,
  ZipGateway,
  ZipSourceObject,
  ZipSourceStream,
} from '../../usecases/ports'
import { ZIP_EXTRACT_LIMITS } from '../../usecases/ports'

const textDecoder = new TextDecoder()

interface CentralDirectoryEntry extends ZipDirectoryEntry {
  flags: number
  externalAttributes: number
}

function createZipArchive(objects: ZipSourceObject[], directories: CompressionSourceDirectory[] = []): Uint8Array {
  const zippable: Zippable = {}
  for (const directory of directories) zippable[`${directory.archivePath}/`] = new Uint8Array()
  for (const object of objects) zippable[object.archivePath] = object.bytes
  return zipSync(zippable, { level: 6 })
}

function createZipArchiveStream(
  sources: ZipSourceStream[],
  directories: CompressionSourceDirectory[] = [],
): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      const zip = new Zip()
      zip.ondata = (error, chunk, final) => {
        if (error) {
          controller.error(error)
          return
        }
        if (chunk) controller.enqueue(new Uint8Array(chunk))
        if (final) controller.close()
      }

      void streamZipEntries(zip, sources, directories, async () => {}).catch((error) => {
        zip.terminate()
        controller.error(error)
      })
    },
  })
}

async function streamZipEntries(
  zip: Zip,
  sources: ZipSourceStream[],
  directories: CompressionSourceDirectory[],
  waitForWrites: () => Promise<void>,
): Promise<void> {
  for (const directory of directories) {
    const entry = new ZipPassThrough(`${directory.archivePath}/`)
    zip.add(entry)
    entry.push(new Uint8Array(), true)
    await waitForWrites()
  }

  for (const source of sources) {
    const entry = new ZipDeflate(source.archivePath, { level: 6 })
    zip.add(entry)
    await pushStreamToZipEntry(await source.openStream(), entry, waitForWrites)
  }

  zip.end()
}

async function pushStreamToZipEntry(
  stream: ReadableStream<Uint8Array>,
  entry: ZipDeflate,
  waitForWrites: () => Promise<void>,
): Promise<void> {
  const reader = stream.getReader()
  for (;;) {
    const { done, value } = await reader.read()
    if (done) {
      entry.push(new Uint8Array(), true)
      await waitForWrites()
      return
    }
    entry.push(value, false)
    await waitForWrites()
  }
}

function validateAndExtractZip(data: Uint8Array): ValidatedZip {
  const entries = readCentralDirectory(data)
  validateEntries(entries)

  const fileNames = new Set(entries.filter((entry) => !isDirectoryEntry(entry)).map((entry) => entry.name))
  const unzipped = unzipSync(data, { filter: (file) => fileNames.has(file.name) })
  const folders = collectFolders(entries)
  const files = Object.entries(unzipped).map(([path, bytes]) => {
    const parts = pathParts(path)
    return {
      path,
      name: parts[parts.length - 1],
      parentPath: parts.slice(0, -1).join('/'),
      bytes,
      size: bytes.length,
    }
  })

  const totalBytes = files.reduce((sum, file) => sum + file.size, 0)
  if (totalBytes > ZIP_EXTRACT_LIMITS.totalOutputBytes) {
    throw new Error(`ZIP extraction output exceeds ${ZIP_EXTRACT_LIMITS.totalOutputBytes} bytes`)
  }

  return { files, folders, totalBytes }
}

async function validateZipDirectory(
  size: number,
  readRange: (start: number, end: number) => Promise<Uint8Array>,
): Promise<ZipDirectoryPlan> {
  const tailLength = Math.min(size, 65557)
  const tailOffset = size - tailLength
  const tail = await readRange(tailOffset, size - 1)
  const eocd = findEndOfCentralDirectory(tail)
  const entryCount = uint16(tail, eocd + 10)
  const centralDirectorySize = uint32(tail, eocd + 12)
  const centralDirectoryOffset = uint32(tail, eocd + 16)
  if (entryCount === 0xffff || centralDirectorySize === 0xffffffff || centralDirectoryOffset === 0xffffffff) {
    throw new Error('ZIP64 archives are not supported')
  }

  const centralDirectory = await readRange(centralDirectoryOffset, centralDirectoryOffset + centralDirectorySize - 1)
  const entries = readCentralDirectoryEntries(centralDirectory, entryCount)
  if (entries.some(isZip64Entry)) throw new Error('ZIP64 archives are not supported')
  validateEntries(entries)

  return {
    folders: collectFolders(entries),
    totalBytes: totalEntryBytes(entries),
    fileCount: entries.filter((entry) => !isDirectoryEntry(entry)).length,
    entries: entries.map(({ name, compression, compressedSize, uncompressedSize, localHeaderOffset }) => ({
      name,
      compression,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
    })),
  }
}

// Reads each entry at the offset and compressed size its central directory
// record gives. Streaming writers set the data-descriptor flag and leave sizes
// out of the local header, and entry data can hold ZIP signatures of its own
// (a stored .docx, .jar or .zip, or deflate output that happens to contain
// them), so scanning the data for the next signature misplaces entries (#889).
async function streamValidatedZip(
  data: ReadableStream<Uint8Array>,
  plan: ZipDirectoryPlan,
  onFile: (file: StreamingZipFile) => Promise<void>,
): Promise<StreamingZipExtraction> {
  const input = createByteReader(data)
  const output = { totalBytes: 0 }
  const entries = [...plan.entries].sort((a, b) => a.localHeaderOffset - b.localHeaderOffset)

  try {
    for (const entry of entries) {
      if (entry.localHeaderOffset < input.position) throw new Error('ZIP entries overlap')
      await input.skip(entry.localHeaderOffset - input.position)
      const header = await input.read(30)
      if (uint32(header, 0) !== 0x04034b50) throw new Error('Invalid ZIP local file header')
      await input.skip(uint16(header, 26) + uint16(header, 28))

      if (entry.name.endsWith('/')) {
        await input.skip(entry.compressedSize)
        continue
      }
      await streamZipEntry(input, entry, output, onFile)
    }
  } finally {
    await input.cancel()
  }

  return { folders: plan.folders, totalBytes: output.totalBytes }
}

async function streamZipEntry(
  input: ByteReader,
  entry: ZipDirectoryEntry,
  output: { totalBytes: number },
  onFile: (file: StreamingZipFile) => Promise<void>,
): Promise<void> {
  const parts = pathParts(entry.name)
  const stream = new TransformStream<Uint8Array, Uint8Array>()
  const writer = stream.writable.getWriter()
  let resolveSize: (value: number) => void = () => {}
  let rejectSize: (error: unknown) => void = () => {}
  const sizePromise = new Promise<number>((resolve, reject) => {
    resolveSize = resolve
    rejectSize = reject
  })
  sizePromise.catch(() => {})

  let consumerError: unknown
  const consumer = Promise.resolve()
    .then(() =>
      onFile({
        path: entry.name,
        name: parts[parts.length - 1],
        parentPath: parts.slice(0, -1).join('/'),
        stream: stream.readable,
        size: sizePromise,
      }),
    )
    .then(
      () => 'done' as const,
      (error: unknown) => {
        consumerError = error
        return 'done' as const
      },
    )

  // The consumer may stop reading (a failed object write) before the entry
  // ends, and a write would then wait forever, so each write races it.
  const whileConsumerReads = async (operation: Promise<void>) => {
    const settled = operation.then(
      () => 'written' as const,
      () => 'failed' as const,
    )
    if ((await Promise.race([settled, consumer])) !== 'written') {
      await consumer
      throw consumerError ?? new Error('ZIP entry stream closed before all data was written')
    }
  }

  let size = 0
  const deliver = async (chunk: Uint8Array) => {
    if (chunk.byteLength === 0) return
    size += chunk.byteLength
    output.totalBytes += chunk.byteLength
    if (size > ZIP_EXTRACT_LIMITS.singleFileBytes) {
      throw new Error(`ZIP entry exceeds ${ZIP_EXTRACT_LIMITS.singleFileBytes} bytes`)
    }
    if (output.totalBytes > ZIP_EXTRACT_LIMITS.totalOutputBytes) {
      throw new Error(`ZIP extraction output exceeds ${ZIP_EXTRACT_LIMITS.totalOutputBytes} bytes`)
    }
    await whileConsumerReads(writer.write(chunk))
  }

  try {
    const pending: Uint8Array[] = []
    const inflate = entry.compression === 8 ? new Inflate((chunk) => pending.push(chunk)) : null
    let remaining = entry.compressedSize
    while (remaining > 0) {
      const chunk = await input.next(remaining)
      remaining -= chunk.byteLength
      if (!inflate) {
        await deliver(chunk)
        continue
      }
      inflate.push(chunk, remaining === 0)
      while (pending.length > 0) await deliver(pending.shift() as Uint8Array)
    }
    while (pending.length > 0) await deliver(pending.shift() as Uint8Array)
    if (size !== entry.uncompressedSize) throw new Error('ZIP entry size does not match its directory record')

    writer.close().catch(() => {})
    resolveSize(size)
  } catch (error) {
    writer.abort(error).catch(() => {})
    rejectSize(error)
    await consumer
    throw error
  }

  await consumer
  if (consumerError !== undefined) throw consumerError
}

interface ByteReader {
  readonly position: number
  next(max: number): Promise<Uint8Array>
  read(length: number): Promise<Uint8Array>
  skip(length: number): Promise<void>
  cancel(): Promise<void>
}

function createByteReader(stream: ReadableStream<Uint8Array>): ByteReader {
  const reader = stream.getReader()
  let buffered: Uint8Array = new Uint8Array()
  let position = 0

  const next = async (max: number): Promise<Uint8Array> => {
    while (buffered.byteLength === 0) {
      const { done, value } = await reader.read()
      if (done) throw new Error('Unexpected end of ZIP data')
      buffered = value
    }
    const chunk = buffered.subarray(0, Math.min(max, buffered.byteLength))
    buffered = buffered.subarray(chunk.byteLength)
    position += chunk.byteLength
    return chunk
  }

  return {
    get position() {
      return position
    },
    next,
    async read(length) {
      const out = new Uint8Array(length)
      let offset = 0
      while (offset < length) {
        const chunk = await next(length - offset)
        out.set(chunk, offset)
        offset += chunk.byteLength
      }
      return out
    },
    async skip(length) {
      let remaining = length
      while (remaining > 0) remaining -= (await next(remaining)).byteLength
    },
    async cancel() {
      await reader.cancel().catch(() => {})
    },
  }
}

function validateEntries(entries: CentralDirectoryEntry[]): void {
  let fileCount = 0
  let totalBytes = 0

  for (const entry of entries) {
    validatePath(entry.name)
    if ((entry.flags & 1) === 1) throw new Error('Encrypted ZIP archives are not supported')
    if (isUnsupportedUnixType(entry.externalAttributes)) throw new Error('ZIP contains unsupported entry type')
    if (entry.compression !== 0 && entry.compression !== 8)
      throw new Error('ZIP contains unsupported compression method')

    const directory = isDirectoryEntry(entry)
    const depth = directoryDepth(entry.name, directory)
    if (depth > ZIP_EXTRACT_LIMITS.directoryDepth) {
      throw new Error(`ZIP directory depth exceeds ${ZIP_EXTRACT_LIMITS.directoryDepth}`)
    }

    if (!directory) {
      fileCount += 1
      totalBytes += entry.uncompressedSize
      if (entry.uncompressedSize > ZIP_EXTRACT_LIMITS.singleFileBytes) {
        throw new Error(`ZIP entry exceeds ${ZIP_EXTRACT_LIMITS.singleFileBytes} bytes`)
      }
      if (fileCount > ZIP_EXTRACT_LIMITS.fileCount) {
        throw new Error(`ZIP file count exceeds ${ZIP_EXTRACT_LIMITS.fileCount}`)
      }
      if (totalBytes > ZIP_EXTRACT_LIMITS.totalOutputBytes) {
        throw new Error(`ZIP extraction output exceeds ${ZIP_EXTRACT_LIMITS.totalOutputBytes} bytes`)
      }
    }
  }
}

function readCentralDirectory(data: Uint8Array): CentralDirectoryEntry[] {
  const eocd = findEndOfCentralDirectory(data)
  const entryCount = uint16(data, eocd + 10)
  const offset = uint32(data, eocd + 16)
  return readCentralDirectoryEntries(data, entryCount, offset)
}

function readCentralDirectoryEntries(data: Uint8Array, entryCount: number, startOffset = 0): CentralDirectoryEntry[] {
  let offset = startOffset
  const entries: CentralDirectoryEntry[] = []

  for (let i = 0; i < entryCount; i += 1) {
    if (uint32(data, offset) !== 0x02014b50) throw new Error('Invalid ZIP central directory')

    const flags = uint16(data, offset + 8)
    const compression = uint16(data, offset + 10)
    const compressedSize = uint32(data, offset + 20)
    const uncompressedSize = uint32(data, offset + 24)
    const nameLength = uint16(data, offset + 28)
    const extraLength = uint16(data, offset + 30)
    const commentLength = uint16(data, offset + 32)
    const externalAttributes = uint32(data, offset + 38)
    const localHeaderOffset = uint32(data, offset + 42)
    const nameStart = offset + 46
    const name = textDecoder.decode(data.subarray(nameStart, nameStart + nameLength))
    entries.push({ name, flags, compression, compressedSize, uncompressedSize, externalAttributes, localHeaderOffset })
    offset = nameStart + nameLength + extraLength + commentLength
  }

  return entries
}

function totalEntryBytes(entries: CentralDirectoryEntry[]): number {
  return entries.reduce((sum, entry) => sum + (isDirectoryEntry(entry) ? 0 : entry.uncompressedSize), 0)
}

function findEndOfCentralDirectory(data: Uint8Array): number {
  const minOffset = Math.max(0, data.length - 65557)
  for (let offset = data.length - 22; offset >= minOffset; offset -= 1) {
    if (uint32(data, offset) === 0x06054b50) return offset
  }
  throw new Error('Invalid ZIP archive')
}

function collectFolders(entries: CentralDirectoryEntry[]): string[] {
  const folders = new Set<string>()
  for (const entry of entries) {
    collectPathFolders(entry.name, isDirectoryEntry(entry), folders)
  }
  return [...folders].sort((a, b) => pathParts(a).length - pathParts(b).length || a.localeCompare(b))
}

function collectPathFolders(path: string, directory: boolean, folders: Set<string>): void {
  const parts = pathParts(path)
  const max = directory ? parts.length : parts.length - 1
  for (let i = 1; i <= max; i += 1) folders.add(parts.slice(0, i).join('/'))
}

function validatePath(path: string): void {
  if (path.length === 0) throw new Error('ZIP contains an empty path')
  if (path.includes('\\')) throw new Error('ZIP paths must use forward slashes')
  if (path.startsWith('/') || /^[A-Za-z]:\//.test(path)) {
    throw new Error('ZIP contains an absolute path')
  }
  const parts = path.split('/')
  const lastIndex = parts.length - 1
  if (parts.some((part, index) => part.length === 0 && index !== lastIndex)) {
    throw new Error('ZIP contains an empty path segment')
  }
  if (parts.length === 0) throw new Error('ZIP contains an empty path')
  if (parts.some((part) => part === '..')) throw new Error('ZIP paths cannot contain ..')
}

function isZip64Entry(entry: CentralDirectoryEntry): boolean {
  return (
    entry.compressedSize === 0xffffffff ||
    entry.uncompressedSize === 0xffffffff ||
    entry.localHeaderOffset === 0xffffffff
  )
}

function isDirectoryEntry(entry: CentralDirectoryEntry): boolean {
  return entry.name.endsWith('/')
}

function isUnsupportedUnixType(externalAttributes: number): boolean {
  const mode = externalAttributes >>> 16
  const type = mode & 0o170000
  return type !== 0 && type !== 0o100000 && type !== 0o040000
}

function directoryDepth(path: string, directory: boolean): number {
  const parts = pathParts(path)
  return directory ? parts.length : Math.max(0, parts.length - 1)
}

function pathParts(path: string): string[] {
  return path.split('/').filter((part) => part.length > 0)
}

function uint16(data: Uint8Array, offset: number): number {
  return data[offset] | (data[offset + 1] << 8)
}

function uint32(data: Uint8Array, offset: number): number {
  return (data[offset] | (data[offset + 1] << 8) | (data[offset + 2] << 16) | (data[offset + 3] << 24)) >>> 0
}

export function createZipGateway(): ZipGateway {
  return {
    createZipArchive,
    createZipArchiveStream,
    validateAndExtractZip,
    validateZipDirectory,
    streamValidatedZip,
  }
}
