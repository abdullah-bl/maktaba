// Maktaba v2: a local data lake (docs/CONTRACT.md §1).
// NOTE: onebase `.index()` is never unique, so every "unique in practice" key below is enforced
// by the mutation that writes it (check-then-write; mutations are serialised).
import { defineSchema, defineTable } from "onebase/server";
import { v } from "onebase/values";

const sourceKind = v.union(
  v.literal("folder"),
  v.literal("upload"),
  v.literal("url"),
  v.literal("rest_api"),
  v.literal("sqlite"),
  v.literal("postgres"),
);

const role = v.union(v.literal("id"), v.literal("title"), v.literal("text"), v.literal("date"), v.literal("category"), v.null());

const field = v.object({
  name: v.string(),
  type: v.union(v.literal("string"), v.literal("text"), v.literal("number"), v.literal("boolean"), v.literal("date"), v.literal("json")),
  nullable: v.boolean(),
  distinctCount: v.union(v.number(), v.null()),
  samples: v.array(v.string()),
  role,
});

const counts = v.object({
  seen: v.number(),
  added: v.number(),
  updated: v.number(),
  unchanged: v.number(),
  removed: v.number(),
  failed: v.number(),
});

export default defineSchema({
  sources: defineTable({
    name: v.string(),
    kind: sourceKind,
    config: v.any(),
    secretRef: v.union(v.string(), v.null()),
    schedule: v.union(v.object({ everyMinutes: v.number() }), v.null()),
    enabled: v.boolean(),
    status: v.union(v.literal("idle"), v.literal("syncing"), v.literal("error")),
    lastSyncAt: v.union(v.number(), v.null()),
    lastError: v.union(v.string(), v.null()),
    currentRunId: v.optional(v.union(v.id("syncRuns"), v.null())),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_name", ["name"])
    .index("by_createdAt", ["createdAt"]),

  syncRuns: defineTable({
    sourceId: v.id("sources"),
    trigger: v.union(v.literal("schedule"), v.literal("manual"), v.literal("mcp")),
    status: v.union(v.literal("running"), v.literal("ok"), v.literal("error"), v.literal("cancelled")),
    startedAt: v.number(),
    finishedAt: v.union(v.number(), v.null()),
    counts,
    error: v.union(v.string(), v.null()),
    log: v.array(v.string()),
    cancelRequested: v.optional(v.boolean()),
    queueItemId: v.optional(v.string()),
  })
    .index("by_source", ["sourceId", "startedAt"])
    .index("by_startedAt", ["startedAt"]),

  datasets: defineTable({
    sourceId: v.id("sources"),
    key: v.string(),
    name: v.string(),
    description: v.union(v.string(), v.null()),
    kind: v.union(v.literal("documents"), v.literal("table")),
    schema: v.array(field),
    mapping: v.object({
      idField: v.union(v.string(), v.null()),
      titleField: v.union(v.string(), v.null()),
      textFields: v.array(v.string()),
      dateField: v.union(v.string(), v.null()),
    }),
    embed: v.boolean(),
    recordCount: v.number(),
    embeddedCount: v.number(),
    pendingCount: v.number(),
    errorCount: v.number(),
    chunkCount: v.optional(v.number()),
    cursor: v.union(v.string(), v.null()),
    lastSyncAt: v.union(v.number(), v.null()),
    // user edits that survive re-inference
    roleOverrides: v.optional(v.record(v.string(), role)),
    mappingEdited: v.optional(v.boolean()),
    nameEdited: v.optional(v.boolean()),
    createdAt: v.number(),
    updatedAt: v.number(),
  }).index("by_source", ["sourceId", "key"]),

  records: defineTable({
    datasetId: v.id("datasets"),
    sourceId: v.id("sources"),
    externalId: v.string(),
    contentHash: v.string(),
    title: v.string(),
    fields: v.record(v.string(), v.any()),
    text: v.string(),
    date: v.union(v.number(), v.null()),
    status: v.union(v.literal("pending"), v.literal("processing"), v.literal("ready"), v.literal("error"), v.literal("skipped")),
    stage: v.union(v.string(), v.null()),
    error: v.union(v.string(), v.null()),
    chunkCount: v.number(),
    storageId: v.union(v.id("_storage"), v.null()),
    mimeType: v.union(v.string(), v.null()),
    filename: v.union(v.string(), v.null()),
    pageCount: v.union(v.number(), v.null()),
    language: v.union(v.literal("ar"), v.literal("en"), v.literal("mixed"), v.null()),
    removedAt: v.union(v.number(), v.null()),
    createdAt: v.number(),
    updatedAt: v.number(),
    indexedAt: v.union(v.number(), v.null()),
    // processing bookkeeping (not part of RecordSummary)
    indexedHash: v.optional(v.union(v.string(), v.null())),
    embedded: v.optional(v.boolean()),
    attempts: v.optional(v.number()),
  })
    .index("by_dataset_external", ["datasetId", "externalId"])
    .index("by_dataset", ["datasetId", "updatedAt"])
    .index("by_source", ["sourceId"])
    .index("by_status", ["status"])
    .index("by_contentHash", ["contentHash"]),

  bodies: defineTable({
    recordId: v.id("records"),
    markdown: v.string(),
  }).index("by_record", ["recordId"]),

  // One optional vector field per embedding model: rows without one are not in that index.
  chunks: defineTable({
    recordId: v.id("records"),
    datasetId: v.id("datasets"),
    ordinal: v.number(),
    text: v.string(),
    norm: v.string(),
    page: v.optional(v.number()),
    sectionPath: v.optional(v.string()),
    kind: v.string(),
    tokens: v.optional(v.number()),
    vEmbeddinggemma: v.optional(v.array(v.float64())),
    vBgeM3: v.optional(v.array(v.float64())),
    vQwen3Emb: v.optional(v.array(v.float64())),
    vE5Small: v.optional(v.array(v.float64())),
  })
    .index("by_record", ["recordId", "ordinal"])
    .index("by_dataset", ["datasetId"])
    .searchIndex("search_norm", { searchField: "norm", filterFields: ["datasetId", "recordId"] })
    .vectorIndex("by_embeddinggemma", { vectorField: "vEmbeddinggemma", dimensions: 768, filterFields: ["datasetId", "recordId"] })
    .vectorIndex("by_bge_m3", { vectorField: "vBgeM3", dimensions: 1024, filterFields: ["datasetId", "recordId"] })
    .vectorIndex("by_qwen3_emb", { vectorField: "vQwen3Emb", dimensions: 2560, filterFields: ["datasetId", "recordId"] })
    .vectorIndex("by_e5_small", { vectorField: "vE5Small", dimensions: 384, filterFields: ["datasetId", "recordId"] }),

  labels: defineTable({
    name: v.string(),
    normName: v.string(),
    parentId: v.union(v.id("labels"), v.null()),
    description: v.union(v.string(), v.null()),
    origin: v.union(v.literal("user"), v.literal("auto")),
    createdAt: v.number(),
    // embedding of name + description, per model, for classification
    vectors: v.optional(v.record(v.string(), v.array(v.float64()))),
    vectorText: v.optional(v.string()),
  }).index("by_normName", ["normName"]),

  recordLabels: defineTable({
    recordId: v.id("records"),
    datasetId: v.id("datasets"),
    labelId: v.id("labels"),
    score: v.number(),
    origin: v.union(v.literal("auto"), v.literal("user")),
    status: v.union(v.literal("suggested"), v.literal("accepted"), v.literal("rejected")),
    createdAt: v.number(),
  })
    .index("by_record", ["recordId", "labelId"])
    .index("by_label", ["labelId", "status"])
    .index("by_dataset", ["datasetId", "labelId"]),

  entities: defineTable({
    name: v.string(),
    normName: v.string(),
    type: v.string(),
  }).index("by_normName", ["normName", "type"]),

  recordEntities: defineTable({
    recordId: v.id("records"),
    datasetId: v.id("datasets"),
    entityId: v.id("entities"),
    weight: v.number(),
  })
    .index("by_record", ["recordId"])
    .index("by_entity", ["entityId", "datasetId"])
    .index("by_dataset", ["datasetId"]),

  links: defineTable({
    fromId: v.id("records"),
    toId: v.id("records"),
    kind: v.union(v.literal("semantic"), v.literal("entity"), v.literal("field"), v.literal("manual")),
    score: v.number(),
    why: v.union(v.string(), v.null()),
    createdAt: v.number(),
    fromDatasetId: v.optional(v.id("datasets")),
    toDatasetId: v.optional(v.id("datasets")),
  })
    .index("by_from", ["fromId", "kind"])
    .index("by_to", ["toId", "kind"])
    .index("by_fromDataset", ["fromDatasetId", "kind"])
    .index("by_toDataset", ["toDatasetId", "kind"]),

  datasetLinks: defineTable({
    fromDatasetId: v.id("datasets"),
    toDatasetId: v.id("datasets"),
    kind: v.union(v.literal("field"), v.literal("entity"), v.literal("semantic")),
    fromField: v.union(v.string(), v.null()),
    toField: v.union(v.string(), v.null()),
    score: v.number(),
    count: v.number(),
    updatedAt: v.number(),
  })
    .index("by_from", ["fromDatasetId"])
    .index("by_to", ["toDatasetId"]),

  settings: defineTable({
    key: v.string(),
    value: v.any(),
    updatedAt: v.number(),
  }).index("by_key", ["key"]),

  systemState: defineTable({
    key: v.string(),
    value: v.any(),
    updatedAt: v.number(),
  }).index("by_key", ["key"]),
});
