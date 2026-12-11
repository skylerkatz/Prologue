import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import {
  defaultRangeExtractor,
  useVirtualizer,
  type Range,
} from "@tanstack/react-virtual";
import {
  errorText,
  getContextLines,
  getFileContent,
  getFileDiff,
} from "../ipc";
import { guardReason, type GuardReason } from "../diff/guards";
import { segmentLine } from "../diff/segments";
import { detectLang } from "../highlight/lang";
import { tokenizeLines, type LineTokens } from "../highlight/shiki";
import {
  buildRows,
  computeGaps,
  CONTEXT_CHUNK,
  estimateRowHeight,
  indexComments,
  initialFileState,
  lineNumber,
  lineSide,
  previewEligible,
  previewWantsDiff,
  reviewedFlips,
  rowKey,
  type ComposerLocation,
  type ContextRun,
  type FileViewState,
  type Row,
} from "../diff/rows";
import {
  commentTargets,
  nextCommentTarget,
  nextUnviewedPath,
} from "../diff/keyboardNav";
import { firstChangedLine, markersFor } from "../diff/markers";
import type {
  AnchorStatus,
  Comment,
  CommentSide,
  CommentState,
  DiffLine,
  DiffSummary,
  FileDiff,
  FileReviewState,
  FileStatus,
  FileSummary,
  NewCommentInput,
  RepliesByRoot,
  DiffMode,
} from "../types";
import {
  CommentCard,
  CommentComposer,
  replyDraftKey,
  type DraftStore,
} from "./Comments";
import { Chevron } from "./Chevron";
import { MarkdownPreview } from "./MarkdownPreview";
import { OrphanOrigin } from "./OrphanedComments";
import { useCopyPath } from "./useCopyPath";
import { Toast } from "./useToast";
import { prefetchedFileDiff, type DiffParams } from "../diff/prefetch";
import { nudgeRange, touchRange, type TouchAnchor } from "../diff/touchRange";
import { useMediaQuery } from "./web/WebFileDrawer";

/** Parallel `get_file_diff` calls; each recomputes the repo diff in Rust. */
const MAX_CONCURRENT_LOADS = 3;

/** Dedupe/cache keys tied to a file's content identity, so a refresh that
 * changes the file naturally invalidates its entries. `\u0000` cannot appear
 * in paths. */
const fileKey = (file: FileSummary): string =>
  `${file.path}\u0000${file.fingerprint}`;
const hunkKey = (file: FileSummary, hi: number): string =>
  `${fileKey(file)}\u0000${hi}`;
/** Highlight key for a revealed gap-context run. The run extent is part of
 * the key, so growing a reveal re-tokenizes the widened run as one block.
 * A single `\u0000` after the file prefix keeps `hunkKeyFile` valid on it. */
const ctxKey = (file: FileSummary, ctx: ContextRun): string =>
  `${fileKey(file)}\u0000g${ctx.gi}:${ctx.start}-${ctx.end}`;
/** The `fileKey` prefix of a `hunkKey` or `ctxKey`. */
const hunkKeyFile = (key: string): string =>
  key.slice(0, key.lastIndexOf("\u0000"));

/** Reviewed files start collapsed; "changed since review" files start
 * expanded — they need re-reviewing. Markdown documents start in the
 * rendered preview. */
function initialStates(
  files: FileSummary[],
  reviewStates: ReadonlyMap<string, FileReviewState>,
  params: DiffParams,
): Map<string, FileViewState> {
  return new Map(files.map((f) => [f.path, freshFileState(f, reviewStates, params)]));
}

/** A file's state as it opens: hunks already in place when the web server
 * sent them with the review (never for guarded files, which wait for
 * "load anyway"), else loaded on scroll. */
function freshFileState(
  file: FileSummary,
  reviewStates: ReadonlyMap<string, FileReviewState>,
  params: DiffParams,
): FileViewState {
  const state = initialFileState(
    reviewStates.get(file.path) !== "reviewed",
    previewEligible(file),
  );
  const diff = guardReason(file) === null ? prefetchedFileDiff(params, file) : null;
  return diff === null ? state : withDiff(state, diff);
}

function withDiff(state: FileViewState, diff: FileDiff): FileViewState {
  return {
    ...state,
    diff,
    error: null,
    reveals: Array.from({ length: diff.hunks.length + 1 }, () => ({
      top: 0,
      bottom: 0,
    })),
  };
}

const STATUS_LABELS: Record<FileStatus, string> = {
  added: "A",
  modified: "M",
  deleted: "D",
  renamed: "R",
};

interface DiffViewProps {
  repoPath: string;
  base: string;
  head: string;
  mode: DiffMode;
  /** Fetch file hunks with whitespace changes ignored (git `-w`); must match
   * the setting the summary was computed with. */
  ignoreWhitespace: boolean;
  /** The diff is narrowed to a range of the branch (Since). Its old side is
   * then the Since commit, which comments cannot be anchored to, so removed
   * lines take no new comments. */
  narrowed: boolean;
  summary: DiffSummary;
  /** Rendered inside the scroll pane above the file cards (the orphaned
   * bucket) so it scrolls out of frame with the diff. */
  topContent?: ReactNode;
  /** Bumping `nonce` scrolls the file's header into view. */
  scrollTarget: { path: string; nonce: number } | null;
  /** File- and line-level comments (review-level ones are ignored here). */
  comments: Comment[];
  /** Replies grouped under their thread root, for every thread. */
  replies: RepliesByRoot;
  /** Re-anchor outcome per line comment; "changed" flags the comment card. */
  anchorStatuses: ReadonlyMap<number, AnchorStatus>;
  /** Per-file reviewed state; reviewed files mount collapsed and "changed"
   * ones carry a badge. Absent = never marked. */
  reviewStates: ReadonlyMap<string, FileReviewState>;
  onToggleReviewed: (path: string) => void;
  onCreateComment: (input: NewCommentInput) => Promise<void>;
  onUpdateComment: (id: number, body: string, expectedUpdatedAt?: string) => Promise<void>;
  onDeleteComment: (id: number) => Promise<void>;
  onSetCommentState: (id: number, state: CommentState) => Promise<void>;
}

type ExpandDirection = "top" | "bottom" | "all";

/** A gutter-drag / shift-click line selection, confined to one hunk + side.
 * Keyed by file path so it can survive refreshes of other files. */
interface LineSelection {
  path: string;
  hi: number;
  side: CommentSide;
  start: number;
  end: number;
}

