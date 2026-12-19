// A tiny REST API for the rest_api connector: page pagination (with an API key), cursor
// pagination with incremental `since`, a Link-header list, and an Arabic HTML page for the url
// connector.   bun tests/fixtures/rest-fake.ts [port=8799]
const PORT = Number(process.argv[2] ?? 8799);
const KEY = process.env.REST_FAKE_KEY ?? "e2e-secret";

const CITIES = ["الرياض", "جدة", "الدمام", "أبها"];
const members = Array.from({ length: 20 }, (_, i) => ({ id: `m${i + 1}`, name: `عضو رقم ${i + 1}`, city: CITIES[i % CITIES.length], profile: { level: (i % 3) + 1 } }));
let events = Array.from({ length: 12 }, (_, i) => ({ id: i + 1, title: `فعالية ${i + 1}: ندوة عن ${i % 2 ? "الذكاء الاصطناعي" : "الطاقة المتجددة"}`, city: CITIES[i % CITIES.length], updated_at: 1000 + i }));

Bun.serve({
  port: PORT,
  hostname: "127.0.0.1",
  async fetch(req) {
    const u = new URL(req.url);
    if (u.pathname === "/api/members") {
      if (req.headers.get("x-api-key") !== KEY) return Response.json({ error: "bad key" }, { status: 401 });
      const page = Number(u.searchParams.get("page") ?? 1);
      const size = Number(u.searchParams.get("per_page") ?? 7);
      const items = members.slice((page - 1) * size, page * size);
      return Response.json({ data: { items, page } });
    }
    if (u.pathname === "/api/events") {
      const since = Number(u.searchParams.get("since") ?? -1);
      const all = events.filter((e) => e.updated_at > since).sort((a, b) => a.id - b.id);
      const start = Number(u.searchParams.get("cursor") ?? 0);
      const items = all.slice(start, start + 5);
      return Response.json({ events: items, next: start + 5 < all.length ? String(start + 5) : null });
    }
    if (u.pathname === "/api/linked") {
      const p = Number(u.searchParams.get("p") ?? 1);
      const items = members.slice((p - 1) * 10, p * 10).map((m) => ({ ...m, id: `l-${m.id}` }));
      const headers: Record<string, string> = p < 2 ? { link: `<http://127.0.0.1:${PORT}/api/linked?p=${p + 1}>; rel="next"` } : {};
      return Response.json(items, { headers });
    }
    if (u.pathname === "/admin/touch" && req.method === "POST") {
      const id = Number(u.searchParams.get("id"));
      const max = Math.max(...events.map((e) => e.updated_at));
      events = events.map((e) => (e.id === id ? { ...e, title: `${e.title} (محدّث)`, updated_at: max + 1 } : e));
      return Response.json({ ok: true });
    }
    if (u.pathname === "/page/1") {
      return new Response(`<!doctype html><html lang="ar"><head><title>دليل السفر إلى أبها</title></head><body><h1>أبها</h1><p>أبها مدينة جبلية في جنوب المملكة تشتهر بالضباب والمدرجات الزراعية وقرية رجال ألمع التراثية.</p><h2>الطقس</h2><p>يكون الطقس معتدلًا في الصيف، لذلك يقصدها المصطافون من الرياض وجدة.</p></body></html>`, { headers: { "content-type": "text/html; charset=utf-8" } });
    }
    return new Response("not found", { status: 404 });
  },
});
console.log(`rest fake on http://127.0.0.1:${PORT}`);
