import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  ozonSellerPost,
  ozonSellerTimerConfigured,
  ozonSellerTimerCredentials,
} from "./ozon-seller.mjs";
import { moscowDateKey, moscowClock } from "./load-ozon-stocks.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const DATA_DIR = join(root, "data", "ozon-action-timer");
const SETTINGS_PATH = join(DATA_DIR, "settings.json");
const STATE_PATH = join(DATA_DIR, "state.json");
const RUNS_DIR = join(DATA_DIR, "runs");

const ALLOWED_PATHS = new Set([
  "/v3/product/list",
  "/v1/product/action/timer/status",
  "/v1/product/action/timer/update",
  "/v1/roles",
]);

const BATCH = 1000;
const RETRY_DELAYS_MS = [5000, 10000, 20000, 40000];
const MAX_SOFT_RETRIES = 5;
const EXPECTED_EXTEND_MIN_DAYS = 27;
const EXPECTED_EXTEND_MAX_DAYS = 33;
const MAX_HISTORY = 20;

/** @type {Promise<object>|null} */
let ozonTimerInflight = null;
/** @type {object|null} */
let ozonTimerProgress = null;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function ensureDirs() {
  if (!existsSync(DATA_DIR)) mkdirSync(DATA_DIR, { recursive: true });
  if (!existsSync(RUNS_DIR)) mkdirSync(RUNS_DIR, { recursive: true });
}

function atomicWrite(path, payload) {
  ensureDirs();
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, JSON.stringify(payload, null, 2), "utf8");
  renameSync(tmp, path);
}

function readJson(path, fallback) {
  if (!existsSync(path)) return fallback;
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return fallback;
  }
}