export function DiffView({
  repoPath,
  base,
  head,
  mode,
  ignoreWhitespace,
  narrowed,
  summary,
  topContent,
  scrollTarget,
  comments,
  replies,
  anchorStatuses,
  reviewStates,
  onToggleReviewed,
  onCreateComment,
  onUpdateComment,
  onDeleteComment,
  onSetCommentState,
}: DiffViewProps) {
  // Keyed by file PATH, not display index, and reconciled across refreshes
  // (see the block below) instead of remounting — so scroll position,
  // expansions, and the keyboard cursor survive a watcher-driven refresh.
  const [states, setStates] = useState<ReadonlyMap<string, FileViewState>>(
    () =>
      initialStates(summary.files, reviewStates, {
        repoPath,
        base,
        head,
        mode,
        ignoreWhitespace,
      }),
  );
  // Syntax tokens per visible hunk, keyed by `hunkKey`; rows render plain
  // until their hunk's entry appears, so highlighting never gates paint.
  const [highlights, setHighlights] = useState<
    ReadonlyMap<string, LineTokens[]>
  >(new Map());
  const highlightRequested = useRef(new Set<string>());
  const [selection, setSelection] = useState<LineSelection | null>(null);
  const [composer, setComposer] = useState<ComposerLocation | null>(null);
  const [editingId, setEditingId] = useState<number | null>(null);
  // Keyboard cursor: the file whose header j/k landed on. A ref mirror so
  // the window keydown handler always sees the latest position.
  const [cursorPath, setCursorPath] = useState<string | null>(null);
  const cursorPathRef = useRef<string | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  // The file whose rows top the scrollport, kept fresh by the sticky-header
  // rangeExtractor; the reorder reconciliation below anchors to it.
  const topFileRef = useRef<string | null>(null);
  // A file header to scroll to once `rows` has rebuilt (a mark-reviewed
  // collapse, a guide reorder); consumed by the deferred-scroll effect.
  const pendingScrollPath = useRef<string | null>(null);
  // Dedupe set keyed by `fileKey`, kept on success: a scroll-render can
  // re-fire the load effect before React applies the loaded state, and the
  // `diff === null` guard alone would re-fetch. Entries are removed on error
  // to allow retries, and pruned when a refresh changes a file's content; a
  // resolved fetch whose key was pruned is stale and never applied.
  const requested = useRef(new Set<string>());
  const activeLoads = useRef(0);
  // Same dedupe scheme for preview content fetches (`fileKey`-keyed).
  const contentRequested = useRef(new Set<string>());
  // In-progress comment text; survives virtualized rows unmounting.
  const drafts = useRef<DraftStore>(new Map());
  // Live drag state + the fixed end of the selection; refs so the gutter
  // handlers stay referentially stable for RowContent's memo.
  const dragRef = useRef<{
    path: string;
    hi: number;
    side: CommentSide;
  } | null>(null);
  const anchorRef = useRef<number | null>(null);
  // Written wherever the state is set (not at render) so the window mouseup
  // handler sees the latest selection even before React re-renders.
  const selectionRef = useRef(selection);
  const composerRef = useRef(composer);
  composerRef.current = composer;
  // Mirror for handlers (jumpToSource, composeAtCursor) that need the
  // current view states without churning their useCallback identities.
  const statesRef = useRef(states);
  statesRef.current = states;
  // A source line to scroll to once `rows` has rebuilt with the file back
  // in source view; the auto-flip counterpart of pendingScrollPath.
  const pendingScrollLine = useRef<{ path: string; line: number } | null>(
    null,
  );

  const applySelection = useCallback((sel: LineSelection | null) => {
    selectionRef.current = sel;
    setSelection(sel);
  }, []);

  // Touch (`pointer: coarse`): a gutter tap selects one line and offers
  // Comment / Select range; in range mode the next tap sets the other end.
  // Taps arrive as the browser's synthesized mouse events, which only fire
  // for taps — a scroll that starts on the gutter never selects anything.
  // The pick only shows while the selection still matches it, so every
  // path that clears or replaces the selection dismisses it too.
  const coarse = useMediaQuery("(pointer: coarse)");
  const coarseRef = useRef(coarse);
  coarseRef.current = coarse;
  const [touchPick, setTouchPick] = useState<
    (TouchAnchor & { path: string; mode: "bar" | "range" }) | null
  >(null);
  const touchPickRef = useRef(touchPick);
  touchPickRef.current = touchPick;
  // The last range tap fell in another hunk and was clamped to this one.
  const [rangeClamped, setRangeClamped] = useState(false);

  // ── Refresh reconciliation ─────────────────────────────────────────────
  // A new summary adjusts state during render (React's derived-state
  // pattern) instead of remounting, so rows never see a mix of new files
  // and stale state. A params change (branch/mode/whitespace/repo switch)
  // resets everything, like the old remount-by-generation did; a same-params
  // refresh (the watcher, ⌘R) reconciles per file by content fingerprint.
  // Idempotent by construction — StrictMode may run it twice.
  const params = { repoPath, base, head, mode, ignoreWhitespace };
  const [synced, setSynced] = useState({ summary, params });
  if (synced.summary !== summary) {
    const paramsChanged =
      synced.params.repoPath !== repoPath ||
      synced.params.base !== base ||
      synced.params.head !== head ||
      synced.params.mode !== mode ||
      synced.params.ignoreWhitespace !== ignoreWhitespace;
    const prevFiles = synced.summary.files;
    setSynced({ summary, params });
    if (paramsChanged) {
      requested.current = new Set();
      contentRequested.current = new Set();
      highlightRequested.current = new Set();
      drafts.current = new Map();
      dragRef.current = null;
      anchorRef.current = null;
      cursorPathRef.current = null;
      setStates(initialStates(summary.files, reviewStates, params));
      setHighlights(new Map());
      applySelection(null);
      setComposer(null);
      setEditingId(null);
      setCursorPath(null);
    } else {
      // Keep state only for files whose content identity is unchanged;
      // changed files reset (their diff, reveals, and context describe old
      // content) and re-expand for re-review; vanished files drop out.
      const prevFingerprints = new Map(
        prevFiles.map((f) => [f.path, f.fingerprint]),
      );
      const kept = new Set<string>();
      const nextStates = new Map<string, FileViewState>();
      for (const file of summary.files) {
        const existing = states.get(file.path);
        if (
          existing !== undefined &&
          prevFingerprints.get(file.path) === file.fingerprint
        ) {
          nextStates.set(file.path, existing);
          kept.add(file.path);
        } else {
          nextStates.set(file.path, freshFileState(file, reviewStates, params));
        }
      }
      setStates(nextStates);
      const valid = new Set(summary.files.map(fileKey));
      requested.current = new Set(
        [...requested.current].filter((k) => valid.has(k)),
      );
      contentRequested.current = new Set(
        [...contentRequested.current].filter((k) => valid.has(k)),
      );
      highlightRequested.current = new Set(
        [...highlightRequested.current].filter((k) =>
          valid.has(hunkKeyFile(k)),
        ),
      );
      setHighlights(
        (prev) =>
          new Map([...prev].filter(([k]) => valid.has(hunkKeyFile(k)))),
      );
      // Line selections/composers bind to hunk line numbers, so they only
      // survive on files whose diff is unchanged; file/reply composers just
      // need their file to still be in the diff. The cursor likewise.
      const paths = new Set(summary.files.map((f) => f.path));
      if (
        selectionRef.current !== null &&
        !kept.has(selectionRef.current.path)
      ) {
        dragRef.current = null;
        anchorRef.current = null;
        applySelection(null);
      }
      const pinned = composerRef.current;
      if (
        pinned !== null &&
        (pinned.level === "line"
          ? !kept.has(pinned.path)
          : !paths.has(pinned.path))
      ) {
        setComposer(null);
      }
      if (
        cursorPathRef.current !== null &&
        !paths.has(cursorPathRef.current)
      ) {
        cursorPathRef.current = null;
        setCursorPath(null);
      }
      // A pure permutation of the same files (the guide view toggling on or
      // off, a guide arriving) moves content under the fixed scroll offset;
      // anchor the viewport to the file it was showing. Refreshes that add
      // or drop files keep today's behavior, and an unscrolled pane just
      // shows the new order from the top.
      const orderChanged =
        prevFiles.length === summary.files.length &&
        prevFiles.every((f) => paths.has(f.path)) &&
        prevFiles.some((f, i) => f.path !== summary.files[i].path);
      if (
        orderChanged &&
        topFileRef.current !== null &&
        paths.has(topFileRef.current) &&
        (scrollRef.current?.scrollTop ?? 0) > 0
      ) {
        pendingScrollPath.current = topFileRef.current;
      }
    }
  }

  // ── Reviewed-mark reconciliation ───────────────────────────────────────
  // Collapse follows reviewed-ness itself, not the checkbox that changed
  // it — the file header's Viewed toggle, the `v` key, a guide section's
  // batch mark, and an optimistic rollback all drive the cards through this
  // one path. Marking collapses (and scrolls the first collapsed header to
  // the top — see pendingScrollPath); unmarking re-expands. The caret
  // (`toggleFile`) writes `expanded` without touching marks, so peeking at
  // a reviewed file never unmarks it and survives this sync untouched.
  // Same-commit params changes are the full reset above; skip them here.
  const [syncedMarks, setSyncedMarks] = useState({ reviewStates, params });
  if (syncedMarks.reviewStates !== reviewStates) {
    const sameParams =
      syncedMarks.params.repoPath === repoPath &&
      syncedMarks.params.base === base &&
      syncedMarks.params.head === head &&
      syncedMarks.params.mode === mode &&
      syncedMarks.params.ignoreWhitespace === ignoreWhitespace;
    const prevMarks = syncedMarks.reviewStates;
    setSyncedMarks({ reviewStates, params });
    if (sameParams) {
      const flips = reviewedFlips(summary.files, prevMarks, reviewStates);
      if (flips.length > 0) {
        setStates((prev) => {
          let changed = false;
          const next = new Map(prev);
          for (const flip of flips) {
            const state = next.get(flip.path);
            if (state !== undefined && state.expanded !== flip.expanded) {
              next.set(flip.path, { ...state, expanded: flip.expanded });
              changed = true;
            }
          }
          return changed ? next : prev;
        });
        // Collapsing removes the files' rows; without a correction the
        // viewport would land mid-way through a later file. Scroll the
        // first collapsed header to the top instead — the rest of the
        // batch sits right below it. (Runs from an effect once the row
        // model has rebuilt.)
        const collapsed = flips.find((flip) => !flip.expanded);
        if (collapsed !== undefined) {
          pendingScrollPath.current = collapsed.path;
        }
      }
    }
  }

  const fileByPath = useMemo(
    () => new Map(summary.files.map((f) => [f.path, f])),
    [summary.files],
  );

  const updateState = useCallback(
    (path: string, update: (state: FileViewState) => FileViewState) => {
      setStates((prev) => {
        const state = prev.get(path);
        if (state === undefined) {
          return prev;
        }
        const next = new Map(prev);
        next.set(path, update(state));
        return next;
      });
    },
    [],
  );

  const loadFile = useCallback(
    (file: FileSummary) => {
      const key = fileKey(file);
      if (requested.current.has(key)) {
        return;
      }
      requested.current.add(key);
      activeLoads.current += 1;
      getFileDiff(repoPath, base, head, mode, ignoreWhitespace, file.path)
        .then((diff) => {
          // A pruned key means a refresh changed (or dropped) the file while
          // this fetch was in flight; the result describes old content.
          if (!requested.current.has(key)) {
            return;
          }
          updateState(file.path, (s) => withDiff(s, diff));
        })
        .catch((e: unknown) => {
          requested.current.delete(key);
          updateState(file.path, (s) => ({ ...s, error: errorText(e) }));
        })
        .finally(() => {
          activeLoads.current -= 1;
        });
    },
    [repoPath, base, head, mode, ignoreWhitespace, updateState],
  );

  // Full new-side text for a file's rendered preview; same stale-result
  // discipline as loadFile (a pruned key means the file changed in flight).
  const loadFileContent = useCallback(
    (file: FileSummary) => {
      const key = fileKey(file);
      if (contentRequested.current.has(key)) {
        return;
      }
      contentRequested.current.add(key);
      getFileContent(repoPath, head, mode, file.path)
        .then((content) => {
          if (!contentRequested.current.has(key)) {
            return;
          }
          updateState(file.path, (s) => ({
            ...s,
            fileContent: content,
            previewError: null,
          }));
        })
        .catch((e: unknown) => {
          contentRequested.current.delete(key);
          updateState(file.path, (s) => ({ ...s, previewError: errorText(e) }));
        });
    },
    [repoPath, head, mode, updateState],
  );

  const toggleFile = useCallback(
    (path: string) => {
      updateState(path, (s) => ({ ...s, expanded: !s.expanded }));
    },
    [updateState],
  );

  // Flip a file between source diff and rendered preview. A line selection
  // or line composer anchors to source rows that are about to disappear;
  // drop them rather than leave them dangling.
  const togglePreview = useCallback(
    (path: string) => {
      updateState(path, (s) => ({ ...s, previewMode: !s.previewMode }));
      if (selectionRef.current?.path === path) {
        dragRef.current = null;
        anchorRef.current = null;
        applySelection(null);
      }
      const pinned = composerRef.current;
      if (pinned !== null && pinned.level === "line" && pinned.path === path) {
        setComposer(null);
      }
    },
    [updateState, applySelection],
  );

  // Auto-flip commenting: rich view is read-only, so a comment gesture
  // there (clicking a marked block, the `c` key) lands the file back in
  // source view at the corresponding new-side line with the composer open.
  // Without hunks to target (diff not yet loaded — the preview effect
  // fetches it for every previewed file, added ones included) it still
  // flips, falling back to the file-level composer under the header.
  const jumpToSource = useCallback(
    (path: string, newLine: number) => {
      const diff = statesRef.current.get(path)?.diff ?? null;
      updateState(path, (s) =>
        s.previewMode ? { ...s, previewMode: false } : s,
      );
      let target: { hi: number; line: number } | null = null;
      if (diff !== null) {
        for (let hi = 0; hi < diff.hunks.length; hi++) {
          const hunk = diff.hunks[hi];
          if (
            hunk.newLines > 0 &&
            newLine >= hunk.newStart &&
            newLine < hunk.newStart + hunk.newLines
          ) {
            target = { hi, line: newLine };
            break;
          }
        }
      }
      dragRef.current = null;
      if (target === null) {
        anchorRef.current = null;
        applySelection(null);
        setComposer({ level: "file", path });
        pendingScrollPath.current = path;
        return;
      }
      anchorRef.current = target.line;
      applySelection({
        path,
        hi: target.hi,
        side: "new",
        start: target.line,
        end: target.line,
      });
      setComposer({
        level: "line",
        path,
        side: "new",
        startLine: target.line,
        endLine: target.line,
      });
      pendingScrollLine.current = { path, line: target.line };
    },
    [updateState, applySelection],
  );

  const forceLoadFile = useCallback(
    (path: string) => {
      updateState(path, (s) => ({ ...s, forceLoad: true }));
      const file = fileByPath.get(path);
      if (file !== undefined) {
        loadFile(file);
      }
    },
    [updateState, fileByPath, loadFile],
  );

  const expandGap = useCallback(
    (path: string, gi: number, direction: ExpandDirection) => {
      const state = states.get(path);
      if (state === undefined || state.diff === null) {
        return;
      }
      const gap = computeGaps(state.diff)[gi];
      const reveal = state.reveals[gi] ?? { top: 0, bottom: 0 };
      const firstHidden = gap.start + reveal.top;
      const lastHidden = gap.end - reveal.bottom;
      if (firstHidden > lastHidden) {
        return;
      }
      let from = firstHidden;
      let to = lastHidden;
      if (direction === "top") {
        to = Math.min(firstHidden + CONTEXT_CHUNK - 1, lastHidden);
      } else if (direction === "bottom") {
        from = Math.max(lastHidden - CONTEXT_CHUNK + 1, firstHidden);
      }
      const count = to - from + 1;
      getContextLines(repoPath, head, mode, path, from, to)
        .then((ctx) => {
          updateState(path, (s) => {
            const context = new Map(s.context);
            ctx.lines.forEach((content, i) => context.set(ctx.start + i, content));
            const reveals = s.reveals.map((r, i) => {
              if (i !== gi) {
                return r;
              }
              return direction === "bottom"
                ? { ...r, bottom: r.bottom + count }
                : { ...r, top: r.top + count };
            });
            return { ...s, context, reveals };
          });
        })
        .catch((e: unknown) => {
          updateState(path, (s) => ({ ...s, error: errorText(e) }));
        });
    },
    [states, repoPath, head, mode, updateState],
  );

  // Gutter mousedown: start (or shift-extend) a selection.
  const gutterDown = useCallback((path: string, hi: number, line: DiffLine, shiftKey: boolean) => {
    const side = lineSide(line);
    const n = lineNumber(line);
    if (coarseRef.current) {
      const pick = touchPickRef.current;
      if (pick?.mode === "range" && pick.path === path) {
        if (pick.hi === hi && pick.side === side && pick.line === n) {
          setTouchPick(null);
          applySelection(null);
          return;
        }
        const hunks = statesRef.current.get(path)?.diff?.hunks ?? [];
        const range = touchRange(hunks, pick, { hi, line });
        if (range !== null) {
          setTouchPick(null);
          setRangeClamped(range.clamped);
          applySelection({ path, hi: pick.hi, side: pick.side, start: range.start, end: range.end });
          setComposer({
            level: "line",
            path,
            side: pick.side,
            startLine: range.start,
            endLine: range.end,
          });
        }
        return;
      }
      applySelection({ path, hi, side, start: n, end: n });
      setComposer(null);
      setTouchPick({ path, hi, side, line: n, mode: "bar" });
      return;
    }
    const prev = selectionRef.current;
    if (
      shiftKey &&
      prev !== null &&
      prev.path === path &&
      prev.hi === hi &&
      prev.side === side
    ) {
      const anchor = anchorRef.current ?? prev.start;
      const next = {
        path,
        hi,
        side,
        start: Math.min(anchor, n),
        end: Math.max(anchor, n),
      };
      applySelection(next);
      setComposer({
        level: "line",
        path,
        side,
        startLine: next.start,
        endLine: next.end,
      });
      return;
    }
    anchorRef.current = n;
    dragRef.current = { path, hi, side };
    applySelection({ path, hi, side, start: n, end: n });
    setComposer(null);
  }, []);

  // Extend an in-progress drag; ignores rows outside the anchor's hunk/side.
  const rowEnter = useCallback((path: string, hi: number, line: DiffLine) => {
    const drag = dragRef.current;
    if (drag === null || drag.path !== path || drag.hi !== hi) {
      return;
    }
    const side = lineSide(line);
    if (side !== drag.side) {
      return;
    }
    const n = lineNumber(line);
    const anchor = anchorRef.current ?? n;
    applySelection({
      path,
      hi,
      side,
      start: Math.min(anchor, n),
      end: Math.max(anchor, n),
    });
  }, []);

  // Releasing a gutter drag anywhere opens the composer for the selection.
  useEffect(() => {
    const onMouseUp = () => {
      if (dragRef.current === null) {
        return;
      }
      dragRef.current = null;
      const sel = selectionRef.current;
      if (sel !== null) {
        setComposer({
          level: "line",
          path: sel.path,
          side: sel.side,
          startLine: sel.start,
          endLine: sel.end,
        });
      }
    };
    window.addEventListener("mouseup", onMouseUp);
    return () => window.removeEventListener("mouseup", onMouseUp);
  }, []);

  const addFileComment = useCallback(
    (path: string) => {
      updateState(path, (s) => (s.expanded ? s : { ...s, expanded: true }));
      applySelection(null);
      setComposer({ level: "file", path });
    },
    [updateState],
  );

  // Open the reply composer under a thread root's last reply.
  const startReply = useCallback(
    (path: string, rootId: number) => {
      applySelection(null);
      setComposer({ level: "reply", path, rootId });
    },
    [applySelection],
  );

  const submitComposer = useCallback(
    async (body: string) => {
      const target = composerRef.current;
      if (target === null) {
        return;
      }
      if (target.level === "reply") {
        const root = comments.find((c) => c.id === target.rootId);
        if (root === undefined) {
          throw `Comment not found: C${target.rootId}`;
        }
        // Rust resolves the parent to the thread root and ignores the
        // positional fields; the level is passed through for shape only.
        await onCreateComment({ level: root.level, parentId: root.id, body });
      } else if (target.level === "file") {
        await onCreateComment({ level: "file", filePath: target.path, body });
      } else {
        await onCreateComment({
          level: "line",
          filePath: target.path,
          side: target.side,
          startLine: target.startLine,
          endLine: target.endLine,
          body,
        });
      }
      setComposer(null);
      applySelection(null);
    },
    [onCreateComment, comments],
  );

  const cancelComposer = useCallback(() => {
    setComposer(null);
    applySelection(null);
  }, []);

  /** The composer's ↑/↓ range controls: move one end by a line within the
   * selection's hunk and side, keeping highlight and composer in step. */
  const nudgeComposerRange = useCallback(
    (edge: "start" | "end", delta: number) => {
      const target = composerRef.current;
      const sel = selectionRef.current;
      if (target?.level !== "line" || sel === null || sel.path !== target.path) {
        return;
      }
      const hunk = statesRef.current.get(sel.path)?.diff?.hunks[sel.hi];
      if (hunk === undefined) {
        return;
      }
      const next = nudgeRange(
        hunk,
        sel.side,
        { start: target.startLine, end: target.endLine },
        edge,
        delta,
      );
      setRangeClamped(false);
      applySelection({ ...sel, start: next.start, end: next.end });
      setComposer({ ...target, startLine: next.start, endLine: next.end });
    },
    [applySelection],
  );

  const pickedLineComment = () => {
    const pick = touchPickRef.current;
    if (pick === null) {
      return;
    }
    setTouchPick(null);
    setRangeClamped(false);
    setComposer({
      level: "line",
      path: pick.path,
      side: pick.side,
      startLine: pick.line,
      endLine: pick.line,
    });
  };

  const saveComment = useCallback(
    (id: number, body: string, expectedUpdatedAt?: string) =>
      onUpdateComment(id, body, expectedUpdatedAt).then(() =>
        setEditingId(null),
      ),
    [onUpdateComment],
  );

  const cancelEdit = useCallback(() => setEditingId(null), []);

  // Double-click on a file card's name copies its repo-relative path;
  // ⌥ double-click copies the absolute path.
  const { toast, copyPath } = useCopyPath(repoPath);

  const commentIndex = useMemo(
    () => indexComments(summary.files, comments, anchorStatuses, narrowed),
    [summary.files, comments, anchorStatuses, narrowed],
  );

  const rows = useMemo(
    () =>
      buildRows(
        summary.files,
        states,
        commentIndex,
        replies,
        composer,
        ignoreWhitespace,
        narrowed,
      ),
    [
      summary.files,
      states,
      commentIndex,
      replies,
      composer,
      ignoreWhitespace,
      narrowed,
    ],
  );

  // Height of the content rendered above the virtual list (the orphaned
  // bucket); fed to the virtualizer as scrollMargin so row offsets and
  // scrollToIndex stay correct. Item `start` values include the margin.
  const topRef = useRef<HTMLDivElement | null>(null);
  const [topHeight, setTopHeight] = useState(0);
  useLayoutEffect(() => {
    const el = topRef.current;
    if (el === null) {
      return;
    }
    const measure = () => setTopHeight(el.getBoundingClientRect().height);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  // Sticky file headers: while the top of the scrollport is inside a file's
  // BODY, that file's header stays mounted (rangeExtractor) and renders
  // in-flow with position: sticky instead of a translate, so it pins while
  // its rows scroll beneath it. A header row at the top pins nothing — so
  // collapsed (e.g. reviewed) files, which contribute no body rows, never
  // pin and scroll away like any other row.
  const headerIndexByFi = useMemo(() => {
    const map = new Map<number, number>();
    rows.forEach((row, i) => {
      if (row.kind === "file") {
        map.set(row.fi, i);
      }
    });
    return map;
  }, [rows]);
  const activeStickyIndex = useRef(-1);
  const rangeExtractor = useCallback(
    (range: Range) => {
      const top = rows[range.startIndex];
      topFileRef.current =
        top === undefined ? null : summary.files[top.fi].path;
      const active =
        top !== undefined && top.kind !== "file"
          ? (headerIndexByFi.get(top.fi) ?? -1)
          : -1;
      activeStickyIndex.current = active;
      const next = new Set(defaultRangeExtractor(range));
      if (active !== -1) {
        next.add(active);
      }
      return [...next].sort((a, b) => a - b);
    },
    [rows, headerIndexByFi, summary.files],
  );

  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: (index) => estimateRowHeight(rows[index]),
    getItemKey: (index) => rowKey(rows[index], summary.files),
    overscan: 12,
    scrollMargin: topHeight,
    rangeExtractor,
  });
  const items = virtualizer.getVirtualItems();

  // The touch pick shows only while the selection is still its one line
  // (bar) or its start (range mode); the bar floats under that line's row.
  const pickActive =
    touchPick !== null &&
    selection !== null &&
    selection.path === touchPick.path &&
    selection.hi === touchPick.hi &&
    selection.side === touchPick.side &&
    selection.start === touchPick.line &&
    selection.end === touchPick.line &&
    composer === null;
  let pickBar: { index: number; top: number } | null = null;
  if (pickActive && touchPick.mode === "bar") {
    const item = items.find((it) => {
      const row = rows[it.index];
      return (
        row.kind === "line" &&
        row.hi === touchPick.hi &&
        summary.files[row.fi].path === touchPick.path &&
        lineSide(row.line) === touchPick.side &&
        lineNumber(row.line) === touchPick.line
      );
    });
    pickBar = item === undefined ? null : { index: item.index, top: item.start - topHeight };
  }

  // Push-out: once the pinned file's last row nears the top, slide the
  // header up with it (GitHub-style) instead of hovering over the tail.
  // Driven imperatively from scroll events — the virtualizer doesn't
  // re-render per scrolled pixel, so React state would lag.
  const pinnedLastIndex = (() => {
    const active = activeStickyIndex.current;
    if (active === -1) {
      return -1;
    }
    for (let i = active + 1; i < rows.length; i++) {
      if (rows[i].kind === "file") {
        return i - 1;
      }
    }
    return rows.length - 1;
  })();
  const pinnedRef = useRef<{ el: HTMLDivElement; lastIndex: number } | null>(
    null,
  );
  const updatePinnedPush = useCallback(() => {
    const scroller = scrollRef.current;
    const pinned = pinnedRef.current;
    if (scroller === null || pinned === null) {
      return;
    }
    const measurement = virtualizer.measurementsCache[pinned.lastIndex];
    if (measurement === undefined) {
      return;
    }
    // The row wrapper carries a 16px transparent spacer above the 44px-ish
    // header; sticky top -16px keeps the header flush. Viewport y of the
    // file's bottom = its virtual end − scroll (the pane has no top padding).
    const spacer = 16;
    const headerHeight = pinned.el.offsetHeight - spacer;
    const fileBottom = measurement.end - scroller.scrollTop;
    const push = Math.min(0, fileBottom - headerHeight);
    pinned.el.style.top = `${-spacer + push}px`;
  }, [virtualizer]);
  useEffect(() => {
    const scroller = scrollRef.current;
    if (scroller === null) {
      return;
    }
    scroller.addEventListener("scroll", updatePinnedPush, { passive: true });
    return () => scroller.removeEventListener("scroll", updatePinnedPush);
  }, [updatePinnedPush]);
  // Re-apply after every render: the pinned row, its file's measured end,
  // or the row model may have changed without a scroll event.
  useEffect(() => {
    updatePinnedPush();
  });

  const langs = useMemo(
    () => summary.files.map((file) => detectLang(file.path)),
    [summary.files],
  );

  // Lazily fetch hunks for expanded files whose rows are in the viewport.
  // Runs after every render; the guards keep it a cheap no-op once loaded.
  // Preview rows fetch the full new-side document instead of hunks (outside
  // the diff-load concurrency budget — a content read is a plain file read).
  useEffect(() => {
    for (const item of items) {
      const row = rows[item.index];
      if (row.kind === "preview") {
        const file = summary.files[row.fi];
        const state = states.get(file.path);
        if (state === undefined) {
          continue;
        }
        if (state.fileContent === null && state.previewError === null) {
          loadFileContent(file);
        }
        // Change markers intersect the hunks with the rendered blocks, and
        // the block click-to-comment jump needs a hunk to land the line
        // selection in, so the preview wants the diff too. Same guard/
        // budget rules as source view; until it lands the document just
        // shows unmarked.
        if (
          previewWantsDiff(file, state) &&
          activeLoads.current < MAX_CONCURRENT_LOADS
        ) {
          loadFile(file);
        }
        continue;
      }
      if (activeLoads.current >= MAX_CONCURRENT_LOADS) {
        continue;
      }
      if (row.kind !== "file" && row.kind !== "skeleton") {
        continue;
      }
      const file = summary.files[row.fi];
      const state = states.get(file.path);
      if (
        state === undefined ||
        !state.expanded ||
        state.previewMode ||
        state.diff !== null ||
        state.error !== null
      ) {
        continue;
      }
      if (guardReason(file) !== null && !state.forceLoad) {
        continue;
      }
      loadFile(file);
    }
  });

  // Lazily tokenize hunks and revealed gap-context runs whose lines are in
  // the viewport. Same cadence as the fetch effect above; the requested-set
  // makes re-runs cheap no-ops.
  useEffect(() => {
    const request = (key: string, contents: string[], lang: string) => {
      highlightRequested.current.add(key);
      tokenizeLines(contents, lang)
        .then((tokens) => {
          if (tokens !== null) {
            setHighlights((prev) => new Map(prev).set(key, tokens));
          }
        })
        .catch(() => {
          // Tokenization failures keep the plain-text rendering.
        });
    };
    for (const item of items) {
      const row = rows[item.index];
      if (row.kind !== "line" && row.kind !== "hunk") {
        continue;
      }
      const lang = langs[row.fi];
      if (lang === null) {
        continue;
      }
      const file = summary.files[row.fi];
      const state = states.get(file.path);
      if (row.kind === "line" && row.ctx !== undefined) {
        const key = ctxKey(file, row.ctx);
        if (state === undefined || highlightRequested.current.has(key)) {
          continue;
        }
        const contents: string[] = [];
        for (let n = row.ctx.start; n <= row.ctx.end; n++) {
          contents.push(state.context.get(n) ?? "");
        }
        request(key, contents, lang);
        continue;
      }
      if (row.hi === undefined) {
        continue;
      }
      const key = hunkKey(file, row.hi);
      if (highlightRequested.current.has(key)) {
        continue;
      }
      const diff = state?.diff;
      if (diff === undefined || diff === null) {
        continue;
      }
      request(key, diff.hunks[row.hi].lines.map((line) => line.content), lang);
    }
  });

  const scrollToPath = useCallback(
    (path: string) => {
      const index = rows.findIndex(
        (row) => row.kind === "file" && summary.files[row.fi].path === path,
      );
      if (index >= 0) {
        virtualizer.scrollToIndex(index, { align: "start" });
      }
    },
    [rows, summary.files, virtualizer],
  );

  // Deferred scroll after a mark-reviewed collapse: waits for `rows` to
  // rebuild without the collapsed file's body so the header's new index
  // (and the shrunken offsets) are what gets scrolled to. An auto-flip
  // targets a specific source line the same way — its row only exists
  // once the rebuild has swapped the preview row for the hunks.
  useEffect(() => {
    const lineTarget = pendingScrollLine.current;
    if (lineTarget !== null) {
      pendingScrollLine.current = null;
      const index = rows.findIndex(
        (row) =>
          row.kind === "line" &&
          row.hi !== undefined &&
          summary.files[row.fi].path === lineTarget.path &&
          row.line.newLineno === lineTarget.line,
      );
      if (index >= 0) {
        virtualizer.scrollToIndex(index, { align: "center" });
      } else {
        scrollToPath(lineTarget.path);
      }
      return;
    }
    const path = pendingScrollPath.current;
    if (path !== null) {
      pendingScrollPath.current = null;
      scrollToPath(path);
    }
  }, [rows, scrollToPath, summary.files, virtualizer]);

  const moveCursor = useCallback(
    (delta: number) => {
      const files = summary.files;
      if (files.length === 0) {
        return;
      }
      const prev =
        cursorPathRef.current === null
          ? -1
          : files.findIndex((f) => f.path === cursorPathRef.current);
      // From nowhere (or a vanished file), j lands on the first file and k
      // on the last.
      const next =
        prev === -1
          ? delta > 0
            ? 0
            : files.length - 1
          : Math.min(Math.max(prev + delta, 0), files.length - 1);
      const path = files[next].path;
      cursorPathRef.current = path;
      setCursorPath(path);
      scrollToPath(path);
    },
    [summary.files, scrollToPath],
  );

  // n/p position memory: the open thread the motion last landed on. A ref,
  // not state — nothing renders it, and the keydown handler needs the
  // latest value. A stale id (thread resolved, file collapsed) just makes
  // the next step re-enter at the first/last target.
  const lastCommentIdRef = useRef<number | null>(null);
  const visibleThreads = useMemo(() => commentTargets(rows), [rows]);

  const moveCommentCursor = useCallback(
    (delta: 1 | -1) => {
      const target = nextCommentTarget(
        visibleThreads,
        lastCommentIdRef.current,
        delta,
      );
      if (target !== null) {
        lastCommentIdRef.current = target.id;
        virtualizer.scrollToIndex(target.rowIndex, { align: "center" });
      }
    },
    [visibleThreads, virtualizer],
  );

  // J/K move the file cursor like j/k, but only between unviewed files.
  const moveCursorUnviewed = useCallback(
    (delta: 1 | -1) => {
      const path = nextUnviewedPath(
        summary.files,
        reviewStates,
        cursorPathRef.current,
        delta,
      );
      if (path !== null) {
        cursorPathRef.current = path;
        setCursorPath(path);
        scrollToPath(path);
      }
    },
    [summary.files, reviewStates, scrollToPath],
  );

  // `c` comments on the current line selection if there is one, else on the
  // file the keyboard cursor sits on. On a file showing the rendered
  // preview it auto-flips to source first, targeting the first changed
  // line — commenting is a source-view activity.
  const composeAtCursor = useCallback(() => {
    const sel = selectionRef.current;
    if (sel !== null) {
      setComposer({
        level: "line",
        path: sel.path,
        side: sel.side,
        startLine: sel.start,
        endLine: sel.end,
      });
      return;
    }
    const path = cursorPathRef.current;
    if (path === null) {
      return;
    }
    const state = statesRef.current.get(path);
    if (state !== undefined && state.previewMode) {
      const line =
        state.diff !== null ? firstChangedLine(markersFor(state.diff)) : null;
      if (line !== null) {
        jumpToSource(path, line);
        return;
      }
      updateState(path, (s) => ({ ...s, previewMode: false }));
      pendingScrollPath.current = path;
    }
    addFileComment(path);
  }, [addFileComment, jumpToSource, updateState]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) {
        return;
      }
      // Never hijack typing: composers, branch selects, future inputs.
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
      // The archive browser and the `?` cheat sheet overlay the diff;
      // don't scroll behind them.
      if (
        document.querySelector(".archive-overlay, .shortcut-help") !== null
      ) {
        return;
      }
      if (e.key === "j") {
        e.preventDefault();
        moveCursor(1);
      } else if (e.key === "k") {
        e.preventDefault();
        moveCursor(-1);
      } else if (e.key === "J") {
        e.preventDefault();
        moveCursorUnviewed(1);
      } else if (e.key === "K") {
        e.preventDefault();
        moveCursorUnviewed(-1);
      } else if (e.key === "n") {
        e.preventDefault();
        moveCommentCursor(1);
      } else if (e.key === "p") {
        e.preventDefault();
        moveCommentCursor(-1);
      } else if (e.key === "c") {
        e.preventDefault();
        composeAtCursor();
      } else if (e.key === "v") {
        e.preventDefault();
        const path = cursorPathRef.current;
        if (path !== null) {
          onToggleReviewed(path);
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    moveCursor,
    moveCursorUnviewed,
    moveCommentCursor,
    composeAtCursor,
    onToggleReviewed,
  ]);

  useEffect(() => {
    if (scrollTarget === null) {
      return;
    }
    // Navigating to a file is a request to read it: re-expand a card that
    // reviewed-ness collapsed, without touching the mark itself (same
    // peek-not-unmark contract as the caret).
    updateState(scrollTarget.path, (s) =>
      s.expanded ? s : { ...s, expanded: true },
    );
    const index = rows.findIndex(
      (row) =>
        row.kind === "file" &&
        summary.files[row.fi].path === scrollTarget.path,
    );
    if (index >= 0) {
      virtualizer.scrollToIndex(index, { align: "start" });
    }
    // Keyed to the nonce alone: only a click should scroll, not row-model
    // changes.
  }, [scrollTarget?.nonce]);

  return (
    <div className="diff-scroll" ref={scrollRef}>
      <div ref={topRef}>{topContent}</div>
      <div
        className="diff-virtual"
        style={{ height: virtualizer.getTotalSize() }}
      >
        {items.map((item) => {
          const isPinned = item.index === activeStickyIndex.current;
          return (
          <div
            key={item.key}
            data-index={item.index}
            ref={(el) => {
              virtualizer.measureElement(el);
              if (isPinned) {
                pinnedRef.current =
                  el === null ? null : { el, lastIndex: pinnedLastIndex };
              } else if (el !== null && el.style.top !== "") {
                // React doesn't know about the imperative push-out offset;
                // clear it when a row stops being the pinned header.
                el.style.top = "";
              }
            }}
            className={isPinned ? "diff-row diff-row-pinned" : "diff-row"}
            style={
              isPinned
                ? undefined
                : { transform: `translateY(${item.start - topHeight}px)` }
            }
          >
            <RowContent
              row={rows[item.index]}
              files={summary.files}
              states={states}
              highlights={highlights}
              cursorPath={cursorPath}
              selection={selection}
              composer={composer}
              editingId={editingId}
              drafts={drafts.current}
              replies={replies}
              anchorStatuses={anchorStatuses}
              reviewStates={reviewStates}
              onToggle={toggleFile}
              onTogglePreview={togglePreview}
              onJumpToSource={jumpToSource}
              onToggleReviewed={onToggleReviewed}
              onLoad={forceLoadFile}
              onCopyPath={copyPath}
              onExpand={expandGap}
              onGutterDown={gutterDown}
              onRowEnter={rowEnter}
              oldSideLocked={narrowed}
              onAddFileComment={addFileComment}
              onStartReply={startReply}
              onComposerSubmit={submitComposer}
              onComposerCancel={cancelComposer}
              rangeControls={coarse && selection !== null}
              rangeClamped={rangeClamped}
              onNudgeRange={nudgeComposerRange}
              onEditStart={setEditingId}
              onEditCancel={cancelEdit}
              onSaveComment={saveComment}
              onDeleteComment={onDeleteComment}
              onSetCommentState={onSetCommentState}
            />
          </div>
          );
        })}
        {pickBar !== null && (
          <div
            className="touch-line-bar"
            role="toolbar"
            aria-label={`Line ${touchPick?.line}`}
            style={{ top: pickBar.top }}
            ref={(el) => {
              // Float just under the line itself, not under its row's threads.
              const line = el?.parentElement?.querySelector<HTMLElement>(
                `.diff-row[data-index="${pickBar.index}"] .diff-line`,
              );
              if (el && line) el.style.top = `${pickBar.top + line.offsetHeight}px`;
            }}
          >
            <button type="button" className="composer-submit" onClick={pickedLineComment}>
              Comment
            </button>
            <button
              type="button"
              className="composer-cancel"
              onClick={() =>
                setTouchPick((pick) => (pick === null ? null : { ...pick, mode: "range" }))
              }
            >
              Select range
            </button>
          </div>
        )}
      </div>
      {pickActive && touchPick?.mode === "range" && (
        <div className="touch-range-hint" role="status">
          <span>
            Line {touchPick.line} selected. Tap the end line to set the range.
          </span>
          <button
            type="button"
            className="composer-cancel"
            onClick={() => {
              setTouchPick(null);
              applySelection(null);
            }}
          >
            Cancel
          </button>
        </div>
      )}
      {toast !== null && <Toast {...toast} />}
    </div>
  );
}

