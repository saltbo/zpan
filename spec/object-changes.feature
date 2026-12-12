Feature: Read-only workspace object changes
  An indexer can build an index from the live object tree and keep it current with bounded reads.

  @object-changes/checkpoint-and-pages @api
  Scenario: Take a checkpoint and drain a bounded window
    Given an authorized workspace reader
    When the reader takes a checkpoint
    Then it can start a full walk and later replay changes after the checkpoint
    And each replay page has a continuation or a final checkpoint for the next poll
    And retrying a page or polling an unchanged workspace is safe

  @object-changes/converges @api
  Scenario: Changes that race a walk still converge with a fresh walk
    Given a partially indexed tree and a checkpoint taken before the walk
    When files are created, replaced with the same size, and renamed
    And nested folders move into and out of the indexed directory
    And objects are trashed, restored and permanently deleted, including in bulk
    Then replaying changes by stable object ID produces the same index as a fresh walk
    And each changed live object has its parent path, name, kind and a revision
    And removed objects are represented by tombstones without private object metadata

  @object-changes/reset @api
  Scenario: Recover from a cursor older than retained changes
    Given a checkpoint before a change that has been purged from the feed
    When a reader polls from that checkpoint after a partial or complete purge
    Then the API explicitly requires a new checkpoint and full walk

  @object-changes/authorization @api
  Scenario: Authorize every page in the reader's workspace
    Given two workspaces with separate reader credentials and changes
    When a reader requests a checkpoint or page
    Then only a credential with workspace object read access can read the feed
    And a cursor from another workspace or listing cannot reveal changes
    And draft objects are absent from the feed
