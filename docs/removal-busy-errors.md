# Removal blockers

`project.remove`, `workspace.remove`, `workspace.retire`, and repository worktree deletion keep the error code
`resource_busy`. The channel error's `details` object contains `reason` and a
`holders` array. The plugin should render this array into its localized
`node.files.worktreeBusy` `{holders}` text; the array is structured data, not a
preformatted string.

Example for a project with an existing managed worktree and a session lease:

```json
{
  "code": "resource_busy",
  "message": "resource_busy",
  "details": {
    "reason": "managed_workspaces",
    "holders": [
      {
        "reason": "managed_workspaces",
        "workspace_id": "workspace-id",
        "name": "feature/search",
        "path": "/projects/app.worktrees/feature-search",
        "state": "ready"
      },
      {
        "reason": "workspace_leased",
        "workspace_id": "workspace-id",
        "name": "feature/search",
        "path": "/projects/app.worktrees/feature-search",
        "state": "ready",
        "session_id": "session-id",
        "title": "Search implementation"
      }
    ]
  }
}
```

The top-level reason describes the first blocker; project removal includes all
blockers, with a reason on every holder. A workspace removal/retirement refusal
uses the top-level reason for its holders. Do not rely on holder ordering or on
the human-readable message.

| Reason                    | Holder fields                                | Meaning                                                                                |
| ------------------------- | -------------------------------------------- | -------------------------------------------------------------------------------------- |
| `managed_workspaces`      | `workspace_id`, `name`, `path`, `state`      | A managed worktree still exists. Remove the worktree before unregistering the project. |
| `workspace_leased`        | workspace fields plus `session_id`, `title`  | A session retains a workspace lease.                                                   |
| `execution_leased`        | `session_id`, `run_id`, `title`, `path`      | An execution target path is leased.                                                    |
| `active_run`              | `session_id`, `run_id`, `title`, `path`      | An active provider run holds a workspace lease.                                        |
| `deletion_reserved`       | `worktree_id`, `operation_id`, `path`        | A worktree deletion operation reserves the target.                                     |
| `workspace_job`           | `job_id`, `workspace_id`, `kind`, `state`    | A queued or running workspace job holds the project.                                   |
| `session_busy`            | `session_id`, `title`, `path`                | A workspace binding cannot yet be detached.                                            |
| `workspace_state`         | workspace fields; session fields when leased | The workspace is not in a removable state.                                             |
| `workspace_not_retirable` | workspace fields                             | Only an idle failed creation record may be retired.                                    |

Repository deletion fences also use `deletion_reservation_lost` (holder fields:
`operation_id`, `path`) when the operation no longer holds its reservation, and
`git_worktree_locked` (`worktree_id`, `path`) for a Git lock. Fence holders have
their own `reason`; workspace lease holders in this fence identify `workspace_id`,
`session_id`, `title`, and `path`.

Execution/session/deletion errors retain their existing top-level `holder` and
identity fields where previously present. Consumers should use `holders` for the
complete list. Existing absence checks and removal safety conditions are unchanged:
a missing directory alone does not block unregistering a project, but an execution
path lease still does. No directory is deleted by `project.remove`.

When a project's recorded folder identity has changed, `project.remove` may
retire its stale record even if managed worktrees remain on disk. Those worktrees
and their workspace leases are omitted from `holders` because they do not block
stale removal. Execution leases, deletion reservations, and queued or running
workspace jobs still block it and appear in `holders`.

A `workspace.remove` job that ends as `failed` changed nothing: Git refused, for example
because of an initialised submodule, or a file appeared after the check. `error` keeps the
code, the workspace is `ready` again and removal can be asked for once more. Nothing is
forced. The job ends as `needs_attention` when the worktree is no longer whole.
