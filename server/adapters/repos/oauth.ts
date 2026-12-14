import { type AuthorizationScope, isAuthorizationScope } from '@shared/authorization'
import { isOAuthBrokerClient, OAUTH_STANDARD_SCOPES, WORKSPACE_AUTHORIZATION_DETAIL_TYPE } from '@shared/oauth'
import { parseWorkspaceConnectionDetails } from '@shared/schemas'
import { and, eq, exists, gt, inArray, isNull, lt, or, type SQL, sql } from 'drizzle-orm'
import { decodeJwt } from 'jose'
import {
  oauthAccessToken,
  oauthClient,
  oauthConsent,
  oauthJwtRevocation,
  oauthRefreshToken,
  verification,
} from '../../db/auth-schema'
import { executeWriteTransaction, executeWriteTransactionWithResults } from '../../db/transaction'
import type { Database } from '../../platform/interface'
import type { OAuthClient, OAuthGateway } from '../../usecases/ports'

const GRANT_USAGE_WRITE_INTERVAL_MS = 5 * 60 * 1000
const standardScopes: ReadonlySet<string> = new Set(OAUTH_STANDARD_SCOPES)

export function createOAuthGateway(): OAuthGateway {
  return {
    async findClient(db, clientId) {
      const [row] = await db
        .select({
          clientId: oauthClient.clientId,
          name: oauthClient.name,
          disabled: oauthClient.disabled,
          redirectUris: oauthClient.redirectUris,
          responseTypes: oauthClient.responseTypes,
          scopes: oauthClient.scopes,
          grantTypes: oauthClient.grantTypes,
          referenceId: oauthClient.referenceId,
        })
        .from(oauthClient)
        .where(eq(oauthClient.clientId, clientId))
        .limit(1)
      if (!row || row.referenceId === 'system') return null
      return {
        clientId: row.clientId,
        clientName: row.name || row.clientId,
        disabled: row.disabled === true,
        redirectUris: parseStringArray(row.redirectUris),
        responseTypes: parseStringArray(row.responseTypes),
        scopes: parseStringArray(row.scopes),
        grantTypes: parseStringArray(row.grantTypes),
      } satisfies OAuthClient
    },

    async resolveAccountAccessToken(db, token, now = new Date()) {
      const storedToken = await hashOAuthToken(token)
      const [row] = await db
        .select({
          clientId: oauthAccessToken.clientId,
          userId: oauthAccessToken.userId,
          scopes: oauthAccessToken.scopes,
          clientDisabled: oauthClient.disabled,
        })
        .from(oauthAccessToken)
        .innerJoin(oauthClient, eq(oauthClient.clientId, oauthAccessToken.clientId))
        .where(
          and(
            eq(oauthAccessToken.token, storedToken),
            isNull(oauthAccessToken.revoked),
            gt(oauthAccessToken.expiresAt, now),
          ),
        )
        .limit(1)
      if (!row?.userId || row.clientDisabled === true) return null
      return { clientId: row.clientId, userId: row.userId, scopes: parseScopes(row.scopes) }
    },

    async listRegisteredApplications(db) {
      const rows = await db
        .select({
          clientId: oauthClient.clientId,
          name: oauthClient.name,
          uri: oauthClient.uri,
          redirectUris: oauthClient.redirectUris,
          grantTypes: oauthClient.grantTypes,
          scopes: oauthClient.scopes,
          disabled: oauthClient.disabled,
          createdAt: oauthClient.createdAt,
          referenceId: oauthClient.referenceId,
        })
        .from(oauthClient)
      return rows
        .filter((row) => row.referenceId !== 'system')
        .map((row) => ({
          clientId: row.clientId,
          name: row.name || row.clientId,
          uri: row.uri,
          redirectUris: parseStringArray(row.redirectUris),
          grantTypes: parseStringArray(row.grantTypes),
          scopes: parseStringArray(row.scopes),
          disabled: row.disabled === true,
          createdAt: toIso(row.createdAt),
        }))
    },

    async revokeJwtAccessToken(db, token) {
      const payload = decodeJwt(token)
      if (typeof payload.jti !== 'string' || typeof payload.client_id !== 'string' || typeof payload.exp !== 'number') {
        throw new Error('invalid_oauth_jwt_revocation')
      }
      await db
        .insert(oauthJwtRevocation)
        .values({
          id: payload.jti,
          clientId: payload.client_id,
          expiresAt: new Date(payload.exp * 1000),
          createdAt: new Date(),
        })
        .onConflictDoNothing({ target: oauthJwtRevocation.id })
    },

    async isJwtAccessTokenRevoked(db, tokenId) {
      const [row] = await db
        .select({ id: oauthJwtRevocation.id })
        .from(oauthJwtRevocation)
        .where(and(eq(oauthJwtRevocation.id, tokenId), gt(oauthJwtRevocation.expiresAt, new Date())))
        .limit(1)
      return Boolean(row)
    },

    async recordGrantUsage(db, input) {
      const grantIds = await activeWorkspaceGrantIds(db, input)
      if (grantIds.length === 0) return false

      const staleBefore = new Date(input.now.getTime() - GRANT_USAGE_WRITE_INTERVAL_MS)
      await db
        .update(oauthConsent)
        .set({ lastUsedAt: input.now, updatedAt: sql`${oauthConsent.updatedAt}` })
        .where(
          and(
            inArray(oauthConsent.id, grantIds),
            or(isNull(oauthConsent.lastUsedAt), lt(oauthConsent.lastUsedAt, staleBefore)),
          ),
        )
      return true
    },

    async listGrants(db, userId) {
      const rows = await db
        .select({
          id: oauthConsent.id,
          clientId: oauthConsent.clientId,
          clientName: oauthClient.name,
          grantTypes: oauthClient.grantTypes,
          userId: oauthConsent.userId,
          authorizationDetails: oauthConsent.authorizationDetails,
          scopes: oauthConsent.scopes,
          createdAt: oauthConsent.createdAt,
          lastUsedAt: oauthConsent.lastUsedAt,
        })
        .from(oauthConsent)
        .innerJoin(oauthClient, eq(oauthClient.clientId, oauthConsent.clientId))
        .where(eq(oauthConsent.userId, userId))
      return rows.flatMap((row) => {
        if (!row.userId) return []
        const workspaceIds = workspaceIdsFromAuthorizationDetails(row.authorizationDetails)
        const scopes = parseStringArray(row.scopes)
        if (workspaceIds.length === 0 && (scopes.length === 0 || !scopes.every((scope) => standardScopes.has(scope)))) {
          return []
        }
        return [
          {
            id: row.id,
            clientId: row.clientId,
            clientName: row.clientName || row.clientId,
            userId: row.userId,
            workspaceIds,
            ...(!isOAuthBrokerClient(parseStringArray(row.grantTypes)) && workspaceIds.length > 1
              ? { canRevokeWorkspaces: true }
              : {}),
            scopes: scopes.filter(isAuthorizationScope),
            createdAt: toIso(row.createdAt),
            lastUsedAt: row.lastUsedAt ? toIso(row.lastUsedAt) : null,
          },
        ]
      })
    },

    async revokeGrant(db, input) {
      const grantOwner = and(eq(oauthConsent.id, input.grantId), eq(oauthConsent.userId, input.userId))
      const [grant] = await db
        .select({
          clientId: oauthConsent.clientId,
          grantTypes: oauthClient.grantTypes,
        })
        .from(oauthConsent)
        .innerJoin(oauthClient, eq(oauthClient.clientId, oauthConsent.clientId))
        .where(grantOwner)
        .limit(1)
      if (!grant) return false

      const { workspaceId, userId } = input
      const { clientId } = grant
      if (workspaceId && isOAuthBrokerClient(parseStringArray(grant.grantTypes))) return false
      const workspaceGrant = workspaceId
        ? and(grantOwner, hasWorkspace(sql`${oauthConsent.authorizationDetails}`, workspaceId))
        : undefined
      const workspaceStillGranted = workspaceGrant
        ? exists(db.select({ id: oauthConsent.id }).from(oauthConsent).where(workspaceGrant))
        : undefined

      const codeDetails = sql`json_extract(${verification.value}, '$.query.authorization_details')`
      const codes = db.delete(verification).where(
        and(
          workspaceStillGranted,
          sql`
        case when json_valid(${verification.value}) then
          json_extract(${verification.value}, '$.type') = 'authorization_code'
          and json_extract(${verification.value}, '$.query.client_id') = ${clientId}
          and json_extract(${verification.value}, '$.userId') = ${userId}
          ${workspaceId ? sql`and ${hasWorkspace(codeDetails, workspaceId)}` : sql.empty()}
        end
      `,
        ),
      )
      const accessTokens = db
        .delete(oauthAccessToken)
        .where(
          and(
            eq(oauthAccessToken.clientId, clientId),
            eq(oauthAccessToken.userId, userId),
            workspaceStillGranted,
            workspaceId ? hasWorkspace(sql`${oauthAccessToken.authorizationDetails}`, workspaceId) : undefined,
          ),
        )
      const refreshOwner = and(eq(oauthRefreshToken.clientId, clientId), eq(oauthRefreshToken.userId, userId))
      if (workspaceId) {
        const removeWorkspace = db
          .update(oauthConsent)
          .set({
            updatedAt: sql`max(${input.now.getTime()}, ${oauthConsent.updatedAt} + 1)`,
            authorizationDetails: sql`(
              select json_group_array(json(detail.value)) from json_each(${authorizationDetailsArray(sql`${oauthConsent.authorizationDetails}`)}) detail
              where (${matchesWorkspace(workspaceId)}) is not true
            )`,
          })
          .where(workspaceGrant)
          .returning({ id: oauthConsent.id })
        const [, , , removed] = (await executeWriteTransactionWithResults(
          db,
          [
            codes,
            accessTokens,
            db
              .delete(oauthRefreshToken)
              .where(
                and(
                  refreshOwner,
                  workspaceStillGranted,
                  hasWorkspace(sql`${oauthRefreshToken.authorizationDetails}`, workspaceId),
                ),
              ),
            removeWorkspace,
          ],
          [3],
        )) as [unknown, unknown, unknown, Array<{ id: string }>]
        return removed.length > 0
      }

      await executeWriteTransaction(db, [
        codes,
        accessTokens,
        db
          .update(oauthRefreshToken)
          .set({
            revoked: input.now,
            rotatedAt: null,
            rotationReplayResponse: null,
            rotationReplayExpiresAt: null,
          })
          .where(refreshOwner),
        db.delete(oauthConsent).where(grantOwner),
      ])
      return true
    },
  }
}

