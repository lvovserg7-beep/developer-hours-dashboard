import test from "node:test";
import assert from "node:assert/strict";
import { explodePurchaseComponents } from "./load-purchase-forecast.mjs";

test("полуфабрикат раскладывается до составляющих", () => {
  const kits = new Map([
    [
      "set",
      {
        lines: [
          { ref: "semi", qty: 2 },
          { ref: "bag", qty: 1 },
        ],
      },
    ],
    [
      "semi",
      {
        lines: [
          { ref: "herb", qty: 3 },
          { ref: "wrap", qty: 1 },
        ],
      },
    ],
  ]);
  const { leaves } = explodePurchaseComponents(
    [{ ref: "set", qtyForCalc: 10, dailyRate: 1 }],
    kits,
    new Map(),
    new Map()
  );
  assert.equal(leaves.has("semi"), false);
  assert.equal(leaves.get("herb").need, 60);
  assert.equal(leaves.get("wrap").need, 20);
  assert.equal(leaves.get("bag").need, 10);
});

test("остаток полуфабриката уменьшает потребность в составляющих", () => {
  const kits = new Map([
    ["set", { lines: [{ ref: "semi", qty: 1 }] }],
    ["semi", { lines: [{ ref: "herb", qty: 4 }] }],
  ]);
  const { leaves } = explodePurchaseComponents(
    [{ ref: "set", qtyForCalc: 10, dailyRate: 2 }],
    kits,
    new Map([["semi", 3]]),
    new Map([["semi", 1]])
  );
  // 10 − 3 в наличии − 1 заказано = 6 полуфабрикатов × 4 = 24
  assert.equal(leaves.get("herb").need, 24);
  assert.equal(leaves.has("semi"), false);
});

test("если полуфабриката хватает на складе, составляющие не появляются", () => {
  const kits = new Map([
    ["set", { lines: [{ ref: "semi", qty: 1 }] }],
    ["semi", { lines: [{ ref: "herb", qty: 4 }] }],
  ]);
  const { leaves } = explodePurchaseComponents(
    [{ ref: "set", qtyForCalc: 5, dailyRate: 1 }],
    kits,
    new Map([["semi", 5]]),
    new Map()
  );
  assert.equal(leaves.size, 0);
});

test("флаг игнора остатка полуфабриката считает полную потребность составляющих", () => {
  const kits = new Map([
    ["set", { lines: [{ ref: "semi", qty: 1 }] }],
    ["semi", { lines: [{ ref: "herb", qty: 4 }] }],
  ]);
  const { leaves } = explodePurchaseComponents(
    [{ ref: "set", qtyForCalc: 5, dailyRate: 1 }],
    kits,
    new Map([["semi", 5]]),
    new Map(),
    { ignoreSemiStock: true }
  );
  assert.equal(leaves.get("herb").need, 20);
  assert.equal(leaves.has("semi"), false);
});

test("цикл комплектации не зацикливает расчёт", () => {
  const kits = new Map([
    ["a", { lines: [{ ref: "b", qty: 1 }] }],
    ["b", { lines: [{ ref: "a", qty: 1 }] }],
  ]);
  const { leaves, warnings } = explodePurchaseComponents(
    [{ ref: "a", qtyForCalc: 2, dailyRate: 1 }],
    kits
  );
  assert.ok(warnings.length);
  assert.equal(leaves.has("a"), true);
});
