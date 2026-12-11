import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties, UIEvent } from "react";
import { useTauriEvent } from "../useTauriEvent";
import {
  MENU_SHOW_SHORTCUTS_EVENT,
  MENU_VIEW_ARCHIVED_EVENT,
} from "../generated/events";
import type { BranchCommit, BranchList, RepoInfo, DiffMode } from "../types";
import { listBranchCommits } from "../ipc";
import { ArchivedReviews } from "./ArchivedReviews";
import { BranchSelect } from "./BranchSelect";
import { DiffView } from "./DiffView";
import { ExportButton, type ExportTarget } from "./ExportButton";
import { AmpSentContext, useAmpSend } from "./useAmpSend";
import { isTauri } from "../platform";
import { FileJump } from "./FileJump";
import { FileList } from "./FileList";
import { GuideButton } from "./GuideButton";
import { ModeToggle } from "./ModeToggle";
import { OrphanedComments } from "./OrphanedComments";
import { ReviewCommentsPanel } from "./ReviewCommentsPanel";
import { ShortcutHelp } from "./ShortcutHelp";
import { shortSha, SinceSelect } from "./SinceSelect";
import { WhitespaceToggle } from "./WhitespaceToggle";
import {
  NARROW_LAYOUT_QUERY,
  PHONE_LAYOUT_QUERY,
  useMediaQuery,
  WebFileDrawer,
} from "./web/WebFileDrawer";
import { WebToolbar } from "./web/WebToolbar";
import { finishBoot } from "../web";
import { guideOrderedFiles } from "../diff/guideOrder";
import { useCommentMutations } from "./useCommentMutations";
import { useGuide } from "./useGuide";
import { useResizableSidebar } from "./useResizableSidebar";
import { useReviewDerived } from "./useReviewDerived";
import { useReviewSession } from "./useReviewSession";

interface ReviewShellProps {
  repo: RepoInfo;
  branchList: BranchList;
  branch: string;
  baseBranch: string;
  mode: DiffMode;
  hideWhitespace: boolean;
  hideResolved: boolean;
  refreshKey: number;
  onBranchChange: (branch: string) => void;
  onBaseBranchChange: (base: string) => void;
  onModeChange: (mode: DiffMode) => void;
  onHideWhitespaceChange: (hide: boolean) => void;
  onSwitchRepo: () => void;
}

/**
 * Layout for an open repo: toolbar, file sidebar, and the diff pane with
 * its comment surfaces. Fetching lives in useReviewSession and the mutation
 * callbacks in useCommentMutations; this component only derives the
 * per-surface slices and renders.
 */
