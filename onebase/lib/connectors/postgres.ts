// PostgreSQL connector with Bun's built-in SQL client. The connection URL is the source's secret.
// Every statement runs inside a READ ONLY transaction with a statement timeout, and TableSpec
// queries must pass assertSelectOnly first.
import { SQL } from "bun";
import type { TableSpec } from "../types";
import { idString, maxCursor, plainRow, ROW_BATCH, rowHash } from "./common";
import { countQuery, pageQuery, validateTables } from "./sql";
import { type Connector, ConnectorError, type ReadEvent } from "./types";

type Config = { tables: TableSpec[] };
export const STATEMENT_TIMEOUT_MS = 30_000;

/** The statements that open a read-only transaction (exported for tests). */
export const READ_ONLY_PREAMBLE = ["SET TRANSACTION READ ONLY", `SET LOCAL statement_timeout = ${STATEMENT_TIMEOUT_MS}`];

function connect(url: string | null): SQL {
  if (!url) throw new ConnectorError("اتصال PostgreSQL يحتاج متغيراً سرياً (LAKE_SECRET_…) يحوي رابط الاتصال.");
  if (!/^postgres(ql)?:\/\//.test(url)) throw new ConnectorError("قيمة المتغير السري ليست رابط PostgreSQL (postgres://…).");
  return new SQL({ url, max: 1, idleTimeout: 10, connectionTimeout: 10 });
}

/** Run one SELECT in a read-only transaction. */
export async function readOnly(sql: SQL, text: string, params: unknown[]): Promise<Record<string, unknown>[]> {
  return (await sql.begin(async (tx) => {
    for (const s of READ_ONLY_PREAMBLE) await tx.unsafe(s);
    return await tx.unsafe(text, params as never[]);
  })) as Record<string, unknown>[];
}

export const postgresConnector: Connector = {
  kind: "postgres",
  secret: "required",
  validate(c: unknown) {
    return validateTables((c as Config | null)?.tables);
  },
  async *read(cfg: Config, secret, opts): AsyncGenerator<ReadEvent> {
    const sql = connect(secret);
    try {
      for (const spec of cfg.tables) {
        const incremental = !!spec.updatedColumn;
        let cursor = incremental ? (opts.cursors[spec.name] ?? null) : null;
        yield { type: "dataset", dataset: { key: spec.name, name: spec.name, kind: "table", full: !incremental || cursor === null } };
        const startCursor = cursor;
        for (let offset = 0; ; offset += ROW_BATCH) {
          if (opts.signal?.aborted) return;
          const q = pageQuery(spec, "postgres", { cursor: startCursor, limit: ROW_BATCH, offset });
          let rows: Record<string, unknown>[];
          try {
            rows = await readOnly(sql, q.sql, q.params);
          } catch (e) {
            throw new ConnectorError(`${spec.name}: ${(e as Error).message}`);
          }
          const out = [];
          let failed = 0;
          for (const r of rows) {
            const id = idString(r[spec.idColumn]);
            if (id === null) { failed++; continue; }
            const fields = plainRow({ ...r });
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
      await sql.close().catch(() => undefined);
    }
  },
};

export async function postgresCount(secret: string | null, spec: TableSpec): Promise<number | null> {
  const sql = connect(secret);
  try {
    const r = await readOnly(sql, countQuery(spec), []);
    const n = Number(r[0]?.n);
    return Number.isFinite(n) ? n : null;
  } catch {
    return null;
  } finally {
    await sql.close().catch(() => undefined);
  }
}
