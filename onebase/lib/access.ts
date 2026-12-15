// Who is calling and what they may see. One place for the rules every function uses:
// - documents are visible when shared, or private to their uploader;
// - a document can be changed by its uploader or the library owner;
// - conversations, reports and searches belong to one user only.
import { getAuthUserId } from "onebase/server";
import { OneBaseError } from "onebase/values";
import type { Doc, Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { forbidden, notFound } from "./types";

export type User = Doc<"users"> & { role: "owner" | "member" };

export function unauthenticated(): never {
  throw new OneBaseError({ code: "unauthenticated", message: "سجّل الدخول أولًا." });
}

/** The signed-in user (queries and mutations). */
export async function requireUser(ctx: Pick<QueryCtx, "db" | "auth">): Promise<User> {
  const id = await getAuthUserId(ctx as never);
  if (!id) unauthenticated();
  const user = await ctx.db.get(id as Id<"users">);
  if (!user) unauthenticated();
  return { ...user, role: user.role ?? "member" };
}

export async function requireLibraryOwner(ctx: Pick<QueryCtx, "db" | "auth">): Promise<User> {
  const user = await requireUser(ctx);
  if (user.role !== "owner") forbidden("هذا الإجراء متاح لمالك المكتبة فقط.");
  return user;
}

export function canSee(doc: Doc<"documents">, user: User): boolean {
  return !doc.deletedAt && (doc.visibility === "shared" || doc.ownerId === user._id);
}

export function canEdit(doc: Doc<"documents">, user: User): boolean {
  return doc.ownerId === user._id || user.role === "owner";
}

/** A live document the user may see, or not_found (never reveal that a private one exists). */
export async function visibleDoc(ctx: Pick<QueryCtx, "db">, user: User, id: Id<"documents">): Promise<Doc<"documents">> {
  const doc = await ctx.db.get(id);
  if (!doc || !canSee(doc, user)) notFound("المستند غير موجود.");
  return doc;
}

export async function editableDoc(ctx: Pick<QueryCtx, "db">, user: User, id: Id<"documents">, includeDeleted = false): Promise<Doc<"documents">> {
  const doc = await ctx.db.get(id);
  if (!doc || (!includeDeleted && doc.deletedAt) || (doc.visibility === "private" && doc.ownerId !== user._id)) notFound("المستند غير موجود.");
  if (!canEdit(doc, user)) forbidden("يمكن تعديل المستند لمن أضافه أو لمالك المكتبة.");
  return doc;
}

/** Rows that carry an ownerId (conversations, reports, searches) belong to that user only. */
export function own<T extends { ownerId: Id<"users"> }>(row: T | null, user: User, what = "العنصر"): T {
  if (!row || row.ownerId !== user._id) notFound(`${what} غير موجود.`);
  return row;
}
