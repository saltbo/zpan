Feature: Licensing
  An instance can be bound to a license that unlocks paid features. Binding state
  is available to administrators, authenticated users receive a minimal entitlement
  projection, and scheduler run resources refresh certificates and sync traffic.

  @licensing/state-unbound @api
  Scenario: An unbound instance reports no binding
    Given no license binding row exists
    When the licensing state is read
    Then it reports bound:false

  @licensing/state-bound @api
  Scenario: A bound instance reports its plan and features
    Given a license binding with a cached certificate
    When the licensing state is read
    Then it reports bound:true with the plan and features

  @licensing/state-bound-no-cert @api
  Scenario: A bound instance with no cached cert reports binding only
    Given a license binding whose cached certificate is null
    When the licensing state is read
    Then it reports bound:true with no plan or features

  @licensing/entitlements-auth @api
  Scenario: License entitlements require authentication
    Given any instance
    When license entitlements are read without authentication
    Then the API responds 401

  @licensing/refresh-auth @api
  Scenario: A licensing refresh run requires scheduler authorization
    Given the licensing refresh run resource
    When a run is created without the matching bearer token
    Then the API responds 401

  @licensing/refresh-noop @api
  Scenario: Refreshing an unbound instance is a no-op success
    Given no license binding and the correct scheduler bearer token
    When a licensing refresh run is created
    Then it responds 200 ok without refreshing

  @licensing/refresh-runs @api
  Scenario: Refresh runs for a stale binding
    Given a binding whose last refresh is old and the correct scheduler bearer token
    When a licensing refresh run is created
    Then it refreshes the certificate and responds 200 ok

  @licensing/refresh-error-swallowed @api
  Scenario: A refresh failure never fails the cron
    Given a binding whose refresh throws
    When a licensing refresh run is created
    Then it still responds 200 ok

  @licensing/preview-new-host @api
  Scenario: A new Worker Preview unlocks the shared license by reporting its host
    Given Worker Previews share one license binding whose certificate lists other preview hosts
    When the licensing state is read on a preview host the certificate does not list
    Then the preview refreshes the certificate, reporting its own origin to Cloud
    And it reports the plan and features without a manual refresh

  @licensing/preview-listed-hosts @api
  Scenario: Every preview the certificate lists stays unlocked
    Given a certificate listing several preview hosts
    When the licensing state is read on any of them
    Then each reports the plan and features, and none refreshes

  @licensing/preview-expired @api
  Scenario: A preview renews an expired shared certificate
    Given Worker Previews share one license binding whose certificate has expired
    When the licensing state is read on a preview
    Then the preview refreshes the certificate and reports the plan and features

  @licensing/preview-refresh-throttled @api
  Scenario: Previews report unlisted hosts at most once a minute
    Given a preview host the certificate does not list
    When the licensing state is read many times, or within a minute of the last refresh, or while a manual refresh runs
    Then at most one refresh reaches Cloud in that minute, and the binding stays bound

  @licensing/production-exact-host @api
  Scenario: Outside a preview the certificate binds to the instance's own host
    Given an instance that is not a Worker Preview
    When the licensing state is read
    Then only a certificate listing the instance's own host unlocks features
    And no request reports another host to Cloud

  @licensing/traffic-cron-public @api
  Scenario: The traffic sync run resource is reachable
    Given the traffic sync run resource
    When a run is created with scheduler authorization
    Then it is served without a user session

  @licensing/traffic-sync @api
  Scenario: A traffic sync run syncs pending reports
    Given pending traffic reports and the correct scheduler bearer token
    When a traffic sync run is created
    Then the pending reports are synced to the cloud

  @licensing/traffic-cron-secret @api
  Scenario: A traffic sync run requires scheduler authorization
    Given the traffic sync run resource
    When a run is created without the scheduler bearer token
    Then the API responds 401

  @licensing/refresh-retry @api
  Scenario: An interrupted renewal preserves pairing
    Given a paired site whose renewal response was lost
    When the cloud rejects a retry without confirming revocation
    Then the site keeps its credentials for another attempt

  @licensing/refresh-revoked @api
  Scenario: A confirmed revocation disconnects the site
    Given a paired site
    When the cloud explicitly revokes the binding during renewal
    Then the site clears its credentials
