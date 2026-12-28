// Время и часы работы. Всё считается по времени Актобе (UTC+5).
import { CONFIG } from "./config.ts";
import { RESTAURANTS } from "./menu.data.ts";
import type { Lang } from "./types.ts";

const MIN = 60_000;
const DAY = 1440 * MIN;
const OFFSET = CONFIG.utcOffsetHours * 60 * MIN;

const minutes = (hhmm: string) => { const [h, m] = hhmm.split(":").map(Number); return h * 60 + m; };

/** Полночь местного дня, в который попадает момент t. */
export const localMidnight = (t: number) => Math.floor((t + OFFSET) / DAY) * DAY - OFFSET;
export const at = (dayStart: number, min: number) => dayStart + min * MIN;
export const localMinutes = (t: number) => Math.floor((t - localMidnight(t)) / MIN);
export const localDay = (t: number) => new Date(t + OFFSET).toISOString().slice(0, 10);
export const localMonth = (t: number) => localDay(t).slice(0, 7);

export function clock(t: number): string {
  const d = new Date(t + OFFSET);
  return `${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")}`;
}

export function when(t: number, now: number, lang: Lang): string {
  const days = Math.round((localMidnight(t) - localMidnight(now)) / DAY);
  if (days <= 0) return clock(t);
  if (days === 1) return lang === "kk" ? `ертең ${clock(t)}` : `завтра в ${clock(t)}`;
  return `${localDay(t).slice(8)}.${localDay(t).slice(5, 7)} ${clock(t)}`;
}

export type Mode = "delivery" | "pickup" | "any";

/** Промежутки, когда заказ может быть готов: ресторан открыт, и на готовку есть 60 минут. */
function windows(place: string, mode: Mode, now: number, branch?: number): [number, number][] {
  const r = RESTAURANTS.find((x) => x.name === place);
  if (!r) return [];
  const prep = CONFIG.delivery.minMinutes;
  const out: [number, number][] = [];
  const day0 = localMidnight(now);
  for (let d = -1; d <= CONFIG.delivery.maxDaysAhead; d++) {
    const day = day0 + d * DAY;
    r.branches.forEach((b, i) => {
      if (branch !== undefined && branch !== i) return;
      const open = minutes(b.opens);
      let close = minutes(b.closes);
      if (close <= open) close += 1440;              // закрывается после полуночи
      const pickup: [number, number] = [open + prep, close];
      const courier: [number, number] = [
        Math.max(open + prep, minutes(CONFIG.delivery.opens)),
        Math.min(close, minutes(CONFIG.delivery.closes)),
      ];
      const [a, z] = mode === "delivery" ? courier : pickup;
      const from = Math.max(at(day, a), now + prep * MIN);
      if (from <= at(day, z)) out.push([from, at(day, z)]);
    });
  }
  return out.sort((a, b) => a[0] - b[0]);
}

const roundUp = (t: number) => Math.ceil(t / (5 * MIN)) * 5 * MIN;

/** Ближайшее реальное время заказа. */
export function earliest(place: string, mode: Mode, now: number, branch?: number): number | undefined {
  for (const [a, z] of windows(place, mode, now, branch)) { const t = roundUp(a); if (t <= z) return t; }
  return undefined;
}

/** Реальное время, самое близкое к тому, что просит гость: чуть раньше или чуть позже. */
export function nearest(place: string, mode: Mode, now: number, want: number, branch?: number): number | undefined {
  let best: number | undefined;
  for (const [a, z] of windows(place, mode, now, branch)) {
    const from = roundUp(a);
    const t = Math.min(Math.max(from, roundUp(want)), z);
    if (from <= z && (best === undefined || Math.abs(t - want) < Math.abs(best - want))) best = t;
  }
  return best;
}

export const fits = (place: string, mode: Mode, now: number, t: number, branch?: number) =>
  windows(place, mode, now, branch).some(([a, z]) => t >= a - MIN && t <= z);

/** Можно ли сделать заказ прямо сейчас: без долгого ожидания открытия. */
export function openNow(place: string, now: number, mode: Mode = "any"): boolean {
  const t = earliest(place, mode, now);
  return t !== undefined && t - now <= (CONFIG.delivery.minMinutes + 15) * MIN;
}

export function hoursText(place: string): string {
  const r = RESTAURANTS.find((x) => x.name === place);
  if (!r) return "";
  return r.branches.map((b) => `${b.address}: ${b.opens}–${b.closes}`).join("\n");
}
