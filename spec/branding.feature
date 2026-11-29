Feature: Branding
  Pro instances customize their wordmark, theme colors, style, and logo (white-label).
  Configz serves the active look without authentication.

  @branding/defaults @api
  Scenario: Unconfigured branding returns defaults
    Given no branding is configured
    When configz is requested
    Then default branding is returned

  @branding/public @api
  Scenario: Branding is public
    Given configured branding
    When configz is requested without authentication
    Then it is still returned

  @branding/stored-values @api
  Scenario: Stored branding is served
    Given stored branding values
    When configz is requested
    Then the stored values are returned

  @branding/legacy-url-compat @api
  Scenario: Legacy absolute-URL logo and favicon are still served
    Given stored branding with absolute-URL logo and favicon
    When configz is requested
    Then the absolute URLs are returned unchanged

  @branding/custom-theme @api
  Scenario: Custom theme colors are served
    Given stored custom theme colors
    When configz is requested
    Then the custom theme values are returned

  @branding/fresh-after-save @api
  Scenario: A saved site setting shows on the admin's next page load
    Given site config already cached by other server instances
    When an admin saves branding or another site setting
    Then the admin's next page load serves the new values
    And every other visitor is served them within two minutes

  @branding/white-label-gated @api
  Scenario: White-label requires Pro
    Given an instance without the white_label feature
    When an admin updates branding
    Then the API responds 402

  @branding/multipart-required @api
  Scenario: Branding updates must be multipart
    Given an admin with Pro
    When they PUT a non-multipart body
    Then the API responds 415

  @branding/wordmark-length @api
  Scenario: Wordmark text is length-limited
    Given an admin with Pro
    When they submit a wordmark longer than 24 chars
    Then the API responds 422

  @branding/save-text @api
  Scenario: Wordmark and powered-by settings are saved
    Given an admin with Pro
    When they save wordmark text and hide-powered-by
    Then the settings are persisted

  @branding/builtin-theme @api
  Scenario: A built-in theme can be selected
    Given an admin with Pro
    When they select a built-in theme
    Then the theme is saved

  @branding/save-custom-theme @api
  Scenario: Valid custom theme colors are saved
    Given an admin with Pro
    When they save valid custom colors
    Then the colors are persisted

  @branding/invalid-colors @api
  Scenario: Invalid custom colors are rejected
    Given an admin with Pro
    When they submit invalid custom colors
    Then the API responds 422 and the stored theme is unchanged

  @branding/style-default @api
  Scenario: Style options default to the stock look
    Given no style option is stored
    When configz is requested
    Then corner radius, button shape, depth, sign-in background, and wordmark are each at their default level
    And the theme colors still count as unconfigured

  @branding/save-style @api
  Scenario: Style levels are saved and served
    Given an admin with Pro
    When they save a level for corner radius, button shape, depth, sign-in background, or wordmark
    Then the levels are persisted and configz serves them
    And the theme colors are left as they were

  @branding/invalid-style @api
  Scenario: Unknown style levels are rejected
    Given an admin with Pro
    When they submit a level that is not one of the option's named levels
    Then the API responds 422 naming the option, and the stored levels are unchanged

  @branding/style-gated @api
  Scenario: Style options require Pro
    Given an instance without the white_label feature
    When an admin submits a style level
    Then the API responds 402 and nothing is stored

  @branding/style-reset @api
  Scenario: Resetting the theme resets the style
    Given stored style levels
    When an admin resets the theme
    Then every style option returns to its default level

  @branding/style-applied @web
  Scenario: The site's style levels shape every page
    Given a site with saved style levels
    When anyone opens a page
    Then corners follow the radius level, text buttons the button shape, and shadows the depth level
    And icon-only buttons keep the control radius
    And at the default levels the page looks exactly as it does without branding

  @branding/signin-style @web
  Scenario: The signed-out pages carry the site's sign-in background and wordmark
    Given a site with saved sign-in background and wordmark levels
    When a visitor opens sign-in, sign-up, or a password page
    Then the canvas shows the plain, grid, or spotlight background, drawn from the theme colors
    And the site's name in the title is solid or a gradient from the primary color
    And at the default levels the pages look exactly as they do without branding

  @branding/dark-contrast @web
  Scenario: Branded colours stay readable in dark mode
    Given a site with a built-in or custom theme
    When anyone views a page in dark mode
    Then links and other primary-coloured text keep their hue and reach 4.5:1 against the dark surfaces
    And primary buttons keep 4.5:1 between their label and fill
    And in light mode the theme's colours are used as stored

  @branding/style-admin @web
  Scenario: An admin picks style levels with a live sample
    Given an admin on the branding drawer
    When the site has white_label, they choose each option's level and see a sample of real controls change before saving
    And when it does not, the style section shows the Pro badge and an upgrade hint instead of the controls

  @branding/drawer-small-screen @e2e
  Scenario: The branding drawer fits a phone
    Given an admin on a 375 or 390 px wide screen
    When they open the branding drawer
    Then every field sits inside the drawer with nothing running past its edge
    And every footer action's label reads in full

  @branding/logo-upload @api
  Scenario: A logo is stored as a data URI
    Given an admin with Pro and no public storage
    When they upload a valid logo
    Then it is stored as a base64 data URI and returned unchanged

  @branding/favicon-upload @api
  Scenario: A favicon is stored as a data URI
    Given an admin with Pro
    When they upload a valid favicon
    Then it is stored as a base64 data URI carrying its mime type

  @branding/logo-mime @api
  Scenario: Logo type is validated
    Given an admin with Pro
    When they upload an invalid logo type
    Then the API responds 400

  @branding/logo-size @api
  Scenario: Logo size is limited
    Given an admin with Pro
    When they upload a logo larger than 256KB
    Then the API responds 413

  @branding/favicon-size @api
  Scenario: Favicon size is limited
    Given an admin with Pro
    When they upload a favicon larger than 64KB
    Then the API responds 413

  @branding/admin-only @api
  Scenario: Only admins update branding
    Given a non-admin user
    When they update branding
    Then the API responds 403

  @branding/reset-field @api
  Scenario: A branding field can be reset
    Given stored branding
    When an admin resets a text field
    Then the field is cleared

  @branding/rejection-field @api
  Scenario: A rejected branding save names the field it concerns
    Given an admin with Pro
    When they submit an invalid color, a custom theme missing a color, a wordmark that is too long, or a logo or favicon of the wrong type or size
    Then the API rejects it and names the submitted field that caused it

  @branding/auth-pages @web
  Scenario: Sign-in carries the site's logo and name
    Given a site with or without a branded logo and wordmark
    When a visitor opens sign-in
    Then the card shows the site's logo, or the ZPan mark when none is set
    And the site's name, or its wordmark when set, appears once, in the title
    And "Powered by ZPan" credits the product under the card unless branding hides it
