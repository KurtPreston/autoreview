/**
 * Hidden state in comment bodies. Every comment autoreview posts ends with a
 * marker, so a run can rebuild where the deliberation stands from the forge alone.
 */

import type { Decision } from "./schemas.ts";

export type Role = "reviewer" | "fixer";

export interface SummaryItem {
  kind: "thread" | "ci";
  commentId: number;
}

export interface Handoff {
  version: 1;
  pr: number;
  items: SummaryItem[];
}

export interface Marker {
  role: Role;
  /** What the comment is. */
  kind:
    | "finding"
    | "answer"
    | "verdict"
    | "review"
    | "summary"
    | "notes"
    | "notice"
    | "ci-fix"
    | "checkpoint";
  /** A finding's severity, an answer's action, or a verdict. */
  value?: string;
  /** Set when this comment hands the thread to the author. */
  deferred?: boolean;
  /** Set when this comment settles the thread with a judgement call for the author to review. */
  decision?: Decision;
  /** For reviews and summaries, and reasons for reopening: the head commit they cover. */
  head?: string;
  /** A checkpoint's published head may include fixes not yet verified. */
  reviewedHead?: string;
  /** Round still in progress at a checkpoint. */
  round?: number;
  /** Reviewer comment IDs from a partial verification that belong to the next round. */
  nextRound?: number[];
  /** The target branch covered by a review or summary. */
  baseRef?: string;
  /** Outstanding author work on a completed review. Older summaries omit it. */
  handoff?: Handoff;
  /** Outstanding resolved decisions on a completed review. Omitted when empty or on older summaries. */
  decisions?: SummaryItem[];
}

const PATTERN = /\n*<!-- autoreview (\{.*?\}) -->\s*$/s;

/** A comment body: a labelled header, the text, and the hidden marker. */
export function compose(header: string, text: string, marker: Marker): string {
  // Escape ">" so text in the marker can't close the HTML comment; JSON reads it back unchanged
  const json = JSON.stringify(marker).replaceAll(">", "\\u003e");
  return `🤖 ${header}\n\n${text.trim()}\n\n<!-- autoreview ${json} -->`;
}

/** The marker at the end of a comment, if autoreview posted it. */
export function readMarker(body: string): Marker | undefined {
  const match = PATTERN.exec(body);
  if (!match) {
    return undefined;
  }
  try {
    return JSON.parse(match[1]) as Marker;
  } catch {
    return undefined;
  }
}

/**
 * An autoreview comment's text without its header line and marker, for agents to read. Earlier
 * versions opened comments with a 🤖 notice line above the header, so every leading 🤖 line is
 * skipped; non-autoreview comments are returned untouched.
 */
export function plainText(body: string): string {
  if (!readMarker(body)) {
    return body.trim();
  }
  return body
    .replace(PATTERN, "")
    .replace(/^(🤖 [^\n]*\n+)+/, "")
    .trim();
}
