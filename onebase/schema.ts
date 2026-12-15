import { defineSchema, defineTable } from "onebase/server";
import { v } from "onebase/values";

// NOTE: onebase 0.3.1 `.index()` is always non-unique (src/schema.ts IndexDef has no
// uniqueness flag), so every "unique" key of docs/CONTRACT.md §1 is enforced in the
// owning mutation (check-then-write; mutations are serialised). See docs/DECISIONS.md.


export default defineSchema({
  // The users table built-in sign-in needs, plus Maktaba's role.
  users: defineTable({
    name: v.optional(v.string()),
    email: v.optional(v.string()),
    image: v.optional(v.string()),
    emailVerificationTime: v.optional(v.number()),
    // The first account is the owner; everyone after it is a member.
    role: v.optional(v.union(v.literal("owner"), v.literal("member"))),
  })
    .index("email", ["email"])
    .index("by_role", ["role"]),

  documents: defineTable({
    ownerId: v.id("users"),
    ownerName: v.string(),
    title: v.string(),
    sourceKind: v.union(
      v.literal("file"),
      v.literal("folder"),
      v.literal("url"),
      v.literal("text"),
      v.literal("mcp"),
    ),
    filename: v.optional(v.string()),
    mimeType: v.optional(v.string()),
    kind: v.string(),
    language: v.optional(v.string()),
    arRatio: v.optional(v.number()),
    pageCount: v.optional(v.number()),
    wordCount: v.optional(v.number()),
    chunkCount: v.number(),
    linkCount: v.number(),
    // queued → parsing → chunking → embedding → ready | error
    status: v.union(
      v.literal("queued"),
      v.literal("parsing"),
      v.literal("chunking"),
      v.literal("embedding"),
      v.literal("ready"),
      v.literal("error"),
    ),
    error: v.optional(v.string()),
    errorKind: v.optional(v.string()),
    duplicateOf: v.optional(v.id("documents")),
    url: v.optional(v.string()),
    sha256: v.optional(v.string()),
    storageId: v.optional(v.id("_storage")),
    collectionId: v.optional(v.id("collections")),
    collectionName: v.optional(v.string()),
    visibility: v.union(v.literal("shared"), v.literal("private")),
    tags: v.array(v.string()),
    summary: v.optional(v.string()),
    keyPoints: v.array(v.string()),
    keywords: v.array(v.string()),
    questions: v.array(v.string()),
    authors: v.array(v.string()),
    folderPath: v.optional(v.string()),
    folderMtime: v.optional(v.number()),
    folderSize: v.optional(v.number()),
    folderState: v.optional(
      v.union(v.literal("present"), v.literal("changed"), v.literal("removed")),
    ),
    enrichStatus: v.union(
      v.literal("pending"),
      v.literal("running"),
      v.literal("done"),
      v.literal("skipped"),
      v.literal("error"),
    ),
    linkStatus: v.union(
      v.literal("pending"),
      v.literal("running"),
      v.literal("done"),
      v.literal("error"),
    ),
    cardStorageId: v.optional(v.id("_storage")),
    warnings: v.array(v.string()),
    createdAt: v.number(),
    updatedAt: v.number(),
    indexedAt: v.optional(v.number()),
    lastOpenedAt: v.optional(v.number()),
    openedCount: v.number(),
    deletedAt: v.optional(v.number()),
    // --- ingestion bookkeeping (not part of DocSummary) ---
    queueItemId: v.optional(v.string()),
    attempts: v.optional(v.number()),
    nextAttemptAt: v.optional(v.number()),
    parseJobId: v.optional(v.string()),
    embedModels: v.array(v.string()),
  })
    .index("by_collection", ["collectionId"])
    .index("by_status", ["status"])
    .index("by_owner", ["ownerId"])
    .index("by_createdAt", ["createdAt"])
    .index("by_sha256", ["sha256"])
    .index("by_url", ["url"])
    .index("by_folderPath", ["folderPath"])
    .index("by_owner_created", ["ownerId", "createdAt"]),

  bodies: defineTable({
    docId: v.id("documents"),
    markdown: v.string(),
    meta: v.optional(v.any()),
    figures: v.array(
      v.object({
        index: v.number(),
        page: v.optional(v.number()),
        caption: v.optional(v.string()),
        storageId: v.optional(v.id("_storage")),
      }),
    ),
    tables: v.array(
      v.object({
        index: v.number(),
        page: v.optional(v.number()),
        caption: v.optional(v.string()),
        chunkOrdinal: v.optional(v.number()),
      }),
    ),
  }).index("by_doc", ["docId"]),

  sections: defineTable({
    docId: v.id("documents"),
    ordinal: v.number(),
    level: v.number(),
    title: v.string(),
    pageFrom: v.optional(v.number()),
    pageTo: v.optional(v.number()),
  }).index("by_doc", ["docId", "ordinal"]),

  // One table, one optional vector field per embedding model: rows without a vector
  // for a model are simply not in that model's index (examples/vector-search).
  chunks: defineTable({
    docId: v.id("documents"),
    ordinal: v.number(),
    text: v.string(),
    norm: v.string(),
    page: v.optional(v.number()),
    sectionPath: v.optional(v.string()),
    sectionOrdinal: v.optional(v.number()),
    kind: v.string(),
    tokens: v.optional(v.number()),
    vEmbeddinggemma: v.optional(v.array(v.float64())),
    vBgeM3: v.optional(v.array(v.float64())),
    vQwen3Emb: v.optional(v.array(v.float64())),
    vE5Small: v.optional(v.array(v.float64())),
  })
    .index("by_doc", ["docId", "ordinal"])
    .searchIndex("search_norm", { searchField: "norm", filterFields: ["docId"] })
    .vectorIndex("by_embeddinggemma", { vectorField: "vEmbeddinggemma", dimensions: 768, filterFields: ["docId"] })
    .vectorIndex("by_bge_m3", { vectorField: "vBgeM3", dimensions: 1024, filterFields: ["docId"] })
    .vectorIndex("by_qwen3_emb", { vectorField: "vQwen3Emb", dimensions: 2560, filterFields: ["docId"] })
    .vectorIndex("by_e5_small", { vectorField: "vE5Small", dimensions: 384, filterFields: ["docId"] }),

  entities: defineTable({
    name: v.string(),
    normName: v.string(),
    type: v.string(),
    description: v.optional(v.string()),
  }).index("by_normName", ["normName"]),

  docEntities: defineTable({
    docId: v.id("documents"),
    entityId: v.id("entities"),
    weight: v.number(),
  })
    .index("by_entity", ["entityId"])
    .index("by_doc", ["docId"]),

  links: defineTable({
    fromId: v.id("documents"),
    toId: v.id("documents"),
    kind: v.union(
      v.literal("semantic"),
      v.literal("cite"),
      v.literal("entity"),
      v.literal("manual"),
    ),
    score: v.number(),
    why: v.optional(v.string()),
    note: v.optional(v.string()),
    createdById: v.optional(v.id("users")),
    createdAt: v.number(),
  })
    .index("by_from", ["fromId"])
    .index("by_to", ["toId"])
    .index("by_pair", ["fromId", "toId", "kind"]),

  collections: defineTable({
    name: v.string(),
    description: v.optional(v.string()),
    ownerId: v.id("users"),
    createdAt: v.number(),
  })
    .index("by_owner", ["ownerId"])
    .index("by_createdAt", ["createdAt"]),

  searches: defineTable({
    ownerId: v.id("users"),
    query: v.string(),
    resultCount: v.number(),
    latencyMs: v.number(),
    createdAt: v.number(),
  }).index("by_owner", ["ownerId", "createdAt"]),

  conversations: defineTable({
    ownerId: v.id("users"),
    title: v.string(),
    messageCount: v.number(),
    lastMessageAt: v.number(),
    createdAt: v.number(),
  })
    .index("by_owner", ["ownerId", "lastMessageAt"])
    .index("by_owner_created", ["ownerId", "createdAt"]),

  messages: defineTable({
    conversationId: v.id("conversations"),
    role: v.union(v.literal("user"), v.literal("assistant")),
    content: v.string(),
    status: v.union(
      v.literal("running"),
      v.literal("done"),
      v.literal("error"),
      v.literal("cancelled"),
    ),
    partial: v.optional(v.string()),
    steps: v.optional(v.any()),
    refs: v.optional(v.any()),
    citations: v.optional(v.any()),
    model: v.optional(v.string()),
    toolCalls: v.optional(v.number()),
    latencyMs: v.optional(v.number()),
    error: v.optional(v.string()),
    cancelRequested: v.optional(v.boolean()),
    feedback: v.optional(v.number()),
    createdAt: v.number(),
  })
    .index("by_conversation", ["conversationId", "createdAt"])
    .index("by_createdAt", ["createdAt"]),

  reports: defineTable({
    ownerId: v.id("users"),
    title: v.string(),
    topic: v.string(),
    scope: v.optional(v.any()),
    status: v.union(
      v.literal("queued"),
      v.literal("running"),
      v.literal("ready"),
      v.literal("error"),
      v.literal("cancelled"),
    ),
    stage: v.optional(v.string()),
    stageDetail: v.optional(v.string()),
    outline: v.optional(v.any()),
    sectionsProgress: v.optional(v.any()),
    contentMd: v.optional(v.string()),
    sources: v.optional(v.any()),
    related: v.optional(v.any()),
    wordCount: v.optional(v.number()),
    model: v.optional(v.string()),
    error: v.optional(v.string()),
    cancelRequested: v.optional(v.boolean()),
    queueItemId: v.optional(v.string()),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_owner", ["ownerId", "createdAt"])
    .index("by_createdAt", ["createdAt"]),

  settings: defineTable({
    key: v.string(),
    value: v.any(),
    updatedAt: v.number(),
  }).index("by_key", ["key"]),

  watchedFolders: defineTable({
    path: v.string(),
    enabled: v.boolean(),
    recursive: v.boolean(),
    lastScanAt: v.optional(v.number()),
    addedCount: v.number(),
    updatedAt: v.number(),
  }).index("by_path", ["path"]),

  systemState: defineTable({
    key: v.string(),
    value: v.any(),
    updatedAt: v.number(),
  }).index("by_key", ["key"]),
});
