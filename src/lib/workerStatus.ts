/**
 * Worker status registry (#217).
 *
 * Tracks whether this instance is the elected worker leader and when each
 * named worker last completed a pass successfully. The data is intentionally
 * kept in memory — it reflects the state of this process only and resets on
 * restart, which is the correct behaviour for a liveness/progress signal.
 *
 * Workers call recordWorkerPass() after each successful tick and
 * recordWorkerFailure() when a tick fails.
 * index.ts calls setWorkerLeader() when the advisory lock is acquired or
 * released.
 */

export type WorkerName =
  | "retryPending"
  | "paymentReconciliation"
  | "eventListener"
  | "webhookOutbox"
  | "idempotencyCleanup"
  | "uploadTempSweep";

export interface WorkerInfo {
  /** ISO-8601 timestamp of the last completed pass, or null if never run. */
  lastSuccessAt: string | null;
  /** Number of consecutive failed ticks since the last success (or startup). */
  consecutiveFailures: number;
  /** ISO-8601 timestamp of the last failed tick, or null if never failed. */
  lastFailureAt: string | null;
}

let isLeader = false;
const workerLastSuccess = new Map<WorkerName, string>();
const workerConsecutiveFailures = new Map<WorkerName, number>();
const workerLastFailure = new Map<WorkerName, string>();

/** Called by index.ts when this instance acquires the advisory lock. */
export function setWorkerLeader(leader: boolean): void {
  isLeader = leader;
  if (!leader) {
    // Standby instances have no pass or failure history to report.
    workerLastSuccess.clear();
    workerConsecutiveFailures.clear();
    workerLastFailure.clear();
  }
}

/** Called by each worker after a successful tick/pass. */
export function recordWorkerPass(name: WorkerName): void {
  workerLastSuccess.set(name, new Date().toISOString());
  workerConsecutiveFailures.delete(name);
}

/** Called by each worker when a tick/pass fails. Does not store exception text. */
export function recordWorkerFailure(name: WorkerName): void {
  workerConsecutiveFailures.set(name, (workerConsecutiveFailures.get(name) ?? 0) + 1);
  workerLastFailure.set(name, new Date().toISOString());
}

/** Returns the current leader flag and per-worker status metrics. */
export function getWorkerStatus(): {
  isLeader: boolean;
  workers: Record<WorkerName, WorkerInfo>;
} {
  const ALL_WORKERS: WorkerName[] = [
    "retryPending",
    "paymentReconciliation",
    "eventListener",
    "webhookOutbox",
    "idempotencyCleanup",
    "uploadTempSweep",
  ];

  const workers = Object.fromEntries(
    ALL_WORKERS.map((name) => [
      name,
      {
        lastSuccessAt: workerLastSuccess.get(name) ?? null,
        consecutiveFailures: workerConsecutiveFailures.get(name) ?? 0,
        lastFailureAt: workerLastFailure.get(name) ?? null,
      },
    ]),
  ) as Record<WorkerName, WorkerInfo>;

  return { isLeader, workers };
}
