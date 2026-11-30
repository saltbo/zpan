Feature: File search
  A user finds a file by name without opening folders one by one. Search in My
  Files, and in a team's files, covers every folder of the space, not only the one
  open, and the page says so. The recycle bin searches the items in it. The search
  lives in the link (`?q=`), so back, reload, and a shared link keep it.

  @file-search/whole-space @api
  Scenario: Searching files covers every folder of the space
    Given a space with files in the root and in nested folders
    When the user lists files with a search
    Then live files and folders whose name contains the search are returned from every folder, ignoring case
    And trashed files are not returned

  @file-search/trash @api
  Scenario: Searching the recycle bin matches the items in it
    Given trashed files and folders
    When the user lists the recycle bin with a search
    Then only the trashed items whose name contains the search are returned, ignoring case
    And `%` and `_` in the search match themselves

  @file-search/files-from-link @web
  Scenario: My Files restores its search from the link
    Given a user opens My Files with a search in the link
    Then the search field holds it and the list shows what the search returns
    And the page says the search covers all folders, and each result shows the folder it is in
    When the user changes or clears the search
    Then the link carries the new search

  @file-search/open-result @web
  Scenario: Opening a folder found by search opens it where it lives
    Given a search result that is a folder inside another folder
    When the user opens it
    Then that folder opens at its own path and the search is cleared

  @file-search/no-match @web
  Scenario: A search with no match says so
    Given a search that matches nothing in My Files or the recycle bin
    Then the list says nothing matches the search and offers to clear it

  @file-search/trash-from-link @web
  Scenario: The recycle bin restores its search from the link
    Given a user opens the recycle bin with a search in the link
    Then the search field holds it and the list shows what the search returns
    When the user changes the search
    Then the link carries the new search

  @file-search/browser @e2e
  Scenario: A user finds a file in a nested folder by searching
    Given a user with a file in a nested folder
    When the user searches My Files for part of its name
    Then the file is listed with its folder
    And reloading the page keeps the search and the result
