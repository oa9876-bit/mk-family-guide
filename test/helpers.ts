import { handle, newSession, type Ctx } from "../src/dialog.ts";
import type { Reply, SavedOrder, Session } from "../src/types.ts";

export const at = (iso: string) => Date.parse(iso + "+05:00");
export const DAY = "2026-12-28T13:00:00";

/** Гость, который разговаривает с ботом без интернета и базы. «#id» означает нажатие кнопки. */
export function guest(iso = DAY, ai?: Ctx["ai"]) {
  const orders: SavedOrder[] = []; const log: string[] = []; const s: Session = newSession();
  const ctx: Ctx & { now: number } = {
    now: at(iso), ai,
    lastOrder: async () => orders.filter((o) => o.status !== "cancelled").at(-1),
    activeOrder: async () => orders.filter((o) => o.status === "new" || o.status === "accepted").at(-1),
    createOrder: async (o) => {
      const old = orders.find((x) => x.draft === o.draft); if (old) return old;
      const n: SavedOrder = { ...o, id: orders.length + 1, user: "u", channel: "web", status: "new", createdAt: ctx.now }; orders.push(n); return n;
    },
    cancelOrder: async (id) => { const o = orders.find((x) => x.id === id)!; if (o.status !== "new") return false; o.status = "cancelled"; return true; },
    moveOrder: async (id, time) => { const o = orders.find((x) => x.id === id)!; if (o.status !== "new") return false; o.order.time = time; return true; },
    deleteUser: async () => { orders.length = 0; log.push("deleted"); },
    callManager: async (n) => { log.push("manager:" + n); }, forward: async (t) => { log.push("forward:" + t); },
    event: async (k, v) => { log.push(`${k}:${v}`); },
  };
  let last: Reply[] = [];
  return {
    s, ctx, orders, log,
    async say(...lines: string[]): Promise<string> {
      for (const x of lines) last = await handle(s, x.startsWith("#") ? { text: "", button: x.slice(1) } : { text: x }, ctx);
      return last.map((r) => r.text).join("\n");
    },
    buttons: () => last.flatMap((r) => r.buttons ?? []).map((b) => b.id),
    replies: () => last,
  };
}
