import { invoke as tauriInvoke, isTauri } from "@tauri-apps/api/core";
import { webInvoke } from "./web";
import type {
  ArchivedReview,
  BranchCommit,
  BranchList,
  Comment,
  CommentState,
  ContextLines,
  DiffSummary,
  ExportFormat,
  FileDiff,
  Guide,
  NewCommentInput,
  OpenReviewResult,
  ReanchorResult,
  RepoInfo,
  Review,
  ReviewedFile,
  DiffMode,
} from "./types";

// Typed wrappers around the backend commands. In the Tauri app they go over
// the Tauri bridge; in a browser (web mode, served by prologue-server) the
// same command names and args go over HTTP — see web.ts.

function invoke<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  return isTauri() ? tauriInvoke<T>(command, args) : webInvoke<T>(command, args);
}

/**
 * Normalize a rejected IPC value for display: the Rust side rejects with
 * plain strings, anything else stringifies.
 */
export function errorText(e: unknown): string {
  return typeof e === "string" ? e : String(e);
}

export function openRepo(path: string): Promise<RepoInfo> {
  return invoke("open_repo", { path });
}

export function listBranches(repoPath: string): Promise<BranchList> {
  return invoke("list_branches", { repoPath });
}

/** The branch's own commits (`base..head`), newest first: what the Since
 * picker can narrow the review to. */
export function listBranchCommits(
  repoPath: string,
  base: string,
  head: string,
): Promise<BranchCommit[]> {
  return invoke("list_branch_commits", { repoPath, base, head });
}

export function getDiffSummary(
  repoPath: string,
  base: string,
  head: string,
  mode: DiffMode,
  ignoreWhitespace: boolean,
): Promise<DiffSummary> {
  return invoke("get_diff_summary", {
    repoPath,
    base,
    head,
    mode,
    ignoreWhitespace,
  });
}

export function getFileDiff(
  repoPath: string,
  base: string,
  head: string,
  mode: DiffMode,
  ignoreWhitespace: boolean,
  path: string,
): Promise<FileDiff> {
  return invoke("get_file_diff", {
    repoPath,
    base,
    head,
    mode,
    ignoreWhitespace,
    path,
  });
}

/**
 * Resume (or create) the active review for this repo + branch. A merged
 * branch gets its archived review back read-only instead of a new one.
 */
export function openReview(
  repoPath: string,
  branch: string,
  baseRef: string,
  mode: DiffMode,
): Promise<OpenReviewResult> {
  return invoke("open_review", { repoPath, branch, baseRef, mode });
}

/**
 * The active review for (repo, branch), if any — read-only. Used on repo
 * open to restore the base ref the review was last computed against.
 */
export function findActiveReview(
  repoPath: string,
  branch: string,
): Promise<Review | null> {
  return invoke("find_active_review", { repoPath, branch });
}

/** The review's per-file reviewed marks (path + fingerprint at mark time). */
export function listReviewedFiles(reviewId: number): Promise<ReviewedFile[]> {
  return invoke("list_reviewed_files", { reviewId });
}

/**
 * Mark a file reviewed at the fingerprint currently displayed; upserts, so
 * re-marking a "changed since review" file refreshes the stored fingerprint.
 */
export function markFileReviewed(
  reviewId: number,
  filePath: string,
  fingerprint: string,
): Promise<ReviewedFile> {
  return invoke("mark_file_reviewed", { reviewId, filePath, fingerprint });
}

export function unmarkFileReviewed(
  reviewId: number,
  filePath: string,
): Promise<void> {
  return invoke("unmark_file_reviewed", { reviewId, filePath });
}

export function updateCommentState(
  commentId: number,
  state: CommentState,
): Promise<Comment> {
  return invoke("update_comment_state", { commentId, state });
}

/**
 * Re-locate the review's line comments in the current diff via their code
 * anchors; moved line ranges are persisted server-side.
 */
