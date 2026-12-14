import test from "node:test";
import assert from "node:assert/strict";
import {
  isExtendedAbout30Days,
  selectTargetProducts,
  validateUntilDate,
  moscowTodayPlusDays,
  maskSecret,
  normalizeOzonTimerSettings,
  defaultOzonTimerSettings,
} from "./load-ozon-action-timer.mjs";
import { moscowDateKey, moscowClock } from "./load-ozon-stocks.mjs";

test("окно продления 27–33 дня и срок должен вырасти", () => {
  const start = Date.parse("2026-12-04T12:13:00+03:00");
  const before = "2027-01-02T21:47:00.000Z";
  const after = "2027-01-03T13:13:06.798627Z";
  assert.equal(isExtendedAbout30Days(before, after, start).ok, true);

  assert.equal(isExtendedAbout30Days(before, "", start).reason, "нет статуса после обновления");
  assert.match(isExtendedAbout30Days(before, "2026-12-10T12:00:00.000Z", start).reason, /ожидали около 30/);
  assert.equal(
    isExtendedAbout30Days(after, before, start).reason,
    "срок не увеличился"
  );
});

test("выбор товаров: явный список, исключения, только включённые", () => {
  const products = [
    { productId: "1", offerId: "A", archived: false },
    { productId: "2", offerId: "B", archived: false },
    { productId: "3", offerId: "C", archived: false },
    { productId: "4", offerId: "D", archived: true },
  ];
  const statusMap = new Map([
    ["1", { enabled: true, expiredAt: "2027-01-01T00:00:00Z" }],
    ["2", { enabled: false, expiredAt: "" }],
    ["3", { enabled: true, expiredAt: "2027-01-02T00:00:00Z" }],
  ]);

  const explicit = selectTargetProducts(
    products,
    normalizeOzonTimerSettings({
      mode: "explicit",
      productIds: ["1", "2", "4"],
      excludeProductIds: ["2"],
    }),
    statusMap
  );
  assert.deepEqual(
    explicit.map((p) => p.productId),
    ["1"]
  );

  const enabled = selectTargetProducts(
    products,
    normalizeOzonTimerSettings({ mode: "enabled" }),
    statusMap
  );
  assert.deepEqual(
    enabled.map((p) => p.productId).sort(),
    ["1", "3"]
  );

  const all = selectTargetProducts(
    products,
    normalizeOzonTimerSettings({ mode: "all", excludeOfferIds: ["C"] }),
    statusMap
  );
  assert.deepEqual(
    all.map((p) => p.productId).sort(),
    ["1", "2"]
  );
});

test("валидация untilDate в окне сегодня…+30 МСК", () => {
  const now = new Date("2026-12-04T12:00:00+03:00");
  const min = moscowDateKey(now);
  const max = moscowTodayPlusDays(30, now);
  assert.equal(validateUntilDate(min, now).ok, true);
  assert.equal(validateUntilDate(max, now).ok, true);
  assert.equal(validateUntilDate("2026-12-03", now).ok, false);
  assert.equal(validateUntilDate(moscowTodayPlusDays(31, now), now).ok, false);
  assert.match(validateUntilDate("bad", now).error, /Дата должна быть/);
});

test("маскирование секретов в текстах", () => {
  const raw = 'Api-Key: super-secret-value OZON_SELLER_API_KEY=abc123 token=zzz';
  const masked = maskSecret(raw);
  assert.equal(masked.includes("super-secret-value"), false);
  assert.equal(masked.includes("abc123"), false);
  assert.equal(masked.includes("zzz"), false);
  assert.match(masked, /\*\*\*/);
});

test("настройки по умолчанию: explicit, orient, K=14, N=5", () => {
  const d = defaultOzonTimerSettings();
  assert.equal(d.mode, "explicit");
  assert.equal(d.dateMode, "orient");
  assert.equal(d.keyWarnDays, 14);
  assert.equal(d.thresholdDays, 5);
  assert.deepEqual(d.scheduleDays, [3, 19]);
});

test("расписание МСК: день и часы через moscowDateKey/moscowClock", () => {
  // 3 декабря 2026 15:00 МСК ≈ 12:00 UTC
  const at = new Date("2026-12-03T12:00:00Z");
  assert.equal(moscowDateKey(at), "2026-12-03");
  const clock = moscowClock(at);
  assert.equal(clock.hour, 15);
  assert.equal(clock.minute, 0);
});
