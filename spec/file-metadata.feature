Feature: File metadata
  Files and folders carry metadata by namespace. The `media` namespace holds
  what a downloader scraped for the files its task uploaded, or the match an
  editor set by hand; it belongs to the matter, so it follows the file through
  renames and moves.

  @file-metadata/task-write @api
  Scenario: A download task writes media metadata on what it uploaded
    Given a download task's upload token
    When it sets media metadata on objects its task created
    Then the metadata is stored, and the same token is refused on any other object, including one another task of the same downloader created
    And rename, move, trash and restore keep the metadata, copy copies it, and overwriting a file's content clears it

  @file-metadata/transfer @api
  Scenario: Media metadata travels to another space with its images
    Given a scraped movie folder, or a scraped show folder, in one space
    When it is copied or moved into another space
    Then the copies keep their media metadata, so they show on that space's Movies or TV Shows page
    And each poster, fanart and still points at the copy of its image in that space, and a reference to an image that stayed behind is dropped

  @file-metadata/editor-match @api
  Scenario: An editor sets or replaces the match of a video or a show folder
    Given an editor of the workspace and a video or a folder, matched or not, whoever matched it
    When they match it to a TMDB title they name, with its title, year and overview, and a poster and fanart chosen from images in the workspace
    Then the video shows on Movies, or the folder on TV Shows, with that match in place of any earlier one
    And ZPan asks no outside service for it and writes no file
    And a poster or fanart that is not an image in the workspace is refused
    And a download that later joins the show folder keeps the editor's match

  @file-metadata/editor-clear @api
  Scenario: An editor clears the match of a video or a show folder
    Given a matched video or show folder
    When an editor clears its match
    Then it leaves Movies or TV Shows, and its files, sidecars and artwork stay where they are

  @file-metadata/show-correction @api
  Scenario: Correcting a show carries to its episodes
    Given a show folder whose episodes carry the show's series
    When an editor matches the folder to another series
    Then those episodes keep their season and episode numbers under the new series, without the titles, overviews and stills of the old one
    And clearing the folder's match clears theirs, while changing only the show's title or year leaves them as they are

  @file-metadata/editor-only @api
  Scenario: Only editors change a match
    Given a viewer of the workspace, or a download task's upload token on an object its task did not upload
    When it sets or clears a match
    Then it is refused and the match stays as it was
