Feature: Media libraries
  A folder marked as a media library gets a JSON Feed index at
  <folder>/library.json that WebDAV clients fetch conditionally instead of
  walking the folder tree. The index is also the library's on switch: removing
  the library deletes it, and deleting it turns the library off. A 10-minute
  sweep rescans a library when its subtree fingerprint or the library.json
  format changes. Media libraries are a Pro and Business feature.

  @media-library/parse-filenames @domain
  Scenario: Video filenames are parsed into movie, episode, or unknown metadata
    Given release-style movie, episode, Chinese, and junk filenames
    When they are parsed
    Then each yields its media type, title, year, season, and episode

  @media-library/build-feed @domain
  Scenario: The index is a deterministic JSON Feed snapshot of the library videos
    Given pages of video and non-video files under a library folder
    When the feed is serialized
    Then it lists only the videos, in listing order, with library-relative encoded URLs
    And the text is exactly the JSON of the whole feed however the files are paged

  @media-library/subtitle-attachments @domain
  Scenario: Subtitles beside a video are attachments of its feed item
    Given a video and subtitle files in its folder named after it, such as Movie.srt, Movie.en.srt, and Movie.zh-CN.ass
    When the feed items are built
    Then each subtitle follows the video in its item's attachments with its MIME type and size
    And a subtitle whose name carries a language tag gives that tag as the attachment's _language
    And a subtitle belongs only to the video whose name it repeats most exactly

  @media-library/subtitle-changes-rescan @api
  Scenario: Adding, renaming, or removing a subtitle rewrites the index
    Given a scanned media library with a video
    When a subtitle is added beside it, then renamed to carry a language, then removed, with a sweep after each
    Then each sweep rewrites library.json to list the subtitles beside the video as they are now
    And a sweep with nothing changed leaves library.json untouched

  @media-library/create-and-scan @api
  Scenario: Marking a folder writes the index and queues a scan that fills it
    Given a licensed workspace with videos in a folder
    When the folder is marked as a media library
    Then library.json exists right away and a scan job fills it with the videos
    And a WebDAV GET with the returned ETag answers 304
    And removing the library permanently deletes library.json

  @media-library/sweep-rescans-on-change @api
  Scenario: The sweep rescans only libraries whose subtree changed
    Given a scanned media library
    When the sweep runs without changes, then after a video is added and another renamed
    Then only the changed state queues scans and the index is rewritten in place

  @media-library/feed-format-rescan @api
  Scenario: A new library.json format reaches every library at the next sweep
    Given media libraries last scanned by a version of ZPan that wrote an older library.json format
    When the sweep runs, and then runs again with nothing changed
    Then the first sweep rescans each library once and rewrites only the indexes whose feed came out different
    And the second sweep scans none of them

  @media-library/unchanged-index-kept @api
  Scenario: A scan that finds the same videos leaves the index untouched
    Given a scanned media library
    When a file that is not a video is added and the next scan runs
    Then library.json keeps its ETag, so a conditional WebDAV GET still answers 304
    And an index rewritten by hand since the last scan is replaced by a scan, even when the videos are the same

  @media-library/first-scan-enqueue-failure @api
  Scenario: A library is kept when its first scan cannot be queued
    Given queueing the first scan fails after the library is stored
    When a folder is marked as a media library
    Then the library is created without a running scan and the next sweep scans it

  @media-library/manual-rescan @api
  Scenario: A rescan is refused while another scan is active
    Given a media library with a queued scan
    When a rescan is requested
    Then it is rejected until the queued scan's lease expires

  @media-library/one-active-scan @api
  Scenario: A rescan and the sweep that enqueue at once start one scan
    Given a media library whose subtree changed
    When a rescan and the sweep both find no active scan and enqueue one
    Then exactly one scan job is queued or running for the library
    And a losing rescan is rejected as a scan in progress, while a losing sweep skips the library without an error

  @media-library/unsent-scan-releases-lease @api
  Scenario: A scan that cannot be queued does not hold the lease
    Given a rescan or a sweep whose scan jobs are stored but whose queue send fails
    When a rescan or the sweep runs again right away
    Then the stored jobs are failed and the new scans are queued without waiting for the lease

  @media-library/one-active-scan-upgrade @api
  Scenario: Upgrading keeps the newest of several active scans of one library
    Given a database holding several queued or running scans of one library
    When the migrations are applied
    Then only the newest scan of that library stays active and the others are failed

  @media-library/no-nesting @api
  Scenario: Libraries cannot overlap
    Given a folder that is a media library, live or in trash
    When its ancestor, its descendant, or the same folder is marked
    Then each request is rejected with a specific reason

  @media-library/overlap-after-move @api
  Scenario: The older of two overlapping libraries keeps its index
    Given two libraries that came to overlap after creation
    When the sweep runs
    Then the older library is scanned and the newer one's scan fails naming the older one
    And the newer library is not retried until its subtree changes

  @media-library/sweep-batched @api
  Scenario: The sweep's database and queue calls do not grow with the library count
    Given one changed library, and then 150 changed and 150 turned-off libraries on D1
    When the sweep runs
    Then it reads every library in one query, deletes the turned-off ones in one write
    And it queues the changed ones with one job write and one queue send per 100 libraries

  @media-library/sweep-isolates-failures @api
  Scenario: One chunk of scans that cannot be queued does not stop the sweep
    Given more changed libraries than one queue batch holds, where queueing one batch fails
    When the sweep runs
    Then the failure is logged with that batch's library ids and the other batch is still scanned

  @media-library/transient-scan-retry @api
  Scenario: A transient scan failure is retried by the next sweep
    Given a library whose first scan failed on a storage error
    When the sweep runs without any change to the library
    Then a new scan is queued and writes the index

  @media-library/index-cleanup-failure @api
  Scenario: Failing to delete the previous index object does not fail the scan
    Given a scanned media library
    When a rescan cannot delete the previous index object
    Then the scan completes with the new index and the failure is logged

  @media-library/index-name-occupied @api
  Scenario: A folder that already holds a library.json cannot become a library
    Given a folder whose root holds a file or folder named library.json in any case
    When the folder is marked as a media library
    Then the request is rejected with MEDIA_LIBRARY_INDEX_OCCUPIED and nothing is created

  @media-library/index-removed @api
  Scenario: Deleting library.json turns the library off
    Given a media library whose library.json was deleted, renamed, or moved away
    When the sweep runs or a scan job starts
    Then the library is removed and library.json is not recreated

  @media-library/scan-holds-lease @api
  Scenario: A long scan keeps its lease
    Given a scan whose file listing outlasts the scan lease
    When the scan writes the index
    Then the library still reports a scan in progress

  @media-library/large-library-single-index @api
  Scenario: A library larger than one listing page still gets one index
    Given a library on D1 with more videos than one listing page holds
    When the scan job runs on the Workers queue consumer
    Then library.json is one JSON Feed with every video, ordered by folder and then file name
    And each video's subtitles are attached to it on whichever listing page the video falls

  @media-library/bounded-memory-scan @usecase
  Scenario: Scanning a large library holds one page at a time
    Given a library with 200,000 videos
    When the scan streams the index into a multipart upload
    Then memory stays within a fixed bound far below holding the whole feed
    And the uploaded bytes equal the JSON of the whole feed
    And the scan renews its lease at least every 10 pages

  @media-library/sweep-lifecycle @api
  Scenario: The sweep skips trashed library folders and drops purged ones
    Given one library whose folder is trashed and one whose folder is purged
    When the sweep runs
    Then the trashed library is kept without a scan and the purged library is removed and logged

  @media-library/requires-license @api
  Scenario: Community instances cannot create or rescan media libraries
    Given an instance without a Pro or Business license and an existing media library
    When a user creates or rescans a media library
    Then the requests are blocked as a paid feature
    But the user can still list and remove the existing library

  @media-library/sweep-requires-license @api
  Scenario: The sweep does nothing without a license
    Given an existing media library on an instance without a license
    When its subtree changes and the sweep runs
    Then no scan is queued and the library stays in place

  @media-library/editor-only @api
  Scenario: Only editors manage media libraries
    Given a workspace viewer and an anonymous caller
    When they try to mark a folder as a media library
    Then the viewer is forbidden and the anonymous caller is unauthenticated

  @media-library/jobs-disabled @api
  Scenario: Media libraries need background jobs
    Given an environment with background jobs disabled
    When a folder is marked as a media library
    Then the request is rejected as unavailable

  @media-library/queue-consumer @api
  Scenario: The Workers queue consumer runs media library scans on D1
    Given a media library scan message on the background job queue
    When the Workers queue consumer receives it
    Then the scan job completes and the index matter exists in D1

  @media-library/index-tmdb-from-metadata @api
  Scenario: The index takes each video's TMDB id from its file metadata
    Given a scanned media library with a video the filename parser alone describes
    When a downloader writes media metadata on that video and the sweep runs
    Then the rewritten library.json gives that item _media.tmdb from the metadata
    And nothing else from the metadata appears in the index

  @media-library/no-server-scraping @api
  Scenario: The server does not scrape media libraries
    Given a licensed workspace with a media library
    When a user or an administrator looks for server-side metadata scraping
    Then the scrapes endpoint and the scraping settings endpoint do not exist
    And site settings, the folder menu, and the task list offer no metadata scraping

  @media-library/scrapes-table-dropped @api
  Scenario: Upgrading drops the server scraper's table, settings, and jobs
    Given a database at the schema before server scraping was removed, holding scrape rows, scraper settings, and a scrape job
    When the migrations are applied
    Then media_scrapes, the scraper system options, and the scrape job are gone
    And a scan and the sweep still publish the library's index
