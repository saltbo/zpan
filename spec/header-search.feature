Feature: Header search
  A signed-in user finds a file, folder, team, or settings page by name from the
  search in the header (UX.md, Navigation and global controls), wherever they are
  in the user area. Files and folders are searched across every folder of the
  active space, personal or team. Shares are not searched yet: the share list has
  no server-side search.

  @header-search/open @web
  Scenario: The header search opens from the bar or the keyboard
    Given a signed-in user on any page of the user area
    When the user clicks the search bar in the header, or presses Cmd+K or Ctrl+K
    Then the search opens with a hint of what it finds
    And pressing Esc, or the same shortcut again, closes it

  @header-search/files-active-space @api
  Scenario: Files and folders are found in every folder of the active space
    Given a space with files and folders in the root and in nested folders
    When the user searches for part of a name
    Then live files and folders whose name contains it are found, ignoring case, wherever they are in the space
    And trashed items and items of other spaces are not found

  @header-search/file-results @web
  Scenario: A file result shows its folder and opens there
    Given the search found files and folders
    Then each result shows the folder it is in
    When the user chooses a result
    Then the search closes and the folder that holds it opens with the result revealed

  @header-search/reveal @web
  Scenario: A revealed item is selected, and a file is previewed
    Given the folder opened for a chosen search result
    Then the result is selected and scrolled into view, loading more of the folder if needed
    And a file also opens in its preview, while a folder stays closed
    And an item that is no longer in the folder leaves the folder as it is

  @header-search/teams-settings @web
  Scenario: Teams and settings pages are found by name
    Given a user who belongs to teams
    When the user searches for part of a team's name or of a settings page's name
    Then the team is offered, and choosing it switches to that team's files
    And the user's own settings pages and the active space's settings pages are offered, each with the section it belongs to
    And a space that has no members offers no members page

  @header-search/keyboard @web
  Scenario: Results are grouped by kind and driven by the keyboard
    Given the search found files, teams, and settings pages
    Then the results are grouped as files and folders, teams, and settings, in that order
    And the first result is highlighted
    When the user moves with the arrow keys and presses Enter
    Then the highlighted result opens

  @header-search/states @web
  Scenario: The search says when nothing matches or the file search fails
    Given a name that matches nothing
    Then the search says nothing matches it and that files are searched in the current space only
    Given the file search fails
    Then the failure shows inline with a retry, and retrying shows the results

  @header-search/browser @e2e
  Scenario: A user finds a file in a nested folder from the header search
    Given a user with a file in a nested folder
    When the user opens the header search and types part of the file's name
    Then the file is offered with its folder
    When the user opens it
    Then its folder opens with the file selected and its preview open