interface RowContentProps {
  row: Row;
  files: FileSummary[];
  states: ReadonlyMap<string, FileViewState>;
  highlights: ReadonlyMap<string, LineTokens[]>;
  cursorPath: string | null;
  selection: LineSelection | null;
  composer: ComposerLocation | null;
  editingId: number | null;
  drafts: DraftStore;
  replies: RepliesByRoot;
  anchorStatuses: ReadonlyMap<number, AnchorStatus>;
  reviewStates: ReadonlyMap<string, FileReviewState>;
  onToggle: (path: string) => void;
  onTogglePreview: (path: string) => void;
  onJumpToSource: (path: string, newLine: number) => void;
  onToggleReviewed: (path: string) => void;
  onLoad: (path: string) => void;
  onCopyPath: (path: string, absolute: boolean) => void;
  onExpand: (path: string, gi: number, direction: ExpandDirection) => void;
  onGutterDown: (path: string, hi: number, line: DiffLine, shiftKey: boolean) => void;
  onRowEnter: (path: string, hi: number, line: DiffLine) => void;
  /** Removed lines take no comments (narrowed view). */
  oldSideLocked: boolean;
  onAddFileComment: (path: string) => void;
  onStartReply: (path: string, rootId: number) => void;
  onComposerSubmit: (body: string) => Promise<void>;
  onComposerCancel: () => void;
  /** Touch: the line composer shows its range with ↑/↓ end controls. */
  rangeControls: boolean;
  rangeClamped: boolean;
  onNudgeRange: (edge: "start" | "end", delta: number) => void;
  onEditStart: (id: number) => void;
  onEditCancel: () => void;
  onSaveComment: (id: number, body: string, expectedUpdatedAt?: string) => Promise<void>;
  onDeleteComment: (id: number) => Promise<void>;
  onSetCommentState: (id: number, state: CommentState) => Promise<void>;
}

