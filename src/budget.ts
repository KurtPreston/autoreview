/** Budget only agent work and checks. Publishing, reporting and cleanup need to finish. */
export function timeBudget(options: {
  fixMinutes?: string;
  workMinutes?: string;
  startedAt?: string;
}): { fixCutoff?: AbortSignal; workCutoff?: AbortSignal } {
  if (options.fixMinutes === undefined && options.workMinutes === undefined) {
    return {};
  }

  // Node's timers use signed 32-bit millisecond delays.
  const fix = Number(options.fixMinutes);
  const work = Number(options.workMinutes);
  if (
    !Number.isInteger(fix) ||
    !Number.isInteger(work) ||
    fix <= 0 ||
    fix >= work ||
    work > 35791
  ) {
    throw new Error(
      "fix-minutes and work-minutes must be whole minutes with 0 < fix-minutes < work-minutes <= 35791",
    );
  }

  // The action starts its clock before installing tools. Local runs start here.
  const now = Date.now();
  const start = options.startedAt === undefined ? now : Number(options.startedAt) * 1000;
  if (!Number.isSafeInteger(start) || start <= 0 || start > now) {
    throw new Error("Invalid time budget start");
  }
  const cutoff = (minutes: number) => {
    const remaining = start + minutes * 60_000 - now;
    return remaining > 0 ? AbortSignal.timeout(remaining) : AbortSignal.abort();
  };
  return { fixCutoff: cutoff(fix), workCutoff: cutoff(work) };
}