export function maskSecret(text) {
  const raw = String(text ?? "");
  if (!raw) return raw;
  return raw
    .replace(/Api-Key["\s:=]+[^\s"',}]+/gi, "Api-Key ***")
    .replace(/OZON_SELLER_(?:TIMER_)?API_KEY["\s:=]+[^\s"',}]+/gi, (m) => m.replace(/=.*/, "=***"))
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, "***")
    .replace(/(api[_-]?key|token|secret)(["\s:=]+)([^\s"',}]+)/gi, "$1$2***");
}

function safeErrorText(err) {
  return maskSecret(String(err?.message || err || "ошибка"));
}

export function defaultOzonTimerSettings() {
  return {
    mode: "explicit",
    productIds: [],
    offerIds: [],
    excludeProductIds: [],
    excludeOfferIds: [],
    thresholdDays: 5,
    keyWarnDays: 14,
    scheduleDays: [3, 19],
    scheduleHour: 15,
    scheduleMinute: 0,
    dateMode: "orient",
    boardCacheMinutes: 15,
  };
}

function normalizeIdList(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  const seen = new Set();
  for (const item of list) {
    const v = String(item ?? "").trim();
    if (!v || seen.has(v)) continue;
    seen.add(v);
    out.push(v);
  }
  return out;
}

function normalizeIntList(list, fallback) {
  const src = Array.isArray(list) ? list : fallback;
  const out = [];
  for (const item of src) {
    const n = Number(item);
    if (!Number.isFinite(n)) continue;
    const i = Math.trunc(n);
    if (i < 1 || i > 31) continue;
    if (!out.includes(i)) out.push(i);
  }
  return out.length ? out.sort((a, b) => a - b) : [...fallback];
}

export function normalizeOzonTimerSettings(raw = {}) {
  const base = defaultOzonTimerSettings();
  const mode = ["explicit", "enabled", "all"].includes(raw.mode) ? raw.mode : base.mode;
  const dateMode = raw.dateMode === "gate" ? "gate" : "orient";
  const thresholdDays = Number(raw.thresholdDays);
  const keyWarnDays = Number(raw.keyWarnDays);
  const scheduleHour = Number(raw.scheduleHour);
  const scheduleMinute = Number(raw.scheduleMinute);
  const boardCacheMinutes = Number(raw.boardCacheMinutes);
  return {
    mode,
    productIds: normalizeIdList(raw.productIds),
    offerIds: normalizeIdList(raw.offerIds),
    excludeProductIds: normalizeIdList(raw.excludeProductIds),
    excludeOfferIds: normalizeIdList(raw.excludeOfferIds),
    thresholdDays: Number.isFinite(thresholdDays) && thresholdDays >= 0 ? Math.trunc(thresholdDays) : base.thresholdDays,
    keyWarnDays: Number.isFinite(keyWarnDays) && keyWarnDays >= 1 ? Math.trunc(keyWarnDays) : base.keyWarnDays,
    scheduleDays: normalizeIntList(raw.scheduleDays, base.scheduleDays),
    scheduleHour:
      Number.isFinite(scheduleHour) && scheduleHour >= 0 && scheduleHour <= 23
        ? Math.trunc(scheduleHour)
        : base.scheduleHour,
    scheduleMinute:
      Number.isFinite(scheduleMinute) && scheduleMinute >= 0 && scheduleMinute <= 59
        ? Math.trunc(scheduleMinute)
        : base.scheduleMinute,
    dateMode,
    boardCacheMinutes:
      Number.isFinite(boardCacheMinutes) && boardCacheMinutes >= 0
        ? Math.trunc(boardCacheMinutes)
        : base.boardCacheMinutes,
  };
}

export function loadOzonTimerSettings() {
  return normalizeOzonTimerSettings(readJson(SETTINGS_PATH, defaultOzonTimerSettings()));
}

export function saveOzonTimerSettings(patch = {}) {
  const next = normalizeOzonTimerSettings({ ...loadOzonTimerSettings(), ...patch });
  atomicWrite(SETTINGS_PATH, next);
  return next;
}

function emptyState() {
  return {
    products: [],
    asOf: "",
    key: {
      configured: false,
      hasAdmin: false,
      expiresAt: "",
      roles: [],
    },
    lastRun: null,
    marks: {
      planned: {},
      daily: {},
      retries: {},
    },
    warnings: [],
  };
}

export function loadOzonTimerState() {
  const raw = readJson(STATE_PATH, emptyState());
  return {
    ...emptyState(),
    ...raw,
    products: Array.isArray(raw.products) ? raw.products : [],
    marks: {
      planned: raw.marks?.planned && typeof raw.marks.planned === "object" ? raw.marks.planned : {},
      daily: raw.marks?.daily && typeof raw.marks.daily === "object" ? raw.marks.daily : {},
      retries: raw.marks?.retries && typeof raw.marks.retries === "object" ? raw.marks.retries : {},
    },
    warnings: Array.isArray(raw.warnings) ? raw.warnings : [],
    key: {
      configured: !!raw.key?.configured,
      hasAdmin: !!raw.key?.hasAdmin,
      expiresAt: String(raw.key?.expiresAt || ""),
      roles: Array.isArray(raw.key?.roles) ? raw.key.roles : [],
    },
  };
}

function saveState(state) {
  atomicWrite(STATE_PATH, state);
}

async function timerPost(path, body = {}) {
  if (!ALLOWED_PATHS.has(path)) {
    throw new Error(`Ozon action timer: путь не из белого списка (${path})`);
  }
  const credentials = ozonSellerTimerCredentials();
  if (!credentials) {
    throw new Error(
      "Ozon Seller API не настроен. Укажите OZON_SELLER_CLIENT_ID и OZON_SELLER_API_KEY в dashboard/.env"
    );
  }
  return ozonSellerPost(path, body, { credentials });
}

async function withSoftRetry(label, fn) {
  let lastErr;
  for (let attempt = 0; attempt < MAX_SOFT_RETRIES; attempt += 1) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      const status = err?.status;
      if (status === 401 || status === 403 || status === 400 || status === 404) throw err;
      if (status === 429) throw err;
      if (attempt >= MAX_SOFT_RETRIES - 1) break;
      const delay = RETRY_DELAYS_MS[Math.min(attempt, RETRY_DELAYS_MS.length - 1)];
      console.warn(`Ozon action timer: ${label}, повтор ${attempt + 1}/${MAX_SOFT_RETRIES - 1} через ${delay} мс: ${safeErrorText(err)}`);
      await sleep(delay);
    }
  }
  throw lastErr;
}

export function formatMoscowDateTime(date = new Date()) {
  const d = date instanceof Date ? date : new Date(date);
  if (Number.isNaN(d.getTime())) return "";
  return new Intl.DateTimeFormat("ru-RU", {
    timeZone: "Europe/Moscow",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  })
    .format(d)
    .replace(",", "");
}

export function moscowTodayPlusDays(days, now = new Date()) {
  const key = moscowDateKey(now);
  const [y, m, d] = key.split("-").map(Number);
  const utc = new Date(Date.UTC(y, m - 1, d + Number(days || 0), 12, 0, 0));
  return moscowDateKey(utc);
}

export function validateUntilDate(untilDate, now = new Date()) {
  const value = String(untilDate || "").trim();
  const min = moscowDateKey(now);
  const max = moscowTodayPlusDays(30, now);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return { ok: false, min, max, error: `Дата должна быть от ${fmtRu(min)} до ${fmtRu(max)}` };
  }
  if (value < min || value > max) {
    return { ok: false, min, max, error: `Дата должна быть от ${fmtRu(min)} до ${fmtRu(max)}` };
  }
  return { ok: true, min, max, value };
}

function fmtRu(isoDay) {
  const [y, m, d] = String(isoDay).split("-");
  return `${d}.${m}.${y}`;
}

export function daysBetweenMs(fromMs, toMs) {
  return (toMs - fromMs) / (24 * 60 * 60 * 1000);
}

export function isExtendedAbout30Days(beforeIso, afterIso, startedAtMs) {
  if (!afterIso) return { ok: false, reason: "нет статуса после обновления" };
  const afterMs = Date.parse(afterIso);
  if (!Number.isFinite(afterMs)) return { ok: false, reason: "нет статуса после обновления" };
  const daysFromStart = daysBetweenMs(startedAtMs, afterMs);
  if (daysFromStart < EXPECTED_EXTEND_MIN_DAYS || daysFromStart > EXPECTED_EXTEND_MAX_DAYS) {
    return {
      ok: false,
      reason: `срок ${daysFromStart.toFixed(1)} дн., ожидали около 30`,
    };
  }
  const beforeMs = beforeIso ? Date.parse(beforeIso) : NaN;
  if (Number.isFinite(beforeMs) && afterMs <= beforeMs) {
    return { ok: false, reason: "срок не увеличился" };
  }
  return { ok: true, reason: "" };
}

function parseRolesPayload(data) {
  const rolesRaw = Array.isArray(data?.roles) ? data.roles : [];
  const roles = rolesRaw
    .map((r) => String(r?.name || r?.role || r || "").trim())
    .filter(Boolean);
  const hasAdmin = roles.some((name) => {
    const n = name.toLowerCase();
    return n === "admin" || n.includes("admin") && !n.includes("read only") && !n.includes("readonly");
  });
  // «Admin read only» — не полная Admin
  const hasFullAdmin = roles.some((name) => {
    const n = name.toLowerCase().replace(/\s+/g, " ").trim();
    return n === "admin" || n === "админ" || n === "administrator";
  });
  return {
    roles,
    hasAdmin: hasFullAdmin || (hasAdmin && !roles.some((n) => /read\s*only/i.test(n) && /admin/i.test(n))),
    expiresAt: String(data?.expires_at || data?.expiresAt || ""),
  };
}

export async function checkOzonTimerKey() {
  if (!ozonSellerTimerConfigured()) {
    return {
      configured: false,
      hasAdmin: false,
      expiresAt: "",
      roles: [],
      warning: {
        level: "critical",
        event: "Ключ Seller API не задан",
        at: formatMoscowDateTime(),
        detail: "Задайте OZON_SELLER_CLIENT_ID и OZON_SELLER_API_KEY (при необходимости OZON_SELLER_TIMER_API_KEY) в dashboard/.env",
      },
    };
  }
  try {
    const data = await withSoftRetry("roles", () => timerPost("/v1/roles", {}));
    const parsed = parseRolesPayload(data);
    const warning = !parsed.hasAdmin
      ? {
          level: "critical",
          event: "Нет роли Admin у ключа таймера",
          at: formatMoscowDateTime(),
          detail:
            "Выпустите ключ с ролью Admin и замените его в dashboard/.env (OZON_SELLER_TIMER_API_KEY или основной OZON_SELLER_API_KEY). Update не вызывается.",
        }
      : null;
    return {
      configured: true,
      hasAdmin: parsed.hasAdmin,
      expiresAt: parsed.expiresAt,
      roles: parsed.roles,
      warning,
    };
  } catch (err) {
    const status = err?.status;
    return {
      configured: true,
      hasAdmin: false,
      expiresAt: "",
      roles: [],
      warning: {
        level: "critical",
        event: status === 401 || status === 403 ? "Ключ отклонён Ozon (401/403)" : "Не удалось проверить роли ключа",
        at: formatMoscowDateTime(),
        detail: `${safeErrorText(err)}. Выпустите ключ с ролью Admin и замените его в dashboard/.env.`,
      },
      error: safeErrorText(err),
      status: status ?? null,
      code: err?.code ?? null,
    };
  }
}

async function fetchAllProducts() {
  const items = [];
  let lastId = "";
  for (let page = 0; page < 100; page += 1) {
    const body = {
      filter: { visibility: "ALL" },
      limit: BATCH,
    };
    if (lastId) body.last_id = lastId;
    const data = await withSoftRetry("product/list", () => timerPost("/v3/product/list", body));
    const chunk = Array.isArray(data?.result?.items)
      ? data.result.items
      : Array.isArray(data?.items)
        ? data.items
        : [];
    for (const raw of chunk) {
      const productId = String(raw.product_id ?? raw.productId ?? "").trim();
      if (!productId) continue;
      const offerId = String(raw.offer_id ?? raw.offerId ?? "").trim();
      const archived = raw.archived === true;
      items.push({ productId, offerId, archived });
    }
    lastId = String(data?.result?.last_id ?? data?.last_id ?? "");
    if (!chunk.length || chunk.length < BATCH || !lastId) break;
  }
  return items.filter((p) => !p.archived);
}

async function fetchTimerStatuses(productIds) {
  const map = new Map();
  const ids = productIds.map((id) => String(id));
  for (let i = 0; i < ids.length; i += BATCH) {
    const chunk = ids.slice(i, i + BATCH);
    if (!chunk.length) continue;
    const data = await withSoftRetry("timer/status", () =>
      timerPost("/v1/product/action/timer/status", { product_ids: chunk })
    );
    const statuses = Array.isArray(data?.statuses) ? data.statuses : [];
    for (const row of statuses) {
      const productId = String(row.product_id ?? "").trim();
      if (!productId) continue;
      map.set(productId, {
        productId,
        enabled: row.min_price_for_auto_actions_enabled === true,
        expiredAt: String(row.expired_at || ""),
      });
    }
  }
  return map;
}

function isExcluded(product, settings) {
  const exP = new Set(settings.excludeProductIds.map(String));
  const exO = new Set(settings.excludeOfferIds.map(String));
  if (exP.has(String(product.productId))) return true;
  if (product.offerId && exO.has(String(product.offerId))) return true;
  return false;
}

/**
 * Целевой список = (товары по режиму) ∩ (неархивные) − (исключения).
 */
export function selectTargetProducts(products, settings, statusMap = new Map()) {
  const mode = settings.mode || "explicit";
  const explicitIds = new Set(settings.productIds.map(String));
  const explicitOffers = new Set(settings.offerIds.map(String));
  const out = [];
  for (const product of products) {
    if (product.archived) continue;
    if (isExcluded(product, settings)) continue;
    if (mode === "all") {
      out.push(product);
      continue;
    }
    if (mode === "enabled") {
      const st = statusMap.get(String(product.productId));
      if (st?.enabled) out.push(product);
      continue;
    }
    // explicit
    if (explicitIds.size === 0 && explicitOffers.size === 0) continue;
    if (explicitIds.has(String(product.productId))) {
      out.push(product);
      continue;
    }
    if (product.offerId && explicitOffers.has(String(product.offerId))) out.push(product);
  }
  return out;
}

function daysLeft(expiredAt, now = new Date()) {
  if (!expiredAt) return null;
  const ms = Date.parse(expiredAt);
  if (!Number.isFinite(ms)) return null;
  return Math.ceil((ms - now.getTime()) / (24 * 60 * 60 * 1000));
}

function buildProductRows(products, statusMap, settings, lastResults = {}) {
  const excludeSet = new Set([
    ...settings.excludeProductIds.map(String),
    ...settings.excludeOfferIds.map((o) => `offer:${o}`),
  ]);
  const rows = products.map((p) => {
    const st = statusMap.get(String(p.productId)) || { enabled: false, expiredAt: "" };
    const excluded =
      excludeSet.has(String(p.productId)) || (p.offerId && excludeSet.has(`offer:${p.offerId}`));
    const result = lastResults[String(p.productId)] || null;
    return {
      productId: String(p.productId),
      offerId: String(p.offerId || ""),
      enabled: !!st.enabled,
      expiredAt: st.expiredAt || "",
      expiredAtMsk: st.expiredAt ? formatMoscowDateTime(st.expiredAt) : "",
      daysLeft: daysLeft(st.expiredAt),
      excluded,
      lastResult: result?.result || "",
      lastReason: result?.reason || "",
    };
  });
  rows.sort((a, b) => {
    const ae = a.enabled && a.expiredAt ? 1 : 0;
    const be = b.enabled && b.expiredAt ? 1 : 0;
    if (ae !== be) return ae - be;
    const ad = a.expiredAt ? Date.parse(a.expiredAt) : Number.POSITIVE_INFINITY;
    const bd = b.expiredAt ? Date.parse(b.expiredAt) : Number.POSITIVE_INFINITY;
    if (ad !== bd) return ad - bd;
    return String(a.offerId).localeCompare(String(b.offerId), "ru");
  });
  return rows;
}

function keyDaysLeft(expiresAt, now = new Date()) {
  if (!expiresAt) return null;
  const ms = Date.parse(expiresAt);
  if (!Number.isFinite(ms)) return null;
  return Math.ceil((ms - now.getTime()) / (24 * 60 * 60 * 1000));
}

function nextPlannedAt(settings, now = new Date()) {
  const days = settings.scheduleDays?.length ? settings.scheduleDays : [3, 19];
  const hour = settings.scheduleHour ?? 15;
  const minute = settings.scheduleMinute ?? 0;
  for (let add = 0; add < 62; add += 1) {
    const key = moscowTodayPlusDays(add, now);
    const [y, m, d] = key.split("-").map(Number);
    if (!days.includes(d)) continue;
    // Кандидат 15:00 МСК ≈ 12:00 UTC зимой; для сравнения берём час МСК через moscowClock на пробной точке.
    const approx = new Date(Date.UTC(y, m - 1, d, hour - 3, minute, 0));
    const clock = moscowClock(approx);
    // Подгоняем, если смещение DST
    const adjustMin = (hour - clock.hour) * 60 + (minute - clock.minute);
    const candidate = new Date(approx.getTime() + adjustMin * 60_000);
    if (candidate.getTime() > now.getTime() - 60_000) {
      return {
        at: candidate.toISOString(),
        atMsk: formatMoscowDateTime(candidate),
        day: key,
      };
    }
  }
  return { at: "", atMsk: "", day: "" };
}

function collectWarnings(state, settings, now = new Date()) {
  const warnings = [...(state.warnings || [])];
  const kLeft = keyDaysLeft(state.key?.expiresAt, now);
  if (state.key?.configured && kLeft != null && kLeft < settings.keyWarnDays) {
    const thresholds = [settings.keyWarnDays, 7, 3, 1];
    const hit = thresholds.find((t) => kLeft <= t && kLeft >= 0);
    if (hit != null) {
      warnings.push({
        level: "warn",
        event: `До окончания ключа < ${hit} дн.`,
        at: formatMoscowDateTime(now),
        detail: `Срок ключа: ${state.key.expiresAt ? formatMoscowDateTime(state.key.expiresAt) : "неизвестен"} (${kLeft} дн.). Выпустите новый ключ с ролью Admin.`,
      });
    }
  }
  if (state.key?.configured && !state.key.hasAdmin) {
    warnings.push({
      level: "critical",
      event: "Нет роли Admin у ключа таймера",
      at: formatMoscowDateTime(now),
      detail:
        "Выпустите ключ с ролью Admin и замените его в dashboard/.env. Update не вызывается.",
    });
  }
  // уникальность по event+level
  const seen = new Set();
  return warnings.filter((w) => {
    const key = `${w.level}|${w.event}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export async function refreshOzonTimerBoard({ force = false } = {}) {
  const settings = loadOzonTimerSettings();
  const state = loadOzonTimerState();
  const cacheMs = (settings.boardCacheMinutes ?? 15) * 60_000;
  const asOfMs = state.asOf ? Date.parse(state.asOf) : 0;
  if (!force && asOfMs && Date.now() - asOfMs < cacheMs && state.products.length) {
    return buildBoardPayload(state, settings);
  }

  if (!ozonSellerTimerConfigured()) {
    state.key = {
      configured: false,
      hasAdmin: false,
      expiresAt: "",
      roles: [],
    };
    state.warnings = [
      {
        level: "critical",
        event: "Ключ Seller API не задан",
        at: formatMoscowDateTime(),
        detail: "Задайте OZON_SELLER_CLIENT_ID и OZON_SELLER_API_KEY в dashboard/.env",
      },
    ];
    saveState(state);
    return buildBoardPayload(state, settings);
  }

  const keyInfo = await checkOzonTimerKey();
  state.key = {
    configured: keyInfo.configured,
    hasAdmin: keyInfo.hasAdmin,
    expiresAt: keyInfo.expiresAt,
    roles: keyInfo.roles,
  };

  let products = [];
  let statusMap = new Map();
  try {
    products = await fetchAllProducts();
    statusMap = await fetchTimerStatuses(products.map((p) => p.productId));
  } catch (err) {
    state.warnings = [
      {
        level: "critical",
        event: "Не получен список товаров",
        at: formatMoscowDateTime(),
        detail: safeErrorText(err),
      },
      ...(keyInfo.warning ? [keyInfo.warning] : []),
    ];
    saveState(state);
    throw err;
  }

  const lastResults = {};
  if (state.lastRun?.products) {
    for (const row of state.lastRun.products) {
      lastResults[String(row.productId)] = row;
    }
  }

  state.products = buildProductRows(products, statusMap, settings, lastResults);
  state.asOf = new Date().toISOString();
  state.warnings = collectWarnings(
    { ...state, warnings: keyInfo.warning ? [keyInfo.warning] : [] },
    settings
  );
  saveState(state);
  return buildBoardPayload(state, settings);
}

function nearestEnding(products, thresholdDays) {
  const withDate = products.filter((p) => p.enabled && p.expiredAt);
  if (!withDate.length) return null;
  const first = withDate[0];
  return {
    offerId: first.offerId,
    productId: first.productId,
    expiredAt: first.expiredAt,
    expiredAtMsk: first.expiredAtMsk,
    daysLeft: first.daysLeft,
    urgent: first.daysLeft != null && first.daysLeft < thresholdDays,
  };
}

function buildBoardPayload(state, settings) {
  const products = state.products || [];
  const enabledCount = products.filter((p) => p.enabled).length;
  const excludedCount = products.filter((p) => p.excluded).length;
  const next = nextPlannedAt(settings);
  const history = listRecentRuns(MAX_HISTORY);
  return {
    asOf: state.asOf,
    asOfMsk: state.asOf ? formatMoscowDateTime(state.asOf) : "",
    settings,
    key: {
      configured: !!state.key?.configured,
      hasAdmin: !!state.key?.hasAdmin,
      expiresAt: state.key?.expiresAt || "",
      expiresAtMsk: state.key?.expiresAt ? formatMoscowDateTime(state.key.expiresAt) : "",
      daysLeft: keyDaysLeft(state.key?.expiresAt),
      roles: state.key?.roles || [],
    },
    cards: {
      products: {
        total: products.length,
        enabled: enabledCount,
        excluded: excludedCount,
      },
      nearest: nearestEnding(products, settings.thresholdDays),
      lastRun: state.lastRun
        ? {
            at: state.lastRun.at,
            atMsk: state.lastRun.atMsk,
            type: state.lastRun.type,
            extended: state.lastRun.extended,
            errors: state.lastRun.errors,
            enabledFirst: state.lastRun.enabledFirst,
            minExpiredAtMsk: state.lastRun.minExpiredAtMsk,
            maxExpiredAtMsk: state.lastRun.maxExpiredAtMsk,
          }
        : null,
      nextPlanned: next,
    },
    products,
    warnings: collectWarnings(state, settings),
    history,
    progress: getOzonTimerProgress(),
    defaults: {
      untilDate: moscowTodayPlusDays(30),
      untilMin: moscowDateKey(),
      untilMax: moscowTodayPlusDays(30),
      expectedFactMsk: formatMoscowDateTime(new Date(Date.now() + 30 * 24 * 60 * 60 * 1000)),
    },
  };
}

function listRecentRuns(limit = MAX_HISTORY) {
  ensureDirs();
  const files = readdirSync(RUNS_DIR)
    .filter((f) => f.endsWith(".json"))
    .sort()
    .reverse()
    .slice(0, limit);
  const out = [];
  for (const file of files) {
    try {
      const raw = JSON.parse(readFileSync(join(RUNS_DIR, file), "utf8"));
      out.push({
        file,
        at: raw.at,
        atMsk: raw.atMsk,
        type: raw.type,
        initiator: raw.initiator,
        total: raw.total,
        extended: raw.extended,
        errors: raw.errors,
        enabledFirst: raw.enabledFirst,
        skipped: raw.skipped,
        minExpiredAtMsk: raw.minExpiredAtMsk,
        maxExpiredAtMsk: raw.maxExpiredAtMsk,
      });
    } catch {
      /* skip */
    }
  }
  return out;
}

export function getOzonTimerProgress() {
  if (!ozonTimerInflight) return { running: false };
  return {
    running: true,
    ...(ozonTimerProgress || {}),
  };
}

export function isOzonTimerRunning() {
  return Boolean(ozonTimerInflight);
}

async function updateTimerBatch(productIds) {
  const ids = productIds.map(String);
  return withSoftRetry("timer/update", () =>
    timerPost("/v1/product/action/timer/update", { product_ids: ids })
  );
}

function updateAccepted(data) {
  if (data == null) return true;
  if (typeof data !== "object") return true;
  if (data.code != null && Number(data.code) !== 0) return false;
  if (data.error) return false;
  return true;
}

/**
 * @param {{
 *  type: "manual"|"planned"|"daily"|"retry"|"pilot",
 *  initiator?: string,
 *  productIds?: string[],
 *  untilDate?: string,
 *  dateMode?: "orient"|"gate",
 * }} opts
 */
export async function runOzonActionTimer(opts = {}) {
  if (ozonTimerInflight) {
    const err = new Error("Уже выполняется другой запуск таймера акций Ozon");
    err.status = 409;
    throw err;
  }

  const settings = loadOzonTimerSettings();
  const type = opts.type || "manual";
  const dateMode = opts.dateMode || settings.dateMode || "orient";
  const initiator = String(opts.initiator || (type === "manual" || type === "pilot" ? "admin" : "schedule"));

  if (type === "manual" || type === "pilot") {
    const check = validateUntilDate(opts.untilDate || moscowTodayPlusDays(30));
    if (!check.ok) {
      const err = new Error(check.error);
      err.status = 400;
      throw err;
    }
  }

  ozonTimerProgress = { phase: "start", type, at: formatMoscowDateTime() };
  ozonTimerInflight = (async () => {
    const startedAt = Date.now();
    const startedAtMsk = formatMoscowDateTime(startedAt);
    const runProducts = [];
    const batchUpdates = [];
    const stageErrors = [];
    let enabledFirst = 0;
    let extended = 0;
    let errors = 0;
    let skipped = 0;
    let newDates = [];

    try {
      ozonTimerProgress = { phase: "roles", type };
      const keyInfo = await checkOzonTimerKey();
      const state = loadOzonTimerState();
      state.key = {
        configured: keyInfo.configured,
        hasAdmin: keyInfo.hasAdmin,
        expiresAt: keyInfo.expiresAt,
        roles: keyInfo.roles,
      };
      if (!keyInfo.hasAdmin) {
        const warning = keyInfo.warning || {
          level: "critical",
          event: "Нет роли Admin",
          at: startedAtMsk,
          detail: "Update не вызывается",
        };
        state.warnings = [warning];
        saveState(state);
        stageErrors.push(warning.detail || warning.event);
        console.warn(`Ozon action timer (${type}): нет роли Admin, update пропущен`);
        const summary = finalizeRun({
          type,
          initiator,
          startedAt,
          startedAtMsk,
          runProducts,
          batchUpdates,
          stageErrors,
          enabledFirst: 0,
          extended: 0,
          errors: 0,
          skipped: 0,
          newDates: [],
          keyInfo,
          aborted: "no_admin",
        });
        return summary;
      }

      ozonTimerProgress = { phase: "list", type };
      const allProducts = await fetchAllProducts();
      const statusBefore = await fetchTimerStatuses(allProducts.map((p) => p.productId));

      let targets = [];
      if (type === "manual" || type === "pilot" || type === "retry") {
        let requested = normalizeIdList(opts.productIds || []);
        if (type === "pilot" && !requested.length) {
          requested = allProducts
            .filter((p) => !isExcluded(p, settings) && statusBefore.get(String(p.productId))?.enabled)
            .map((p) => String(p.productId));
          if (!requested.length) {
            requested = allProducts.filter((p) => !isExcluded(p, settings)).map((p) => String(p.productId));
          }
        }
        const byId = new Map(allProducts.map((p) => [String(p.productId), p]));
        for (const id of requested) {
          const p = byId.get(String(id));
          if (!p) {
            runProducts.push({
              productId: String(id),
              offerId: "",
              beforeEnabled: false,
              beforeExpiredAt: "",
              afterEnabled: false,
              afterExpiredAt: "",
              result: "error",
              reason: "товар не найден среди неархивных",
            });
            errors += 1;
            continue;
          }
          if (isExcluded(p, settings)) {
            runProducts.push({
              productId: p.productId,
              offerId: p.offerId,
              beforeEnabled: !!statusBefore.get(p.productId)?.enabled,
              beforeExpiredAt: statusBefore.get(p.productId)?.expiredAt || "",
              afterEnabled: !!statusBefore.get(p.productId)?.enabled,
              afterExpiredAt: statusBefore.get(p.productId)?.expiredAt || "",
              result: "skipped",
              reason: "исключён",
            });
            skipped += 1;
            continue;
          }
          targets.push(p);
        }
        if (type === "pilot") {
          const enabled = targets.find((p) => statusBefore.get(String(p.productId))?.enabled);
          targets = enabled ? [enabled] : targets.slice(0, 1);
        }
      } else {
        targets = selectTargetProducts(allProducts, settings, statusBefore);
        if (type === "daily") {
          targets = targets.filter((p) => {
            const st = statusBefore.get(String(p.productId));
            const left = daysLeft(st?.expiredAt);
            return !st?.enabled || (left != null && left < settings.thresholdDays);
          });
        }
      }

      if (dateMode === "gate" && (type === "manual" || type === "pilot") && opts.untilDate) {
        const untilMs = Date.parse(`${opts.untilDate}T12:00:00+03:00`);
        const kept = [];
        for (const p of targets) {
          const st = statusBefore.get(String(p.productId));
          const expMs = st?.expiredAt ? Date.parse(st.expiredAt) : NaN;
          if (st?.enabled && Number.isFinite(expMs) && Number.isFinite(untilMs) && expMs >= untilMs) {
            runProducts.push({
              productId: p.productId,
              offerId: p.offerId,
              beforeEnabled: true,
              beforeExpiredAt: st.expiredAt || "",
              afterEnabled: true,
              afterExpiredAt: st.expiredAt || "",
              result: "skipped",
              reason: `уже действует до ${formatMoscowDateTime(st.expiredAt)}, продление не нужно`,
            });
            skipped += 1;
          } else {
            kept.push(p);
          }
        }
        targets = kept;
      }

      enabledFirst = targets.filter((p) => !statusBefore.get(String(p.productId))?.enabled).length;

      ozonTimerProgress = { phase: "update", type, total: targets.length, done: 0 };
      const acceptedIds = new Set();
      for (let i = 0; i < targets.length; i += BATCH) {
        const chunk = targets.slice(i, i + BATCH);
        const ids = chunk.map((p) => String(p.productId));
        try {
          const data = await updateTimerBatch(ids);
          const ok = updateAccepted(data);
          batchUpdates.push({
            productIds: ids,
            ok,
            response: data && typeof data === "object" ? data : {},
          });
          if (ok) {
            for (const id of ids) acceptedIds.add(id);
          } else {
            for (const p of chunk) {
              const before = statusBefore.get(String(p.productId));
              runProducts.push({
                productId: p.productId,
                offerId: p.offerId,
                beforeEnabled: !!before?.enabled,
                beforeExpiredAt: before?.expiredAt || "",
                afterEnabled: !!before?.enabled,
                afterExpiredAt: before?.expiredAt || "",
                result: "error",
                reason: "ошибка timer/update",
              });
              errors += 1;
            }
          }
        } catch (err) {
          batchUpdates.push({
            productIds: ids,
            ok: false,
            error: safeErrorText(err),
            status: err?.status ?? null,
            code: err?.code ?? null,
          });
          for (const p of chunk) {
            const before = statusBefore.get(String(p.productId));
            runProducts.push({
              productId: p.productId,
              offerId: p.offerId,
              beforeEnabled: !!before?.enabled,
              beforeExpiredAt: before?.expiredAt || "",
              afterEnabled: !!before?.enabled,
              afterExpiredAt: before?.expiredAt || "",
              result: "error",
              reason: "ошибка timer/update",
            });
            errors += 1;
          }
        }
        ozonTimerProgress = {
          phase: "update",
          type,
          total: targets.length,
          done: Math.min(targets.length, i + chunk.length),
        };
      }

      ozonTimerProgress = { phase: "verify", type };
      const statusAfter = await fetchTimerStatuses(allProducts.map((p) => p.productId));

      for (const p of targets) {
        if (runProducts.some((r) => String(r.productId) === String(p.productId))) continue;
        const before = statusBefore.get(String(p.productId));
        const after = statusAfter.get(String(p.productId));
        if (!acceptedIds.has(String(p.productId))) {
          runProducts.push({
            productId: p.productId,
            offerId: p.offerId,
            beforeEnabled: !!before?.enabled,
            beforeExpiredAt: before?.expiredAt || "",
            afterEnabled: !!after?.enabled,
            afterExpiredAt: after?.expiredAt || "",
            result: "error",
            reason: "ошибка timer/update",
          });
          errors += 1;
          continue;
        }
        const check = isExtendedAbout30Days(before?.expiredAt || "", after?.expiredAt || "", startedAt);
        if (check.ok) {
          extended += 1;
          if (after?.expiredAt) newDates.push(after.expiredAt);
          runProducts.push({
            productId: p.productId,
            offerId: p.offerId,
            beforeEnabled: !!before?.enabled,
            beforeExpiredAt: before?.expiredAt || "",
            afterEnabled: !!after?.enabled,
            afterExpiredAt: after?.expiredAt || "",
            result: "ok",
            reason: "",
          });
        } else {
          errors += 1;
          runProducts.push({
            productId: p.productId,
            offerId: p.offerId,
            beforeEnabled: !!before?.enabled,
            beforeExpiredAt: before?.expiredAt || "",
            afterEnabled: !!after?.enabled,
            afterExpiredAt: after?.expiredAt || "",
            result: "error",
            reason: check.reason,
          });
        }
      }

      // обновить доску
      const lastResults = {};
      for (const row of runProducts) lastResults[String(row.productId)] = row;
      state.products = buildProductRows(allProducts, statusAfter, settings, lastResults);
      state.asOf = new Date().toISOString();

      const summary = finalizeRun({
        type,
        initiator,
        startedAt,
        startedAtMsk,
        runProducts,
        batchUpdates,
        stageErrors,
        enabledFirst,
        extended,
        errors,
        skipped,
        newDates,
        keyInfo,
        untilDate: opts.untilDate || "",
      });

      state.lastRun = {
        at: summary.at,
        atMsk: summary.atMsk,
        type,
        extended,
        errors,
        enabledFirst,
        skipped,
        minExpiredAtMsk: summary.minExpiredAtMsk,
        maxExpiredAtMsk: summary.maxExpiredAtMsk,
        products: runProducts,
      };

      if (type === "planned") {
        state.marks.planned[moscowDateKey(new Date(startedAt))] = true;
      }
      if (type === "daily") {
        state.marks.daily[moscowDateKey(new Date(startedAt))] = true;
      }
      if (type === "retry") {
        const day = moscowDateKey(new Date(startedAt));
        state.marks.retries[day] = Number(state.marks.retries[day] || 0) + 1;
      }

      state.warnings = buildPostRunWarnings(summary, settings, keyInfo);
      saveState(state);

      console.log(
        `Ozon action timer (${type}): всего ${summary.total}, продлено ${extended}, ошибки ${errors}` +
          (summary.minExpiredAtMsk
            ? `, новая дата (МСК): min ${summary.minExpiredAtMsk}, max ${summary.maxExpiredAtMsk}`
            : "")
      );
      return summary;
    } catch (err) {
      stageErrors.push(safeErrorText(err));
      const state = loadOzonTimerState();
      state.warnings = [
        {
          level: "critical",
          event: type === "planned" ? "Плановый запуск не выполнен" : "Запуск таймера не выполнен",
          at: formatMoscowDateTime(),
          detail: safeErrorText(err),
        },
      ];
      saveState(state);
      console.warn(`Ozon action timer (${type}) failed:`, safeErrorText(err));
      throw err;
    }
  })();

  try {
    return await ozonTimerInflight;
  } finally {
    ozonTimerInflight = null;
    ozonTimerProgress = null;
  }
}

function buildPostRunWarnings(summary, settings, keyInfo) {
  const warnings = [];
  if (keyInfo?.warning) warnings.push(keyInfo.warning);
  if (summary.total > 0 && summary.extended === 0 && summary.errors > 0) {
    warnings.push({
      level: "critical",
      event: "Не продлён ни один товар",
      at: summary.atMsk,
      detail: `Ошибок: ${summary.errors}. Проверьте роль Admin и ответы Ozon.`,
    });
  } else if (summary.errors > 0) {
    warnings.push({
      level: "warn",
      event: "Часть товаров не продлена",
      at: summary.atMsk,
      detail: `Продлено ${summary.extended}, ошибки ${summary.errors}.`,
    });
  }
  const urgentFail = (summary.products || []).filter(
    (p) => p.result === "error" && p.beforeExpiredAt && daysLeft(p.beforeExpiredAt) < settings.thresholdDays
  );
  if (urgentFail.length) {
    warnings.push({
      level: "critical",
      event: `Товар с < ${settings.thresholdDays} дней не удалось продлить`,
      at: summary.atMsk,
      detail: `Не продлено срочных: ${urgentFail.length}.`,
    });
  }
  return warnings;
}

function finalizeRun({
  type,
  initiator,
  startedAt,
  startedAtMsk,
  runProducts,
  batchUpdates,
  stageErrors,
  enabledFirst,
  extended,
  errors,
  skipped,
  newDates,
  keyInfo,
  untilDate = "",
  aborted = "",
}) {
  const sortedDates = [...newDates].filter(Boolean).sort();
  const minExpiredAt = sortedDates[0] || "";
  const maxExpiredAt = sortedDates[sortedDates.length - 1] || "";
  const payload = {
    at: new Date(startedAt).toISOString(),
    atMsk: startedAtMsk,
    type,
    initiator,
    untilDate,
    aborted,
    total: runProducts.filter((p) => p.result !== "skipped").length + skipped > 0
      ? runProducts.length
      : runProducts.length,
    extended,
    errors,
    enabledFirst,
    skipped,
    minExpiredAt,
    maxExpiredAt,
    minExpiredAtMsk: minExpiredAt ? formatMoscowDateTime(minExpiredAt) : "",
    maxExpiredAtMsk: maxExpiredAt ? formatMoscowDateTime(maxExpiredAt) : "",
    batchUpdates,
    stageErrors,
    products: runProducts,
    key: {
      configured: !!keyInfo?.configured,
      hasAdmin: !!keyInfo?.hasAdmin,
      expiresAt: keyInfo?.expiresAt || "",
      roles: keyInfo?.roles || [],
    },
  };
  // total = число товаров в запуске
  payload.total = runProducts.length;
  ensureDirs();
  const stamp = startedAtMsk.replace(/[^\d]/g, "").slice(0, 14) || String(startedAt);
  const ymd = moscowDateKey(new Date(startedAt));
  const file = join(RUNS_DIR, `${ymd}_${stamp.slice(8) || "run"}.json`);
  atomicWrite(file, payload);
  return payload;
}

/**
 * Тик расписания: плановый (3/19), внеплановый ежедневный, догон, ретраи.
 */
export async function tickOzonActionTimerSchedule(now = new Date()) {
  const settings = loadOzonTimerSettings();
  const state = loadOzonTimerState();
  const day = moscowDateKey(now);
  const { hour, minute } = moscowClock(now);
  const schedH = settings.scheduleHour ?? 15;
  const schedM = settings.scheduleMinute ?? 0;
  const afterSchedule = hour > schedH || (hour === schedH && minute >= schedM);
  const dayNum = Number(day.slice(-2));
  const isPlanDay = (settings.scheduleDays || [3, 19]).includes(dayNum);

  if (ozonTimerInflight) return { skipped: true, reason: "inflight" };

  // Критическое: плановый не выполнен до 16:00
  if (isPlanDay && !state.marks.planned[day] && (hour > 16 || (hour === 16 && minute >= 0))) {
    const already = (state.warnings || []).some((w) => w.event === "Плановый запуск не выполнен до 16:00 МСК" && w.day === day);
    if (!already) {
      state.warnings = [
        ...(state.warnings || []),
        {
          level: "critical",
          event: "Плановый запуск не выполнен до 16:00 МСК",
          at: formatMoscowDateTime(now),
          day,
          detail: "Проверьте доступность Seller API и роль Admin.",
        },
      ];
      saveState(state);
    }
  }

  if (isPlanDay && afterSchedule && !state.marks.planned[day]) {
    return runOzonActionTimer({ type: "planned", initiator: "schedule" });
  }

  if (afterSchedule && !state.marks.daily[day]) {
    return runOzonActionTimer({ type: "daily", initiator: "schedule" });
  }

  // Повтор через час по непродлённым (не больше 3 раз в сутки)
  const retries = Number(state.marks.retries[day] || 0);
  const last = state.lastRun;
  if (
    last &&
    (last.type === "planned" || last.type === "daily" || last.type === "retry") &&
    last.errors > 0 &&
    retries < 3
  ) {
    const lastMs = last.at ? Date.parse(last.at) : 0;
    if (lastMs && Date.now() - lastMs >= 60 * 60 * 1000) {
      const failedIds = (last.products || [])
        .filter((p) => p.result === "error")
        .map((p) => String(p.productId));
      if (failedIds.length) {
        // Для retry используем ручной путь с явными id, но тип retry
        // Временно подставим productIds в settings mode через manual-like path
        return runOzonActionTimer({
          type: "retry",
          initiator: "schedule",
          productIds: failedIds,
          untilDate: moscowTodayPlusDays(30, now),
        });
      }
    }
  }

  return { skipped: true, reason: "idle" };
}

export function startOzonActionTimerLoop() {
  const tick = () => {
    tickOzonActionTimerSchedule().catch((err) =>
      console.warn("Ozon action timer schedule:", safeErrorText(err))
    );
  };
  setTimeout(tick, 60_000);
  setInterval(tick, 60_000);
  const settings = loadOzonTimerSettings();
  console.log(
    `Ozon action timer: plan days ${settings.scheduleDays.join(",")} at ${String(settings.scheduleHour).padStart(2, "0")}:${String(settings.scheduleMinute).padStart(2, "0")} MSK`
  );
}

export function ozonActionTimerDataDir() {
  return DATA_DIR;
}

/** Для тестов: сброс inflight. */
export function __resetOzonTimerInflightForTests() {
  ozonTimerInflight = null;
  ozonTimerProgress = null;
}