export function ReviewShell({
  repo,
  branchList,
  branch,
  baseBranch,
  mode,
  hideWhitespace,
  hideResolved,
  refreshKey,
  onBranchChange,
  onBaseBranchChange,
  onModeChange,
  onHideWhitespaceChange,
  onSwitchRepo,
}: ReviewShellProps) {
  // The Since range narrows the view to the changes after one branch
  // commit. It belongs to one (repo, branch, base): switching any of them
  // goes back to the whole branch.
  const rangeKey = `${repo.path}\u0000${branch}\u0000${baseBranch}`;
  const [range, setRange] = useState<{ key: string; since: string | null }>({
    key: rangeKey,
    since: null,
  });
  const [commits, setCommits] = useState<{
    key: string;
    refreshKey: number;
    list: BranchCommit[];
  } | null>(null);
  const branchCommits = commits?.key === rangeKey ? commits.list : null;
  const picked = range.key === rangeKey ? range.since : null;
  // A refresh (a commit, a rebase) can move the branch out from under the
  // picked commit, so a narrowed view waits for the list read at this
  // refresh before it loads: a commit that left the branch cannot narrow
  // it, and loading it first would show a diff from outside the branch.
  const commitsFresh =
    branchCommits !== null && commits?.refreshKey === refreshKey;
  const rangeReady = picked === null || commitsFresh;
  const since =
    picked !== null &&
    commitsFresh &&
    branchCommits.some((c) => c.sha === picked)
      ? picked
      : null;
  const setSince = useCallback(
    (sha: string | null) => setRange({ key: rangeKey, since: sha }),
    [rangeKey],
  );
  useEffect(() => {
    if (!branch || !baseBranch) {
      return;
    }
    let cancelled = false;
    listBranchCommits(repo.path, baseBranch, branch)
      .then((list) => {
        if (!cancelled) {
          setCommits({ key: rangeKey, refreshKey, list });
        }
      })
      .catch(() => {
        // The picker then offers only "All changes".
        if (!cancelled) {
          setCommits({ key: rangeKey, refreshKey, list: [] });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [repo.path, branch, baseBranch, rangeKey, refreshKey]);

  const session = useReviewSession(
    repo.path,
    branch,
    baseBranch,
    since,
    rangeReady,
    mode,
    hideWhitespace,
    refreshKey,
  );
  const { view, review, branchMerged, comments, anchorStatuses, error, loading } =
    session;
  const {
    reviewStates,
    repliesByRoot,
    reviewComments,
    orphanedComments,
    diffComments,
    openCount,
    openCounts,
  } = useReviewDerived(session, hideResolved);
  const guideState = useGuide(session);

  /** The branch commit your newest comment was written at: comments store
   * the branch tip they were made on. Agent replies (the CLI's free-text
   * authors) don't count, and neither does a commit rewritten away. */
  const lastReview = useMemo(() => {
    if (branchCommits === null) {
      return null;
    }
    const onBranch = new Set(branchCommits.map((c) => c.sha));
    let newest: { id: number; sha: string } | null = null;
    for (const c of comments) {
      const yours = c.author === "reviewer" || c.authorId !== null;
      if (yours && onBranch.has(c.commitSha) && (newest === null || c.id > newest.id)) {
        newest = { id: c.id, sha: c.commitSha };
      }
    }
    return newest?.sha ?? null;
  }, [comments, branchCommits]);
  const { generating: guideGenerating, onCancel: onCancelGuide } = guideState;
  const {
    onToggleReviewed,
    onSetFilesReviewed,
    onCreate,
    onUpdate,
    onDelete,
    onCreateReply,
    onSetState,
    onCreateReviewComment,
  } = useCommentMutations(session);
  const sidebar = useResizableSidebar();

  const [addingReviewComment, setAddingReviewComment] = useState(false);
  const [showArchive, setShowArchive] = useState(false);
  const [showFileJump, setShowFileJump] = useState(false);
  const [showHelp, setShowHelp] = useState(false);
  // The click's view generation invalidates the target on refresh: DiffView
  // scrolls on mount for any non-null target (it remounts when the shell
  // swaps it out for an empty state and back), and it must never chase a
  // click made against a previous diff.
  const [scrollTarget, setScrollTarget] = useState<{
    path: string;
    nonce: number;
    generation: number;
  } | null>(null);

  // View > Archived Reviews… (native menu) — replaces the old toolbar button.
  // Native menu clicks never reach the help sheet's outside-click dismiss,
  // so each menu overlay closes the other: the archive closes on Esc from
  // its own listener, and stacked under the sheet it would close first.
  useTauriEvent(MENU_VIEW_ARCHIVED_EVENT, () => {
    setShowFileJump(false);
    setShowHelp(false);
    setShowArchive(true);
  });

  // Help > Keyboard Shortcuts — same overlay as the `?` key.
  useTauriEvent(MENU_SHOW_SHORTCUTS_EVENT, () => {
    setShowFileJump(false);
    setShowArchive(false);
    setShowHelp(true);
  });

  // `?` toggles the shortcut cheat sheet; Esc closes it. Esc only reaches
  // here when the sheet is topmost: FileJump swallows its own Esc, ⌘P is
  // suppressed while the sheet is up, and the menus never stack it with the
  // archive. Otherwise Esc cancels a running guide generation. Overlays that
  // own Esc (the archive, What's New) close on it from a document listener,
  // which runs before this window one, and preventDefault it so it never
  // gets here.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey) {
        return;
      }
      // Never hijack typing: composers, branch selects, the ⌘P palette.
      const target = e.target;
      if (
        target instanceof HTMLElement &&
        (target.tagName === "TEXTAREA" ||
          target.tagName === "INPUT" ||
          target.tagName === "SELECT" ||
          target.isContentEditable)
      ) {
        return;
      }
      if (e.key === "?") {
        // Opening waits its turn behind the other overlays; closing with a
        // second `?` always works.
        if (!showHelp && (showFileJump || showArchive)) {
          return;
        }
        e.preventDefault();
        setShowHelp((open) => !open);
      } else if (e.key === "Escape" && showHelp) {
        e.preventDefault();
        setShowHelp(false);
      } else if (e.key === "Escape" && guideGenerating) {
        e.preventDefault();
        onCancelGuide();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [showHelp, showFileJump, showArchive, guideGenerating, onCancelGuide]);

  // ⌘P (or Ctrl+P) opens the file-jump palette over the diff.
  const canJump =
    error === null &&
    view !== null &&
    review !== null &&
    !branchMerged &&
    view.summary.files.length > 0;
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (
        !(e.metaKey || e.ctrlKey) ||
        e.altKey ||
        e.shiftKey ||
        e.key.toLowerCase() !== "p"
      ) {
        return;
      }
      // Never hijack typing: composers, branch selects, the palette itself.
      const target = e.target;
      if (
        target instanceof HTMLElement &&
        (target.tagName === "TEXTAREA" ||
          target.tagName === "INPUT" ||
          target.tagName === "SELECT" ||
          target.isContentEditable)
      ) {
        return;
      }
      if (!canJump || showArchive || showHelp) {
        return;
      }
      // Swallow the webview's print shortcut even when already open.
      e.preventDefault();
      setShowFileJump(true);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [canJump, showArchive, showHelp]);

  /** The summary the diff pane (and ⌘P) displays: while the guide view is
   * active, the same files reordered to follow the sidebar's section order —
   * both derive from useGuide's resolved sections, so the panes can never
   * disagree. Identical to `view.summary` (same object) otherwise, keeping
   * the non-guide path untouched. */
  const displaySummary = useMemo(() => {
    if (view === null || !guideState.grouped || guideState.sections === null) {
      return view?.summary ?? null;
    }
    return {
      ...view.summary,
      files: guideOrderedFiles(guideState.sections),
    };
  }, [view, guideState.grouped, guideState.sections]);

  /** What the Export button would export: the displayed diff's pinned params
   * plus its active review; null (disabled) when there is neither. */
  const exportTarget = useMemo<ExportTarget | null>(
    () =>
      view !== null &&
      review !== null &&
      review.status === "active" &&
      !branchMerged
        ? {
            repoPath: repo.path,
            base: view.reviewBase,
            head: view.head,
            mode: view.mode,
            reviewId: review.id,
          }
        : null,
    [view, review, branchMerged, repo.path],
  );
  const amp = useAmpSend(exportTarget, comments);
  const ampSentIds = amp?.sent;
  const ampSendingIds = amp?.sending;
  const ampStates = useMemo(
    () =>
      ampSentIds === undefined || ampSendingIds === undefined
        ? null
        : { sent: ampSentIds, sending: ampSendingIds },
    [ampSentIds, ampSendingIds],
  );
  // Web mode is tied to one checkout and always reviews its HEAD (plus
  // working changes), so there is no repo or branch to pick. It has its own
  // header, and at Portal-pane widths keeps the file list in a drawer.
  const webMode = !isTauri();
  // Web mode's loading skeleton stays up until the diff, or why there is
  // none, is on screen.
  useEffect(() => {
    if (view !== null || error !== null) {
      finishBoot();
    }
  }, [view, error]);
  const narrow = useMediaQuery(NARROW_LAYOUT_QUERY) && webMode;
  const phone = useMediaQuery(PHONE_LAYOUT_QUERY) && webMode;
  const [filesOpen, setFilesOpen] = useState(false);
  const closeFiles = useCallback(() => setFilesOpen(false), []);

  // Phone: the toolbar slides away while the diff scrolls down and comes
  // back on any scroll up (or near the top). Scroll events don't bubble,
  // so the shell listens in the capture phase.
  const [toolbarHidden, setToolbarHidden] = useState(false);
  const lastScrollTop = useRef(0);
  useEffect(() => {
    if (!phone) {
      setToolbarHidden(false);
    }
  }, [phone]);
  const onScrollCapture = (e: UIEvent) => {
    const el = e.target;
    if (!(el instanceof HTMLElement) || !el.classList.contains("diff-scroll")) {
      return;
    }
    const top = el.scrollTop;
    const delta = top - lastScrollTop.current;
    if (top < 48) {
      setToolbarHidden(false);
    } else if (Math.abs(delta) < 8) {
      return; // Ignore jitter; measure the next move from here.
    } else {
      setToolbarHidden(delta > 0);
    }
    lastScrollTop.current = top;
  };

  const baseControl = (
    <div className="control">
      <span>Base</span>
      <BranchSelect
        value={baseBranch}
        branches={branchList.branches}
        onChange={onBaseBranchChange}
      />
    </div>
  );
  const sinceControl = (
    <div className="control">
      <span>Show</span>
      <SinceSelect
        value={since}
        commits={branchCommits}
        lastReview={lastReview}
        onChange={setSince}
      />
    </div>
  );
  const viewControls = (
    <>
      <ModeToggle mode={mode} onChange={onModeChange} />
      <WhitespaceToggle
        hidden={hideWhitespace}
        onChange={onHideWhitespaceChange}
      />
      <GuideButton
        {...guideState}
        hasTarget={exportTarget !== null}
        emptyDiff={view !== null && view.summary.files.length === 0}
      />
    </>
  );
  const exportButton = (
    <ExportButton target={exportTarget} openCount={openCount} amp={amp} />
  );
  const fileList =
    view === null ? null : (
      <FileList
        summary={view.summary}
        repoPath={repo.path}
        openCounts={openCounts}
        reviewStates={reviewStates}
        sections={guideState.sections}
        grouped={guideState.grouped}
        onToggleGrouped={guideState.onToggleGrouped}
        onSetFilesReviewed={onSetFilesReviewed}
        onSelect={(path) => {
          setFilesOpen(false);
          setScrollTarget((prev) => ({
            path,
            nonce: (prev?.nonce ?? 0) + 1,
            generation: view.generation,
          }));
        }}
      />
    );

  const reviewPanel = (
    <ReviewCommentsPanel
      comments={reviewComments}
      repliesByRoot={repliesByRoot}
      onCreate={onCreateReviewComment}
      onCreateReply={onCreateReply}
      onUpdate={onUpdate}
      onDelete={onDelete}
      onSetState={onSetState}
      adding={addingReviewComment}
      onAddingChange={setAddingReviewComment}
      compact={phone}
    />
  );

  return (
    <AmpSentContext.Provider value={ampStates}>
    <div
      className="review-shell"
      onScrollCapture={phone ? onScrollCapture : undefined}
    >
      {webMode ? (
        <WebToolbar
          base={
            <>
              {baseControl}
              {sinceControl}
            </>
          }
          viewControls={viewControls}
          send={exportButton}
          onOpenFiles={narrow ? () => setFilesOpen(true) : null}
          fileCount={view?.summary.files.length ?? null}
          compact={phone}
          hidden={toolbarHidden}
          onAddReviewComment={
            exportTarget !== null ? () => setAddingReviewComment(true) : null
          }
        />
      ) : (
        <header className="toolbar">
          <button
            type="button"
            className="repo-button"
            title={repo.path}
            onClick={onSwitchRepo}
          >
            {repo.name}
          </button>
          {baseControl}
          <span className="arrow" aria-hidden="true">
            ←
          </span>
          <div className="control">
            <span>Branch</span>
            <BranchSelect
              value={branch}
              branches={branchList.branches}
              onChange={onBranchChange}
            />
          </div>
          {sinceControl}
          <div className="toolbar-spacer" />
          {viewControls}
          {exportButton}
        </header>
      )}
      <main className="diff-main">
        {error !== null ? (
          <div className="diff-empty">
            <p className="error">{error}</p>
          </div>
        ) : view === null ? (
          <div className="diff-empty">
            <p>{loading ? "Computing diff…" : "Select branches to diff."}</p>
          </div>
        ) : branchMerged ? (
          <div className="diff-empty">
            <p>
              <code>{branch}</code> is merged into <code>{baseBranch}</code>
              {review !== null
                ? " — its review is archived and read-only."
                : "."}
            </p>
            {review !== null && (
              <button
                type="button"
                className="refresh-button"
                onClick={() => setShowArchive(true)}
              >
                View archived reviews
              </button>
            )}
          </div>
        ) : review === null ? (
          <div className="diff-empty">
            <p>No review for this branch.</p>
          </div>
        ) : view.summary.files.length === 0 && comments.length === 0 ? (
          <div className="diff-empty">
            <p>
              {view.since !== null ? (
                <>
                  No changes after <code>{shortSha(view.since)}</code> on{" "}
                  <code>{view.summary.headRef}</code>.
                </>
              ) : (
                <>
                  No changes between <code>{view.summary.baseRef}</code> and{" "}
                  <code>{view.summary.headRef}</code>.
                </>
              )}
            </p>
            {view.since !== null && (
              <button
                type="button"
                className="refresh-button"
                onClick={() => setSince(null)}
              >
                Show all changes
              </button>
            )}
            {mode !== "all" &&
              branchList.uncommitted &&
              branch === branchList.current && (
                <button
                  type="button"
                  className="refresh-button"
                  onClick={() => onModeChange("all")}
                >
                  Show uncommitted changes
                </button>
              )}
          </div>
        ) : (
          <div
            className="review-body"
            ref={sidebar.containerRef}
            style={
              { "--sidebar-width": `${sidebar.width}px` } as CSSProperties
            }
          >
            {narrow ? (
              <WebFileDrawer open={filesOpen} onClose={closeFiles}>
                {fileList}
              </WebFileDrawer>
            ) : (
              <>
                <aside className="file-sidebar">{fileList}</aside>
                <div
                  className={
                    sidebar.dragging
                      ? "sidebar-divider dragging"
                      : "sidebar-divider"
                  }
                  role="separator"
                  aria-orientation="vertical"
                  aria-label="Resize sidebar"
                  {...sidebar.dividerProps}
                />
              </>
            )}
            <div className="diff-pane">
              {!phone && reviewPanel}
              <DiffView
                topContent={
                  <>
                  {/* On a phone the review notes scroll away with the
                      diff instead of holding the top of the screen. */}
                  {phone && reviewPanel}
                  <OrphanedComments
                    comments={orphanedComments}
                    repliesByRoot={repliesByRoot}
                    onCreateReply={onCreateReply}
                    onUpdate={onUpdate}
                    onDelete={onDelete}
                    onSetState={onSetState}
                  />
                  </>
                }
                repoPath={repo.path}
                base={view.base}
                head={view.head}
                mode={view.mode}
                ignoreWhitespace={view.ignoreWhitespace}
                narrowed={view.since !== null}
                summary={displaySummary ?? view.summary}
                scrollTarget={
                  scrollTarget?.generation === view.generation
                    ? scrollTarget
                    : null
                }
                comments={diffComments}
                replies={repliesByRoot}
                anchorStatuses={anchorStatuses}
                reviewStates={reviewStates}
                onToggleReviewed={onToggleReviewed}
                onCreateComment={onCreate}
                onUpdateComment={onUpdate}
                onDeleteComment={onDelete}
                onSetCommentState={onSetState}
              />
            </div>
          </div>
        )}
      </main>
      {showFileJump && view !== null && (
        <FileJump
          files={(displaySummary ?? view.summary).files}
          onSelect={(path) => {
            setShowFileJump(false);
            setScrollTarget((prev) => ({
              path,
              nonce: (prev?.nonce ?? 0) + 1,
              generation: view.generation,
            }));
          }}
          onClose={() => setShowFileJump(false)}
        />
      )}
      {showArchive && (
        <ArchivedReviews
          repoPath={repo.path}
          onClose={() => setShowArchive(false)}
        />
      )}
      {showHelp && <ShortcutHelp onClose={() => setShowHelp(false)} />}
    </div>
    </AmpSentContext.Provider>
  );
}