export function reanchorComments(
  repoPath: string,
  base: string,
  head: string,
  mode: DiffMode,
  reviewId: number,
): Promise<ReanchorResult[]> {
  return invoke("reanchor_comments", { repoPath, base, head, mode, reviewId });
}

/** Archive reviews whose branch is merged into its base or deleted. */
export function archiveStaleReviews(repoPath: string): Promise<Review[]> {
  return invoke("archive_stale_reviews", { repoPath });
}

export function listArchivedReviews(
  repoPath: string,
): Promise<ArchivedReview[]> {
  return invoke("list_archived_reviews", { repoPath });
}

/** Enable/disable the repo-dependent View menu items (Refresh, Archived). */
export function setRepoMenuEnabled(enabled: boolean): Promise<void> {
  return invoke("set_repo_menu_enabled", { enabled });
}

/** Mirror the hide-resolved preference onto the View menu check mark. */
export function setHideResolvedChecked(checked: boolean): Promise<void> {
  return invoke("set_hide_resolved_checked", { checked });
}

export function listComments(reviewId: number): Promise<Comment[]> {
  return invoke("list_comments", { reviewId });
}

/**
 * Create a comment; base/head/mode let Rust capture the code anchor and
 * commit SHA for line comments.
 */
export function createComment(
  repoPath: string,
  base: string,
  head: string,
  mode: DiffMode,
  comment: NewCommentInput & { reviewId: number },
): Promise<Comment> {
  return invoke("create_comment", { repoPath, base, head, mode, comment });
}

/** Save a comment's new body. With `expectedUpdatedAt` (the version the
 * editor opened), a comment someone changed meanwhile is refused instead
 * of overwritten; the error carries their text. */
export function updateComment(
  commentId: number,
  body: string,
  expectedUpdatedAt?: string,
): Promise<Comment> {
  return invoke("update_comment", {
    commentId,
    body,
    expectedUpdatedAt: expectedUpdatedAt ?? null,
  });
}

export function deleteComment(commentId: number): Promise<void> {
  return invoke("delete_comment", { commentId });
}

/**
 * Render the review's open comments as clipboard-ready text; SHAs, line
 * ranges, and orphan status are resolved against the current diff in Rust.
 */
export function exportReview(
  repoPath: string,
  base: string,
  head: string,
  mode: DiffMode,
  reviewId: number,
  format: ExportFormat,
): Promise<string> {
  return invoke("export_review", {
    repoPath,
    base,
    head,
    mode,
    reviewId,
    format,
  });
}

/**
 * Watch the repo (working tree + .git) and emit a debounced `repo-changed`
 * event on activity. One watch at a time; a new call re-targets it.
 */
export function startWatching(repoPath: string): Promise<void> {
  return invoke("start_watching", { repoPath });
}

/** Drop the active repo watch (repo closed). */
export function stopWatching(): Promise<void> {
  return invoke("stop_watching");
}

/** The CLI that writes guides: Claude Code, or Amp when Claude Code is
 * missing or Prologue runs in an Amp orb. */
export type GuideEngine = "claude-code" | "amp";

/** Whether a guide engine is reachable; runtime-crate type, mirrored here. */
export interface GuideCliStatus {
  available: boolean;
  /** Resolved absolute path, for display and debugging. */
  path: string | null;
  /** Which CLI generates guides; null when none was found. */
  engine: GuideEngine | null;
}

/** What prologue-server's `load_review` answers: the review screen's first
 * state from one computed diff, plus the hunks of the files that open
 * expanded. Web mode only; the app makes the individual calls. */
export interface LoadedReview {
  summary: DiffSummary;
  review: Review | null;
  branchMerged: boolean;
  anchors: ReanchorResult[];
  comments: Comment[];
  reviewedFiles: ReviewedFile[];
  guide: Guide | null;
  guideCli: GuideCliStatus;
  /** With `since`: path → fingerprint over the whole branch diff, what
   * reviewed marks compare against; null for the whole-branch view. */
  branchFingerprints: Record<string, string> | null;
  fileDiffs: FileDiff[];
}

