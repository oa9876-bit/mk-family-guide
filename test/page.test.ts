// Главная страница не должна расходиться с меню: названия, адреса, часы, блюда и цены берём из одной базы.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { MENU, RESTAURANTS } from "../src/menu.data.ts";

const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8").replaceAll("&nbsp;", " ").replaceAll("&amp;", "&");
const cards = html.split('<li class="place">').slice(1);

test("на странице те же рестораны, адреса и часы, что в базе", () => {
  assert.equal(cards.length, RESTAURANTS.length);
  for (const r of RESTAURANTS) {
    const card = cards.find((x) => x.includes(`<h3>${r.name}</h3>`));
    assert.ok(card, r.name);
    assert.ok(html.includes(`data-place="${r.name}"`), r.name);
    for (const b of r.branches) assert.ok(card.includes(`<p>${b.address}<br><span data-open="${b.opens}" data-close="${b.closes}">`), `${r.name}: ${b.address}`);
  }
});

test("цены блюд на странице совпадают с меню", () => {
  for (const card of cards) {
    const place = card.match(/<h3>(.+?)<\/h3>/)![1];
    const [, dish, price] = card.match(/class="order"><p>(.+?)<br><b>([\d ]+) ₸/)!;
    const item = MENU.find((m) => m.r === place && m.n.toLowerCase() === dish.toLowerCase());
    assert.equal(item?.p, Number(price.replace(/ /g, "")), `${place}: ${dish}`);
  }
});

test("все рисунки, на которые ссылается страница, лежат в проекте", () => {
  for (const [, src] of html.matchAll(/(?:src|href)="([^"#]+)"/g)) assert.ok(existsSync(new URL("../public/" + src, import.meta.url)), src);
});
