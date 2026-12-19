// Builds the SQLite fixture: related `customers` and `orders` tables with Arabic names and cities.
//   bun tests/fixtures/sqlite-fixture.ts /path/to/lake.sqlite
import { Database } from "bun:sqlite";
import { rmSync } from "node:fs";

const FIRST = ["أحمد", "فاطمة", "محمد", "نورة", "عبدالله", "سارة", "خالد", "ريم", "سلمان", "هيا", "فهد", "لمى", "عمر", "جود", "يوسف", "منيرة", "تركي", "العنود", "ماجد", "دانة"];
const LAST = ["العتيبي", "القحطاني", "الشهري", "الدوسري", "الزهراني", "الغامدي", "الحربي", "المطيري", "السبيعي", "العنزي"];
const CITIES = ["الرياض", "جدة", "الدمام", "مكة المكرمة", "المدينة المنورة"];
const PRODUCTS = ["تمر سكري", "قهوة عربية", "عسل سدر", "بخور عود", "زعفران"];

export const CUSTOMERS = 20;
export const ORDERS = 50;

export function makeSqliteFixture(path: string): void {
  rmSync(path, { force: true });
  const db = new Database(path, { create: true });
  db.run(`CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT NOT NULL, city TEXT NOT NULL, phone TEXT, joined_at TEXT NOT NULL, notes TEXT)`);
  db.run(`CREATE TABLE orders (id INTEGER PRIMARY KEY, customer_id INTEGER NOT NULL REFERENCES customers(id), product TEXT NOT NULL, quantity INTEGER NOT NULL, total REAL NOT NULL, status TEXT NOT NULL, updated_at TEXT NOT NULL)`);
  const base = Date.parse("2026-01-01T00:00:00Z");
  const ins = db.prepare("INSERT INTO customers VALUES (?, ?, ?, ?, ?, ?)");
  for (let i = 1; i <= CUSTOMERS; i++) {
    const city = CITIES[i % CITIES.length]!;
    ins.run(i, `${FIRST[i - 1]} ${LAST[i % LAST.length]}`, city, `05${String(10000000 + i * 7919).slice(0, 8)}`, new Date(base + i * 86_400_000).toISOString().slice(0, 10), `عميل من ${city} يفضل التوصيل المسائي ويطلب الفاتورة باسم الشركة دائمًا.`);
  }
  const ord = db.prepare("INSERT INTO orders VALUES (?, ?, ?, ?, ?, ?, ?)");
  for (let i = 1; i <= ORDERS; i++) {
    const qty = (i % 5) + 1;
    ord.run(i, ((i * 7) % CUSTOMERS) + 1, PRODUCTS[i % PRODUCTS.length]!, qty, Math.round(qty * (35 + (i % 9) * 12.5) * 100) / 100, i % 4 === 0 ? "ملغى" : i % 3 === 0 ? "قيد الشحن" : "مكتمل", new Date(base + i * 3_600_000).toISOString());
  }
  db.close();
}

if (import.meta.main) {
  const p = process.argv[2];
  if (!p) throw new Error("usage: bun tests/fixtures/sqlite-fixture.ts <path>");
  makeSqliteFixture(p);
  console.log(`wrote ${p}`);
}