/** Open the branch's review and read everything it shows, in one round
 * trip (web mode). `since`, a commit on the branch, narrows the summary,
 * hunks, and guide to the changes after it. */
export function loadReview(
  repoPath: string,
  branch: string,
  base: string,
  since: string | null,
  mode: DiffMode,
  ignoreWhitespace: boolean,
): Promise<LoadedReview> {
  return invoke("load_review", {
    repoPath,
    branch,
    base,
    since,
    mode,
    ignoreWhitespace,
  });
}

/** Re-anchor and re-read a review's comments in one round trip (web mode;
 * what the app does with reanchorComments then listComments). */
export function reloadComments(
  repoPath: string,
  base: string,
  head: string,
  mode: DiffMode,
  reviewId: number,
): Promise<{ anchors: ReanchorResult[]; comments: Comment[] }> {
  return invoke("reload_comments", { repoPath, base, head, mode, reviewId });
}

/** Probe for a guide engine so the Guide button can disable itself. */
export function guideCliStatus(): Promise<GuideCliStatus> {
  return invoke("guide_cli_status");
}

/**
 * Generate a review guide by running the user's `claude` or `amp` CLI over
 * the diff; validates, persists (replacing any previous guide for the same
 * coordinates), and resolves with the stored guide. Long-running (~120s
 * ceiling); rejects with a user-readable message.
 */
export function generateGuide(
  repoPath: string,
  base: string,
  head: string,
  mode: DiffMode,
  reviewId: number,
): Promise<Guide> {
  return invoke("generate_guide", { repoPath, base, head, mode, reviewId });
}

/** Kill a running guide generation; resolves whether one was running. */
export function cancelGuide(): Promise<boolean> {
  return invoke("cancel_guide");
}

/** The stored guide for the review's diff coordinates, if any. */
export function findGuide(
  reviewId: number,
  base: string,
  head: string,
  mode: DiffMode,
): Promise<Guide | null> {
  return invoke("find_guide", { reviewId, base, head, mode });
}

/** A Send to Amp delivery: `sending` until the Amp thread runs
 * `prologue confirm-send`, then `sent`; `failed` when refused or never
 * confirmed (its comments are unsent again). */
export interface AmpSendRecord {
  sendId: string;
  reviewId: number;
  commentIds: number[];
  state: "sending" | "sent" | "failed";
  createdAt: string;
  updatedAt: string;
  /** Failed sends: the message the plugin would have added to the thread,
   * for the reviewer to paste by hand. */
  handoff?: string;
}

/** "I pasted it": the manual fallback reached the thread; marks the send
 * confirmed, as `prologue confirm-send` does. */
export function confirmAmpSend(sendId: string): Promise<void> {
  return invoke("confirm_amp_send", { sendId });
}

export function ampSends(reviewId: number): Promise<AmpSendRecord[]> {
  return invoke("amp_sends", { reviewId });
}

/**
 * Web mode only: have the server POST the review's open, not-yet-sent
 * comment ids to its Amp webhook (the URL stays on the server).
 */
export function sendToAmp(
  repoPath: string,
  base: string,
  reviewId: number,
): Promise<{ sendId: string; commentIds: string[]; count: number }> {
  return invoke("send_to_amp", { repoPath, base, reviewId });
}

/**
 * Web mode only: have the server ask the Amp plugin to add its update
 * prompt to the thread.
 */
export function requestPluginUpdate(): Promise<void> {
  return invoke("request_plugin_update", {});
}

/** Full new-side text of a file, for the rendered markdown preview. */
export function getFileContent(
  repoPath: string,
  head: string,
  mode: DiffMode,
  path: string,
): Promise<string> {
  return invoke("get_file_content", { repoPath, head, mode, path });
}

/** New-side lines `start..=end` (1-based, clamped) for expand-context. */
export function getContextLines(
  repoPath: string,
  head: string,
  mode: DiffMode,
  path: string,
  start: number,
  end: number,
): Promise<ContextLines> {
  return invoke("get_context_lines", { repoPath, head, mode, path, start, end });
}