/**
 * Memoized so scrolling — which only moves wrapper transforms — never
 * re-renders row subtrees; row objects and every handler are stable across
 * scroll frames. Interaction state (selection, composer, editing) does
 * re-render the visible rows, which is fine — those are user-paced events.
 */
const RowContent = memo(function RowContent({
  row,
  files,
  states,
  highlights,
  cursorPath,
  selection,
  composer,
  editingId,
  drafts,
  replies,
  anchorStatuses,
  reviewStates,
  onToggle,
  onTogglePreview,
  onJumpToSource,
  onToggleReviewed,
  onLoad,
  onCopyPath,
  onExpand,
  onGutterDown,
  onRowEnter,
  oldSideLocked,
  onAddFileComment,
  onStartReply,
  onComposerSubmit,
  onComposerCancel,
  rangeControls,
  rangeClamped,
  onNudgeRange,
  onEditStart,
  onEditCancel,
  onSaveComment,
  onDeleteComment,
  onSetCommentState,
}: RowContentProps) {
  const path = files[row.fi].path;
  switch (row.kind) {
    case "file":
      return (
        <FileHeaderRow
          file={files[row.fi]}
          expanded={states.get(path)?.expanded ?? true}
          focused={cursorPath === path}
          reviewState={reviewStates.get(path)}
          previewEligible={previewEligible(files[row.fi])}
          previewMode={states.get(path)?.previewMode ?? false}
          onToggle={() => onToggle(path)}
          onTogglePreview={() => onTogglePreview(path)}
          onToggleReviewed={() => onToggleReviewed(path)}
          onAddComment={() => onAddFileComment(path)}
          onCopyPath={(absolute) => onCopyPath(path, absolute)}
        />
      );
    case "notice":
      return (
        <GuardNoticeRow
          file={files[row.fi]}
          reason={row.reason}
          onLoad={() => onLoad(path)}
        />
      );
    case "skeleton":
      return (
        <div className="diff-skeleton" style={{ height: row.height }}>
          Loading diff…
        </div>
      );
    case "error":
      return <div className="diff-file-error">{row.message}</div>;
    case "empty":
      return (
        <div className="diff-file-empty">
          {row.whitespaceHidden
            ? "Only whitespace changes hidden."
            : "No content changes."}
        </div>
      );
    case "hiddenComments":
      return (
        <div className="diff-hidden-comments">
          {row.count} {row.count === 1 ? "comment" : "comments"}{" "}
          {row.reason === "range"
            ? "not shown in this range — show all changes to view."
            : "on hidden lines — show whitespace to view."}
        </div>
      );
    case "hunk":
      return <div className="hunk-header">{row.header}</div>;
    case "preview": {
      const state = states.get(path);
      if (state?.previewError != null) {
        return <div className="diff-file-error">{state.previewError}</div>;
      }
      if (state?.fileContent == null) {
        return (
          <div className="diff-skeleton" style={{ height: 96 }}>
            Rendering preview…
          </div>
        );
      }
      // Added files render without bars — everything is new, bars are
      // noise — but still annotate every block as a comment target (the
      // new side is the document; no diff needed). A still-loading (or
      // guarded) diff renders clean too; the markers pop in when the
      // hunks land. markersFor caches per diff object, so the preview's
      // memo only breaks when the content identity does.
      const added = files[row.fi].status === "added";
      const markers =
        added || state.diff === null ? null : markersFor(state.diff);
      return (
        <MarkdownPreview
          content={state.fileContent}
          path={path}
          markers={markers}
          addedFile={added}
          onJumpToSource={onJumpToSource}
        />
      );
    }
    case "line": {
      const selected =
        selection !== null &&
        row.hi !== undefined &&
        selection.path === path &&
        selection.hi === row.hi &&
        lineSide(row.line) === selection.side &&
        lineNumber(row.line) >= selection.start &&
        lineNumber(row.line) <= selection.end;
      const tokens =
        row.hi !== undefined && row.li !== undefined
          ? highlights.get(hunkKey(files[row.fi], row.hi))?.[row.li]
          : row.ctx !== undefined && row.line.newLineno !== null
            ? highlights.get(ctxKey(files[row.fi], row.ctx))?.[
                row.line.newLineno - row.ctx.start
              ]
            : undefined;
      return (
        <LineRow
          line={row.line}
          path={path}
          hi={
            oldSideLocked && row.line.kind === "deletion" ? undefined : row.hi
          }
          tokens={tokens}
          selected={selected}
          onGutterDown={onGutterDown}
          onRowEnter={onRowEnter}
        />
      );
    }
    case "comment": {
      const isReply = row.comment.parentId !== null;
      // Only thread roots carry an anchor status; replies inherit their
      // root's context and render untagged below it.
      const orphaned = anchorStatuses.get(row.comment.id) === "orphaned";
      return (
        <div className="inline-comment">
          {orphaned && <OrphanOrigin comment={row.comment} showPath={false} />}
          <CommentCard
            comment={row.comment}
            editing={editingId === row.comment.id}
            drafts={drafts}
            codeChanged={anchorStatuses.get(row.comment.id) === "changed"}
            orphaned={orphaned}
            replyCount={isReply ? 0 : (replies.get(row.comment.id)?.length ?? 0)}
            onEditStart={onEditStart}
            onEditCancel={onEditCancel}
            onSave={onSaveComment}
            onDelete={onDeleteComment}
            // Lifecycle lives on thread roots; replies expose none.
            onSetState={isReply ? undefined : onSetCommentState}
            onReply={
              !isReply && row.comment.state === "open"
                ? () => onStartReply(path, row.comment.id)
                : undefined
            }
          />
        </div>
      );
    }
    case "composer":
      return (
        <div
          className={`inline-comment${composer?.level === "reply" ? " reply-composer" : ""}`}
        >
          {rangeControls && composer?.level === "line" && (
            <RangeControls
              start={composer.startLine}
              end={composer.endLine}
              clamped={rangeClamped}
              onNudge={onNudgeRange}
            />
          )}
          <CommentComposer
            drafts={drafts}
            draftKey={
              composer?.level === "reply"
                ? replyDraftKey(composer.rootId)
                : "new"
            }
            placeholder={
              composer?.level === "reply"
                ? `Reply to C${composer.rootId}…`
                : composer?.level === "file"
                  ? `Comment on ${files[row.fi].path}…`
                  : "Comment on the selected lines…"
            }
            submitLabel={composer?.level === "reply" ? "Reply" : undefined}
            onSubmit={onComposerSubmit}
            onCancel={onComposerCancel}
          />
        </div>
      );
    case "expand":
      return (
        <ExpandRow
          hidden={row.hidden}
          growTop={row.growTop}
          growBottom={row.growBottom}
          onExpand={(direction) => onExpand(path, row.gi, direction)}
        />
      );
  }
});

