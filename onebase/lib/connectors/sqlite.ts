// SQLite connector: a database file opened read-only; one dataset per TableSpec.
import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { resolveHome } from "../env";
import type { TableSpec } from "../types";
import { idString, maxCursor, plainRow, ROW_BATCH, rowHash } from "./common";
import { countQuery, pageQuery, validateTables } from "./sql";
import { type Connector, ConnectorError, type ReadEvent } from "./types";

type Config = { path: string; tables: TableSpec[] };

function open(path: string): Database {
  const p = resolveHome(path);
  if (!existsSync(p)) throw new ConnectorError(`ملف قاعدة البيانات غير موجود: ${p}`);
  const db = new Database(p, { readonly: true });
  db.run("PRAGMA query_only = ON");
  return db;
}

export const sqliteConnector: Connector = {
  kind: "sqlite",
  secret: "none",
  validate(c: unknown) {
    const cfg = c as Config;
    if (!cfg || typeof cfg.path !== "string" || !cfg.path.trim()) return "حدد مسار ملف SQLite.";
    return validateTables(cfg.tables);
  },
  async *read(cfg: Config, _secret, opts): AsyncGenerator<ReadEvent> {
    const db = open(cfg.path);
    try {
      for (const spec of cfg.tables) {
        const incremental = !!spec.updatedColumn;
        let cursor = incremental ? (opts.cursors[spec.name] ?? null) : null;
        yield { type: "dataset", dataset: { key: spec.name, name: spec.name, kind: "table", full: !incremental || cursor === null } };
        const startCursor = cursor;
        for (let offset = 0; ; offset += ROW_BATCH) {
          if (opts.signal?.aborted) return;
          const q = pageQuery(spec, "sqlite", { cursor: startCursor, limit: ROW_BATCH, offset });
          let rows: Record<string, unknown>[];
          try {
            rows = db.query(q.sql).all(...(q.params as never[])) as Record<string, unknown>[];
          } catch (e) {
            throw new ConnectorError(`${spec.name}: ${(e as Error).message}`);
          }
          const out = [];
          let failed = 0;
          for (const r of rows) {
            const id = idString(r[spec.idColumn]);
            if (id === null) { failed++; continue; }
            const fields = plainRow(r);
            out.push({ externalId: id, contentHash: rowHash(fields), fields });
            if (spec.updatedColumn) cursor = maxCursor(cursor, r[spec.updatedColumn]);
          }
          if (failed) yield { type: "failed", key: spec.name, count: failed, line: `${spec.name}: ${failed} صفاً بلا قيمة في ${spec.idColumn}` };
          if (out.length) yield { type: "rows", key: spec.name, rows: out };
          if (rows.length < ROW_BATCH || opts.limitPages) break;
        }
        if (incremental) yield { type: "cursor", key: spec.name, cursor };
      }
    } finally {
      db.close();
    }
  },
};

export function sqliteCount(cfg: Config, spec: TableSpec): number | null {
  const db = open(cfg.path);
  try {
    const r = db.query(countQuery(spec)).get() as { n?: number } | null;
    return typeof r?.n === "number" ? r.n : null;
  } catch {
    return null;
  } finally {
    db.close();
  }
}
