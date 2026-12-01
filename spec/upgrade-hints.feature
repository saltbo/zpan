Feature: Upgrade hints
  A region gated behind ZPan Pro is replaced by an upgrade hint (UX.md, Paid
  features). Licensing is part of the admin console, so only an admin inside the
  console is sent there; everywhere else the hint says who can enable it.

  @upgrade-hints/admin-links-licensing @web
  Scenario: An admin is sent to licensing from an upgrade hint
    Given a signed-in admin on an instance without ZPan Pro
    When they reach a gated region in the admin console, such as the audit log
    Then the upgrade hint offers an action that opens Admin → Licensing

  @upgrade-hints/member-asks-admin @web
  Scenario: Outside the admin console, the hint says to ask the site's administrator
    Given a signed-in user, admin or not, on an instance without ZPan Pro
    When they reach a gated region outside the admin console, such as torrents, the team limit, or an image custom domain
    Then the upgrade hint says the site has not enabled the feature and to ask the site's administrator to enable it
    And it offers no link to licensing, which they cannot open