/** "Lines 30–42" with ↑/↓ for each end, above a touch line composer. */
function RangeControls({
  start,
  end,
  clamped,
  onNudge,
}: {
  start: number;
  end: number;
  clamped: boolean;
  onNudge: (edge: "start" | "end", delta: number) => void;
}) {
  const nudge = (edge: "start" | "end", delta: number, label: string) => (
    <button
      type="button"
      className="range-nudge"
      aria-label={label}
      onClick={() => onNudge(edge, delta)}
    >
      {delta < 0 ? "↑" : "↓"}
    </button>
  );
  return (
    <div className="range-controls" role="group" aria-label="Comment range">
      <span className="range-label">
        {start === end ? `Line ${start}` : `Lines ${start}–${end}`}
      </span>
      <span className="range-edge">
        Start
        {nudge("start", -1, "Move start up a line")}
        {nudge("start", 1, "Move start down a line")}
      </span>
      <span className="range-edge">
        End
        {nudge("end", -1, "Move end up a line")}
        {nudge("end", 1, "Move end down a line")}
      </span>
      {clamped && (
        <span className="range-note">A comment's lines stay within one hunk.</span>
      )}
    </div>
  );
}

function FileHeaderRow({
  file,
  expanded,
  focused,
  reviewState,
  previewEligible,
  previewMode,
  onToggle,
  onTogglePreview,
  onToggleReviewed,
  onAddComment,
  onCopyPath,
}: {
  file: FileSummary;
  expanded: boolean;
  /** The keyboard cursor (j/k) sits on this file. */
  focused: boolean;
  reviewState: FileReviewState | undefined;
  /** Markdown document with a new side: show the source/rich toggle. */
  previewEligible: boolean;
  previewMode: boolean;
  onToggle: () => void;
  onTogglePreview: () => void;
  onToggleReviewed: () => void;
  onAddComment: () => void;
  /** Double-click on the file name copies its path; ⌥ for absolute. */
  onCopyPath: (absolute: boolean) => void;
}) {
  return (
    <div
      className={`diff-file-header${focused ? " diff-file-header-focused" : ""}`}
    >
      <button
        type="button"
        className="file-toggle"
        aria-expanded={expanded}
        aria-label={expanded ? "Collapse file" : "Expand file"}
        onClick={onToggle}
      >
        <Chevron expanded={expanded} />
      </button>
      <span
        className={`status-badge status-${file.status}`}
        title={file.status}
      >
        {STATUS_LABELS[file.status]}
      </span>
      <span
        className="file-path"
        title={`${file.path}\nDouble-click to copy the path (⌥ for absolute)`}
        onDoubleClick={(event) => onCopyPath(event.altKey)}
      >
        {file.oldPath !== null && (
          <>
            <span className="file-old-path">{file.oldPath}</span>
            <span className="file-rename-arrow" aria-hidden="true">
              {" → "}
            </span>
          </>
        )}
        {file.path}
      </span>
      {reviewState === "changed" && (
        <span
          className="changed-badge"
          title="This file changed since you marked it reviewed"
        >
          Changed since review
        </span>
      )}
      {previewEligible && (
        <div className="view-toggle" role="radiogroup" aria-label="File view">
          <button
            type="button"
            role="radio"
            aria-checked={!previewMode}
            className={`view-option${previewMode ? "" : " selected"}`}
            title="Show the source diff"
            onClick={() => {
              if (previewMode) {
                onTogglePreview();
              }
            }}
          >
            <span className="view-option-source" aria-hidden="true">
              {"<>"}
            </span>
          </button>
          <button
            type="button"
            role="radio"
            aria-checked={previewMode}
            className={`view-option${previewMode ? " selected" : ""}`}
            title="Show the rendered document"
            onClick={() => {
              if (!previewMode) {
                onTogglePreview();
              }
            }}
          >
            <PageIcon />
          </button>
        </div>
      )}
      <button
        type="button"
        className="add-comment-button"
        title={`Comment on ${file.path}`}
        aria-label={`Comment on ${file.path}`}
        onClick={onAddComment}
      >
        +<span className="button-label"> Add comment</span>
      </button>
      {file.binary ? (
        <span className="file-counts file-binary">BIN</span>
      ) : (
        <span className="file-counts">
          <span className="count-added">+{file.additions}</span>
          <span className="count-deleted">−{file.deletions}</span>
        </span>
      )}
      <label className="reviewed-toggle" title="Mark this file as reviewed (v)">
        <input
          type="checkbox"
          aria-label="Viewed"
          checked={reviewState === "reviewed"}
          onChange={(e) => {
            // Blur so the window keydown handler (which ignores INPUT
            // targets) keeps serving j/k/c/v after a mouse toggle.
            e.currentTarget.blur();
            onToggleReviewed();
          }}
        />
        <span className="button-label">Viewed</span>
      </label>
    </div>
  );
}

