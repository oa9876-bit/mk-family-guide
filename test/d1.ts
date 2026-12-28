// Маленькая замена Cloudflare D1 для тестов: та же база SQLite, но в памяти компьютера.
import { DatabaseSync } from "node:sqlite";

export function fakeD1(): D1Database {
  const db = new DatabaseSync(":memory:");
  const prepare = (sql: string, args: unknown[] = []): any => ({
    bind: (...a: unknown[]) => prepare(sql, a),
    async run() { const r = db.prepare(sql).run(...(args as [])); return { success: true, results: [], meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } }; },
    async first() { return db.prepare(sql).get(...(args as [])) ?? null; },
    async all() { return { success: true, results: db.prepare(sql).all(...(args as [])), meta: {} }; },
  });
  return { prepare, batch: async (list: any[]) => { const out = []; for (const x of list) out.push(await x.run()); return out; } } as unknown as D1Database;
}
