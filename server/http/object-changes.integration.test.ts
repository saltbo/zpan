import { eq, sql } from 'drizzle-orm'
import { describe, expect, it, vi } from 'vitest'
import { createOrgRepo } from '../adapters/repos/org'
import { user } from '../db/auth-schema'
import { matters, objectChanges } from '../db/schema'
import { authedHeaders, createTestApp } from '../test/setup'
import { purgeExpiredResourceChanges, RESOURCE_CHANGE_RETENTION_MS } from '../usecases/resource-changes'
import { encodePageToken, pageQueryFingerprint } from './page-token'

const feed = '/api/object-changes'
type Site = Awaited<ReturnType<typeof createTestApp>>
type Item = {
  id: string
  revision: string
  object: { parent: string; name: string; kind: 'file' | 'folder' } | null
}

async function workspace(site: Site, email = 'indexer@example.com') {
  const headers = await authedHeaders(site.app, email)
  const member = (await site.db.select().from(user).where(eq(user.email, email)))[0]!
  const orgId = (await createOrgRepo(site.db).findPersonalOrg(member.id))!
  return { orgId, userId: member.id, headers }
}

function reader(app: Site['app'], headers: HeadersInit) {
  return async (token?: string, pageSize = 50) => {
    const query = new URLSearchParams({ pageSize: String(pageSize) })
    if (token) query.set('pageToken', token)
    const res = await app.request(`${feed}?${query}`, { headers })
    expect(res.status).toBe(200)
    expect(res.headers.get('Cache-Control')).toBe('private, no-store')
    const page = (await res.json()) as { items: Item[]; nextPageToken: string | null; nextCheckpoint: string | null }
    expect(page.items.length).toBeLessThanOrEqual(pageSize)
    expect(Boolean(page.nextPageToken)).not.toBe(Boolean(page.nextCheckpoint))
    return page
  }
}

function tree(site: Site, orgId: string) {
  return (name: string, parent = '', type = 'folder', status: 'active' | 'draft' = 'active') =>
    site.deps.matter.create({
      orgId,
      name,
      parent,
      type,
      status,
      dirtype: type === 'folder' ? 1 : 0,
      size: type === 'folder' ? 0 : 20,
      object: type === 'folder' ? '' : `object/${name}`,
      storageId: 'storage',
    })
}

async function walk(
  app: Site['app'],
  headers: HeadersInit,
  root: string,
  afterDirectory?: (path: string) => Promise<void>,
) {
  const index = new Map<string, NonNullable<Item['object']>>()

  async function folder(parent: string) {
    let token: string | null = null
    do {
      const query = new URLSearchParams({ parent, pageSize: '1' })
      if (token) query.set('pageToken', token)
      const res = await app.request(`/api/objects?${query}`, { headers })
      expect(res.status).toBe(200)
      const page = (await res.json()) as {
        items: { id: string; name: string; parent: string; dirtype: number }[]
        nextPageToken: string | null
      }
      for (const entry of page.items) {
        const kind = entry.dirtype ? 'folder' : 'file'
        index.set(entry.id, { name: entry.name, parent: entry.parent, kind })
        if (kind === 'folder') {
          const path = [parent, entry.name].filter(Boolean).join('/')
          await folder(path)
          await afterDirectory?.(path)
        }
      }
      token = page.nextPageToken
    } while (token)
  }

  await folder(root)
  return index
}

