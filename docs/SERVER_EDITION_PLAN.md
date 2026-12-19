# Maktaba Server Edition — plan (draft, 2026-12-20)

The single-machine version (the **appliance**, contract v2) stays as it is: one box, no accounts, for a team
or a pilot. This plan is for the **server edition**: the same product for a whole organization or a data center.

## 1. Rule that shapes everything

**Same contract, different engine.** The public functions in `docs/CONTRACT.md` §3 and the MCP tools in §4
keep their names and shapes. Agents, the web app and existing integrations work unchanged against both
editions. What changes is behind the contract: storage, vectors, compute, sync and access control.
New capabilities are added to the contract (v3) for both editions where they make sense (SQL tool, versions).

## 2. Goals and non-goals

Goals:

- **Scale** (targets to validate in phase 0, not promises): 500 sources, 50 M records, 500 M chunks,
  1 TB raw files per deployment; search p95 < 800 ms at 50 concurrent agents; a 1 M-row table re-synced
  incrementally in minutes.
- **Access control**: organization users and agents with roles and per-dataset permissions, and
  permissions copied from source systems where they exist.
- **Sovereign deployment**: on-prem or private cloud, air-gapped install, no call-home.
- **Operable**: high availability, backups and restore, metrics and alerts, upgrades without data loss.
- **Arabic quality kept or better** at scale (measured, see §9).

Non-goals (for this plan): a SaaS multi-tenant cloud service, a chat product, BI dashboards.

## 3. Architecture

```
            agents (MCP, HTTP)        web app           admin / CLI
                    │                    │                   │
              ┌─────▼────────────────────▼───────────────────▼─────┐
              │ API gateway: SSO (OIDC/LDAP), agent keys, rate      │
              │ limits, audit log, MCP endpoint                     │
              └─────┬───────────────────────────────┬───────────────┘
                    │ contract v3 functions          │
        ┌───────────▼──────────┐          ┌──────────▼───────────┐
        │ API services          │          │ Query service         │
        │ (stateless, N copies) │          │ search · SQL (DuckDB/ │
        └───────────┬──────────┘          │ Trino) · related      │
                    │                      └──────────┬───────────┘
   ┌────────────────┼───────────────┬─────────────────┼────────────────┐
   │ Metadata DB    │ Object store  │ Vector DB        │ Search index   │
   │ PostgreSQL HA  │ S3-compatible │ Qdrant / Milvus  │ OpenSearch     │
   │ sources, runs, │ raw files,    │ (sharded,        │ (Arabic        │
   │ datasets,      │ Parquet /     │ replicated)      │ analyzers)     │
   │ labels, ACLs   │ Iceberg tables│                  │                │
   └────────────────┴───────▲───────┴────────▲─────────┴────────▲───────┘
                            │                │                  │
              ┌─────────────┴────────────────┴──────────────────┴──┐
              │ Queue (NATS JetStream or Kafka)                     │
              └─────▲──────────────────────────────▲───────────────┘
                    │                              │
        ┌───────────┴──────────┐        ┌──────────┴───────────┐
        │ Sync workers (CPU)    │        │ Model workers (GPU)   │
        │ connectors, CDC,      │        │ parse (Docling), embed│
        │ schema inference      │        │ rerank, classify, NER │
        └──────────────────────┘        └──────────────────────┘
```

Choices to confirm in phase 0 (each behind an interface so it can change):

| Layer | Default choice | Why | Alternative |
|---|---|---|---|
| Metadata | PostgreSQL (Patroni HA) | proven, transactional, ACL-friendly | CockroachDB |
| Raw data | S3-compatible (MinIO on-prem) + Apache Iceberg tables in Parquet | versions and time travel for free, readable by any engine | Delta Lake |
| Vectors | Qdrant | filters + payloads, sharding, on-prem, Apache-2.0 | Milvus, pgvector for small installs |
| Lexical search | OpenSearch with Arabic analyzer + Maktaba's own normalization | BM25 at scale | Tantivy-based |
| SQL for agents | DuckDB over Iceberg (per query), Trino for large installs | read-only analytics without copying data | — |
| Queue | NATS JetStream | small, fast, simple ops | Kafka when CDC volume is large |
| Model serving | the current worker, plus vLLM / Triton for embeddings and rerank | batching, many GPUs | TEI |
| Deploy | Kubernetes + Helm chart; Docker Compose for one-node installs | the norm in data centers | Nomad |

The appliance keeps onebase + SQLite. The server edition does not run on onebase's single SQLite file; the
functions are ported to a service layer (TypeScript on Bun, same `lib/*` logic where possible).

## 4. Access control

- **Users**: SSO through OIDC (Keycloak, Azure AD, Okta) or LDAP. Roles: `admin`, `steward`
  (manages sources and labels), `member` (reads what they may).
- **Agents**: each agent is a principal with a key (or OAuth client), an owner, and a scope: which datasets,
  read or write, which tools. MCP calls run with the agent's scope, never more than its owner's.
- **Permissions**: per source and per dataset; optional row-level rules on a field (e.g. `region = user.region`).
  Connectors that carry ACLs (SharePoint, Drive, file shares) copy them per record and search filters by them.
