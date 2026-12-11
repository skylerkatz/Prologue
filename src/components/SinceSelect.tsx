import { useEffect, useMemo, useRef, useState } from "react";
import type { BranchCommit } from "../types";

interface SinceSelectProps {
  /** The commit the view is narrowed to, or null for the whole branch. */
  value: string | null;
  /** The branch's own commits, newest first; null while loading. */
  commits: readonly BranchCommit[] | null;
  /** The branch commit your newest comment was written at, if it is still
   * on the branch. */
  lastReview: string | null;
  onChange: (sha: string | null) => void;
}

interface Option {
  key: string;
  sha: string | null;
  label: string;
  detail: string;
  title: string;
}

export const shortSha = (sha: string): string => sha.slice(0, 7);

/** "just now", "5m ago", "3h ago", "2d ago", then a date. */
export function timeAgo(seconds: number, now = Date.now() / 1000): string {
  const elapsed = Math.max(0, now - seconds);
  if (elapsed < 60) {
    return "just now";
  }
  if (elapsed < 3600) {
    return `${Math.floor(elapsed / 60)}m ago`;
  }
  if (elapsed < 86400) {
    return `${Math.floor(elapsed / 3600)}h ago`;
  }
  if (elapsed < 30 * 86400) {
    return `${Math.floor(elapsed / 86400)}d ago`;
  }
  return new Date(seconds * 1000).toLocaleDateString();
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/**
 * Narrows the review to the changes after one commit on the branch.
 * "Since last review" and "All changes" sit at the top; every branch commit
 * follows, newest first, behind the same filter box as the branch picker.
 * ↑/↓ move, ↩ picks, Esc closes.
 */
export function SinceSelect({
  value,
  commits,
  lastReview,
  onChange,
}: SinceSelectProps) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [highlight, setHighlight] = useState(0);
  const rootRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  const options = useMemo(() => {
    const list = commits ?? [];
    const needle = query.trim().toLowerCase();
    const result: Option[] = [];
    if (needle === "") {
      if (lastReview !== null) {
        const newer = list.findIndex((c) => c.sha === lastReview);
        result.push({
          key: "last",
          sha: lastReview,
          label: "Since last review",
          detail: `${shortSha(lastReview)} · ${
            newer === 0 ? "no new commits" : `${plural(newer, "new commit")}`
          }`,
          title: `Changes after ${shortSha(lastReview)}, where you last commented`,
        });
      }
      result.push({
        key: "all",
        sha: null,
        label: "All changes",
        detail: `whole branch · ${plural(list.length, "commit")}`,
        title: "Every change on the branch since it left the base",
      });
    }
    for (const c of list) {
      if (
        needle !== "" &&
        !c.summary.toLowerCase().includes(needle) &&
        !c.author.toLowerCase().includes(needle) &&
        !c.sha.startsWith(needle)
      ) {
        continue;
      }
      result.push({
        key: c.sha,
        sha: c.sha,
        label: c.summary || "(no message)",
        detail: `${shortSha(c.sha)} · ${c.author} · ${timeAgo(c.time)}`,
        title: `Changes after ${shortSha(c.sha)}: ${c.summary}`,
      });
    }
    return result;
  }, [commits, lastReview, query]);

  useEffect(() => {
    if (!open) {
      return;
    }
    const closeOnOutsideClick = (e: MouseEvent) => {
      if (
        rootRef.current !== null &&
        !rootRef.current.contains(e.target as Node)
      ) {
        setOpen(false);
      }
    };
    document.addEventListener("mousedown", closeOnOutsideClick);
    return () => document.removeEventListener("mousedown", closeOnOutsideClick);
  }, [open]);

  useEffect(() => {
    if (open) {
      inputRef.current?.focus();
    }
  }, [open]);

  useEffect(() => {
    listRef.current?.children[highlight]?.scrollIntoView({ block: "nearest" });
  }, [highlight, options]);

  const isCurrent = (o: Option) => o.sha === value;

  const openMenu = () => {
    setQuery("");
    setHighlight(0);
    setOpen(true);
  };

  const pick = (sha: string | null) => {
    setOpen(false);
    buttonRef.current?.focus();
    if (sha !== value) {
      onChange(sha);
    }
  };

  const onInputKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setHighlight((h) => Math.min(h + 1, options.length - 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setHighlight((h) => Math.max(h - 1, 0));
    } else if (e.key === "Enter") {
      e.preventDefault();
      const option = options[highlight];
      if (option !== undefined) {
        pick(option.sha);
      }
    } else if (e.key === "Escape") {
      e.preventDefault();
      // Keep Esc local to the menu (the archive overlay also closes on Esc).
      e.stopPropagation();
      setOpen(false);
      buttonRef.current?.focus();
    }
  };

  const triggerLabel =
    value === null
      ? "All changes"
      : value === lastReview
        ? "Since last review"
        : `Since ${shortSha(value)}`;
  const selected = commits?.find((c) => c.sha === value);

  return (
    <div className="branch-select since-select" ref={rootRef}>
      <button
        type="button"
        ref={buttonRef}
        className={
          value === null
            ? "branch-select-button"
            : "branch-select-button since-active"
        }
        title={
          value === null
            ? "Showing every change on the branch"
            : `Showing changes after ${shortSha(value)}${
                selected ? `: ${selected.summary}` : ""
              }`
        }
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={() => (open ? setOpen(false) : openMenu())}
      >
        <span className="branch-select-value">{triggerLabel}</span>
        <span aria-hidden="true">▾</span>
      </button>
      {value !== null && (
        <button
          type="button"
          className="since-clear"
          aria-label="Show all changes"
          title="Show all changes"
          onClick={() => pick(null)}
        >
          ✕
        </button>
      )}
      {open && (
        <div className="branch-select-menu since-select-menu">
          <input
            ref={inputRef}
            type="text"
            className="branch-select-filter"
            placeholder="Filter commits…"
            value={query}
            onChange={(e) => {
              setQuery(e.currentTarget.value);
              setHighlight(0);
            }}
            onKeyDown={onInputKeyDown}
          />
          <div className="branch-select-list" role="listbox" ref={listRef}>
            {options.map((o, i) => (
              <button
                key={o.key}
                type="button"
                role="option"
                aria-selected={isCurrent(o)}
                className={[
                  "branch-select-option",
                  "since-option",
                  o.sha === null || o.key === "last" ? "pinned" : "",
                  isCurrent(o) ? "current" : "",
                  i === highlight ? "highlighted" : "",
                ]
                  .filter(Boolean)
                  .join(" ")}
                title={o.title}
                onMouseEnter={() => setHighlight(i)}
                onClick={() => pick(o.sha)}
              >
                <span className="since-option-label">{o.label}</span>
                <span className="since-option-detail">{o.detail}</span>
              </button>
            ))}
            {commits === null && (
              <p className="branch-select-empty">Loading commits…</p>
            )}
            {commits !== null && options.length === 0 && (
              <p className="branch-select-empty">No commits match.</p>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
