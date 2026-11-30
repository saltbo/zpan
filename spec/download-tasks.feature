Feature: Remote download tasks
  Users queue remote downloads (HTTP/magnet) that external downloader agents claim
  via device login, run, and upload back through the standard object-upload API.
  Tasks are assigned by heartbeat/capacity; the free plan caps downloader count.

  @download-tasks/register-downloader @api
  Scenario: A downloader registers via device login
    Given a device-login flow
    When a downloader registers
    Then it is registered through BetterAuth device login

  @download-tasks/device-bootstrap-scope @api
  Scenario: The legacy downloader device flow requires its exact client and scope
    Given a legacy device-code request
    When the client id or scope differs from zpan-cli downloader registration
    Then the request is rejected

  @download-tasks/device-bootstrap-single-use @api
  Scenario: A downloader bootstrap token is single-use
    Given an approved legacy downloader bootstrap token
    When downloader registration succeeds
    Then replaying the same bootstrap token is rejected

  @download-tasks/device-bootstrap-rollback @api
  Scenario: Failed downloader registration does not consume the bootstrap token
    Given an approved legacy downloader bootstrap token
    When downloader registration fails inside the database transaction
    Then the same bootstrap token can be retried successfully

  @download-tasks/device-bootstrap-silo @api
  Scenario: Downloader bootstrap tokens cannot call non-registration APIs
    Given an approved legacy downloader bootstrap token
    When it is used on APIs other than downloader registration
    Then those APIs reject it

  @download-tasks/list-status-multi @api
  Scenario: Task listing accepts multiple status values
    Given tasks in several statuses
    When they are listed with a comma-separated status query
    Then matching statuses are returned and invalid statuses are rejected

  @download-tasks/downloader-wake @api
  Scenario: Work for a downloader rings its socket
    Given a downloader that keeps a socket open to the server
    When a task is queued, or a task it holds is paused, canceled, deleted or suspended for lack of credits
    Then the server rings the downloaders that can act on it, and a downloader with an open socket keeps the idle pace even while it works

  @download-tasks/live-progress @api
  Scenario: Downloaders report progress over their socket
    Given a downloader with an open socket
    When it reports the progress of its running tasks there every few seconds
    Then members viewing the workspace's downloads receive that progress as it arrives
    And the task's saved progress changes at most once a minute, when its phase changes, or, where credits are billed, when the bytes pulled owe another unit

  @download-tasks/live-progress-scope @api
  Scenario: Live progress reaches only the task's own workspace
    Given members of two workspaces viewing their downloads
    When a downloader reports progress for a task of one workspace
    Then only that workspace's members receive it
    And a report for a task the downloader does not hold, or for a stage the task has left, changes nothing

  @download-tasks/live-progress-page @web
  Scenario: The Downloads page shows progress as it arrives
    Given the Downloads page of a workspace with a running task
    When live progress for the task arrives
    Then the task's row and details show it without reloading

  @download-tasks/progress-pacing @downloader
  Scenario: A downloader reports progress sparingly
    Given a downloader running tasks
    When it has an open socket to the server
    Then it sends the latest progress of all its tasks there every two seconds in one message
    But when the server has no socket it reports each task over the API at most every ten seconds

  @download-tasks/stream-ring @api @downloader
  Scenario: A waiting player rings the downloader filling the torrent
    Given a downloader with an open socket filling a torrent that streams
    When a player waits for a piece nobody has uploaded yet
    Then the server rings that downloader, which reads the wanted pieces at once
    And while no player wants a piece it reads them only when rung, or once a minute

  @download-tasks/ssrf-guard @api
  Scenario: Internal-host source URLs are rejected
    Given a source URL targeting an internal host
    When a download task is created
    Then it is rejected

  @download-tasks/magnet-validation @api
  Scenario: Non-magnet magnet tasks are rejected
    Given a magnet task whose URI is not a magnet link
    When it is created
    Then it is rejected

  @download-tasks/delete-downloader-requeues @api
  Scenario: Deleting a downloader requeues its tasks
    Given a downloader with unfinished tasks
    When it is deleted
    Then its unfinished tasks return to the queue

  @download-tasks/stale-no-assign @api
  Scenario: Stale downloaders get no new tasks
    Given a downloader with a stale heartbeat
    When tasks are assigned
    Then it receives no new tasks

  @download-tasks/capacity-queue @api
  Scenario: Tasks stay queued when downloaders are full
    Given matching downloaders at capacity
    When tasks await assignment
    Then they remain queued

  @download-tasks/stale-offline @api
  Scenario: Stale downloaders show offline
    Given a downloader with a stale heartbeat
    When an admin lists downloaders
    Then it is reported offline

  @download-tasks/reassign-on-heartbeat @api
  Scenario: Live heartbeat reassigns stale tasks
    Given unfinished tasks on a stale downloader
    When a live heartbeat arrives
    Then the tasks are reassigned

  @download-tasks/stale-resolves-canceling @api
  Scenario: Stale downloader's canceling task settles to canceled
    Given a canceling task on a stale downloader
    When stale recovery runs
    Then the task settles to canceled

  @download-tasks/billing-suspend-gate @api
  Scenario: A task with no credits is suspended before downloading
    Given a downloader with credit billing and no remaining credits
    When it marks an assigned task downloading
    Then the task is suspended with a reason and no bytes are pulled

  @download-tasks/billing-recover @api
  Scenario: A suspended task recovers once credits are restored
    Given a task suspended for insufficient credits
    When the credits are restored and the unit is retried
    Then the charge succeeds and the task is no longer suspended

  @download-tasks/stale-clears-seeding @api
  Scenario: Unreachable downloader's completed task stops showing seeding
    Given a completed task still flagged seeding on a stale downloader
    When stale recovery runs
    Then its stale seeding runtime is cleared

  @download-tasks/upload-flow @api
  Scenario: A completed remote download uploads via the object API
    Given an assigned task
    When the downloader uploads the result
    Then it flows through the standard object upload API

  @download-tasks/cloud-usage-idempotency @api
  Scenario: Cloud usage ids differ from local idempotency keys
    Given a remote download usage event
    When it is recorded
    Then Cloud usage event ids may differ from local idempotency keys

  @download-tasks/runtime-reports @api
  Scenario: Runtime reports snapshot while progress stays patchable
    Given a running downloader
    When it reports runtime state
    Then reports are stored as snapshots and progress remains patchable

  @download-tasks/list-detail @api
  Scenario: Browser lists return only list fields
    Given a task with runtime files, peers, and trackers
    When a user lists tasks and then opens one task
    Then the list returns only its required fields and the detail returns the full runtime

  @download-tasks/actor-attribution @api
  Scenario: Task detail identifies the requester and executing device
    Given a task created by an authenticated actor and assigned to a downloader
    When a user opens the task detail
    Then the requester and executing device display profiles are returned separately

  @download-tasks/events @api
  Scenario: Task events expose lifecycle and audit history
    Given a task with lifecycle timestamps and audit events
    When its events are requested
    Then the API returns a sorted task timeline

  @download-tasks/upload-session-failure @api
  Scenario: Upload session creation failures are surfaced
    Given multipart upload session creation fails
    When the downloader uploads
    Then the error names a storage failure as its reason
    And the storage service's own text stays in the server log

  @download-tasks/upload-completion-failure @api
  Scenario: Upload completion failures are surfaced
    Given multipart upload completion fails
    When the downloader completes upload
    Then the error names a storage failure as its reason
    And the storage service's own text stays in the server log

  @download-tasks/normalize-target @api
  Scenario: Target folder paths are normalized
    Given a download task with a target folder
    When it is created
    Then the target folder path is normalized

  @download-tasks/user-actions @api
  Scenario: User actions reach the downloader via polling
    Given a running task
    When the user submits an action
    Then it is delivered through the downloader polling state

  @download-tasks/recover-interrupted @api
  Scenario: Downloaders recover interrupted tasks but not user-paused ones
    Given interrupted and user-paused tasks
    When the assigned downloader recovers
    Then interrupted tasks resume but user-paused tasks do not

  @download-tasks/checkpoint-on-retry @api
  Scenario: Upload retries preserve the download checkpoint
    Given an upload failure after download completed
    When the upload is retried
    Then the completed download checkpoint is preserved

  @download-tasks/transitional-actions @api
  Scenario: Pause and cancel use transitional states
    Given a downloading task
    When it is paused or cancelled
    Then transitional states are used

  @download-tasks/reject-invalid-pause @api
  Scenario: Pause is rejected for billing-paused and uploading tasks
    Given a billing-paused or uploading task
    When pause is requested
    Then it is rejected

  @download-tasks/reject-invalid-action @api
  Scenario: Invalid task actions are rejected
    Given a task
    When an invalid action is requested
    Then it is rejected

  @download-tasks/sort-filter @api
  Scenario: Tasks sort and filter server-side
    Given many tasks
    When they are listed with sort and filter
    Then the server returns them sorted and filtered

  @download-tasks/free-limit @api
  Scenario: The free plan caps downloaders
    Given one downloader on the free plan
    When a second registers
    Then the API responds 402

  @download-tasks/unlimited-entitlement @api
  Scenario: The unlimited entitlement lifts the downloader cap
    Given the downloaders_unlimited entitlement
    When additional downloaders register
    Then they are allowed

  @downloaders/credit-billing @api
  Scenario: Admins configure downloader credits separately
    Given an existing downloader
    When an admin updates downloader credit billing
    Then the billing fields are persisted through the dedicated route

  @download-tasks/failed-upload-cleanup @api
  Scenario: A failed upload leaves none of the task's files behind
    Given a task whose upload fails after some files went up
    When the downloader cleans up
    Then none of the files the task created remain in the drive or its trash
    And the folders it created stay

  @download-tasks/task-token-delete-scope @api
  Scenario: A task upload token deletes only its own task's files
    Given a task upload token
    When it deletes a file another task or a user created, or any folder
    Then the API responds 403

  @download-tasks/canceled-upload-cleanup @api
  Scenario: Cancelling an uploading task leaves none of its files behind
    Given a task that has uploaded some of its files
    When the user cancels it and the task settles to canceled, by its downloader or by the stale-downloader sweep
    Then none of the files the task created remain in the drive or its trash
    And files other tasks or users created stay
    And the folders it created stay

  @download-tasks/canceled-token-no-rights @api
  Scenario: A canceled task's upload token keeps no rights
    Given a task the user canceled
    When its upload token calls the object API, including deleting its own file
    Then the API responds 401

  @download-tasks/qbittorrent-password-auth @downloader
  Scenario: A downloader connects to an external qBittorrent that requires a WebUI password
    Given an external qBittorrent with WebUI authentication
    When the downloader is configured with its username and password
    Then the downloader's health check passes and it can run tasks there

  @download-tasks/qbittorrent-api-key-auth @downloader
  Scenario: A downloader connects to an external qBittorrent with a WebUI API key
    Given an external qBittorrent with WebUI authentication
    When the downloader is configured with only its API key, in the config file or the environment
    Then the downloader uses that external qBittorrent instead of starting its own
    And its health check passes

  @download-tasks/qbittorrent-missing-credentials @downloader
  Scenario: A downloader without credentials explains why an authenticated qBittorrent refuses it
    Given an external qBittorrent with WebUI authentication
    When the downloader has no username, password or API key for it
    Then the health check fails with a message naming the settings to add

  @download-tasks/qbittorrent-api-key-saved @downloader
  Scenario: A saved downloader config keeps the qBittorrent API key
    Given a downloader configured with a qBittorrent API key
    When its config is written and loaded again
    Then the API key is still set

  @download-tasks/shared-tracker-list @downloader
  Scenario: Every torrent a downloader adds gets the shared tracker list
    Given a downloader with no tracker settings
    When any of its engines adds a torrent
    Then the torrent also announces to the trackers https://cf.trackerslist.com/best.txt serves
    And the downloader fetches that list again every 12 hours, keeping the list it has when a fetch fails

  @download-tasks/fixed-tracker-list @downloader
  Scenario: A downloader configured with its own trackers adds those instead
    Given a downloader whose bt_trackers lists trackers separated by commas or new lines, in the config file or the environment
    When it adds a torrent
    Then the torrent announces to those trackers besides its own, and no list is fetched

  @download-tasks/resumed-task-takes-current-trackers @downloader
  Scenario: A resumed torrent announces to the tracker list configured now
    Given a torrent task on the streaming engine started while the downloader had one tracker list
    When the downloader restarts with another tracker list and the task resumes
    Then the task announces to the torrent's own trackers and the new list only, and the .torrent file it keeps and reports lists only the torrent's own trackers

  @download-tasks/downloader-drain-uploads @downloader
  Scenario: A stopping downloader finishes its uploads before it exits
    Given a downloader uploading one finished download and still downloading another
    When it is asked to stop
    Then it takes no new tasks and reports the unfinished download interrupted
    And the upload completes before the downloader exits

  @download-tasks/downloader-drain-timeout @downloader
  Scenario: A stopping downloader gives up on an upload that outlasts its grace period
    Given a downloader uploading a finished download
    When it is asked to stop and the upload is still running when the shutdown grace period ends
    Then the upload stops and the task is reported interrupted so it can run again

  @download-tasks/downloader-stop-at-once @downloader
  Scenario: A second stop request stops the downloader at once
    Given a downloader finishing an upload after a stop request
    When it is asked to stop again
    Then it exits without waiting for the grace period and reports the task interrupted