- **Audit**: every MCP call and every read of a record is logged (who, which agent, which tool, which
  records), stored append-only, exportable.

## 5. Data and sync

- **Raw zone**: each sync writes what it read to Iceberg tables (rows) or the object store (files) with a
  snapshot id. Records point at the snapshot they came from. Time travel: "this record as of date X".
- **Curated zone**: records, chunks, labels, entities, links (today's model), rebuilt from raw at any time.
- **CDC**: Debezium for PostgreSQL, MySQL, SQL Server, Oracle → queue → sync workers. Polling stays for
  APIs and sources without CDC.
- **Backpressure and quotas** per source; a slow or huge source never blocks others.
- **Connector SDK**: a small interface (`test`, `discover`, `read(cursor)`, optional `acl`) with a test kit,
  so customers and partners write connectors. Priority list: SharePoint, Google Drive, S3, SMB file
  shares, email (IMAP/Exchange), MySQL, SQL Server, Oracle, MongoDB, Excel, Slack/Teams.

## 6. Processing at scale

- Model workers scale per GPU; the queue batches embedding work across records.
- Model versions are recorded per chunk; switching a model re-embeds in the background, with both indexes
  live until the new one is complete.
- Arabic NER model in the worker (entities from free text, not only category fields).
- Classification can use a fine-tuned classifier per taxonomy when a customer has labelled data.
- PII detection (Saudi IDs, IBANs, phone numbers, names) at ingest, with masking rules per dataset.

## 7. Agent features (contract v3, both editions)

- `sql_query` — read-only SQL over datasets the agent may see (DuckDB/Trino), row and time limits.
- `get_record_history` — versions of a record.
- `describe_lake` adds freshness, owners and permissions summary.
- Result citations carry snapshot ids, so an answer can be reproduced later.

## 8. Operations

- Metrics (Prometheus), traces (OpenTelemetry), dashboards and alerts: sync lag, failures, queue depth,
  GPU use, search latency.
- Backups: PostgreSQL PITR, object store versioning, vector DB snapshots; a tested restore runbook.
- Upgrades: versioned migrations, rolling restarts, one-command rollback.
- Air-gapped install bundle: images, models and the Helm chart in one signed archive.

## 9. Quality

- An Arabic retrieval benchmark (extend `tests/arabic-golden.json` and `docs/eval`) run on every release:
  recall@10, nDCG, latency, per dialect and mixed ar/en.
- Load tests at the phase-0 targets; results published with each release.
- Connector conformance tests from the SDK test kit.

## 10. Phases

Each phase ends with a deployment that runs and a test report.

| Phase | Scope | Exit criteria |
|---|---|---|
| 0. Spike (4–6 wk) | Benchmarks of Qdrant + OpenSearch + Iceberg on GB10-class hardware with 10 M synthetic Arabic records; confirm §3 choices | Measured numbers against the §2 targets; decision record |
| 1. Foundation (8–10 wk) | Service layer on PostgreSQL, object store, queue; port sources/sync/process; contract v2 passes on the new engine | `tests/e2e/lake.ts` passes unchanged against the server edition |
| 2. Access (6 wk) | SSO, roles, agent principals and scopes, audit log | Every MCP call is authorized and audited; a security review |
| 3. Scale (8 wk) | Vector DB + OpenSearch, GPU worker pool, CDC for PostgreSQL/MySQL | Load test meets targets; failover test passes |
| 4. Lake features (6 wk) | Raw zone with snapshots, `sql_query`, record history, connector SDK + 4 enterprise connectors | Agents answer aggregate questions with SQL; time travel works |
| 5. Governance & ops (6 wk) | PII detection, ACL copy from sources, metrics/alerts, backups, Helm + air-gapped bundle | Install from the bundle on a clean cluster in under 1 hour |

Rough total: 9–10 months for a small team (3–4 engineers), before pilots. These are estimates, not commitments.

## 11. Moving from the appliance

An export of a whole appliance (sources without secrets, datasets, labels, accepted label reviews, links),
imported by the server edition, which then re-syncs from the sources. Raw data is re-read, not copied.

## 12. Risks

- **Scope**: connectors and permissions are where similar products spend most of their effort. Mitigate:
  connector SDK early, a short priority list driven by pilot customers.
- **Arabic search quality at scale** may drop with approximate vector indexes. Mitigate: benchmark in
  phase 0, tune index parameters, keep rerank.
- **Model licenses**: EmbeddingGemma's terms must be passed on to customers; make BGE-M3 the default in
  commercial builds, or ship the Gemma terms.
- **Two code bases** (appliance on onebase, server on services). Mitigate: shared `lib/*` logic and one
  contract test suite for both.

## 13. Decisions needed

1. Target customer for the first pilot (government, bank, health) — sets connector and compliance priorities.
2. Licensing model (open core AGPL + commercial, source-available, or proprietary).
3. Kubernetes only, or also a single-node Docker Compose server install.
4. Build the service layer in TypeScript (reuse) or move the heavy parts to another language later.
