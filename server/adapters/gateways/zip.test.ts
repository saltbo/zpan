import { zipSync } from 'fflate'
import { describe, expect, it } from 'vitest'
import { createZipGateway } from './zip'

const zip = createZipGateway()

const LOCAL_HEADER = [0x50, 0x4b, 0x03, 0x04]
const DATA_DESCRIPTOR = [0x50, 0x4b, 0x07, 0x08]
const CENTRAL_HEADER = [0x50, 0x4b, 0x01, 0x02]

function noise(size: number, seed: number): Uint8Array {
  const bytes = new Uint8Array(size)
  let state = seed
  for (let index = 0; index < size; index += 1) {
    state ^= state << 13
    state ^= state >>> 17
    state ^= state << 5
    bytes[index] = state
  }
  return bytes
}

function concat(...parts: (Uint8Array | number[])[]): Uint8Array {
  const arrays = parts.map((part) => (part instanceof Uint8Array ? part : Uint8Array.from(part)))
  const out = new Uint8Array(arrays.reduce((sum, part) => sum + part.byteLength, 0))
  let offset = 0
  for (const part of arrays) {
    out.set(part, offset)
    offset += part.byteLength
  }
  return out
}

function indexOf(haystack: Uint8Array, needle: number[]): number {
  outer: for (let index = 0; index <= haystack.length - needle.length; index += 1) {
    for (let j = 0; j < needle.length; j += 1) if (haystack[index + j] !== needle[j]) continue outer
    return index
  }
  return -1
}

function streamOf(bytes: Uint8Array, chunkSize: number): ReadableStream<Uint8Array> {
  let offset = 0
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= bytes.length) {
        controller.close()
        return
      }
      controller.enqueue(bytes.slice(offset, offset + chunkSize))
      offset += chunkSize
    },
  })
}

async function streamToBytes(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  return new Uint8Array(await new Response(stream).arrayBuffer())
}

async function compress(entries: Record<string, Uint8Array>): Promise<Uint8Array> {
  return streamToBytes(
    zip.createZipArchiveStream(
      Object.entries(entries).map(([archivePath, bytes]) => ({
        archivePath,
        openStream: async () => streamOf(bytes, bytes.byteLength),
      })),
    ),
  )
}

async function extract(archive: Uint8Array, chunkSize: number) {
  const plan = await zip.validateZipDirectory(archive.byteLength, async (start, end) => archive.slice(start, end + 1))
  const files = new Map<string, Uint8Array>()
  const result = await zip.streamValidatedZip(streamOf(archive, chunkSize), plan, async (file) => {
    const [bytes, size] = await Promise.all([streamToBytes(file.stream), file.size])
    expect(size).toBe(bytes.byteLength)
    files.set(file.path, bytes)
  })
  return { files, result }
}

describe('zip gateway streaming extraction', () => {
  // A ZIP that holds an office document, jar or another ZIP stores that inner
  // archive's bytes nearly verbatim, so its local headers appear inside the
  // outer entry's data. Streaming entries are written with data descriptors,
  // so the reader must take entry boundaries from the central directory
  // instead of scanning entry data for signatures (#889).
  it('extracts an archive whose entry data contains another ZIP [spec: background-jobs/extract-embedded-signatures]', async () => {
    const inner = zipSync({ 'media/a.bin': noise(100_000, 7), 'media/b.bin': noise(100_000, 11) }, { level: 0 })
    const archive = await compress({ 'report.docx': inner, 'notes.txt': noise(1000, 3) })
    // The inner archive's own local header sits inside the first entry's data.
    expect(indexOf(archive.subarray(4), LOCAL_HEADER) + 4).toBeLessThan(inner.byteLength)

    for (const chunkSize of [1, 4096, 65_536, archive.byteLength]) {
      const { files, result } = await extract(archive, chunkSize)
      expect([...files.keys()].sort()).toEqual(['notes.txt', 'report.docx'])
      expect(files.get('report.docx')).toEqual(inner)
      expect(files.get('notes.txt')).toEqual(noise(1000, 3))
      expect(result.totalBytes).toBe(inner.byteLength + 1000)
    }
  }, 60_000)

  it('extracts entries whose data contains descriptor and central directory signatures', async () => {
    const payload = concat(noise(70_000, 5), DATA_DESCRIPTOR, noise(16, 9), CENTRAL_HEADER, noise(70_000, 13))
    const archive = await compress({ 'payload.bin': payload, 'tail.bin': noise(5000, 17) })
    expect(indexOf(archive, DATA_DESCRIPTOR)).toBeLessThan(payload.byteLength)
    expect(indexOf(archive, CENTRAL_HEADER)).toBeLessThan(payload.byteLength)

    const { files } = await extract(archive, 8192)
    expect([...files.keys()].sort()).toEqual(['payload.bin', 'tail.bin'])
    expect(files.get('payload.bin')).toEqual(payload)
    expect(files.get('tail.bin')).toEqual(noise(5000, 17))
  })

  it('skips directory entries and passes stored entries through', async () => {
    const archive = zipSync({ 'docs/': new Uint8Array(), 'docs/a.txt': noise(3000, 19) }, { level: 0 })
    const { files, result } = await extract(archive, 1000)
    expect([...files.keys()]).toEqual(['docs/a.txt'])
    expect(files.get('docs/a.txt')).toEqual(noise(3000, 19))
    expect(result).toEqual({ folders: ['docs'], totalBytes: 3000 })
  })
})

