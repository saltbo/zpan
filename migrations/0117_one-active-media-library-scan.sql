-- Before background_jobs_active_media_library_scan_uniq admits one active scan
-- per media library, fail every queued or running scan that a newer active
-- scan of the same library supersedes, so the unique index can be created.
UPDATE background_jobs
SET status = 'failed',
  error_message = 'Superseded by a newer scan of this media library',
  cancelable = 0,
  updated_at = CAST(strftime('%s', 'now') AS INTEGER) * 1000,
  finished_at = CAST(strftime('%s', 'now') AS INTEGER) * 1000
WHERE type = 'media_library_scan'
  AND status IN ('queued', 'running')
  AND EXISTS (
    SELECT 1 FROM background_jobs AS newer
    WHERE newer.type = 'media_library_scan'
      AND newer.status IN ('queued', 'running')
      AND newer.metadata ->> '$.libraryId' = background_jobs.metadata ->> '$.libraryId'
      AND (newer.created_at > background_jobs.created_at
        OR (newer.created_at = background_jobs.created_at AND newer.id > background_jobs.id))
  );