describe('workspace object change feed', () => {
  it('captures an empty checkpoint and drains a fixed window with retries [spec: object-changes/checkpoint-and-pages]', async () => {
    const site = await createTestApp()
    const { orgId, headers } = await workspace(site)
    const read = reader(site.app, headers)
    const add = tree(site, orgId)
    await add('Before')
    const start = await read()
    expect(start.items).toEqual([])
    expect((await read(start.nextCheckpoint!)).items).toEqual([])

    const first = await add('One')
    const second = await add('Two')
    const page = await read(start.nextCheckpoint!, 1)
    expect(page.items).toEqual([
      { id: first.id, revision: expect.any(String), object: { name: 'One', parent: '', kind: 'folder' } },
    ])
    expect(page.nextPageToken).toBeTruthy()
    const late = await add('Three')
    const end = await read(page.nextPageToken!, 1)
    expect(end.items.map(({ id }) => id)).toEqual([second.id])
    expect((await read(page.nextPageToken!, 1)).items).toEqual(end.items)
    expect((await read(end.nextCheckpoint!, 1)).items.map(({ id }) => id)).toEqual([late.id])
  })

  it('replays replacement, nested moves and bulk changes over an interleaved walk [spec: object-changes/converges]', async () => {
    const site = await createTestApp()
    const { orgId, headers } = await workspace(site)
    const add = tree(site, orgId)
    const read = reader(site.app, headers)
    await add('Library')
    const outside = await add('Incoming')
    const nested = await add('Nested', 'Incoming')
    const movedIn = await add('Episode', 'Incoming/Nested', 'video/mp4')
    const inside = await add('Outgoing', 'Library')
    await add('Nested', 'Library/Outgoing')
    const movedOut = await add('Episode', 'Library/Outgoing/Nested', 'video/mp4')
    const file = await add('Feature', 'Library', 'video/mp4')
    const removed = await add('Removed', 'Library', 'text/plain')
    const restored = await add('Restored', 'Library', 'text/plain')
    const restoredToo = await add('RestoredToo', 'Library', 'text/plain')
    const repo = site.deps.matter
    await repo.trashByIds(orgId, [restored.id, restoredToo.id])
    const start = (await read()).nextCheckpoint!

    const replacement = { size: file.size!, type: file.type, object: file.object }
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      await repo.applyUpload(orgId, file, replacement)
      const replaced = await read(start)
      await repo.applyUpload(orgId, file, replacement)
      const repeated = await read(replaced.nextCheckpoint!)
      expect(repeated.items[0]).toEqual({ ...replaced.items[0], revision: expect.any(String) })
      expect(repeated.items[0]?.revision).not.toBe(replaced.items[0]?.revision)
    } finally {
      vi.useRealTimers()
    }

    // Mutate the tree after one directory has been scanned and before the next page.
    let addedId: string | undefined
    const staleIndex = await walk(site.app, headers, 'Library', async (path) => {
      if (path !== 'Library/Outgoing') return
      const patch = (id: string, body: { parent: string; name?: string }) =>
        site.app.request(`/api/objects/${id}`, {
          method: 'PATCH',
          headers: { ...headers, 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        })
      expect((await patch(inside.id, { parent: '' })).status).toBe(200)
      expect((await patch(outside.id, { name: 'Renamed', parent: 'Library' })).status).toBe(200)
      addedId = (await add('New', 'Library/Renamed/Nested', 'text/plain')).id
    })
    expect(staleIndex.has(movedOut.id)).toBe(true)
    expect(addedId).toBeDefined()
    await repo.trashByIds(orgId, [removed.id, file.id])
    const removal = await read(start)
    expect(removal.items.filter(({ id }) => id === removed.id)).toEqual([
      { id: removed.id, revision: expect.any(String), object: null },
    ])
    await repo.restoreActiveByIds(orgId, [restored.id, restoredToo.id])
    await repo.purge(orgId, [removed.id, file.id])

    const all: Item[] = []
    let token: string | null = start
    while (token) {
      const page = await read(token, 3)
      all.push(...page.items)
      token = page.nextPageToken
    }
    expect(all).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: movedOut.id,
          object: { parent: 'Outgoing/Nested', name: 'Episode', kind: 'file' },
        }),
        expect.objectContaining({
          id: movedIn.id,
          object: { parent: 'Library/Renamed/Nested', name: 'Episode', kind: 'file' },
        }),
        expect.objectContaining({
          id: nested.id,
          object: { parent: 'Library/Renamed', name: 'Nested', kind: 'folder' },
        }),
        expect.objectContaining({
          id: addedId,
          object: { parent: 'Library/Renamed/Nested', name: 'New', kind: 'file' },
        }),
        expect.objectContaining({
          id: restoredToo.id,
          object: { parent: 'Library', name: 'RestoredToo', kind: 'file' },
        }),
      ]),
    )
    expect(all.filter(({ id, object }) => id === removed.id && object === null)).toHaveLength(2)
    for (const { id, object } of all) {
      if (object && (object.parent === 'Library' || object.parent.startsWith('Library/'))) staleIndex.set(id, object)
      else staleIndex.delete(id)
    }
    expect(staleIndex).toEqual(await walk(site.app, headers, 'Library'))
  })

  it('requires a rescan after partial and complete purges and rejects expired tokens [spec: object-changes/reset]', async () => {
    const site = await createTestApp()
    const { orgId, headers } = await workspace(site)
    const read = reader(site.app, headers)
    const add = tree(site, orgId)
    const start = (await read()).nextCheckpoint!
    await add('Old')
    await add('New')
    const partial = await read(start, 1)
    const caughtUp = (await read(partial.nextPageToken!)).nextCheckpoint!
    const expectReset = async (token: string) => {
      const res = await site.app.request(`${feed}?pageToken=${token}`, { headers })
      expect(res.status).toBe(410)
      expect(await res.json()).toMatchObject({ error: { details: [{ reason: 'OBJECT_CHANGE_RESET_REQUIRED' }] } })
    }

    const old = new Date(Date.now() - RESOURCE_CHANGE_RETENTION_MS - 60_000)
    await site.db.update(objectChanges).set({ occurredAt: old }).where(eq(objectChanges.sequence, 1))
    await purgeExpiredResourceChanges(site.deps)
    await expectReset(start)
    expect((await read(partial.nextPageToken!)).items.map(({ object }) => object?.name)).toEqual(['New'])
    await site.db.update(objectChanges).set({ occurredAt: old })
    await purgeExpiredResourceChanges(site.deps)
    await expectReset(partial.nextPageToken!)
    expect((await read(caughtUp)).items).toEqual([])
    const reset = (await read()).nextCheckpoint!
    const future = await add('Future')
    expect((await read(reset)).items.map(({ id }) => id)).toEqual([future.id])

    const query = await pageQueryFingerprint({ orgId, feed: 'object-changes:v1' })
    await expectReset(
      await encodePageToken(site.platform, {
        boundary: { after: 3, through: null },
        query,
        now: old.getTime(),
        ttlMs: RESOURCE_CHANGE_RETENTION_MS,
      }),
    )
    await expectReset(await encodePageToken(site.platform, { boundary: { after: 99, through: null }, query }))
  })

  it('enforces object read access for each page and omits foreign and draft objects [spec: object-changes/authorization]', async () => {
    const site = await createTestApp()
    const a = await workspace(site)
    const b = await workspace(site, 'other@example.com')
    async function key(owner: typeof a, permissions: Record<string, string[]>) {
      const { key, id } = await site.auth.api.createApiKey({
        body: { configId: 'remote-download', organizationId: owner.orgId, userId: owner.userId, permissions },
      })
      return { id, headers: { Authorization: `Bearer ${key}` } }
    }
    const allowed = await key(a, { objects: ['read'] })
    const denied = await key(a, { objects: ['create'] })
    const other = await key(b, { objects: ['read'] })
    const read = reader(site.app, allowed.headers)
    const start = (await read()).nextCheckpoint!
    const add = tree(site, a.orgId)
    const draft = await add('Draft', '', 'text/plain', 'draft')
    const first = await add('First')
    const second = await add('Second')
    await tree(site, b.orgId)('Private')
    const page = await read(start, 1)
    expect(page.items.map(({ id }) => id)).toEqual([first.id])
    const continuation = `${feed}?pageToken=${page.nextPageToken!}`
    expect((await site.app.request(continuation)).status).toBe(401)
    expect((await site.app.request(continuation, { headers: denied.headers })).status).toBe(403)
    expect((await site.app.request(continuation, { headers: other.headers })).status).toBe(400)
    const end = await read(page.nextPageToken!)
    expect(end.items.map(({ id }) => id)).toEqual([second.id])

    await site.db.delete(matters).where(eq(matters.id, draft.id))
    expect((await read(end.nextCheckpoint!)).items).toEqual([])
    const list = await site.app.request('/api/objects?pageSize=1', { headers: allowed.headers })
    expect(list.status).toBe(200)
    const { nextPageToken } = (await list.json()) as { nextPageToken: string }
    expect((await site.app.request(`${feed}?pageToken=${nextPageToken}`, { headers: allowed.headers })).status).toBe(
      400,
    )
    expect(
      (await site.app.request(`${feed}?pageToken=${start.slice(0, -5)}badxx`, { headers: allowed.headers })).status,
    ).toBe(400)
    await site.db.run(sql`UPDATE apikey SET enabled = 0 WHERE id = ${allowed.id}`)
    expect((await site.app.request(continuation, { headers: allowed.headers })).status).toBe(401)
  })
})