describe('zip gateway streaming extraction failures', () => {
  const archiveOf = () => zipSync({ 'a.txt': noise(2000, 23), 'b.txt': noise(2000, 29) }, { level: 0 })
  const planOf = (archive: Uint8Array) =>
    zip.validateZipDirectory(archive.byteLength, async (start, end) => archive.slice(start, end + 1))
  const drain = async (file: { stream: ReadableStream<Uint8Array>; size: Promise<number> }) => {
    await streamToBytes(file.stream)
    await file.size
  }

  it('rejects an entry whose record does not point at a local header', async () => {
    const archive = archiveOf()
    const plan = await planOf(archive)
    const tampered = archive.slice()
    tampered[plan.entries[1].localHeaderOffset] = 0
    await expect(zip.streamValidatedZip(streamOf(tampered, 512), plan, drain)).rejects.toThrow(
      'Invalid ZIP local file header',
    )
  })

  it('rejects records whose entries overlap', async () => {
    const archive = archiveOf()
    const plan = await planOf(archive)
    plan.entries[1] = { ...plan.entries[1], localHeaderOffset: 10 }
    await expect(zip.streamValidatedZip(streamOf(archive, 512), plan, drain)).rejects.toThrow('ZIP entries overlap')
  })

  it('rejects a stream that ends inside an entry', async () => {
    const archive = archiveOf()
    const plan = await planOf(archive)
    await expect(zip.streamValidatedZip(streamOf(archive.slice(0, 3000), 512), plan, drain)).rejects.toThrow(
      'Unexpected end of ZIP data',
    )
  })

  it('rejects entries whose data does not match the recorded size', async () => {
    const archive = archiveOf()
    for (const uncompressedSize of [1000, 3000]) {
      const plan = await planOf(archive)
      plan.entries[0] = { ...plan.entries[0], uncompressedSize }
      await expect(zip.streamValidatedZip(streamOf(archive, 512), plan, drain)).rejects.toThrow(
        'ZIP entry size does not match its directory record',
      )
    }
  })

  it('fails with the consumer error when the consumer stops reading', async () => {
    const archive = archiveOf()
    const plan = await planOf(archive)
    await expect(
      zip.streamValidatedZip(streamOf(archive, 512), plan, async (file) => {
        await file.stream.cancel()
        throw new Error('object write failed')
      }),
    ).rejects.toThrow('object write failed')
    await expect(
      zip.streamValidatedZip(streamOf(archive, 512), plan, async () => {
        throw new Error('folder create failed')
      }),
    ).rejects.toThrow('folder create failed')
  })

  it('fails with the consumer error when the consumer fails after reading the entry', async () => {
    const archive = archiveOf()
    const plan = await planOf(archive)
    await expect(
      zip.streamValidatedZip(streamOf(archive, 512), plan, async (file) => {
        await drain(file)
        throw new Error('matter create failed')
      }),
    ).rejects.toThrow('matter create failed')
  })

  it('rejects ZIP64 central directory records', async () => {
    const archive = archiveOf()
    const centralOffset = indexOf(archive, CENTRAL_HEADER)
    const tampered = archive.slice()
    tampered.set([0xff, 0xff, 0xff, 0xff], centralOffset + 42)
    await expect(planOf(tampered)).rejects.toThrow('ZIP64 archives are not supported')
  })
})