export async function activeWorkspaceGrantIds(
  db: Database,
  input: { clientId: string; userId: string; workspaceId: string; connectionId?: string; issuedAt?: Date },
): Promise<string[]> {
  const grants = await db
    .select({
      id: oauthConsent.id,
      authorizationDetails: oauthConsent.authorizationDetails,
      createdAt: oauthConsent.createdAt,
    })
    .from(oauthConsent)
    .where(and(eq(oauthConsent.clientId, input.clientId), eq(oauthConsent.userId, input.userId)))
  return grants
    .filter(
      (grant) =>
        !input.issuedAt ||
        Math.floor(Date.parse(toIso(grant.createdAt)) / 1000) <= Math.floor(input.issuedAt.getTime() / 1000),
    )
    .filter((grant) =>
      parseWorkspaceConnectionDetails(grant.authorizationDetails).some(
        (detail) => detail.identifier === input.workspaceId && detail.connectionId === input.connectionId,
      ),
    )
    .map((grant) => grant.id)
}

function matchesWorkspace(workspaceId: string) {
  return sql`json_extract(detail.value, '$.type') = ${WORKSPACE_AUTHORIZATION_DETAIL_TYPE}
    and json_extract(detail.value, '$.identifier') = ${workspaceId}`
}

function hasWorkspace(details: SQL, workspaceId: string) {
  return sql`exists (select 1 from json_each(${authorizationDetailsArray(details)}) detail
    where ${matchesWorkspace(workspaceId)})`
}