/** Page-with-fold glyph for the rich side of the view toggle; a stroked
 * SVG for the same reason as Chevron (no icon set, crisp at 12px). */
function PageIcon() {
  return (
    <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
      <path
        d="M3 1.25 h4 L9.25 3.5 v7.25 h-6.25 z"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.2"
        strokeLinejoin="round"
      />
      <path
        d="M7 1.25 V3.5 h2.25"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.1"
        strokeLinejoin="round"
      />
      <path
        d="M4.75 6.25 h2.75 M4.75 8.25 h2.75"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.1"
        strokeLinecap="round"
      />
    </svg>
  );
}

function GuardNoticeRow({
  file,
  reason,
  onLoad,
}: {
  file: FileSummary;
  reason: GuardReason;
  onLoad: () => void;
}) {
  if (reason === "binary") {
    return <div className="diff-notice">Binary file — no text diff.</div>;
  }
  const label =
    reason === "oversize"
      ? `Large diff: ${(file.additions + file.deletions).toLocaleString()} changed lines.`
      : "Lockfile / generated file — hidden by default.";
  return (
    <div className="diff-notice">
      <span>{label}</span>
      <button type="button" className="load-diff-button" onClick={onLoad}>
        Load diff
      </button>
    </div>
  );
}

function LineRow({
  line,
  path,
  hi,
  tokens,
  selected,
  onGutterDown,
  onRowEnter,
}: {
  line: DiffLine;
  path: string;
  /** Absent for lines that take no comments: expanded gap context, and
   * removed lines in a narrowed view. */
  hi: number | undefined;
  /** Syntax tokens for this line; absent until its hunk is tokenized. */
  tokens: LineTokens | undefined;
  selected: boolean;
  onGutterDown: (path: string, hi: number, line: DiffLine, shiftKey: boolean) => void;
  onRowEnter: (path: string, hi: number, line: DiffLine) => void;
}) {
  const commentable = hi !== undefined;
  const gutterProps = commentable
    ? {
        className: "lineno lineno-commentable",
        onMouseDown: (e: React.MouseEvent) => {
          if (e.button === 0) {
            // Keep the drag from starting a text selection.
            e.preventDefault();
            onGutterDown(path, hi, line, e.shiftKey);
          }
        },
      }
    : { className: "lineno" };
  return (
    <div
      className={`diff-line diff-line-${line.kind}${selected ? " diff-line-selected" : ""}`}
      onMouseEnter={commentable ? () => onRowEnter(path, hi, line) : undefined}
    >
      {/* lineno-old/-new let the phone layout keep just one column. */}
      <span {...gutterProps} className={`${gutterProps.className} lineno-old`}>
        {line.oldLineno ?? ""}
      </span>
      <span {...gutterProps} className={`${gutterProps.className} lineno-new`}>
        {line.newLineno ?? ""}
      </span>
      <span className="line-sign" aria-hidden="true">
        {line.kind === "addition" ? "+" : line.kind === "deletion" ? "−" : ""}
      </span>
      <span className="line-content">
        {segmentLine(line, tokens).map((seg, i) => (
          <span
            key={i}
            className={seg.changed ? "intraline-changed" : undefined}
            style={seg.style as CSSProperties}
          >
            {seg.text}
          </span>
        ))}
      </span>
    </div>
  );
}

function ExpandRow({
  hidden,
  growTop,
  growBottom,
  onExpand,
}: {
  hidden: number;
  growTop: boolean;
  growBottom: boolean;
  onExpand: (direction: ExpandDirection) => void;
}) {
  if (hidden <= CONTEXT_CHUNK) {
    return (
      <div className="expand-row">
        <button type="button" onClick={() => onExpand("all")}>
          ↕ Expand {hidden} hidden {hidden === 1 ? "line" : "lines"}
        </button>
      </div>
    );
  }
  return (
    <div className="expand-row">
      {growTop && (
        <button
          type="button"
          title="Show the next 20 lines below the hunk above"
          onClick={() => onExpand("top")}
        >
          ↓ Show {CONTEXT_CHUNK}
        </button>
      )}
      <span className="expand-hidden-count">
        {hidden.toLocaleString()} unchanged lines
      </span>
      {growBottom && (
        <button
          type="button"
          title="Show the previous 20 lines above the hunk below"
          onClick={() => onExpand("bottom")}
        >
          ↑ Show {CONTEXT_CHUNK}
        </button>
      )}
      <button type="button" onClick={() => onExpand("all")}>
        Expand all
      </button>
    </div>
  );
}
