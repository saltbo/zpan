Feature: ZPan command line
  The `zpan` binary runs the downloader agent and other command line tools.
  It is shipped in the CLI image and must say which release it is.

  @cli/version-output @downloader
  Scenario: The CLI prints its release version and commit
    Given a zpan binary built for release v2.10.0 at commit b19291b
    When a user runs zpan --version or zpan version
    Then it prints 2.10.0 (b19291b)
    And a build without a release version prints dev

  @cli/heartbeat-version @downloader
  Scenario: A downloader reports the release it runs
    Given a zpan binary built for a release
    When its downloader registers or sends a heartbeat
    Then the version it reports is that release version
