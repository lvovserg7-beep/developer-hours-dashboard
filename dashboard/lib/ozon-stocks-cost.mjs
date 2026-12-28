import { odataGet } from "./odata.mjs";
import { ozonSellerCredentials } from "./ozon-seller.mjs";

const DB = "ecotidy";
const EMPTY = "00000000-0000-0000-0000-000000000000";
const PAGE = 2000;
const MAX_PAGES = 100;
// Те же поля, что в расчёте себестоимости Озон; длинный $select IIS не пропускает.
const COST_FIELDS = ["Стоимость", "ДопРасходы"];
const UPR_FIELDS = ["СтоимостьУпр", "ДопРасходыУпр"];

const inflight = new Map();

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function round2(v) {
  return Math.round((num(v) + Number.EPSILON) * 100) / 100;
}

async function fetchAll(path, pageSize = PAGE) {
  const rows = [];
  for (let page = 0; page < MAX_PAGES; page++) {
    let chunk = null;
    let lastErr = null;
    for (let attempt = 0; attempt < 3 && !chunk; attempt++) {
      try {
        const data = await odataGet(`${path}&$top=${pageSize}&$skip=${page * pageSize}`, DB);
        chunk = data.value || [];
      } catch (err) {
        lastErr = err;
        await new Promise((r) => setTimeout(r, 700 * (attempt + 1)));
      }
    }
    if (!chunk) throw lastErr;
    rows.push(...chunk);
    if (chunk.length < pageSize) return rows;
  }
  throw new Error("1С вернула слишком много строк себестоимости");
}

function shiftMonths(ymd, months) {
  const [y, m, d] = ymd.split("-").map(Number);
  const target = new Date(Date.UTC(y, m - 1 + months, 1));
  const last = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  target.setUTCDate(Math.min(d, last));
  return target.toISOString().slice(0, 10);
}

function nextDay(ymd) {
  const [y, m, d] = ymd.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10);
}

export function costPeriod(date) {
  return { from: shiftMonths(date, -3), to: date };
}

function costSelect(suffixes) {
  return suffixes.flatMap((s) => [...COST_FIELDS, ...UPR_FIELDS].map((f) => `${f}${s}`));
}

function costOf(row, suffix) {
  const main = COST_FIELDS.reduce((s, f) => s + num(row[`${f}${suffix}`]), 0);
  return main || UPR_FIELDS.reduce((s, f) => s + num(row[`${f}${suffix}`]), 0);
}

/**
 * Средневзвешенная себестоимость по номенклатуре.
 * Партии с нулевой стоимостью (оприходование излишков отгруженных товаров) пропускаются,
 * иначе они занижают среднюю.
 */
export function averageCosts(rows, keyToNom, suffix) {
  const batches = new Map();
  for (const row of rows) {
    const nom = keyToNom.get(row.АналитикаУчетаНоменклатуры_Key);
    if (!nom) continue;
    const id = `${nom}|${row.Партия || ""}`;
    const b = batches.get(id) || { nom, qty: 0, sum: 0 };
    b.qty += num(row[`Количество${suffix}`]);
    b.sum += costOf(row, suffix);
    batches.set(id, b);
  }
  const agg = new Map();
  for (const b of batches.values()) {
    if (b.qty <= 0 || b.sum <= 0) continue;
    const a = agg.get(b.nom) || { qty: 0, sum: 0 };
    a.qty += b.qty;
    a.sum += b.sum;
    agg.set(b.nom, a);
  }
  const out = new Map();
  for (const [nom, a] of agg) out.set(nom, a.sum / a.qty);
  return out;
}

async function loadMapping() {
  const clientId = String(ozonSellerCredentials()?.clientId || "");
  const [rows, accounts] = await Promise.all([
    fetchAll("InformationRegister_Ozon_СоответствиеТоваров?$format=json&$select=Номенклатура_Key,offer_id,SKU,Аккаунт_Key"),
    odataGet("Catalog_Ozon_Аккаунты?$format=json&$select=Ref_Key,ClientId", DB).then((d) => d.value || []).catch(() => []),
  ]);
  const own = new Set(accounts.filter((a) => clientId && String(a.ClientId) === clientId).map((a) => a.Ref_Key));
  const byOffer = new Map();
  const bySku = new Map();
  // Записи своего кабинета идут последними и перекрывают чужие.
  const ordered = [...rows].sort((a, b) => Number(own.has(a.Аккаунт_Key)) - Number(own.has(b.Аккаунт_Key)));
  for (const r of ordered) {
    const nom = r.Номенклатура_Key;
    if (!nom || nom === EMPTY) continue;
    const offer = String(r.offer_id || "").trim();
    const sku = String(r.SKU || "").trim();
    if (offer) byOffer.set(offer, nom);
    if (sku && sku !== "0") bySku.set(sku, nom);
  }
  return { byOffer, bySku };
}

