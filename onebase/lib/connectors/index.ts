// Connector registry and the shared "test & preview" routine behind sources:test.
import { inferFields } from "../infer";
import type { SourceKind, TableSpec } from "../types";
import { folderConnector, folderFileCount, uploadConnector, urlConnector } from "./files";
import { postgresConnector, postgresCount } from "./postgres";
import { restConnector } from "./rest";
import { sqliteConnector, sqliteCount } from "./sqlite";
import type { Connector, TestDataset, TestResult } from "./types";

export const CONNECTORS: Record<SourceKind, Connector> = {
  folder: folderConnector,
  upload: uploadConnector,
  url: urlConnector,
  rest_api: restConnector,
  sqlite: sqliteConnector,
  postgres: postgresConnector,
};

export function connectorOf(kind: string): Connector | null {
  return Object.hasOwn(CONNECTORS, kind) ? CONNECTORS[kind as SourceKind] : null;
}

/** Read the first page of every dataset; infer its fields; estimate its size. Never throws. */
export async function testConnector(kind: SourceKind, config: any, secret: string | null): Promise<TestResult> {
  const c = connectorOf(kind);
  if (!c) return { ok: false, error: `نوع مصدر غير معروف: ${kind}`, datasets: [] };
  const invalid = c.validate(config);
  if (invalid) return { ok: false, error: invalid, datasets: [] };
  if (c.secret === "required" && !secret) return { ok: false, error: "هذا المصدر يحتاج متغيراً سرياً (LAKE_SECRET_…) موجوداً في ‎.env.local.", datasets: [] };
  const out = new Map<string, { key: string; name: string; rows: Record<string, unknown>[]; idField: string | null }>();
  try {
    for await (const ev of c.read(config, secret, { cursors: {}, limitPages: true })) {
      if (ev.type === "dataset") out.set(ev.dataset.key, { key: ev.dataset.key, name: ev.dataset.name, rows: [], idField: null });
      if (ev.type === "rows") out.get(ev.key)?.rows.push(...ev.rows.map((r) => r.fields));
    }
    const datasets: TestDataset[] = [];
    for (const d of out.values()) {
      let estimatedCount: number | null = null;
      const spec = (config?.tables as TableSpec[] | undefined)?.find((t) => t.name === d.key);
      if (kind === "sqlite" && spec) estimatedCount = sqliteCount(config, spec);
      if (kind === "postgres" && spec) estimatedCount = await postgresCount(secret, spec);
      if (kind === "folder") estimatedCount = await folderFileCount(config);
      if (kind === "url") estimatedCount = (config.urls as string[]).length;
      const idField = spec?.idColumn ?? (kind === "rest_api" ? config.idField : null);
      datasets.push({ key: d.key, name: d.name, fields: inferFields(d.rows, { idField }), sample: d.rows.slice(0, 5), estimatedCount });
    }
    return { ok: true, error: null, datasets };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e), datasets: [...out.values()].map((d) => ({ key: d.key, name: d.name, fields: [], sample: [], estimatedCount: null })) };
  }
}
