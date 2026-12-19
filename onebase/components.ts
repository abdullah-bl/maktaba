import { defineComponents } from "onebase/components";
import { workQueue } from "onebase/components/work-queue";

const MINUTE = 60_000;

// `sync`: one action per source run (connector read → upserts). `process`: one action per record
// (parse → chunk → embed → classify → entities → links). Retries are decided by the app.
export default defineComponents({
  sync: workQueue({
    maxParallelism: 2,
    retry: { maxAttempts: 1 },
    timeoutMs: 15 * MINUTE,
    retentionMs: 24 * 60 * MINUTE,
  }),
  process: workQueue({
    maxParallelism: 3,
    retry: { maxAttempts: 1 },
    timeoutMs: 40 * MINUTE,
    retentionMs: 6 * 60 * MINUTE,
  }),
});
