-- Upgrades from v2.7.x leave storages with legacy status strings and an empty
-- storage_usage_breakdowns table. Repair both automatically on every runtime.
-- Both statements are idempotent and no-ops on fresh or already-backfilled databases.
UPDATE storages
SET
  enabled = CASE
    WHEN status IN ('disabled', 'inactive') THEN 0
    WHEN status = 'active' THEN 1
    ELSE enabled
  END,
  status = CASE WHEN status IN ('failed', 'cors') THEN 'unhealthy' ELSE 'unknown' END,
  status_reason = CASE
    WHEN status = 'cors' THEN 'cors'
    WHEN status = 'failed' THEN 'unknown'
    ELSE NULL
  END,
  status_checked_at = CASE WHEN status IN ('failed', 'cors') THEN status_checked_at ELSE NULL END
WHERE status IN ('active', 'disabled', 'inactive', 'untested', 'failed', 'cors');
--> statement-breakpoint
WITH categories(category) AS (
  VALUES
    ('photos'),
    ('videos'),
    ('music'),
    ('documents'),
    ('archives'),
    ('other'),
    ('image_hosting'),
    ('trash')
),
matter_totals AS (
  SELECT
    org_id,
    CASE
      WHEN trashed_at IS NOT NULL THEN 'trash'
      WHEN lower(type) LIKE 'image/%' THEN 'photos'
      WHEN lower(type) LIKE 'video/%' THEN 'videos'
      WHEN lower(type) LIKE 'audio/%' THEN 'music'
      WHEN lower(type) LIKE 'text/%'
        OR lower(type) IN (
          'application/epub+zip',
          'application/msword',
          'application/pdf',
          'application/rtf',
          'application/vnd.ms-excel',
          'application/vnd.ms-powerpoint',
          'application/vnd.oasis.opendocument.presentation',
          'application/vnd.oasis.opendocument.spreadsheet',
          'application/vnd.oasis.opendocument.text',
          'application/vnd.openxmlformats-officedocument.presentationml.presentation',
          'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
        ) THEN 'documents'
      WHEN lower(type) IN (
        'application/gzip',
        'application/vnd.rar',
        'application/x-7z-compressed',
        'application/x-bzip2',
        'application/x-rar-compressed',
        'application/x-tar',
        'application/zip'
      ) THEN 'archives'
      ELSE 'other'
    END AS category,
    SUM(COALESCE(size, 0)) AS bytes,
    COUNT(*) AS file_count
  FROM matters
  WHERE status = 'active'
    AND dirtype = 0
    AND purged_at IS NULL
    AND org_id IN (
      SELECT id FROM organization
      WHERE NOT EXISTS (SELECT 1 FROM storage_usage_breakdowns existing WHERE existing.org_id = organization.id)
    )
  GROUP BY org_id, category
),
image_totals AS (
  SELECT
    org_id,
    'image_hosting' AS category,
    SUM(COALESCE(size, 0)) AS bytes,
    COUNT(*) AS file_count
  FROM image_hostings
  WHERE status = 'active'
    AND purged_at IS NULL
    AND org_id IN (
      SELECT id FROM organization
      WHERE NOT EXISTS (SELECT 1 FROM storage_usage_breakdowns existing WHERE existing.org_id = organization.id)
    )
  GROUP BY org_id
),
totals AS (
  SELECT org_id, category, bytes, file_count FROM matter_totals
  UNION ALL
  SELECT org_id, category, bytes, file_count FROM image_totals
),
aggregated AS (
  SELECT
    org_id,
    category,
    SUM(bytes) AS bytes,
    SUM(file_count) AS file_count
  FROM totals
  GROUP BY org_id, category
)
INSERT INTO storage_usage_breakdowns (org_id, category, bytes, file_count, updated_at)
SELECT
  organization.id,
  categories.category,
  COALESCE(aggregated.bytes, 0),
  COALESCE(aggregated.file_count, 0),
  CAST(strftime('%s', 'now') AS INTEGER) * 1000
FROM organization
CROSS JOIN categories
LEFT JOIN aggregated
  ON aggregated.org_id = organization.id
  AND aggregated.category = categories.category
WHERE NOT EXISTS (
  SELECT 1 FROM storage_usage_breakdowns existing WHERE existing.org_id = organization.id
)
ON CONFLICT(org_id, category) DO NOTHING;
