// Seeds a scraped movie and a TV show into the staging reviewer's own space, so a
// preview of a Movies or TV change can be checked with real data (#758).
//
// It writes only the way the product does: it acts as a short-lived downloader
// that the preview admin registers, runs one download task the reviewer creates,
// uploads the files and sidecar images with that task's upload token, and sets
// their `media` metadata with `PUT /api/objects/{id}/metadata/media`. It then
// deletes the downloader, which returns any other task it claimed to the queue.
//
// It targets a branch preview (`<branch>-zpan.saltbo.workers.dev`, which uses
// the shared staging D1) or a local dev server, and refuses every other host,
// including production. A second run finds the seeded items and changes nothing.

import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { deflateSync } from 'node:zlib'

export const REVIEWER_EMAIL = 'reviewer@zpan.dev'
export const REVIEWER_PASSWORD = 'zpan-staging-reviewer-2026'
export const ADMIN_EMAIL = 'admin@zpan.space'
export const TARGET_FOLDER = 'Preview Media'
export const DOWNLOADER_NAME = 'preview-media-seed'

const PREVIEW_HOST = /^[a-z0-9-]+-zpan\.saltbo\.workers\.dev$/
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1'])

// Big Buck Bunny is the Blender Foundation's open movie (CC BY 3.0); 10378 is its
// TMDB id. The series is a placeholder made for previews, so its TMDB id is too.
export const SEED = {
  movie: {
    folder: 'Big Buck Bunny (2008)',
    video: 'Big.Buck.Bunny.2008.1080p.mkv',
    poster: 'Big.Buck.Bunny.2008.1080p-poster.png',
    fanart: 'Big.Buck.Bunny.2008.1080p-fanart.png',
    colors: [
      [104, 170, 74],
      [24, 64, 38],
    ],
    media: {
      kind: 'movie',
      tmdb: { id: 10378, type: 'movie' },
      title: 'Big Buck Bunny',
      originalTitle: 'Big Buck Bunny',
      year: 2008,
      overview:
        'A large and lovable rabbit deals with three tiny bullies, led by a flying squirrel, who are determined to squelch his happiness.',
      genres: ['Animation', 'Comedy', 'Family'],
      runtime: 10,
    },
  },
  show: {
    folder: 'ZPan Preview Series (2026)',
    poster: 'poster.png',
    fanart: 'fanart.png',
    colors: [
      [86, 120, 214],
      [30, 26, 72],
    ],
    media: {
      kind: 'tvshow',
      tmdb: { id: 999_000_758, type: 'tv' },
      title: 'ZPan Preview Series',
      originalTitle: 'ZPan Preview Series',
      year: 2026,
      overview: 'A placeholder series seeded on staging so previews of the TV Shows pages have a show to open.',
      genres: ['Documentary'],
    },
    episodes: [
      { season: 0, episode: 1, title: 'Behind the Seeds', aired: '2026-01-01' },
      { season: 1, episode: 1, title: 'Pilot', aired: '2026-01-08' },
      { season: 1, episode: 2, title: 'Second Look', aired: '2026-01-15' },
    ],
  },
}

const SOURCE_URL = 'https://download.blender.org/peach/bigbuckbunny_movies/big_buck_bunny_1080p_h264.mov'
const VIDEO_BYTES = new TextEncoder().encode('zpan preview media seed: placeholder video\n')

const HEARTBEAT = {
  version: 'seed-preview-media',
  hostname: 'seed-preview-media',
  platform: process.platform,
  arch: process.arch,
  engine: 'aria2',
  capabilities: ['http'],
  maxConcurrentTasks: 5,
  currentTasks: 0,
  downloadBps: 0,
  uploadBps: 0,
  freeDiskBytes: 0,
}

export const USAGE = `Usage: pnpm seed:preview-media --url <preview-url>

Seeds a scraped movie (Big Buck Bunny) and a TV show with episodes, each with
poster and fanart, into ${REVIEWER_EMAIL}'s own space under "${TARGET_FOLDER}".
It runs the downloader's own upload and metadata path through the preview's API.

  --url <url>   A branch preview (https://<branch>-zpan.saltbo.workers.dev) or a
                local dev server (http://localhost:<port>). Every other host is
                refused, production included.
  -h, --help    Show this help.

DEV_ADMIN_PASSWORD (shell or .dev.vars) signs in ${ADMIN_EMAIL}, who approves
the temporary downloader. A second run finds the seeded items and does nothing.`

export function parseArgs(argv) {
  const options = { url: undefined, help: false }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '-h' || arg === '--help') options.help = true
    else if (arg === '--url') options.url = argv[++i]
    else if (arg.startsWith('--url=')) options.url = arg.slice('--url='.length)
    else throw new Error(`Unknown argument: ${arg}`)
  }
  return options
}

