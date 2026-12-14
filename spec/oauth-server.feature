Feature: OAuth server
  ZPan exposes OAuth endpoints for delegated applications and agents.

  @oauth-server/idempotent-token-revocation @api
  Scenario: Revoking an inactive token is idempotent
    Given an authenticated OAuth client with an expired, revoked, or unknown token
    When the client submits the token to the revocation endpoint
    Then the endpoint returns success without revealing the token state

  @oauth-server/stable-context-id @api
  Scenario: Workspace Context identity survives a rename
    Given a connected user can discover a workspace
    When the workspace is renamed
    Then its authorization catalog entry keeps the same stable ID
    And its display label reflects the new name

  @oauth-server/standard-client-bearer @api
  Scenario: An ordinary web application calls the API with a Bearer token
    Given an application registered with only the authorization code and refresh token grants, a client secret, and no key set
    And it asks for API permissions without naming a resource or a workspace
    When the user approves it for one workspace
    Then the application's access token works as a Bearer token for listing, uploading, and reading files in that workspace

  @oauth-server/standard-client-refresh @api
  Scenario: An ordinary application keeps its connection by refreshing
    Given an ordinary application holds a refresh token
    When it refreshes, or sends the same refresh token again within 10 seconds, even at the same moment
    Then it receives the same working Bearer access token each time

  @oauth-server/standard-client-revoked @api
  Scenario: Revoking an application's access stops its Bearer token
    Given an ordinary application calls the API with a Bearer token
    When the user revokes that application's access in ZPan
    Then its next API request is rejected
    And the token stays rejected after the user connects the application to the same workspace again

  @oauth-server/revoke-pending-codes @api
  Scenario: Revocation invalidates an application's pending authorization codes
    Given an approved application has pending authorization codes for a user
    When the user revokes that application's access
    Then those codes become invalid and stay invalid if the user approves the application again
    And pending codes for other applications or users remain valid
    And the application can receive new codes after the user approves it again

  @oauth-server/revoke-one-workspace @api @ui
  Scenario: A user revokes one workspace of an ordinary OAuth application
    Given an ordinary application is connected to two of the user's workspaces
    And the application has an unused authorization code for each workspace
    When the user revokes the connection to one workspace in Settings → OAuth apps
    Then that workspace disappears from the application's grant
    And its access token, refresh tokens and pending authorization code stop working
    And the other connection can still refresh, use its authorization code and call the API
    And reconnecting the revoked workspace does not restore the previous connection's credentials
    When the user revokes the whole application
    Then every remaining connection and its pending codes stop working

  @oauth-server/standard-client-one-workspace @api @ui
  Scenario: An ordinary application is granted exactly one workspace
    Given an application without the token-exchange grant asks for API access
    When the user reaches the consent page
    Then they pick exactly one workspace
    And a consent naming several workspaces is rejected
    And every authorization from the application shows the consent page, where the user picks a workspace
    And every connection the user approved keeps working, one per workspace

  @oauth-server/refresh-reuse-revokes-one-connection @api
  Scenario: Reusing a refresh token on one connection disconnects only that connection
    Given an ordinary application is connected to two of the user's workspaces
    When one connection sends a refresh token it exchanged more than 10 seconds earlier, to refresh or to revoke it
    Then that connection's refresh tokens stop working
    And the application's connection to the other workspace keeps refreshing and calling the API
    And an application with a single connection still loses that connection when it reuses a spent refresh token

  @oauth-server/broker-multi-workspace @api
  Scenario: An Agent broker can be granted several workspaces
    Given an application registered with the token-exchange grant asks for API access
    When the user approves it
    Then they can select several workspaces
    And every access token the broker exchanges for is still bound to one workspace
    And the API refuses the broker's own token, which names no Agent

  @oauth-server/sign-in-only-client @api @ui
  Scenario: A sign-in-only application gets no API access
    Given an application asks only to sign the user in
    When the user approves it without choosing a workspace
    Then it receives an opaque access token that the API rejects

  @oauth-server/revoke-sign-in-only-grant @api @ui
  Scenario: A user can review and revoke a sign-in-only application
    Given the user approved an application to sign them in
    When the user opens OAuth Apps in Settings
    Then the application is listed as sign-in only and names no workspace
    When the user confirms revocation
    Then the application is removed from the list and its access and refresh tokens stop working
    And the user's other applications and other users' grants keep working
    And other users can neither see nor revoke this grant

  @oauth-server/dpop-bound-client @api
  Scenario: An application registered for DPoP must use DPoP
    Given an application registered with DPoP-bound access tokens
    When it presents its access token as a plain Bearer token
    Then the API rejects it
    And the same token with a DPoP proof is accepted

  @oauth-server/immutable-client-grant-types @api
  Scenario: A registered application cannot change its grant types
    Given an Agent broker registered with the token-exchange grant and approved for several workspaces
    When the broker updates its registration to drop the token-exchange grant
    Then the update is rejected as invalid client metadata
    And the broker's own access tokens without an Agent are still rejected by the API
    And updating other metadata while keeping the same grant types still succeeds