async function loadCosts(date) {
  const period = costPeriod(date);
  const mapping = await loadMapping();
  const keys = await fetchAll(
    "Catalog_КлючиАналитикиУчетаНоменклатуры?$format=json&$select=Ref_Key,Номенклатура_Key&$orderby=Ref_Key",
    5000
  );
  const keyToNom = new Map(keys.map((k) => [k.Ref_Key, k.Номенклатура_Key]));
  const select = ["АналитикаУчетаНоменклатуры_Key", "Партия", "КоличествоExpense", "КоличествоReceipt", ...costSelect(["Expense", "Receipt"])];
  const turnovers = await fetchAll(
    `AccumulationRegister_СебестоимостьТоваров/Turnovers(StartPeriod=datetime'${period.from}T00:00:00',EndPeriod=datetime'${period.to}T23:59:59',Dimensions='АналитикаУчетаНоменклатуры,Партия')?$format=json&$select=${select.join(",")}`
  );
  const expense = averageCosts(turnovers, keyToNom, "Expense");
  const receipt = averageCosts(turnovers, keyToNom, "Receipt");
  return { period, mapping, keyToNom, expense, receipt };
}

async function loadBalanceCosts(date, keyToNom) {
  const select = ["АналитикаУчетаНоменклатуры_Key", "Партия", "КоличествоBalance", ...costSelect(["Balance"])];
  const rows = await fetchAll(
    `AccumulationRegister_СебестоимостьТоваров/Balance(Period=datetime'${nextDay(date)}T00:00:00',Dimensions='АналитикаУчетаНоменклатуры,Партия')?$format=json&$select=${select.join(",")}`
  );
  return averageCosts(rows, keyToNom, "Balance");
}

function costsFor(date) {
  if (!inflight.has(date)) {
    inflight.set(date, loadCosts(date).finally(() => inflight.delete(date)));
  }
  return inflight.get(date);
}

function itemKey(row) {
  return row.offerId || row.sku || row.name || "";
}

/** Добавляет себестоимость из 1С ecotidy к строкам и всем итогам отчёта остатков. */
export async function attachOzonStocksCost(report) {
  if (!report || report.missing) return report;
  const date = report.date;
  const period = costPeriod(date);
  try {
    const costs = await costsFor(date);
    const nomOf = (row) => costs.mapping.bySku.get(String(row.sku || "")) || costs.mapping.byOffer.get(String(row.offerId || "").trim()) || null;
    const needBalance = report.rows.some((row) => {
      const nom = nomOf(row);
      return nom && !costs.expense.has(nom) && !costs.receipt.has(nom);
    });
    const balance = needBalance ? await loadBalanceCosts(date, costs.keyToNom) : new Map();

    const unitFor = (row) => {
      const nom = nomOf(row);
      if (!nom) return { unit: null, source: "nomap" };
      if (costs.expense.has(nom)) return { unit: round2(costs.expense.get(nom)), source: "expense" };
      if (costs.receipt.has(nom)) return { unit: round2(costs.receipt.get(nom)), source: "receipt" };
      if (balance.has(nom)) return { unit: round2(balance.get(nom)), source: "balance" };
      return { unit: null, source: "none" };
    };

    const byWh = new Map();
    const byCl = new Map();
    const byItem = new Map();
    let total = 0;
    let missingQty = 0;
    const rows = report.rows.map((row) => {
      const { unit, source } = unitFor(row);
      const qty = num(row.total);
      const costTotal = unit == null ? null : round2(unit * qty);
      const add = costTotal || 0;
      if (unit == null) missingQty += qty;
      total += add;
      const wh = row.warehouse || "Без склада";
      byWh.set(wh, (byWh.get(wh) || 0) + add);
      byCl.set(row.cluster, (byCl.get(row.cluster) || 0) + add);
      const key = itemKey(row);
      const item = byItem.get(key) || {
        offerId: row.offerId, sku: row.sku, name: row.name,
        free: 0, reserved: 0, promised: 0, total: 0,
        unitCost: unit, costTotal: unit == null ? null : 0, costSource: source,
      };
      item.free += num(row.free);
      item.reserved += num(row.reserved);
      item.promised += num(row.promised);
      item.total += qty;
      if (item.costTotal != null) item.costTotal = round2(item.costTotal + add);
      byItem.set(key, item);
      return { ...row, unitCost: unit, costTotal, costSource: source };
    });
    const items = [...byItem.values()].sort((a, b) => (b.costTotal || 0) - (a.costTotal || 0) || b.total - a.total);
    const missing = items.filter((i) => i.unitCost == null).map((i) => i.offerId || i.sku);
    const fallback = items.filter((i) => i.costSource === "balance").map((i) => i.offerId || i.sku);
    return {
      ...report,
      rows,
      totals: { ...report.totals, costTotal: round2(total) },
      byCluster: report.byCluster.map((c) => ({ ...c, costTotal: round2(byCl.get(c.cluster) || 0) })),
      byWarehouse: report.byWarehouse.map((w) => ({ ...w, costTotal: round2(byWh.get(w.warehouse) || 0) })),
      byItem: items,
      cost: { ...period, missing, missingQty, fallback },
    };
  } catch (err) {
    console.warn("Ozon stocks cost:", err.message || err);
    return { ...report, costError: "Не удалось получить себестоимость из 1С. Попробуйте сформировать отчёт ещё раз." };
  }
}
