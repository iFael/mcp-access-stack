import { BROWSER_VM2_CLOSE_NEXT_STEP } from "./browser-only-mcp-close-contract.js";
import type { MCP_FULL_TOOL_CATALOG_NAMES } from "./mcp-tool-catalog.js";

// What comes after each tool, in one line. It ends every tool's description and
// every successful result, so the agent is told the next call when it needs it
// instead of looking for it in the catalog. A tool without an entry does not
// compile, and an entry may name only tools of the catalog (see its test).
// An empty entry means the tool ends its job.

/** Where a published tool carries its next step, for the Edge to add it to each result. */
export const MCP_TOOL_NEXT_STEP_META_KEY = "io.github.ifael/next-step";

export type McpToolName = (typeof MCP_FULL_TOOL_CATALOG_NAMES)[number];

export const MCP_TOOL_NEXT_STEPS: Record<McpToolName, string> = {
  // Central operational memory: one Oracle authority, no local copies.
  memory_context: "verify relevant claims against current Git, CI and runtime evidence; use memory_update with CAS after a user decision or meaningful checkpoint.",
  memory_update: "memory_context to verify the updated revision before proceeding.",
  memory_recovery_export: "read subsequent pages to collect the verified off-host archive; never confuse disaster recovery evidence with live Oracle memory.",

  credential_qualification: "Issue once, then execute the same ticket to deliver and verify the fixed synthetic fixture automatically. Check status to reconcile; never resend uncertain mutations or request a real secret.",

  // Guides and workspaces
  get_operation_guide: "follow the returned steps in order; each tool's result names the call after it.",
  list_workspaces: "get_workspace_context for the workspace; list_workspace_roots first when it is an aggregate without a known root.",
  list_workspace_roots: "pass one root to get_workspace_context, list_files, search_files or inspect_workspace_git.",
  get_workspace_context: "read project instructions; resolve repositoryId via list_repositories and consult memory_context on the Oracle authority when available, then inspect files as needed.",
  list_files: "read_files for the files you need (up to 20 at once).",
  read_file: "patch_file with its sha256 to change it; read_files for several files.",
  read_files: "patch_files with each sha256 to change them (up to 8 at once).",
  search_files: "read_files on the paths found.",
  search_files_batch: "read_files on the paths found.",
  inspect_workspace_batch: "act on each item's result; read_files or patch_files for files it found.",
  write_file: "run_workspace_validations, then git_commit_paths when the change is done.",
  patch_file: "read_file to check it, run_workspace_validations, then git_commit_paths when the change is done.",
  patch_files: "run_workspace_validations, then git_commit_paths when the change is done.",
  delete_file: "git_commit_paths when the change is done.",
  run_workspace_validation: "fix what it reports with patch_files, then git_commit_paths.",
  run_workspace_validations: "fix what it reports with patch_files, then git_commit_paths.",
  http_get: "",
  oracle_grant_github_ready_permission: "inspect first, then grant once with the observed SHA-256 and operationId; inspect again to confirm effective policy before using github_mark_pull_request_ready.",
  oracle_grant_worktree_permission: "inspect first, grant only git.worktree.write with the observed policy SHA-256 and operationId, then inspect again before using git_remove_worktree.",

  oracle_grant_dependency_install_permission: "inspect first; grant once with the observed policy SHA-256 and operationId, then inspect again to confirm effective permission for tooling/smoke/browser/editor-fixtures before workspace_install_dependencies.",
  workspace_install_dependencies: "wait_background_task with the returned task ID; verify the lock SHA from the result before starting install. Never repeat an uncertain operation with a new ID.",

  // Commands and background tasks
  run_command: "when it answers confirmation_required, show the reasons and call again with its confirmationId; when it became a background task, wait_background_task with its taskId.",
  start_background_task: "wait_background_task with its taskId in bounded waits; read_background_task_output for its output. Notifications are best-effort.",
  get_background_task: "while it runs, wait_background_task with the same taskId; then read_background_task_output.",
  get_background_tasks: "wait_background_tasks for the ones still running; read_background_task_output for the ended ones.",
  wait_background_task: "still running: call it again with the same taskId; ended: read_background_task_output for its whole output.",
  wait_background_tasks: "call it again for the ones still running; read_background_task_output for the ended ones.",
  list_background_tasks: "get_background_task or wait_background_task with a taskId.",
  cancel_background_task: "get_background_task to see it ended.",
  read_background_task_logs: "read_background_task_output with the returned offsets for more.",
  read_background_task_output: "call it again with the returned offsets while the task runs.",
  write_background_task_stdin: "read_background_task_output for its answer.",

  // Releases and the MCP update
  get_release_state: "the tool its nextStep names; mcp_fluxo handles the whole authorized release operation.",
  release_orchestrator: "reconcile an uncertain result with the same operationId, never dispatch again.",
  mcp_fluxo: "Reuse the same planId; for releases reconcile the same updateId via mcp_fluxo action=read with the same operation.",
  mcp_update: "mcp_update action=read with the same updateId until terminal; notifications are best-effort.",
  prepare_release: "wait_background_task with the taskId; then get_release_state and promote_release once the user agrees.",
  promote_release: "get_release_state until the candidate is empty (the swap may restart the connection).",
  archive_release_candidate: "read get_release_state to verify the slot; reconcile uncertainty with the exact same operationId and arguments.",
  prune_releases: "check the plan, then call it again with the plan to delete.",
  oracle_list_instances: "",
  oracle_disk_audit: "If nextStart is non-null, repeat with the same group and nextStart. Unavailable privileged access requires the host policy installer, not sudo via shell.",
  oracle_disk_audit_provision: "If the root bootstrap is absent, it must be installed by an authorized host administrator; never use sudo via run_command. After provisioning, call oracle_disk_audit and reconcile its pages.",
  oracle_admin: "Inspect first; read access does not prove create or host sudo. Submit only after independent enrollment, then status with the same operationId. Never resubmit uncertain operations.",
  remote_host_enrollment: "Inventory: authorize, prepare, activate auxiliary then primary. Swap: reconcile OCI before grant. Credentials: authorize, bootstrap, provision, install/start via oracle_credential_service_provision, activate.",
  remote_host_admin: "Inspect enrolled target first. Submit fixed operations only after verified preconditions and authorization. Reconcile the same operationId; never retry uncertain work. Missing enrollment: independent host authority.",
  oracle_credential_service_provision: "Inspect first. Missing bootstrap requires independent host administrator enrollment. Install and start are distinct authorized actions; inspect after uncertain outcome, never auto-retry or elevate run_command.",
  oracle_apt_maintenance: "Plan first; apply only with explicit authorization, plan digest and operationId. Read status with the same ID until terminal. Missing helper: authorized host admin. Never elevate run_command or retry uncertain apply.",
  service_get_status: "service_start only when it is inactive and should run.",
  service_start: "service_get_status to see it running.",

  // Git and GitHub
  inspect_workspace_git: "git_create_branch before changing files on main; git_commit_paths for the change.",
  git_receipt_inventory: "Use counts only for inventory; reconcile blocked or unsupported hosts before migration.",
  git_receipt_origin: "Use only as historical scope evidence for the first mismatch. Never migrate or replay from this result; reconcile every remaining receipt and writer gate separately.",
  git_create_branch: "patch_files for the change, then git_commit_paths.",
  git_delete_branch: "Verify exact local or remote ref absence; reconcile the same operation on an uncertain outcome.",
  git_create_worktree: "Disabled; use git_create_branch in the existing checkout.",
  git_remove_worktree: "inspect_workspace_git and the Git worktree inventory; the source branch is preserved.",
  git_detach_worktree: "inspect_workspace_git with the source and target roots; git_sync_branch on the primary checkout when clean.",
  git_stash_paths: "record the returned stash SHA; inspect_workspace_git to confirm cleanliness. Never automatically pop or drop a stash.",
  git_stage_paths: "git_commit.",
  git_unstage_paths: "git_stage_paths for the paths to keep.",
  git_commit: "git_push_branch.",
  git_commit_paths: "git_push_branch; on reconciliation_required, inspect_workspace_git first.",
  git_merge_branch: "Disabled; integrate by rebase or squash pull request, then git_sync_branch.",
  git_sync_branch: "inspect_workspace_git to see the branch.",
  git_push_branch: "github_create_pull_request for a new branch; github_start_commit_checks_watch for its CI.",
  git_publish_tag: "github_workflow_operation for the release workflow of the tag.",
  github_get_repository: "",
  github_get_commit_checks: "pending: github_start_commit_checks_watch and follow the same watchId; failed: github_read kind=run_jobs and job_logs.",
  github_start_commit_checks_watch: "github_wait_commit_checks_watch with the same watchId until terminal; notifications are best-effort.",
  github_get_commit_checks_watches: "github_wait_commit_checks_watch with a watchId.",
  github_wait_commit_checks_watch: "still running: follow the same watchId in bounded waits; failed: github_read kind=run_jobs and job_logs.",
  github_rerun_failed_jobs: "mode=reconcile with the same runId, expectedHeadSha, expectedAttempt and operationId until attempt 2 completes. Never POST again; inspect failed jobs if attempt 2 fails.",
  github_workflow_operation: "reconcile with the same operationId until the run is observed and completed; never dispatch again.",
  github_materialize_actions_artifact: "",
  github_create_repository: "",
  github_get_pull_request: "github_start_commit_checks_watch on its head for CI; github_read for its reviews and comments.",
  github_create_pull_request: "github_start_commit_checks_watch on its exact head and follow that watch until terminal.",
  github_mark_pull_request_ready: "github_start_commit_checks_watch on the same PR head after it becomes ready.",
  github_close_pull_request: "",
  github_merge_pull_request: "git_sync_branch to bring main up to date.",
  github_read: "nextPage for more; job_logs with a jobId from run_jobs to see why a job failed.",
  github_issue_write: "",

  // Repositories and devices
  get_current_user: "",
  get_onboarding_state: "list_repositories or list_devices.",
  list_repositories: "get_repository for one; materialize_repository to work in it.",
  get_repository: "materialize_repository or sync_repository to work in it.",
  create_repository: "materialize_repository.",
  rename_repository: "after apply, get_repository and list_workspaces; update existing materialization display names separately if needed.",
  discover_local_repositories: "import_repositories for the ones to register.",
  import_repositories: "list_workspaces to work in them.",
  materialize_repository: "list_workspaces, then get_workspace_context.",
  relocate_repository_materialization: "validate first; apply only after confirming the exact materialization and target folder, then get_repository and list_workspaces to verify both routes.",
  sync_repository: "get_workspace_context to work in it.",
  list_devices: "revoke_device only for a device the user names.",
  revoke_device: "",

  // Browser: opening and observing
  browser_status: "browser_open to begin browser work.",
  browser_connect: "browser_open.",
  browser_tabs: "browser_select_tab or browser_open with a tabId.",
  browser_select_tab: "browser_snapshot.",
  browser_open: "browser_snapshot for refs, or browser_extract to read the page.",
  browser_open_authorized_site: "call it again with the returned confirmationId once the user approves, then browser_snapshot.",
  browser_vm2_read: "Use the authorized VM2 tab result or image in chat. Do not retarget to a local or managed browser.",
  browser_vm2_close: BROWSER_VM2_CLOSE_NEXT_STEP,
  browser_navigate: "act on the returned state; browser_snapshot when you need fresh refs.",
  browser_snapshot: "browser_click, browser_fill or browser_sequence with its refs.",
  browser_find: "browser_click or browser_fill with the returned refs.",
  browser_extract: "browser_finish_task when the browser work is done.",
  browser_frame_extract: "browser_finish_task when the browser work is done.",
  browser_profile_page: "browser_dom_index for frame refs.",
  browser_dom_index: "browser_frame_sequence with its lref_ refs.",
  browser_screenshot: "",
  browser_console: "",
  browser_network: "action=inspect with an index for one request; capture=stop when done.",
  browser_diagnostics: "",
  browser_trace: "",
  browser_video: "",
  browser_pdf: "",
  browser_download: "",

  // Browser: acting
  browser_click: "on ACTION_REQUIRES_CONFIRMATION, get approval and repeat the exact click with confirmationId; otherwise act on returned state. See get_operation_guide topic=browser.",
  browser_hover: "act on the returned state.",
  browser_drag: "browser_snapshot to check the result.",
  browser_scroll: "act on the returned state.",
  browser_fill: "act on the returned state; browser_sequence for several known steps.",
  browser_form_input: "browser_snapshot to check the result.",
  browser_type: "act on the returned state.",
  browser_press: "act on the returned state.",
  browser_wait: "STATE_NOT_REACHED with forUser: call it again with forUser; reached: act on the returned state.",
  browser_sequence: "browser_snapshot before more steps after a navigation.",
  browser_frame_click: "browser_frame_extract to check the result.",
  browser_frame_fill: "browser_frame_extract to check the result.",
  browser_frame_sequence: "on confirmation_required, call it again with the confirmationId on the pending step.",
  browser_navigate_path: "browser_dom_index for refs.",
  browser_go_back: "browser_snapshot.",
  browser_go_forward: "browser_snapshot.",
  browser_dialog: "accept or dismiss it with the exact message.",
  browser_viewport: "browser_screenshot to see the page.",
  browser_upload: "browser_snapshot to check the upload.",
  browser_evaluate: "",
  browser_close_tab: "browser_finish_task when the task is done.",
  browser_finish_task: "",

  // Talking to the user
  browser_user_messages: "with options: end your answer, the choice is written into this conversation; otherwise keep working.",
  browser_user_reply: "",
  browser_progress: "browser_progress_update with the planId when a step changes.",
  browser_progress_update: "Keep the existing card; reopen only on explicit request or recovery.",
  browser_progress_read: "",
  browser_user_card: "",
};

/** "Next: …", or "" for a tool that ends its job. */
export function mcpToolNextStep(name: string): string {
  const next = (MCP_TOOL_NEXT_STEPS as Record<string, string | undefined>)[name];
  return next ? `Next: ${next}` : "";
}

/** A tool's description, ending with its next step. */
export function withMcpToolNextStep(name: string, description: string | undefined): string | undefined {
  const next = mcpToolNextStep(name);
  if (!next) return description;
  return description ? `${description} ${next}` : next;
}
