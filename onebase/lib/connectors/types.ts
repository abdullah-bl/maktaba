// The connector interface (docs/CONTRACT.md §1 sources). A connector reads one source kind and
// yields datasets and rows; the sync engine (onebase/sync.ts) upserts them. Connectors run inside
// actions only (fetch, files, databases), never in queries or mutations.
import type { Field, SourceKind } from "../types";

export type LazyFile = () => Promise<{ bytes: Uint8Array; filename: string; mimeType: string }>;

export type Row = {
  externalId: string;
  /** Stable hash of what the row holds; unchanged rows are not touched. */
  contentHash: string;
  fields: Record<string, unknown>;
  /** Display title when the connector knows it (files: name); tables use the mapping. */
  title?: string;
  /** Files: loaded only when the row is new or changed. */
  file?: LazyFile;
  filename?: string;
  mimeType?: string;
};

export type DatasetDecl = {
  key: string;
  name: string;
  kind: "documents" | "table";
  /** true: this read saw every row, so rows not seen are removed. */
  full: boolean;
};

export type ReadEvent =
  | { type: "dataset"; dataset: DatasetDecl }
  | { type: "rows"; key: string; rows: Row[] }
  | { type: "cursor"; key: string; cursor: string | null }
  | { type: "log"; line: string }
  | { type: "failed"; key: string; count: number; line: string }
  /** the read stopped early: rows not seen must not count as removed */
  | { type: "partial"; key: string; line: string };

export type TestDataset = { key: string; name: string; fields: Field[]; sample: Record<string, unknown>[]; estimatedCount: number | null };
export type TestResult = { ok: boolean; error: string | null; datasets: TestDataset[] };

export type ReadOptions = { cursors: Record<string, string | null>; signal?: AbortSignal; /** test mode: read only the first page of each dataset */ limitPages?: boolean };

export interface Connector {
  kind: SourceKind;
  /** Config check that needs no I/O (runs in mutations). Returns an Arabic error or null. */
  validate(config: unknown): string | null;
  /** Whether this kind needs a secret. */
  secret: "required" | "optional" | "none";
  read(config: any, secret: string | null, opts: ReadOptions): AsyncGenerator<ReadEvent>;
}

export class ConnectorError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConnectorError";
  }
}
