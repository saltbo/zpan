import { env } from 'cloudflare:workers'
import { AuthorizationScope } from '@shared/authorization'
import { WORKSPACE_AUTHORIZATION_DETAIL_TYPE } from '@shared/oauth'
import { inArray } from 'drizzle-orm'
import { expect, it } from 'vitest'
import { generateId } from '../../../shared/ids'
import { oauthClient, oauthConsent, user, verification } from '../../db/auth-schema'
import { createCloudflarePlatform } from '../../platform/cloudflare'
import { createOAuthGateway } from './oauth'

it('discards pending authorization codes for the revoked user and client [spec: oauth-server/revoke-pending-codes]', async () => {
  const { db } = createCloudflarePlatform(env)
  const userId = generateId()
  const otherUserId = generateId()
  const clientId = generateId()
  const otherClientId = generateId()
  const grantId = generateId()
  const now = new Date('2026-08-30T12:00:00.000Z')
  const expiresAt = new Date('2026-08-30T12:05:00.000Z')
  const grant = {
    id: grantId,
    clientId,
    userId,
    scopes: JSON.stringify([AuthorizationScope.OBJECTS_READ, AuthorizationScope.QUOTA_READ]),
    authorizationDetails: [{ type: WORKSPACE_AUTHORIZATION_DETAIL_TYPE, identifier: generateId() }],
  }

  await db.insert(user).values([
    { id: userId, name: 'Grant owner', email: `${userId}@example.com` },
    { id: otherUserId, name: 'Other user', email: `${otherUserId}@example.com` },
  ])
  const redirectUris = JSON.stringify(['https://app.example/callback'])
  await db.insert(oauthClient).values([clientId, otherClientId].map((id) => ({ id, clientId: id, redirectUris })))
  await db.insert(oauthConsent).values({ ...grant, createdAt: now, updatedAt: now })

  function verificationRow(value: string) {
    const id = generateId()
    return { id, identifier: id, value, expiresAt, createdAt: now, updatedAt: now }
  }

  function codeRow(owner: string, client: string) {
    return verificationRow(JSON.stringify({ type: 'authorization_code', userId: owner, query: { client_id: client } }))
  }

  const revokedCodes = [codeRow(userId, clientId), codeRow(userId, clientId)]
  const remainingRows = [
    codeRow(otherUserId, clientId),
    codeRow(userId, otherClientId),
    verificationRow(JSON.stringify({ type: 'other_verification', userId, query: { client_id: clientId } })),
    verificationRow('plain-text verification value'),
  ]
  const fixtures = [...revokedCodes, ...remainingRows]
  await db.insert(verification).values(fixtures)

  const gateway = createOAuthGateway()
  await expect(gateway.revokeGrant(db, { userId, grantId, now })).resolves.toBe(true)
  await db.insert(oauthConsent).values({
    ...grant,
    id: generateId(),
    scopes: JSON.stringify([AuthorizationScope.OBJECTS_READ]),
    createdAt: now,
    updatedAt: now,
  })
  const newCode = codeRow(userId, clientId)
  await db.insert(verification).values(newCode)

  const fixtureIds = [...fixtures, newCode].map(({ id }) => id)
  const remaining = await db
    .select({ id: verification.id })
    .from(verification)
    .where(inArray(verification.id, fixtureIds))
  expect(remaining.map(({ id }) => id).sort()).toEqual([...remainingRows, newCode].map(({ id }) => id).sort())
})
