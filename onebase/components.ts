import { defineComponents } from "onebase/components";
import { workQueue } from "onebase/components/work-queue";

const MINUTE = 60_000;

// One queue per pipeline stage so a slow report can never starve ingestion.
// Retries are decided by the app (retryable vs permanent failure, with backoff), so the
// queues themselves run every item exactly once.
export default defineComponents({
  ingest: workQueue({
    maxParallelism: 2,
    retry: { maxAttempts: 1 },
    timeoutMs: 40 * MINUTE,
    retentionMs: 24 * 60 * MINUTE,
  }),
  agent: workQueue({
    maxParallelism: 3,
    retry: { maxAttempts: 1 },
    timeoutMs: 8 * MINUTE,
    retentionMs: 60 * MINUTE,
  }),
  reports: workQueue({
    maxParallelism: 2,
    retry: { maxAttempts: 1 },
    timeoutMs: 60 * MINUTE,
    retentionMs: 24 * 60 * MINUTE,
  }),
});
