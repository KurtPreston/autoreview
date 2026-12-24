import type { Comment, Thread } from "./forge.ts";
import { readMarker, type Marker } from "./markers.ts";
import type { Decision } from "./schemas.ts";

/**
 * Where a thread stands, read from who spoke last:
 *
 * - `fix`: the fixer's turn, after our reviewer, a person or another bot.
 * - `verify`: the reviewer's turn, after the fixer answered.
 * - `deferred`: left to the author since anyone else last spoke and not accepted since.
 * - `waiting`: our reviewer accepted an answer or later commit in a thread a person opened, for them to resolve.
 */
export type Status = "resolved" | "deferred" | "fix" | "verify" | "waiting";

/** Classify a thread by its markers. */
export function status(thread: Thread): Status {
  if (thread.resolved) {
    return "resolved";
  }

  // Anyone else speaking last asks the fixer for an answer, even after a deferral
  const markers = thread.comments.map((comment) => readMarker(comment.body));
  const last = markers.at(-1);
  if (!last) {
    return "fix";
  }

  if (accepted(last)) {
    return "waiting";
  }
  if (deferredNow(thread)) {
    return "deferred";
  }
  return last.role === "reviewer" ? "fix" : "verify";
}

/** Whether a thread is still deferred since anyone else last spoke or the reviewer accepted it. */
export function deferredNow(thread: Thread): boolean {
  const markers = thread.comments.map((comment) => readMarker(comment.body));
  const since = markers.slice(
    markers.findLastIndex((marker) => marker === undefined || accepted(marker)) + 1,
  );
  return since.some((marker) => marker?.deferred);
}

/** Whether a comment is from a person rather than a bot, autoreview, or marked automation. */
export function isHuman(comment: Comment): boolean {
  const login = comment.author.toLowerCase();
  return (
    !comment.bot &&
    login !== "ghost" &&
    !login.endsWith("[bot]") &&
    !readMarker(comment.body) &&
    !/^\s*(?:#{1,6}\s+)?🤖/u.test(comment.body)
  );
}

/** Whether our reviewer posted a finding in this thread that it hasn't accepted since. */
export function openFinding(thread: Thread): boolean {
  const markers = thread.comments.map((comment) => readMarker(comment.body));
  const since = markers.slice(markers.findLastIndex(accepted) + 1);
  return since.some((marker) => marker?.role === "reviewer" && marker.kind === "finding");
}

function accepted(marker: Marker | undefined): boolean {
  return marker?.role === "reviewer" && marker.kind === "verdict" && marker.value === "resolved";
}

/** Who opened a thread: our reviewer, another bot, or a person. */
export function opener(thread: Thread): "ours" | "bot" | "person" {
  const [first] = thread.comments;
  if (readMarker(first.body)?.role === "reviewer") {
    return "ours";
  }
  return isHuman(first) ? "person" : "bot";
}

/** The latest comment from a person, not a bot nor autoreview, if any. */
export function latestPerson(thread: Thread): Comment | undefined {
  return thread.comments.findLast(isHuman);
}

/**
 * The judgement call that settled a resolved thread, unless a person has replied since,
 * which marks it reviewed.
 */
export function openDecision(thread: Thread): Decision | undefined {
  const markers = thread.comments.map((comment) => readMarker(comment.body));
  const index = markers.findLastIndex((marker) => marker?.decision);
  if (index === -1 || thread.comments.slice(index + 1).some(isHuman)) {
    return undefined;
  }
  return markers[index]?.decision;
}
