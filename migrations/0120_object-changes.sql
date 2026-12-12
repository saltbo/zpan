CREATE TABLE `object_change_positions` (
	`org_id` text PRIMARY KEY NOT NULL,
	`head` integer NOT NULL,
	`floor` integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE `object_changes` (
	`org_id` text NOT NULL,
	`sequence` integer NOT NULL,
	`object_id` text NOT NULL,
	`occurred_at` integer NOT NULL,
	PRIMARY KEY(`org_id`, `sequence`)
);
--> statement-breakpoint
CREATE INDEX `object_changes_occurred_idx` ON `object_changes` (`occurred_at`);
--> statement-breakpoint
-- Keep the position even when retention removes every change in a workspace.
CREATE TRIGGER object_changes_advance_head AFTER INSERT ON object_changes
BEGIN
  INSERT INTO object_change_positions (org_id, head)
  VALUES (NEW.org_id, NEW.sequence)
  ON CONFLICT (org_id) DO UPDATE SET head = excluded.head;
END;
--> statement-breakpoint
CREATE TRIGGER object_changes_advance_floor AFTER DELETE ON object_changes
BEGIN
  UPDATE object_change_positions
  SET floor = MAX(floor, OLD.sequence)
  WHERE org_id = OLD.org_id;
END;
--> statement-breakpoint
CREATE TRIGGER object_changes_matter_insert AFTER INSERT ON matters
WHEN NEW.status = 'active' AND NEW.trashed_at IS NULL AND NEW.purged_at IS NULL
BEGIN
  INSERT INTO object_changes (org_id, sequence, object_id, occurred_at)
  VALUES (NEW.org_id, COALESCE((SELECT head FROM object_change_positions WHERE org_id = NEW.org_id), 0) + 1,
          NEW.id, CAST(unixepoch('subsec') * 1000 AS INTEGER));
END;
--> statement-breakpoint
-- Every update of a live row advances its revision, including reuploads in the
-- same clock tick and descendants rewritten by a set-based folder move.
CREATE TRIGGER object_changes_matter_update AFTER UPDATE ON matters
WHEN NEW.status = 'active' AND NEW.trashed_at IS NULL AND NEW.purged_at IS NULL
BEGIN
  INSERT INTO object_changes (org_id, sequence, object_id, occurred_at)
  VALUES (NEW.org_id, COALESCE((SELECT head FROM object_change_positions WHERE org_id = NEW.org_id), 0) + 1,
          NEW.id, CAST(unixepoch('subsec') * 1000 AS INTEGER));
END;
--> statement-breakpoint
CREATE TRIGGER object_changes_matter_remove AFTER UPDATE ON matters
WHEN OLD.status = 'active' AND OLD.purged_at IS NULL AND (
  (OLD.trashed_at IS NULL AND (
    NEW.status <> 'active' OR NEW.trashed_at IS NOT NULL OR NEW.id <> OLD.id OR NEW.org_id <> OLD.org_id
  )) OR NEW.purged_at IS NOT NULL
)
BEGIN
  INSERT INTO object_changes (org_id, sequence, object_id, occurred_at)
  VALUES (OLD.org_id, COALESCE((SELECT head FROM object_change_positions WHERE org_id = OLD.org_id), 0) + 1,
          OLD.id, CAST(unixepoch('subsec') * 1000 AS INTEGER));
END;
--> statement-breakpoint
CREATE TRIGGER object_changes_matter_delete AFTER DELETE ON matters
WHEN OLD.status = 'active' AND OLD.purged_at IS NULL
BEGIN
  INSERT INTO object_changes (org_id, sequence, object_id, occurred_at)
  VALUES (OLD.org_id, COALESCE((SELECT head FROM object_change_positions WHERE org_id = OLD.org_id), 0) + 1,
          OLD.id, CAST(unixepoch('subsec') * 1000 AS INTEGER));
END;