// Only a branch preview (shared staging D1) or a local dev server. The
// production Worker's own address, zpan.saltbo.workers.dev, has no branch label
// and does not match.
export function assertSeedTarget(raw) {
  if (!raw) throw new Error('--url is required')
  const url = new URL(raw)
  const local = LOCAL_HOSTS.has(url.hostname) && url.protocol === 'http:'
  const preview = PREVIEW_HOST.test(url.hostname) && url.protocol === 'https:'
  if (!local && !preview) {
    throw new Error(`Refusing ${url.origin}: only a branch preview or a local dev server can be seeded`)
  }
  return url.origin
}

// ─── Images ──────────────────────────────────────────────────────────────────

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
  return c >>> 0
})

function crc32(bytes) {
  let c = 0xffffffff
  for (const byte of bytes) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

function chunk(type, data) {
  const out = Buffer.alloc(12 + data.length)
  out.writeUInt32BE(data.length, 0)
  out.write(type, 4, 'ascii')
  data.copy(out, 8)
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length)
  return out
}

// A diagonal gradient between two colors with a lighter band, as an RGB PNG.
export function gradientPng(width, height, [from, to]) {
  const raw = Buffer.alloc((width * 3 + 1) * height)
  for (let y = 0; y < height; y++) {
    const row = y * (width * 3 + 1)
    for (let x = 0; x < width; x++) {
      const t = (x / width + y / height) / 2
      const band = Math.abs(y / height - 0.62) < 0.04 ? 0.35 : 0
      for (let c = 0; c < 3; c++) {
        const value = from[c] + (to[c] - from[c]) * t
        raw[row + 1 + x * 3 + c] = Math.round(value + (255 - value) * band)
      }
    }
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width, 0)
  header.writeUInt32BE(height, 4)
  header[8] = 8 // bit depth
  header[9] = 2 // RGB
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

// ─── HTTP ────────────────────────────────────────────────────────────────────

function createClient(baseUrl, fetchImpl) {
  async function call(method, pathOrUrl, { headers = {}, json, body, expect = [200, 201, 204] } = {}) {
    const url = pathOrUrl.startsWith('/') ? `${baseUrl}${pathOrUrl}` : pathOrUrl
    const res = await fetchImpl(url, {
      method,
      headers: json === undefined ? headers : { ...headers, 'Content-Type': 'application/json' },
      body: json === undefined ? body : JSON.stringify(json),
    })
    if (!expect.includes(res.status)) {
      throw new Error(`${method} ${pathOrUrl} returned ${res.status}: ${(await res.text()).slice(0, 500)}`)
    }
    return res
  }
  async function callJson(method, pathOrUrl, options) {
    const res = await call(method, pathOrUrl, options)
    const text = await res.text()
    return { status: res.status, body: text ? JSON.parse(text) : null }
  }
  return { call, callJson }
}

async function signIn(client, baseUrl, email, password) {
  const res = await client.call('POST', '/api/auth/sign-in/email', {
    headers: { Origin: baseUrl },
    json: { email, password },
  })
  const cookie = res.headers
    .getSetCookie()
    .map((value) => value.split(';')[0])
    .join('; ')
  if (!cookie) throw new Error(`Sign-in for ${email} set no session cookie`)
  return { Cookie: cookie, Origin: baseUrl }
}

const bearer = (token) => ({ Authorization: `Bearer ${token}` })

// ─── What is already there ───────────────────────────────────────────────────

async function seededState(client, reviewer) {
  const within = (item, folder) => item.path.startsWith(`${TARGET_FOLDER}/${folder}`)
  const movies = await client.callJson('GET', '/api/media/movies?pageSize=100', { headers: reviewer })
  const movie = movies.body.items.find(
    (item) => within(item, SEED.movie.folder) && item.media.title === SEED.movie.media.title,
  )
  const shows = await client.callJson('GET', '/api/media/shows?pageSize=100', { headers: reviewer })
  const show = shows.body.items.find(
    (item) => item.path === `${TARGET_FOLDER}/${SEED.show.folder}` && item.media.title === SEED.show.media.title,
  )
  let episodes = 0
  if (show) {
    const list = await client.callJson('GET', `/api/media/shows/${show.id}/episodes`, { headers: reviewer })
    episodes = list.body.items.length
  }
  return {
    movie: Boolean(movie?.posterUrl && movie.media.fanart),
    show: Boolean(show?.posterUrl && show.media.fanart && episodes >= SEED.show.episodes.length),
  }
}

// A partial earlier run leaves a folder whose files this task did not create,
// so it cannot write their metadata. Move that folder to the reviewer's trash.
async function trashLeftover(client, reviewer, folder) {
  const query = new URLSearchParams({ parent: TARGET_FOLDER, name: folder })
  const list = await client.callJson('GET', `/api/objects?${query}`, { headers: reviewer, expect: [200, 404] })
  for (const item of list.body?.items ?? []) {
    await client.call('DELETE', `/api/objects/${item.id}`, { headers: reviewer })
  }
}

// ─── Acting as the downloader ────────────────────────────────────────────────

async function registerDownloader(client, baseUrl, admin) {
  const code = await client.callJson('POST', '/api/auth/device/code', {
    headers: { Origin: baseUrl },
    json: { client_id: 'zpan-cli', scope: 'downloader:register' },
  })
  const userCode = code.body.user_code
  await client.call('GET', `/api/auth/device?user_code=${encodeURIComponent(userCode)}`, { headers: admin })
  await client.call('POST', '/api/auth/device/approve', { headers: admin, json: { userCode } })
  const token = await client.callJson('POST', '/api/auth/device/token', {
    headers: { Origin: baseUrl },
    json: {
      grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
      device_code: code.body.device_code,
      client_id: 'zpan-cli',
    },
  })
  // No free slot yet, so registering claims nobody's queued task.
  const created = await client.callJson('POST', '/api/downloads/downloaders', {
    headers: bearer(token.body.access_token),
    json: { name: DOWNLOADER_NAME, heartbeat: { ...HEARTBEAT, currentTasks: HEARTBEAT.maxConcurrentTasks } },
  })
  return { id: created.body.downloader.id, token: created.body.token }
}

async function claimUploadToken(client, downloader, taskId) {
  const beat = await client.callJson('POST', '/api/downloads/downloaders/me/heartbeats', {
    headers: bearer(downloader.token),
    json: HEARTBEAT,
  })
  const mine = beat.body.assignments.find((task) => task.id === taskId)
  const uploadToken = mine?.status.assignment?.uploadToken
  if (!uploadToken) throw new Error(`The seed downloader was not assigned task ${taskId}`)
  return uploadToken
}

function createUploader(client, uploadToken) {
  const headers = bearer(uploadToken)

  async function folder(parent, name) {
    const created = await client.callJson('POST', '/api/objects', {
      headers,
      json: { name, type: 'folder', size: 0, dirtype: 1, parent, onConflict: 'fail' },
      expect: [201, 409],
    })
    if (created.status === 201) return created.body.id
    const query = new URLSearchParams({ parent, name })
    const found = await client.callJson('GET', `/api/objects?${query}`, { headers })
    const existing = found.body.items[0]
    if (!existing) throw new Error(`Folder ${parent}/${name} conflicts but cannot be found`)
    return existing.id
  }

  async function file(parent, name, type, bytes) {
    const created = await client.callJson('POST', '/api/objects', {
      headers,
      json: { name, type, size: bytes.length, dirtype: 0, parent, onConflict: 'fail' },
      expect: [201],
    })
    const { id, upload } = created.body
    const parts = []
    for (const part of upload.parts) {
      const res = await client.call('PUT', part.url, {
        headers: { ...upload.requiredHeaders, ...part.headers },
        body: bytes.subarray(part.offset, part.offset + part.length),
      })
      parts.push({ partNumber: part.partNumber, etag: res.headers.get('etag') ?? '' })
    }
    await client.call('POST', `/api/objects/${id}/uploads/${upload.sessionId}/completions`, {
      headers,
      json: { parts },
    })
    return id
  }

  async function media(id, value) {
    await client.call('PUT', `/api/objects/${id}/metadata/media`, { headers, json: value })
  }

  return { folder, file, media }
}

async function uploadMovie(up) {
  const { movie } = SEED
  const folder = await up.folder(TARGET_FOLDER, movie.folder)
  const parent = `${TARGET_FOLDER}/${movie.folder}`
  const video = await up.file(parent, movie.video, 'video/x-matroska', VIDEO_BYTES)
  const poster = await up.file(parent, movie.poster, 'image/png', gradientPng(400, 600, movie.colors))
  const fanart = await up.file(parent, movie.fanart, 'image/png', gradientPng(1280, 720, movie.colors))
  await up.media(video, { ...movie.media, poster, fanart })
  return folder
}

function episodeFileName(season, episode) {
  const pad = (n) => String(n).padStart(2, '0')
  return `ZPan.Preview.Series.S${pad(season)}E${pad(episode)}.1080p`
}

async function uploadShow(up) {
  const { show } = SEED
  const showFolder = await up.folder(TARGET_FOLDER, show.folder)
  const showPath = `${TARGET_FOLDER}/${show.folder}`
  const poster = await up.file(showPath, show.poster, 'image/png', gradientPng(400, 600, show.colors))
  const fanart = await up.file(showPath, show.fanart, 'image/png', gradientPng(1280, 720, show.colors))
  for (const ep of show.episodes) {
    const season = `Season ${String(ep.season).padStart(2, '0')}`
    await up.folder(showPath, season)
    const base = episodeFileName(ep.season, ep.episode)
    const parent = `${showPath}/${season}`
    const video = await up.file(parent, `${base}.mkv`, 'video/x-matroska', VIDEO_BYTES)
    const shade = [show.colors[0], show.colors[1].map((c) => Math.min(255, c + ep.episode * 40))]
    const still = await up.file(parent, `${base}-thumb.png`, 'image/png', gradientPng(480, 270, shade))
    await up.media(video, { kind: 'episode', tmdb: show.media.tmdb, ...ep, still })
  }
  await up.media(showFolder, { ...show.media, poster, fanart })
  return showFolder
}

async function abandonTask(client, { taskId, claimed, downloader, reviewer }) {
  if (claimed) {
    await client.call('PATCH', `/api/downloads/tasks/${taskId}`, {
      headers: bearer(downloader.token),
      json: { status: 'failed', errorMessage: 'seed:preview-media did not finish' },
    })
  } else {
    await client.call('PUT', `/api/downloads/tasks/${taskId}/status`, { headers: reviewer, json: { status: 'canceled' } })
  }
}

// ─── Seed ────────────────────────────────────────────────────────────────────

export async function seedPreviewMedia({ baseUrl, adminPassword, fetch: fetchImpl = fetch, log = () => {} }) {
  const origin = assertSeedTarget(baseUrl)
  if (!adminPassword) throw new Error('DEV_ADMIN_PASSWORD is required to approve the seed downloader')
  const client = createClient(origin, fetchImpl)

  const reviewer = await signIn(client, origin, REVIEWER_EMAIL, REVIEWER_PASSWORD)
  const before = await seededState(client, reviewer)
  if (before.movie && before.show) {
    log('movie and show already seeded; nothing to do')
    return { movie: 'unchanged', show: 'unchanged' }
  }
  if (!before.movie) await trashLeftover(client, reviewer, SEED.movie.folder)
  if (!before.show) await trashLeftover(client, reviewer, SEED.show.folder)

  const admin = await signIn(client, origin, ADMIN_EMAIL, adminPassword)
  const downloader = await registerDownloader(client, origin, admin)
  log(`registered downloader ${downloader.id}`)
  let taskId
  let claimed = false
  try {
    const task = await client.callJson('POST', '/api/downloads/tasks', {
      headers: reviewer,
      json: { source: { type: 'http', uri: SOURCE_URL }, targetFolder: TARGET_FOLDER, name: 'Preview media seed' },
    })
    taskId = task.body.id
    const uploadToken = await claimUploadToken(client, downloader, taskId)
    claimed = true
    const taskPath = `/api/downloads/tasks/${taskId}`
    await client.call('PATCH', taskPath, { headers: bearer(downloader.token), json: { status: 'uploading' } })

    const up = createUploader(client, uploadToken)
    let resultObjectId
    if (!before.movie) {
      resultObjectId = await uploadMovie(up)
      log(`seeded movie "${SEED.movie.media.title}"`)
    }
    if (!before.show) {
      resultObjectId = await uploadShow(up)
      log(`seeded show "${SEED.show.media.title}" with ${SEED.show.episodes.length} episodes`)
    }
    await client.call('PATCH', taskPath, {
      headers: bearer(downloader.token),
      json: { status: 'completed', resultObjectId },
    })
  } catch (error) {
    // Deleting the downloader requeues an unfinished task, and a real
    // downloader would then fetch the source. End the task first.
    if (taskId) await abandonTask(client, { taskId, claimed, downloader, reviewer }).catch(() => {})
    throw error
  } finally {
    await client.call('DELETE', `/api/downloads/downloaders/${downloader.id}`, { headers: admin })
    log(`deleted downloader ${downloader.id}`)
  }

  const after = await seededState(client, reviewer)
  if (!after.movie || !after.show) throw new Error(`Seed did not take: ${JSON.stringify(after)}`)
  return { movie: before.movie ? 'unchanged' : 'seeded', show: before.show ? 'unchanged' : 'seeded' }
}

/* v8 ignore start -- the CLI wrapper; seedPreviewMedia runs against the real app in its integration test. */
async function main() {
  const options = parseArgs(process.argv.slice(2))
  if (options.help) {
    console.log(USAGE)
    return
  }
  const result = await seedPreviewMedia({
    baseUrl: options.url,
    adminPassword: process.env.DEV_ADMIN_PASSWORD,
    log: (line) => console.log(line),
  })
  console.log(`movie: ${result.movie}, show: ${result.show}`)
}

if (path.resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error)
    process.exit(1)
  })
}
/* v8 ignore stop */
