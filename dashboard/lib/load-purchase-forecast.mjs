import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { odataAllPages } from "./odata.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const DATA_DIR = join(root, "data");
const USERS_DIR = join(DATA_DIR, "purchase-forecast");
const LEGACY_SETTINGS_FILE = join(DATA_DIR, "purchase-forecast.json");
const DATABASE = "ecotidy";
const EMPTY_GUID = "00000000-0000-0000-0000-000000000000";

function num(v) {
  const n = Number(String(v ?? "").replace(/\s+/g, "").replace(",", "."));
  return Number.isFinite(n) ? n : 0;
}

function round2(v) {
  return Math.round((num(v) + Number.EPSILON) * 100) / 100;
}

function round4(v) {
  return Math.round((num(v) + Number.EPSILON) * 10000) / 10000;
}

function normalizeArticle(value) {
  return String(value || "").trim();
}

function ensureDataDir() {
  if (!existsSync(DATA_DIR)) mkdirSync(DATA_DIR, { recursive: true });
  if (!existsSync(USERS_DIR)) mkdirSync(USERS_DIR, { recursive: true });
}

function sanitizeUserId(userId) {
  const id = String(userId || "").trim();
  if (!id) throw new Error("Не указан пользователь для настроек прогноза закупок");
  const safe = id.replace(/[^a-zA-Z0-9._-]+/g, "_").slice(0, 120);
  if (!safe) throw new Error("Некорректный идентификатор пользователя");
  return safe;
}

function settingsPathForUser(userId) {
  return join(USERS_DIR, `${sanitizeUserId(userId)}.json`);
}

function normalizeSettings(raw, fallback) {
  const horizon = Math.max(0, num(raw?.horizon ?? fallback.horizon));
  const items = Array.isArray(raw?.items)
    ? raw.items
        .map((row) => ({
          article: normalizeArticle(row.article || row.Артикул),
          dailyRate: num(row.dailyRate ?? row.СуточныйРасход),
          name: String(row.name || row.Номенклатура || "").trim() || undefined,
        }))
        .filter((row) => row.article)
    : fallback.items;
  const orders = {};
  if (raw?.orders && typeof raw.orders === "object") {
    for (const [key, value] of Object.entries(raw.orders)) {
      const article = normalizeArticle(key);
      if (!article) continue;
      orders[article] = num(value);
    }
  }
  const ignoreReadyStock = raw?.ignoreReadyStock === true || raw?.ignoreReadyStock === "true" || raw?.ignoreReadyStock === 1;
  return { horizon, items, orders, ignoreReadyStock };
}

export function defaultPurchaseForecastSettings() {
  return {
    horizon: 10,
    items: [],
    orders: {},
    ignoreReadyStock: false,
  };
}

/**
 * Настройки прогноза закупок — отдельно на каждого пользователя ЦУК.
 * @param {string} userId
 */
export function loadPurchaseForecastSettings(userId) {
  const fallback = defaultPurchaseForecastSettings();
  const path = settingsPathForUser(userId);
  if (existsSync(path)) {
    try {
      return normalizeSettings(JSON.parse(readFileSync(path, "utf8")), fallback);
    } catch {
      return fallback;
    }
  }
  // Старый общий файл — только первому пользователю, у кого ещё нет своего.
  if (existsSync(LEGACY_SETTINGS_FILE)) {
    try {
      const legacyRaw = JSON.parse(readFileSync(LEGACY_SETTINGS_FILE, "utf8"));
      if (Array.isArray(legacyRaw?.items)) {
        const migrated = normalizeSettings(legacyRaw, fallback);
        savePurchaseForecastSettings(userId, migrated);
        try {
          writeFileSync(`${LEGACY_SETTINGS_FILE}.bak`, JSON.stringify(legacyRaw, null, 2), "utf8");
          writeFileSync(
            LEGACY_SETTINGS_FILE,
            JSON.stringify({ migratedToUserId: sanitizeUserId(userId), at: new Date().toISOString() }, null, 2),
            "utf8"
          );
        } catch {
          /* ignore backup errors */
        }
        return migrated;
      }
    } catch {
      return fallback;
    }
  }
  return fallback;
}

/**
 * @param {string} userId
 * @param {{ horizon?: number, items?: Array, orders?: Record<string, number> }} next
 */
export function savePurchaseForecastSettings(userId, next) {
  ensureDataDir();
  const payload = {
    ...normalizeSettings(next, defaultPurchaseForecastSettings()),
    userId: sanitizeUserId(userId),
    updatedAt: new Date().toISOString(),
  };
  writeFileSync(settingsPathForUser(userId), JSON.stringify(payload, null, 2), "utf8");
  return payload;
}