function authorizationDetailsArray(details: SQL) {
  // The adapter can serialize the array before Drizzle encodes the JSON column.
  return sql`case json_type(case when json_valid(${details}) then ${details} end)
    when 'array' then ${details}
    when 'text' then case when json_valid(json_extract(${details}, '$')) then json_extract(${details}, '$') end
  end`
}

function workspaceIdsFromAuthorizationDetails(value: unknown): string[] {
  return parseWorkspaceConnectionDetails(value).flatMap((detail) => (detail.identifier ? [detail.identifier] : []))
}

function parseScopes(value: string | string[] | null): AuthorizationScope[] {
  if (Array.isArray(value)) return value.filter(isAuthorizationScope)
  if (!value) return []
  const parsed = JSON.parse(value) as unknown
  return Array.isArray(parsed)
    ? parsed.filter((scope): scope is AuthorizationScope => typeof scope === 'string' && isAuthorizationScope(scope))
    : []
}

function parseStringArray(value: string | string[] | null): string[] {
  if (Array.isArray(value)) return value.filter((item): item is string => typeof item === 'string')
  if (!value) return []
  const parsed = JSON.parse(value) as unknown
  return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : []
}

function toIso(value: Date | number | string): string {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) throw new Error('invalid_oauth_date')
  return date.toISOString()
}

async function hashOAuthToken(token: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token)))
  const base64 = btoa(String.fromCharCode(...digest))
  return base64.replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')
}
