// Accounts. onebase's built-in sign-up is closed (auth.config.ts), because its profile hook
// can't read the database to apply Maktaba's rule: the first account becomes the owner, and
// later accounts may join only while the owner keeps sign-up open. `signUp` applies the rule;
// the client then signs in through onebase's own /api/auth/signin.
import { getAuthUserId } from "onebase/server";
import { OneBaseError, v } from "onebase/values";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { action, internalMutation, internalQuery, query } from "./_generated/server";
import { mergeSettings } from "./lib/env";

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function err(code: string, message: string): never {
  throw new OneBaseError({ code, message });
}

/** The signed-in user, or null. */
export const me = query({
  args: {},
  handler: async (ctx) => {
    const id = await getAuthUserId(ctx);
    const u = id ? await ctx.db.get(id) : null;
    if (!u) return null;
    return { id: u._id, name: u.name ?? u.email ?? "", email: u.email ?? "", role: u.role ?? "member" };
  },
});

/** Public: does the library have an owner yet, and may new people sign up? */
export const status = query({
  args: {},
  handler: async (ctx) => {
    const owner = await ctx.db.query("users").withIndex("by_role", (q) => q.eq("role", "owner")).first();
    const row = await ctx.db.query("settings").withIndex("by_key", (q) => q.eq("key", "app")).first();
    return { ownerExists: !!owner, signUpOpen: !owner || mergeSettings(row?.value).signUpOpen };
  },
});

export const signUp = action({
  args: { name: v.string(), email: v.string(), password: v.string() },
  handler: async (ctx, { name, email, password }): Promise<{ ok: true }> => {
    const clean = email.trim().toLowerCase();
    if (!EMAIL.test(clean)) err("bad_request", "اكتب بريدًا إلكترونيًا صحيحًا.");
    if (password.length < 8) err("bad_request", "كلمة المرور ثمانية أحرف على الأقل.");
    const userId: Id<"users"> = await ctx.runMutation(internal.account.create, { name: name.trim(), email: clean });
    try {
      await ctx.auth.setPassword(userId, password);
    } catch (e) {
      await ctx.runMutation(internal.account.discard, { userId });
      err("bad_request", e instanceof Error ? e.message : "تعذّر إنشاء الحساب.");
    }
    return { ok: true };
  },
});

export const create = internalMutation({
  args: { name: v.string(), email: v.string() },
  handler: async (ctx, { name, email }) => {
    const owner = await ctx.db.query("users").withIndex("by_role", (q) => q.eq("role", "owner")).first();
    if (owner) {
      const row = await ctx.db.query("settings").withIndex("by_key", (q) => q.eq("key", "app")).first();
      if (!mergeSettings(row?.value).signUpOpen) err("forbidden", "التسجيل مغلق. اطلب من مالك المكتبة فتحه.");
    }
    if (await ctx.db.query("users").withIndex("email", (q) => q.eq("email", email)).first()) {
      err("conflict", "يوجد حساب بهذا البريد. سجّل الدخول.");
    }
    return await ctx.db.insert("users", { name: name || email.split("@")[0], email, role: owner ? "member" : "owner" });
  },
});

export const discard = internalMutation({
  args: { userId: v.id("users") },
  handler: async (ctx, { userId }) => {
    await ctx.db.delete(userId);
  },
});

/** For actions, which have no ctx.db. */
export const byId = internalQuery({
  args: { id: v.id("users") },
  handler: async (ctx, { id }) => {
    const u = await ctx.db.get(id);
    return u ? { ...u, role: u.role ?? ("member" as const) } : null;
  },
});