async function findNomenclatureByArticle(article) {
  const key = normalizeArticle(article);
  if (!key) return null;
  const safe = key.replace(/'/g, "''");
  const exact = await odataAllPages(
    `Catalog_Номенклатура?$format=json&$filter=Артикул eq '${safe}' and DeletionMark eq false and IsFolder eq false&$select=Ref_Key,Description,Артикул,Code&$top=5`,
    { database: DATABASE, maxPages: 1 }
  );
  if (exact.length) return exact[0];
  // В 1С артикул иногда записан с пробелом по краям: точное eq после trim не находит карточку.
  const loose = await odataAllPages(
    `Catalog_Номенклатура?$format=json&$filter=substringof('${safe}', Артикул) and DeletionMark eq false and IsFolder eq false&$select=Ref_Key,Description,Артикул,Code&$top=20`,
    { database: DATABASE, maxPages: 1 }
  );
  return loose.find((row) => normalizeArticle(row.Артикул) === key) || null;
}

async function resolveByArticles(articles) {
  const map = new Map();
  const missing = [];
  const unique = [...new Set(articles.map(normalizeArticle).filter(Boolean))];
  for (const article of unique) {
    const row = await findNomenclatureByArticle(article);
    if (!row) {
      missing.push(article);
      continue;
    }
    map.set(article, row);
  }
  return { map, missing };
}

async function resolveByKeys(ids) {
  const map = new Map();
  const list = [...new Set(ids.filter((id) => id && id !== EMPTY_GUID))];
  for (let i = 0; i < list.length; i += 10) {
    const part = list.slice(i, i + 10);
    const filter = part.map((id) => `Ref_Key eq guid'${id}'`).join(" or ");
    const rows = await odataAllPages(
      `Catalog_Номенклатура?$format=json&$filter=${filter}&$select=Ref_Key,Description,Артикул,Code&$top=50`,
      { database: DATABASE, maxPages: 2 }
    );
    for (const row of rows) map.set(row.Ref_Key, row);
  }
  return map;
}

async function loadBalanceMap(register, field) {
  // 1С при $top=1000 отдаёт первую страницу и не возвращает nextLink.
  // Без $skip часть номенклатуры (в т.ч. эфирные масла) пропадает, остаток становится 0.
  const map = new Map();
  const pageSize = 1000;
  for (let page = 0, skip = 0; page < 200; page += 1, skip += pageSize) {
    const rows = await odataAllPages(
      `${register}/Balance()?$format=json&$top=${pageSize}&$skip=${skip}`,
      { database: DATABASE, maxPages: 1 }
    );
    for (const row of rows) {
      const key = row.Номенклатура_Key;
      if (!key || key === EMPTY_GUID) continue;
      map.set(key, (map.get(key) || 0) + num(row[field]));
    }
    if (rows.length < pageSize) break;
  }
  return map;
}

async function loadMainKitLines(ownerKeys) {
  /** @type {Map<string, { variantRef: string, variantName: string, lines: Array<{ ref: string, qty: number }> }>} */
  const byOwner = new Map();
  for (const owner of [...new Set(ownerKeys.filter(Boolean))]) {
    const variants = await odataAllPages(
      `Catalog_ВариантыКомплектацииНоменклатуры?$format=json&$filter=Owner_Key eq guid'${owner}' and Основной eq true and DeletionMark eq false&$select=Ref_Key,Description,Owner_Key&$top=5`,
      { database: DATABASE, maxPages: 1 }
    );
    if (!variants.length) continue;
    const variant = variants[0];
    const goods = await odataAllPages(
      `Catalog_ВариантыКомплектацииНоменклатуры_Товары?$format=json&$filter=Ref_Key eq guid'${variant.Ref_Key}'&$select=Номенклатура_Key,Количество&$top=200`,
      { database: DATABASE, maxPages: 2 }
    );
    byOwner.set(owner, {
      variantRef: variant.Ref_Key,
      variantName: variant.Description,
      lines: goods
        .filter((g) => g.Номенклатура_Key && g.Номенклатура_Key !== EMPTY_GUID)
        .map((g) => ({ ref: g.Номенклатура_Key, qty: num(g.Количество) })),
    });
  }
  return byOwner;
}

/** Подтянуть основные комплектации изделий и всех вложенных полуфабрикатов. */
async function loadKitsDeep(rootKeys, existing = new Map()) {
  const byOwner = existing;
  const pending = [...new Set((rootKeys || []).filter(Boolean))];
  const seen = new Set(byOwner.keys());
  while (pending.length) {
    const batch = [];
    while (pending.length && batch.length < 20) {
      const key = pending.pop();
      if (!key || seen.has(key) || key === EMPTY_GUID) continue;
      seen.add(key);
      batch.push(key);
    }
    if (!batch.length) break;
    const loaded = await loadMainKitLines(batch);
    for (const [owner, kit] of loaded) {
      byOwner.set(owner, kit);
      for (const line of kit.lines || []) {
        if (line.ref && !seen.has(line.ref)) pending.push(line.ref);
      }
    }
  }
  return byOwner;
}

/**
 * Разузлование до листьев: полуфабрикат с основной комплектацией дальше раскладывается.
 * Остаток и заказы полуфабриката уменьшают количество, которое нужно собрать из составляющих.
 * @param {Array<{ ref: string, qtyForCalc: number, dailyRate: number }>} products
 * @param {Map<string, { lines: Array<{ ref: string, qty: number }> }>} kits
 * @param {Map<string, number>} stockMap
 * @param {Map<string, number>} orderMap
 * @param {{ ignoreSemiStock?: boolean }} [opts]
 */
export function explodePurchaseComponents(products, kits, stockMap = new Map(), orderMap = new Map(), opts = {}) {
  const ignoreSemiStock = opts.ignoreSemiStock === true;
  /** @type {Map<string, { need: number, daily: number }>} */
  const leaves = new Map();
  const warnings = [];
  const queue = [];

  for (const product of products || []) {
    const kit = kits.get(product.ref);
    if (!kit?.lines?.length) continue;
    for (const line of kit.lines) {
      if (!line?.ref) continue;
      queue.push({
        ref: line.ref,
        need: num(product.qtyForCalc) * num(line.qty),
        daily: num(product.dailyRate) * num(line.qty),
        stack: [product.ref],
      });
    }
  }

  const addLeaf = (item) => {
    const cur = leaves.get(item.ref) || { need: 0, daily: 0 };
    cur.need += item.need;
    cur.daily = Math.max(cur.daily, item.daily);
    leaves.set(item.ref, cur);
  };

  while (queue.length) {
    const item = queue.shift();
    if (item.stack.includes(item.ref)) {
      warnings.push(`Цикл комплектации, позиция оставлена как комплектующее`);
      addLeaf(item);
      continue;
    }
    if (item.stack.length > 12) {
      warnings.push(`Слишком глубокая комплектация, позиция оставлена как комплектующее`);
      addLeaf(item);
      continue;
    }
    const kit = kits.get(item.ref);
    if (kit?.lines?.length) {
      let remaining = item.need;
      if (item.need > 0) {
        remaining = item.need - num(orderMap.get(item.ref));
        if (!ignoreSemiStock) remaining -= num(stockMap.get(item.ref));
      }
      if (remaining === 0) continue;
      const scale = item.need > 0 ? Math.max(0, remaining) / item.need : 1;
      const nextStack = item.stack.concat(item.ref);
      for (const line of kit.lines) {
        if (!line?.ref) continue;
        queue.push({
          ref: line.ref,
          need: remaining * num(line.qty),
          daily: item.daily * num(line.qty) * scale,
          stack: nextStack,
        });
      }
      continue;
    }
    addLeaf(item);
  }

  return { leaves, warnings };
}

/**
 * Повторяет логику Alsn_ТекстыЗапросовУТ: Макет + Макет2.
 * @param {{ userId: string, horizon?: number, items?: Array<{article:string,dailyRate:number}>, orders?: Record<string, number>, persist?: boolean, ignoreReadyStock?: boolean }} opts
 */
export async function loadPurchaseForecast(opts = {}) {
  const userId = opts.userId;
  const saved = loadPurchaseForecastSettings(userId);
  const horizon = Math.max(0, num(opts.horizon ?? saved.horizon ?? 10));
  const itemsInput = Array.isArray(opts.items) ? opts.items : saved.items;
  const ordersInput = opts.orders && typeof opts.orders === "object" ? opts.orders : saved.orders || {};
  const ignoreReadyStock =
    opts.ignoreReadyStock === true ||
    (opts.ignoreReadyStock == null && saved.ignoreReadyStock === true);

  if (opts.persist) {
    savePurchaseForecastSettings(userId, {
      horizon,
      items: itemsInput,
      orders: ordersInput,
      ignoreReadyStock,
    });
  }

  const normalizedItems = itemsInput
    .map((row) => ({
      article: normalizeArticle(row.article || row.Артикул),
      dailyRate: num(row.dailyRate ?? row.СуточныйРасход),
      nameHint: String(row.name || row.Номенклатура || "").trim(),
    }))
    .filter((row) => row.article);

  const { map: byArticle, missing } = await resolveByArticles(normalizedItems.map((r) => r.article));
  const warnings = [];
  if (missing.length) {
    warnings.push(`Не найдены артикулы: ${missing.join(", ")}`);
  }

  const stockMap = await loadBalanceMap("AccumulationRegister_ТоварыНаСкладах", "ВНаличииBalance");
  const orderMap = await loadBalanceMap("AccumulationRegister_ЗаказыПоставщикам", "ЗаказаноBalance");

  const products = [];
  for (const row of normalizedItems) {
    const nom = byArticle.get(row.article);
    if (!nom) continue;
    const stock = num(stockMap.get(nom.Ref_Key));
    // В макете 1 ЗаказаноОстаток принудительно 0 (СУММА(0)).
    const orderedInMaket1 = 0;
    const required = round2(row.dailyRate * horizon);
    const qtyForCalc = ignoreReadyStock
      ? required
      : round2(required - stock + orderedInMaket1);
    products.push({
      ref: nom.Ref_Key,
      article: nom.Артикул || row.article,
      name: nom.Description,
      dailyRate: round2(row.dailyRate),
      horizon,
      required,
      stock: round2(stock),
      ordered: orderedInMaket1,
      qtyForCalc,
    });
  }

  const kits = await loadKitsDeep(products.map((p) => p.ref));
  const exploded = explodePurchaseComponents(products, kits, stockMap, orderMap, {
    ignoreSemiStock: ignoreReadyStock,
  });
  const componentAgg = exploded.leaves;
  warnings.push(...exploded.warnings);

  const componentRefs = [...componentAgg.keys()];
  const names = await resolveByKeys(componentRefs);
  const components = [];
  for (const ref of componentRefs) {
    const agg = componentAgg.get(ref);
    const nom = names.get(ref);
    const stock = num(stockMap.get(ref));
    const ordered = num(orderMap.get(ref));
    const article = normalizeArticle(nom?.Артикул) || "";
    const orderKey = article || ref;
    const inOrder = num(ordersInput[orderKey] ?? ordersInput[article] ?? ordersInput[ref] ?? 0);
    const need = round4(agg.need);
    const daily = round4(agg.daily);
    const days = daily === 0 ? 0 : Math.round(stock / daily);
    const toOrder = round4(need - ordered - stock - inOrder);
    components.push({
      ref,
      article,
      code: nom?.Code || "",
      name: nom?.Description || ref,
      need,
      stock: round4(stock),
      days,
      ordered: round4(ordered),
      inOrder: round4(inOrder),
      toOrder,
    });
  }

  components.sort((a, b) => a.name.localeCompare(b.name, "ru"));

  const withoutKit = products.filter((p) => !kits.has(p.ref)).map((p) => p.name);
  if (withoutKit.length) {
    warnings.push(`Без основного варианта комплектации (не попали во вторую таблицу): ${withoutKit.join(", ")}`);
  }

  return {
    database: DATABASE,
    organization: "ПЕРВЫЙ ИНТЕГРАТОР ООО",
    horizon,
    ignoreReadyStock,
    items: normalizedItems.map((row) => ({
      article: row.article,
      dailyRate: round2(row.dailyRate),
      name: byArticle.get(row.article)?.Description || row.nameHint || "",
      found: byArticle.has(row.article),
    })),
    products,
    components,
    orders: ordersInput,
    warnings,
    meta: {
      productCount: products.length,
      componentCount: components.length,
      stockRows: stockMap.size,
      orderRows: orderMap.size,
      generatedAt: new Date().toISOString(),
    },
    note: ignoreReadyStock
      ? "База ecotidy. Остатки готовой продукции и полуфабрикатов не вычитаются: считается только потребность. Остатки комплектующих по-прежнему уменьшают «К заказу»."
      : "База ecotidy. Таблица 1: суточный расход × горизонт − остаток. Таблица 2: разузлование основного варианта комплектации до составляющих (полуфабрикаты раскрываются дальше), остатки и заказы поставщикам.",
  };
}

export async function lookupNomenclatureByArticle(article) {
  return findNomenclatureByArticle(article);
}

/**
 * Поиск номенклатуры в ecotidy по подстроке названия или артикула.
 * @param {string} query
 * @param {{ limit?: number }} [opts]
 */
export async function searchNomenclature(query, opts = {}) {
  const q = String(query || "").trim();
  if (q.length < 2) {
    return { query: q, rows: [], note: "Введите минимум 2 символа" };
  }
  const escaped = q.replace(/'/g, "''");
  const limit = Math.min(80, Math.max(5, Number(opts.limit) || 40));
  const filter =
    `DeletionMark eq false and IsFolder eq false and (` +
    `substringof('${escaped}',Description) or substringof('${escaped}',Артикул)` +
    `)`;
  const rows = await odataAllPages(
    `Catalog_Номенклатура?$format=json&$filter=${filter}&$select=Ref_Key,Description,Артикул,Code&$orderby=Description&$top=${limit}`,
    { database: DATABASE, maxPages: 1 }
  );
  return {
    query: q,
    rows: rows.map((row) => ({
      ref: row.Ref_Key,
      name: row.Description || "",
      article: normalizeArticle(row.Артикул),
      code: row.Code || "",
    })),
  };
}
