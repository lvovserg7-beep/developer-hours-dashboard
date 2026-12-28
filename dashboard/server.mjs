import { createServer } from "node:http";
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { renderChartParts } from "./lib/render-charts.mjs";
import { loadActiveEmployees } from "./load-employees.mjs";
import { loadPnl, defaultPnlRange, normalizePnlGroup } from "./lib/load-pnl.mjs";
import { loadPnlEcotidy } from "./lib/load-pnl-ecotidy.mjs";
import { loadUnitsReport, defaultUnitsRange } from "./lib/load-units.mjs";
import { loadPlan, defaultPlanRange } from "./lib/load-plan.mjs";
import { loadBudget, defaultBudgetRange } from "./lib/load-budget.mjs";
import { loadBitrixAnalytics, defaultBitrixRange } from "./lib/load-bitrix.mjs";
import { loadBitrixFrequency } from "./lib/load-bitrix-freq.mjs";
import { loadOzonDrr, defaultOzonDrrRange } from "./lib/load-ozon-drr.mjs";
import { loadOzonFbsDashboard } from "./lib/load-ozon-fbs-acts.mjs";
import { loadOzonFboSupplies, defaultOzonFboRange, defaultOzonFboFilterRange } from "./lib/load-ozon-fbo.mjs";
import {
  loadOzonStocksReport,
  loadOzonStocksLive,
  saveOzonStocksSnapshot,
  shouldTakeScheduledSnapshot,
  moscowDateKey,
} from "./lib/load-ozon-stocks.mjs";
import {
  refreshOzonTimerBoard,
  getOzonTimerProgress,
  runOzonActionTimer,
  checkOzonTimerKey,
  loadOzonTimerSettings,
  saveOzonTimerSettings,
  validateUntilDate,
  moscowTodayPlusDays,
  startOzonActionTimerLoop,
  isOzonTimerRunning,
} from "./lib/load-ozon-action-timer.mjs";
import { loadWbProfit, defaultWbRange } from "./lib/load-wb.mjs";
import { loadWbFbsSuppliesReport, getWbFbsSupplyQr, deliverWbFbsSupplyAndQr } from "./lib/load-wb-fbs-supplies.mjs";
import { loadDirectReport, defaultDirectRange } from "./lib/load-direct.mjs";
import { attachOzonStocksCost } from "./lib/ozon-stocks-cost.mjs";
import { listAdminKeys, saveAdminKeys } from "./lib/admin-keys.mjs";
import { keysLockStatus, keysUnlocked, lockKeys, setupKeysPassword, unlockKeys } from "./lib/keys-lock.mjs";
import { resetGscAuthCache } from "./lib/gsc.mjs";
import { loadDebtors } from "./lib/load-debtors.mjs";
import { loadMBalance } from "./lib/load-mbalance.mjs";
import { loadClientPayments } from "./lib/load-client-payments.mjs";
import {
  loadPurchaseForecast,
  loadPurchaseForecastSettings,
  savePurchaseForecastSettings,
  searchNomenclature,
} from "./lib/load-purchase-forecast.mjs";
import {
  buildWbSupplyReport,
  getWbSupplyKnownArticles,
  getWbSupplyMeta,
  getWbSupplyOptions,
  getWbSupplyRefreshState,
  loadWbSupplySettings,
  refreshWbSupplyCatalogOnly,
  saveWbSupplySettings,
  startWbSupplyRefresh,
} from "./lib/load-wb-supply.mjs";
import { loadClientQuality, loadClientQualityTv, ingestClientQualityEvents } from "./lib/load-client-quality.mjs";
import { loadSeoReport, loadSeoProductsReport, loadSeoPositionsReport, refreshSeoTrailingCache, attachYandexSqi, ensureSeoQueryFull } from "./lib/load-seo.mjs";
import {
  cookieName,
  ensureAuthReady,
  checkLogin,
  signSession,
  readSession,
  listPublicUsers,
  createUser,
  updateUser,
  updateOwnTabOrder,
  updateOwnSettings,
  removeUser,
  publicUser,
  filterDashboardData,
  userHasTab,
  sessionRefreshNeeds,
  clientIp,
  checkLoginThrottle,
  registerLoginFailure,
  clearLoginFailures,
} from "./lib/auth.mjs";
import {
  listBoardCaches,
  clearBoardCache,
  registerHoursCacheHooks,
  resolveCachePeriod,
  defaultCacheClearPeriod,
  trailingCachePeriod,
} from "./lib/board-cache.mjs";
import { reloadBoardCache } from "./lib/reload-board-cache.mjs";
import { getUpdateStatus, runSelfUpdate, restartProcessSoon } from "./lib/self-update.mjs";

const root = dirname(fileURLToPath(import.meta.url));

/** Подставить в process.env пустые ключи из dashboard/.env (PM2 часто не читает файл сам). */
function loadDotEnv() {
  const envPath = join(root, ".env");
  if (!existsSync(envPath)) return;
  for (const line of readFileSync(envPath, "utf8").split(/\r?\n/)) {
    const text = line.trim();
    if (!text || text.startsWith("#")) continue;
    const eq = text.indexOf("=");
    if (eq < 1) continue;
    const key = text.slice(0, eq).trim();
    let val = text.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (process.env[key] == null || process.env[key] === "") process.env[key] = val;
  }
}
loadDotEnv();

const PORT = Number(process.env.PORT || 8787);
/** IIS-снимок: только если задан IIS_PUBLISH_DIR, либо дефолт на Windows. На Linux без env — не публикуем. */
const IIS_DIR = (() => {
  const fromEnv = String(process.env.IIS_PUBLISH_DIR || "").trim();
  if (fromEnv) return fromEnv;
  if (process.platform === "win32") return "C:\\inetpub\\wwwroot\\employees";
  return "";
})();
const APP_VERSION = (() => {
  try {
    const raw = readFileSync(join(root, "..", "STABLE"), "utf8");
    return raw.replace(/^\uFEFF/, "").trim().split(/\r?\n/)[0].trim() || "";
  } catch {
    return "";
  }
})();
const CACHE_MS = 10 * 60 * 1000;
const SEO_REFRESH_MS = (() => {
  const n = Number(process.env.SEO_REFRESH_MS);
  return Number.isFinite(n) && n > 0 ? n : 24 * 60 * 60 * 1000;
})();
const RETRY_MS = 30 * 1000;
const SNAPSHOT_PATH = join(root, "data", "snapshot.json");

let cache = { at: 0, data: null, html: "", error: null, inflight: null, stale: false };
let hoursEpoch = 0;

const EMPTY_DATA = {
  generatedAt: "",
  source: "Аллсан Интеграция",
  organization: "Аллсан Интеграция",
  kpis: {},
  charts: {},
  totals: { employees: 0, tasks: 0, unassigned: 0, activity: 0 },
  employees: [],
  activity: [],
};

function hasHoursPayload(data) {
  if (!data || typeof data !== "object") return false;
  const tasks = Number(data.totals?.tasks) || 0;
  const hours = Number(data.kpis?.hoursInWork) || 0;
  const done = Number(data.kpis?.hoursCompleted) || 0;
  if (tasks > 0 || hours > 0 || done > 0) return true;
  const charts = data.charts || {};
  return Object.values(charts).some((rows) => Array.isArray(rows) && rows.length > 0);
}

function loadSnapshotFromDisk() {
  try {
    if (!existsSync(SNAPSHOT_PATH)) return null;
    const raw = JSON.parse(readFileSync(SNAPSHOT_PATH, "utf8"));
    if (!hasHoursPayload(raw)) return null;
    return raw;
  } catch (err) {
    console.warn("snapshot read failed:", err.message || err);
    return null;
  }
}

function saveSnapshotToDisk(data) {
  try {
    if (!hasHoursPayload(data)) return;
    mkdirSync(dirname(SNAPSHOT_PATH), { recursive: true });
    writeFileSync(SNAPSHOT_PATH, JSON.stringify(data), "utf8");
  } catch (err) {
    console.warn("snapshot write failed:", err.message || err);
  }
}

function renderHtml(data, user) {
  const template = readFileSync(join(root, "public", "index.html"), "utf8");
  const payload = JSON.stringify(filterDashboardData(data, user)).replace(/</g, "\\u003c");
  const parts = renderChartParts(filterDashboardData(data, user), {
    theme: user?.theme === "dark" ? "dark" : "light",
  });
  return template
    .replace("__EMBEDDED_DATA__", payload)
    .replace("__USER__", JSON.stringify(publicUser(user)).replace(/</g, "\\u003c"))
    .replace("__APP_VERSION__", APP_VERSION || "")
    .replace("__CHART_STATUS__", parts.status)
    .replace("__CHART_KPIS__", parts.kpis)
    .replace("__CHART_DEV_WORK__", parts.devWork)
    .replace("__CHART_CLIENT_DONE__", parts.clientDone)
    .replace("__CHART_ANALYST_DONE__", parts.analystDone)
    .replace("__CHART_DEV_DONE__", parts.devDone)
    .replace("__ACTIVITY__", parts.activity)
    .replace("__CLIENT_OPTIONS__", parts.clientOptions)
    .replace("__STATUS_OPTIONS__", parts.statusOptions)
    .replace("__AUTHOR_OPTIONS__", parts.authorOptions);
}

/**
 * Обновление часов из 1С.
 * @param {boolean} force игнорировать TTL
 * @param {{ wait?: boolean }} [opts] wait:true — дождаться 1С, даже если снимок уже есть
 */
async function refresh(force = false, opts = {}) {
  const wait = opts.wait === true;
  const now = Date.now();
  const hasPayload = hasHoursPayload(cache.data);
  const ttl = cache.stale || !hasPayload ? RETRY_MS : CACHE_MS;
  if (!force && hasPayload && now - cache.at < ttl) return cache;

  if (!cache.inflight) {
    const epoch = hoursEpoch;
    cache.inflight = (async () => {
      const data = await loadActiveEmployees();
      if (epoch !== hoursEpoch) return cache;
      if (!hasHoursPayload(data)) {
        throw new Error("1С вернула пустой снимок часов");
      }
      cache = {
        at: Date.now(),
        data,
        html: "",
        error: null,
        inflight: null,
        stale: false,
      };
      saveSnapshotToDisk(data);
      publishToIis();
      return cache;
    })().catch((err) => {
      if (epoch !== hoursEpoch) return cache;
      cache.inflight = null;
      cache.error = String(err.message || err);
      if (hasHoursPayload(cache.data)) {
        cache.stale = true;
        cache.at = Date.now();
        console.warn("hours refresh failed, keeping previous snapshot:", cache.error);
      } else {
        const disk = loadSnapshotFromDisk();
        if (disk) {
          cache.data = disk;
          cache.stale = true;
          cache.at = Date.now();
          console.warn("hours refresh failed, loaded disk snapshot:", cache.error);
        } else {
          cache.data = EMPTY_DATA;
          cache.stale = true;
          cache.at = 0;
          console.warn("hours refresh failed, no snapshot yet:", cache.error);
        }
      }
      return cache;
    });
  }

  if (wait || !hasPayload) return cache.inflight;
  return cache;
}

registerHoursCacheHooks({
  inspect() {
    return {
      memory: !!(cache.data && hasHoursPayload(cache.data)),
      stale: !!cache.stale,
      updatedAt: cache.at ? new Date(cache.at).toISOString() : null,
    };
  },
  clear() {
    hoursEpoch += 1;
    cache = { at: 0, data: null, html: "", error: null, inflight: null, stale: false };
  },
});

function startHoursRefreshLoop() {
  setInterval(() => {
    refresh(true, { wait: true })
      .then((snap) => {
        if (snap.error) return;
        const t = snap.data?.totals || {};
        console.log(
          `Hours cache updated: employees ${t.employees}, tasks ${t.tasks}, hours ${snap.data?.kpis?.hoursInWork}, done ${snap.data?.kpis?.hoursCompleted}`
        );
      })
      .catch((err) => console.warn("hours refresh loop:", err.message || err));
  }, CACHE_MS);
}

function logSeoTrailing(result, reason) {
  const seo = result.seo || {};
  const pos = result.pos || {};
  const wordstat = result.wordstat || {};
  const classes = result.classes || {};
  const gscDone = (seo.gsc || []).filter((x) => !x.skipped).length;
  const yaDone = (seo.yandex || []).filter((x) => !x.skipped).length;
  console.log(
    `SEO trailing ${reason}: ${result.from}…${result.to}, gsc=${gscDone}, yandex=${yaDone}, ` +
      `positions fetched=${pos.fetched || 0} rows=${pos.rows || 0}, ` +
      `wordstat fetched=${wordstat.fetched || 0} skipped=${wordstat.skipped || 0}`
  );
  const cls = classes.cls || {};
  console.log(`SEO product classes: total=${cls.total || 0}, added=${cls.added || 0}`);
  const brand = classes.brand || {};
  console.log(`SEO brand reclass: updated=${brand.updated || 0}, added=${brand.added || 0}, total=${brand.total || 0}`);
  const boxes = classes.boxes || {};
  console.log(`SEO boxes reclass: updated=${boxes.updated || 0}, added=${boxes.added || 0}, total=${boxes.total || 0}`);
  for (const w of seo.warnings || []) console.warn("SEO:", w);
  for (const w of pos.warnings || []) console.warn("SEO positions:", w);
  for (const w of wordstat.warnings || []) console.warn("SEO wordstat:", w);
}

function trailingCacheDays() {
  const n = Number(process.env.CACHE_TRAILING_DAYS);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 7;
}

function envFlagOn(name, fallback = true) {
  const v = process.env[name];
  if (v == null || v === "") return fallback;
  return !/^(0|false|no|off)$/i.test(String(v).trim());
}

function todayYmdLocal() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

const DAY_OPEN_MARK = join(root, "data", "cache-day-open.json");

function readDayOpenMark() {
  try {
    if (!existsSync(DAY_OPEN_MARK)) return null;
    return JSON.parse(readFileSync(DAY_OPEN_MARK, "utf8"));
  } catch {
    return null;
  }
}

function writeDayOpenMark(openDay, extra = {}) {
  try {
    if (!existsSync(join(root, "data"))) mkdirSync(join(root, "data"), { recursive: true });
    writeFileSync(
      DAY_OPEN_MARK,
      JSON.stringify({ openDay, at: new Date().toISOString(), ...extra }, null, 2),
      "utf8"
    );
  } catch (err) {
    console.warn("cache-day-open mark:", err.message || err);
  }
}

function markCacheDayHandled(reason) {
  writeDayOpenMark(todayYmdLocal(), { reason });
}

function runSeoTrailingRefresh(reason, opts = {}) {
  const days = opts.days != null ? opts.days : trailingCacheDays();
  console.log(`SEO trailing refresh (${reason}, last ${days} day(s) overwrite)...`);
  return refreshSeoTrailingCache({
    days,
    force: Boolean(opts.force) || (reason === "startup" && process.env.SEO_FORCE_SYNC === "1"),
  })
    .then((result) => logSeoTrailing(result, reason))
    .catch((err) => console.warn(`SEO trailing ${reason} failed:`, err.message || err));
}

/**
 * Сброс SEO-кэша за окно и перечитывание.
 * Доска себестоимости Озон снята — тяжёлый OData-пересчёт больше не запускается.
 * Часы при старте отдаются со снимка на диске; выгрузка из 1С идёт в фоне.
 * Принудительное обновление — `/api/employees?force=1`, если у пользователя есть доска часов/активности.
 * @param {string} reason
 * @param {{ days?: number, boards?: { seo?: boolean, ozon?: boolean } }} [opts]
 */
async function runAllTrailingCacheRefresh(reason, opts = {}) {
  if (!envFlagOn("CACHE_TRAILING_STARTUP", true) && reason === "startup") {
    console.log("Startup trailing cache refresh disabled (CACHE_TRAILING_STARTUP=0)");
    return;
  }
  if (!envFlagOn("CACHE_FIRST_OPEN_DAY", true) && reason === "first-open") {
    console.log("First-open day cache refresh disabled (CACHE_FIRST_OPEN_DAY=0)");
    return;
  }
  const days = opts.days != null ? Math.max(1, Math.floor(Number(opts.days) || 1)) : trailingCacheDays();
  const period = trailingCachePeriod(days);
  const boards = opts.boards || { seo: true, ozon: false };
  console.log(
    `Cache trailing ${reason}: last ${days} day(s) (${period.from}…${period.to}), boards seo=${!!boards.seo} ozon=${!!boards.ozon}...`
  );

  // По умолчанию не сносим кэш перед перечитыванием: SEO сам перезаписывает дни.
  // Полный invalidate (в т.ч. файлы Озона) — только явно CACHE_TRAILING_INVALIDATE=1.
  if (boards.seo && envFlagOn("CACHE_TRAILING_INVALIDATE", false)) {
    try {
      for (const board of ["seo", "seoqueries", "seopositions"]) {
        const cleared = clearBoardCache(board, { from: period.from, to: period.to });
        console.log(`Cache trailing invalidate ${board}: removed=${cleared.removed || 0}, rows=${cleared.rows || 0}`);
      }
    } catch (err) {
      console.warn(`Cache trailing invalidate failed:`, err.message || err);
    }
  }

  if (boards.seo) {
    try {
      await runSeoTrailingRefresh(reason, { days, force: reason === "first-open" });
    } catch (err) {
      console.warn(`Cache trailing SEO ${reason} failed:`, err.message || err);
    }
  } else {
    console.log(`SEO trailing skipped (${reason}: нет доступа к SEO-доскам в сеансе)`);
  }

  // Доска «Озон себестоимость» снята — тяжёлый пересчёт больше не запускаем.
  if (boards.ozon) {
    console.log("Ozon trailing skipped (доска себестоимости Озон снята с ЦУК)");
  }

  if (reason === "startup") {
    writeDayOpenMark(todayYmdLocal(), {
      reason: "startup",
      boards: {
        seo: Boolean(boards.seo),
        ozon: false,
      },
    });
  }
}

let firstOpenRefreshInflight = null;
/** Доски, которые попросили обновить, пока шёл другой first-open. */
let firstOpenQueued = { seo: false, ozon: false };

function startFirstOpenBoards(todo, login) {
  const today = todayYmdLocal();
  const mark = readDayOpenMark();
  const done = mark?.openDay === today && mark.boards && typeof mark.boards === "object" ? { ...mark.boards } : {};
  if (todo.seo) done.seo = true;
  if (todo.ozon) done.ozon = true;
  writeDayOpenMark(today, {
    reason: "first-open-claimed",
    boards: done,
    by: login || "",
  });
  console.log(
    `First dashboard open today (${today}) by ${login || "?"}: refresh yesterday cache seo=${!!todo.seo} ozon=${!!todo.ozon}...`
  );
  firstOpenRefreshInflight = runAllTrailingCacheRefresh("first-open", { days: 1, boards: todo })
    .catch((err) => console.warn("First-open day cache refresh failed:", err.message || err))
    .finally(() => {
      firstOpenRefreshInflight = null;
      const queued = {
        seo: Boolean(firstOpenQueued.seo),
        ozon: Boolean(firstOpenQueued.ozon),
      };
      firstOpenQueued = { seo: false, ozon: false };
      if (!queued.seo && !queued.ozon) return;
      // Уже отмеченные сегодня доски повторно не берём.
      const markNow = readDayOpenMark();
      const doneNow =
        markNow?.openDay === today && markNow.boards && typeof markNow.boards === "object" ? markNow.boards : {};
      const next = {
        seo: queued.seo && !doneNow.seo,
        ozon: queued.ozon && !doneNow.ozon,
      };
      if (!next.seo && !next.ozon) return;
      startFirstOpenBoards(next, "queue");
    });
}

/**
 * Первый вход за день → дочитать кэш за вчера, но только по доскам текущего пользователя.
 * Уже обновлённые сегодня доски повторно не трогаем (чтобы не-админ без SEO не «закрыл» день для SEO).
 */
function maybeKickFirstOpenDayRefresh(user) {
  if (!envFlagOn("CACHE_FIRST_OPEN_DAY", true)) return;
  const needs = sessionRefreshNeeds(user);
  const today = todayYmdLocal();
  const mark = readDayOpenMark();
  const done = mark?.openDay === today && mark.boards && typeof mark.boards === "object" ? mark.boards : {};
  // Старый формат метки без boards: день уже считался полностью обработанным.
  if (mark?.openDay === today && !mark.boards) return;

  const todo = {
    seo: Boolean(needs.seo && !done.seo),
    ozon: Boolean(needs.ozon && !done.ozon),
  };
  if (!todo.seo && !todo.ozon) return;
  if (firstOpenRefreshInflight) {
    if (todo.seo) firstOpenQueued.seo = true;
    if (todo.ozon) firstOpenQueued.ozon = true;
    return;
  }
  startFirstOpenBoards(todo, user?.login || "");
}

function startSeoRefreshLoop() {
  setInterval(() => {
    runSeoTrailingRefresh("daily");
  }, SEO_REFRESH_MS);
  const hours = Math.round(SEO_REFRESH_MS / 3600000);
  const days = trailingCacheDays();
  console.log(`SEO trailing refresh every ${hours}h (last ${days} days overwrite)`);
}

let ozonStocksSnapInflight = null;

async function runOzonStocksScheduledSnapshot(reason = "schedule") {
  const check = shouldTakeScheduledSnapshot();
  if (!check.needed) return null;
  if (ozonStocksSnapInflight) return ozonStocksSnapInflight;
  ozonStocksSnapInflight = (async () => {
    try {
      const result = await saveOzonStocksSnapshot({ source: "schedule", overwrite: false, dateText: check.date });
      if (result.skipped) {
        console.log(`Ozon stocks snapshot ${check.date}: already exists (${reason})`);
      } else {
        console.log(
          `Ozon stocks snapshot ${result.date}: rows ${result.totals?.rows || 0}, warehouses ${result.warehouses || 0} (${reason}/${check.reason})`
        );
      }
      return result;
    } catch (err) {
      console.warn(`Ozon stocks snapshot failed (${reason}):`, err.message || err);
      return null;
    } finally {
      ozonStocksSnapInflight = null;
    }
  })();
  return ozonStocksSnapInflight;
}

function startOzonStocksSnapshotLoop() {
  const tick = () => {
    runOzonStocksScheduledSnapshot("timer").catch((err) =>
      console.warn("Ozon stocks schedule:", err.message || err)
    );
  };
  // Первая проверка через минуту после старта (догон, если уже после 22:00 МСК).
  setTimeout(tick, 60_000);
  setInterval(tick, 60_000);
  console.log(`Ozon warehouse stocks: daily snapshot at 22:00 MSK (today ${moscowDateKey()}), never purged`);
}

function publishToIis() {
  if (!IIS_DIR) return;
  try {
    mkdirSync(IIS_DIR, { recursive: true });
    writeFileSync(
      join(IIS_DIR, "index.html"),
      `<!DOCTYPE html><meta charset="utf-8"><meta name="robots" content="noindex, nofollow, noarchive"><title>Дашборд</title><p>Откройте дашборд на порту 8787 и войдите под своей учёткой.</p>`,
      "utf8"
    );
    writeFileSync(join(IIS_DIR, "robots.txt"), "User-agent: *\nDisallow: /\n", "utf8");
    writeFileSync(join(IIS_DIR, "web.config"), IIS_WEB_CONFIG, "utf8");
    cache.published = IIS_DIR;
  } catch (err) {
    cache.publishError = String(err.message || err);
  }
}

const IIS_WEB_CONFIG = `<?xml version="1.0" encoding="UTF-8"?>
<configuration>
  <system.webServer>
    <defaultDocument>
      <files>
        <clear />
        <add value="index.html" />
      </files>
    </defaultDocument>
    <httpProtocol>
      <customHeaders>
        <add name="Cache-Control" value="no-store" />
      </customHeaders>
    </httpProtocol>
    <staticContent>
      <clientCache cacheControlMode="DisableCache" />
    </staticContent>
  </system.webServer>
</configuration>
`;

function send(res, status, body, type, extra = {}) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body));
  res.writeHead(status, {
    "Content-Type": type,
    "Content-Length": buf.length,
    "Cache-Control": "no-store",
    ...extra,
  });
  res.end(buf);
}

function json(res, status, obj, extra = {}) {
  send(res, status, JSON.stringify(obj), "application/json; charset=utf-8", extra);
}

function parseCookies(req) {
  const out = {};
  for (const part of String(req.headers.cookie || "").split(";")) {
    const i = part.indexOf("=");
    if (i < 1) continue;
    out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function sessionCookie(token, clear = false) {
  const max = clear ? 0 : 14 * 24 * 60 * 60;
  return `${cookieName()}=${clear ? "" : encodeURIComponent(token)}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${max}`;
}

function currentUser(req) {
  return readSession(parseCookies(req)[cookieName()] || "");
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > 200_000) {
        reject(new Error("Слишком большое тело запроса"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

async function readJson(req) {
  const text = await readBody(req);
  if (!text) return {};
  return JSON.parse(text);
}

function redirect(res, location) {
  res.writeHead(302, { Location: location, "Cache-Control": "no-store" });
  res.end();
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
  const path = url.pathname;
  try {
    if (path === "/login.html" || path === "/login") {
      const html = readFileSync(join(root, "public", "login.html"), "utf8");
      return send(res, 200, html, "text/html; charset=utf-8");
    }

    if (path === "/robots.txt") {
      const file = join(root, "public", "robots.txt");
      const body = existsSync(file)
        ? readFileSync(file, "utf8")
        : "User-agent: *\nDisallow: /\n";
      return send(res, 200, body, "text/plain; charset=utf-8", {
        "Cache-Control": "public, max-age=3600",
      });
    }

    if (path === "/favicon.ico" || path === "/favicon.png") {
      const candidates = [
        join(root, "public", "favicon.ico"),
        join(root, "public", "assets", "favicon.ico"),
        join(root, "public", "assets", "favicon.png"),
      ];
      const file = candidates.find((p) => existsSync(p));
      if (!file) return send(res, 404, "Not found", "text/plain; charset=utf-8");
      const type = file.endsWith(".png") ? "image/png" : "image/x-icon";
      return send(res, 200, readFileSync(file), type, {
        "Cache-Control": "public, max-age=86400",
      });
    }

    if (path.startsWith("/assets/")) {
      const rel = path.slice("/assets/".length).replace(/\.\./g, "");
      const assetsRoot = resolve(root, "public", "assets");
      const file = resolve(assetsRoot, rel);
      if (!file.startsWith(assetsRoot) || !existsSync(file)) {
        return send(res, 404, "Not found", "text/plain; charset=utf-8");
      }
      const ext = file.slice(file.lastIndexOf(".")).toLowerCase();
      const types = {
        ".svg": "image/svg+xml; charset=utf-8",
        ".png": "image/png",
        ".jpg": "image/jpeg",
        ".jpeg": "image/jpeg",
        ".webp": "image/webp",
        ".ico": "image/x-icon",
      };
      const headers = {};
      if (rel.startsWith("favicon")) headers["Cache-Control"] = "public, max-age=86400";
      return send(res, 200, readFileSync(file), types[ext] || "application/octet-stream", headers);
    }

    // Ingest событий от Cursor / внешних обработчиков (токен или сессия).
    if (path === "/api/clientquality/events" && req.method === "POST") {
      const ingestToken = String(process.env.CLIENT_QUALITY_INGEST_TOKEN || "").trim();
      const authHeader = String(req.headers.authorization || "").trim();
      const bearer = authHeader.toLowerCase().startsWith("bearer ")
        ? authHeader.slice(7).trim()
        : "";
      const headerToken = String(req.headers["x-client-quality-token"] || "").trim();
      const tokenOk =
        !!ingestToken && (bearer === ingestToken || headerToken === ingestToken);
      const sessionUser = currentUser(req);
      const sessionOk = sessionUser && (sessionUser.admin || userHasTab(sessionUser, "clientquality"));
      if (!tokenOk && !sessionOk) {
        return json(res, 401, { error: "Нужен CLIENT_QUALITY_INGEST_TOKEN или сессия с доступом к доске" });
      }
      try {
        const body = await readJson(req);
        const data = ingestClientQualityEvents(body, {
          source: body?.source || (tokenOk ? "cursor" : "ui"),
        });
        return json(res, 200, { ok: true, board: data });
      } catch (err) {
        const msg = String(err.message || err);
        console.error(err);
        return json(res, /Ожидается|events/i.test(msg) ? 400 : 502, { error: msg });
      }
    }

    if (path === "/api/login" && req.method === "POST") {
      const body = await readJson(req);
      const login = String(body.login || "");
      const ip = clientIp(req);
      const throttle = checkLoginThrottle(ip, login);
      if (!throttle.ok) {
        return json(
          res,
          429,
          { error: throttle.error },
          { "Retry-After": String(throttle.retryAfterSec) }
        );
      }
      const user = checkLogin(login, body.password);
      if (!user) {
        registerLoginFailure(ip, login);
        const again = checkLoginThrottle(ip, login);
        if (!again.ok) {
          return json(
            res,
            429,
            { error: again.error },
            { "Retry-After": String(again.retryAfterSec) }
          );
        }
        return json(res, 401, { error: "Неверный логин или пароль" });
      }
      clearLoginFailures(ip, login);
      return json(res, 200, { ok: true, user: publicUser(user) }, { "Set-Cookie": sessionCookie(signSession(user.id)) });
    }

    if (path === "/api/logout" && req.method === "POST") {
      const leaving = currentUser(req);
      if (leaving) lockKeys(leaving.id);
      return json(res, 200, { ok: true }, { "Set-Cookie": sessionCookie("", true) });
    }

    const user = currentUser(req);
    if (!user) {
      if (path.startsWith("/api/")) return json(res, 401, { error: "Нужно войти" });
      return redirect(res, "/login.html");
    }

    if (path === "/api/me") {
      if (req.method === "GET") return json(res, 200, publicUser(user));
      if (req.method === "PATCH") {
        const body = await readJson(req);
        if (body.admin != null || body.tabs || body.login != null || body.password) {
          return json(res, 403, { error: "Через этот запрос можно менять только свои настройки (порядок вкладок и тему)." });
        }
        if (body.tabOrder == null && body.theme == null) {
          return json(res, 400, { error: "Укажите tabOrder и/или theme" });
        }
        try {
          const patch = {};
          if (body.tabOrder != null) patch.tabOrder = body.tabOrder;
          if (body.theme != null) patch.theme = body.theme;
          return json(res, 200, updateOwnSettings(user.id, patch));
        } catch (err) {
          return json(res, 400, { error: String(err.message || err) });
        }
      }
      return json(res, 405, { error: "Метод не поддерживается" });
    }

    if (path === "/api/admin/cache") {
      if (!user.admin) return json(res, 403, { error: "Нужны права администратора" });
      if (req.method === "GET") {
        let period = null;
        try {
          period = resolveCachePeriod(url.searchParams.get("from"), url.searchParams.get("to"));
        } catch (err) {
          return json(res, 400, { error: String(err.message || err) });
        }
        const defaults = defaultCacheClearPeriod();
        return json(res, 200, {
          boards: listBoardCaches(period),
          period: period || defaults,
          defaults,
        });
      }
      if (req.method === "POST") {
        const body = await readJson(req);
        const board = String(body.board || "").trim();
        if (!board) return json(res, 400, { error: "Не указана доска" });
        const reload = body.reload === true || body.action === "reload";
        try {
          if (reload) {
            const result = await reloadBoardCache(
              board,
              { from: body.from, to: body.to },
              {
                refreshHours: () => refresh(true, { wait: true }),
              }
            );
            return json(res, 200, {
              ...result,
              period: result.period || defaultCacheClearPeriod(),
              defaults: defaultCacheClearPeriod(),
            });
          }
          const result = clearBoardCache(board, { from: body.from, to: body.to });
          const listPeriod = result.period || resolveCachePeriod(body.from, body.to);
          return json(res, 200, {
            ...result,
            boards: listBoardCaches(listPeriod),
            period: listPeriod || defaultCacheClearPeriod(),
            defaults: defaultCacheClearPeriod(),
          });
        } catch (err) {
          return json(res, 400, { error: String(err.message || err) });
        }
      }
      return json(res, 405, { error: "Метод не поддерживается" });
    }

    if (path === "/api/admin/update") {
      if (!user.admin) return json(res, 403, { error: "Нужны права администратора" });
      if (req.method === "GET") {
        try {
          const status = await getUpdateStatus({ fetch: url.searchParams.get("check") === "1" });
          return json(res, 200, status);
        } catch (err) {
          return json(res, 502, { error: String(err.message || err) });
        }
      }
      if (req.method === "POST") {
        try {
          const body = await readJson(req);
          console.log(`[update] ${user.login || user.id} запросил обновление${body?.tag ? ` до ${body.tag}` : ""}`);
          const result = await runSelfUpdate({ tag: body?.tag });
          const restart = result.changed ? restartProcessSoon() : "none";
          return json(res, 200, { ...result, restart });
        } catch (err) {
          const msg = String(err.message || err);
          console.error("[update]", msg);
          return json(res, 400, { error: msg });
        }
      }
      return json(res, 405, { error: "Метод не поддерживается" });
    }

    if (path === "/api/admin/keys" || path === "/api/admin/keys/unlock" || path === "/api/admin/keys/setup" || path === "/api/admin/keys/lock") {
      if (!user.admin) return json(res, 403, { error: "Нужны права администратора" });
      const noStore = { "Cache-Control": "no-store" };
      if (path === "/api/admin/keys/setup" && req.method === "POST") {
        try {
          const body = await readJson(req);
          return json(res, 200, setupKeysPassword(user.id, body.password, body.repeat), noStore);
        } catch (err) {
          return json(res, 400, { error: String(err.message || err) }, noStore);
        }
      }
      if (path === "/api/admin/keys/unlock" && req.method === "POST") {
        try {
          const body = await readJson(req);
          unlockKeys(user.id, body.password);
          return json(res, 200, { ...keysLockStatus(user.id), ...listAdminKeys({ reveal: true }) }, noStore);
        } catch (err) {
          return json(res, 400, { error: String(err.message || err) }, noStore);
        }
      }
      if (path === "/api/admin/keys/lock" && req.method === "POST") {
        lockKeys(user.id);
        return json(res, 200, keysLockStatus(user.id), noStore);
      }
      if (path === "/api/admin/keys" && req.method === "GET") {
        const unlocked = keysUnlocked(user.id);
        return json(res, 200, { ...keysLockStatus(user.id), ...listAdminKeys({ reveal: unlocked }) }, noStore);
      }
      if (path === "/api/admin/keys" && (req.method === "PUT" || req.method === "POST")) {
        if (!keysUnlocked(user.id)) return json(res, 403, { error: "Сначала введите пароль ключей" }, noStore);
        try {
          const body = await readJson(req);
          const saved = saveAdminKeys(body);
          resetGscAuthCache();
          return json(res, 200, { ...saved, keys: { ...keysLockStatus(user.id), ...saved.keys } }, noStore);
        } catch (err) {
          return json(res, 400, { error: String(err.message || err) }, noStore);
        }
      }
      return json(res, 405, { error: "Метод не поддерживается" });
    }

    if (path === "/api/admin/users") {
      if (!user.admin) return json(res, 403, { error: "Нужны права администратора" });
      if (req.method === "GET") return json(res, 200, { users: listPublicUsers() });
      if (req.method === "POST") {
        const body = await readJson(req);
        return json(res, 201, createUser(body));
      }
      if (req.method === "PATCH") {
        const id = url.searchParams.get("id");
        if (!id) return json(res, 400, { error: "Не указан пользователь" });
        const body = await readJson(req);
        return json(res, 200, updateUser(id, body));
      }
      if (req.method === "DELETE") {
        const id = url.searchParams.get("id");
        if (!id) return json(res, 400, { error: "Не указан пользователь" });
        removeUser(id, user.id);
        return json(res, 200, { ok: true });
      }
      return json(res, 405, { error: "Метод не поддерживается" });
    }

    if (path === "/api/pnl") {
      if (req.method !== "GET") return json(res, 405, { error: "Метод не поддерживается" });
      if (!userHasTab(user, "pnl")) {
        return json(res, 403, { error: "Нет доступа к вкладке «Доходы и расходы»." });
      }
      const range = defaultPnlRange();
      const from = String(url.searchParams.get("from") || range.from);
      const to = String(url.searchParams.get("to") || range.to);
      const group = normalizePnlGroup(url.searchParams.get("group"));
      try {
        const data = await loadPnl(from, to, group);
        return json(res, 200, data);
      } catch (err) {
        const msg = String(err.message || err);
        console.error(err);
        return json(res, /период/i.test(msg) ? 400 : 502, { error: msg });
      }
    }

    if (path === "/api/pnlecotidy") {
      if (req.method !== "GET") return json(res, 405, { error: "Метод не поддерживается" });
      if (!userHasTab(user, "pnlecotidy")) {
        return json(res, 403, { error: "Нет доступа к вкладке «Доходы и расходы ПИ»." });
      }
      const range = defaultPnlRange();
      const from = String(url.searchParams.get("from") || range.from);
      const to = String(url.searchParams.get("to") || range.to);
      const group = normalizePnlGroup(url.searchParams.get("group"));
      try {
        const data = await loadPnlEcotidy(from, to, group);
        return json(res, 200, data);
      } catch (err) {
        const msg = String(err.message || err);
        console.error(err);
        return json(res, /период/i.test(msg) ? 400 : 502, { error: msg });
      }
    }

    if (path === "/api/units") {
      if (req.method !== "GET") return json(res, 405, { error: "Метод не поддерживается" });
      if (!userHasTab(user, "units")) {
        return json(res, 403, { error: "Нет доступа к вкладке «Сводка юнитов»." });
      }
      const range = defaultUnitsRange();
      const from = String(url.searchParams.get("from") || range.from);
      const to = String(url.searchParams.get("to") || range.to);
      try {
        const data = await loadUnitsReport(from, to);
        return json(res, 200, data);
      } catch (err) {
        const msg = String(err.message || err);
        console.error(err);
        return json(res, /период|настроек/i.test(msg) ? 400 : 502, { error: msg });
      }
    }

    if (path === "/api/plan") {
      if (req.method !== "GET") return json(res, 405, { error: "Метод не поддерживается" });
      if (!userHasTab(user, "plan")) {
        return json(res, 403, { error: "Нет доступа к вкладке «Исполнение плана»." });
      }
      const range = defaultPlanRange();
      const from = String(url.searchParams.get("from") || range.from);
      const to = String(url.searchParams.get("to") || range.to);
      try {
        const data = await loadPlan(from, to);
        return json(res, 200, data);
      } catch (err) {
        const msg = String(err.message || err);
        console.error(err);
        return json(res, /период/i.test(msg) ? 400 : 502, { error: msg });
      }
    }

    if (path === "/api/budget") {
      if (req.method !== "GET") return json(res, 405, { error: "Метод не поддерживается" });
      if (!userHasTab(user, "budget")) {
        return json(res, 403, { error: "Нет доступа к вкладке «Бюджет план-факт»." });
      }
      const range = defaultBudgetRange();
      const from = String(url.searchParams.get("from") || range.from);
      const to = String(url.searchParams.get("to") || range.to);
      const group = normalizePnlGroup(url.searchParams.get("group"));
      try {
        const data = await loadBudget(from, to, group);
        return json(res, 200, data);
      } catch (err) {
        const msg = String(err.message || err);
        console.error(err);
        return json(res, /период|файл плана/i.test(msg) ? 400 : 502, { error: msg });
      }
    }

    if (path === "/api/bitrix") {
      if (req.method !== "GET") return json(res, 405, { error: "Метод не поддерживается" });
      if (!userHasTab(user, "bitrix")) {
        return json(res, 403, { error: "Нет доступа к вкладке «Bitrix»." });
      }
      const preset = String(url.searchParams.get("preset") || "week");
      const from = String(url.searchParams.get("from") || "");
      const to = String(url.searchParams.get("to") || "");
      try {
        const data = await loadBitrixAnalytics({ preset, from, to });
        return json(res, 200, data);
      } catch (err) {
        const msg = String(err.message || err);
        console.error(err);
        return json(res, /период|webhook|Bitrix24/i.test(msg) ? 400 : 502, { error: msg });
      }
    }

    if (path === "/api/bitrixfreq") {
      if (req.method !== "GET") return json(res, 405, { error: "Метод не поддерживается" });
      if (!userHasTab(user, "bitrixfreq")) {
        return json(res, 403, { error: "Нет доступа к вкладке «Чистота ведения Битрикс»." });
      }
      try {
        const data = await loadBitrixFrequency();
        return json(res, 200, data);
      } catch (err) {
        const msg = String(err.message || err);
        console.error(err);
        return json(res, /webhook|Bitrix24/i.test(msg) ? 400 : 502, { error: msg });
      }
    }

    if (path === "/api/ozondrr") {
      if (req.method !== "GET") return json(res, 405, { error: "Метод не поддерживается" });
      if (!userHasTab(user, "ozondrr")) {
        return json(res, 403, { error: "Нет доступа к вкладке «Озон ДРР»." });
      }
      const range = defaultOzonDrrRange();
      const from = String(url.searchParams.get("from") || range.from);
      const to = String(url.searchParams.get("to") || range.to);
      try {
        const data = await loadOzonDrr(from, to);
        return json(res, 200, data);
      } catch (err) {
        const msg = String(err.message || err);
        console.error(err);
        return json(res, /период/i.test(msg) ? 400 : 502, { error: msg });
      }
    }

    if (path === "/api/ozonfbs") {
      if (req.method !== "GET") return json(res, 405, { error: "Метод не поддерживается" });
      if (!userHasTab(user, "ozonfbs")) {
        return json(res, 403, { error: "Нет доступа к вкладке «Отгрузки ФБС ozon»." });
      }
      try {
        const daysRaw = Number(url.searchParams.get("days"));
        const data = await loadOzonFbsDashboard({
          days: Number.isFinite(daysRaw) && daysRaw > 0 ? daysRaw : undefined,
        });
        return json(res, 200, data);
      } catch (err) {
        const msg = String(err.message || err);
        console.error(err);
        return json(res, 502, { error: msg });
      }
    }

    if (path === "/api/ozonfbo") {
      if (req.method !== "GET") return json(res, 405, { error: "Метод не поддерживается" });
      if (!userHasTab(user, "ozonfbo") && !userHasTab(user, "ozonfbofilters")) {
        return json(res, 403, { error: "Нет доступа к вкладке «Отгрузки ФБО Озон»." });
      }
      const range = defaultOzonFboRange();
      const from = String(url.searchParams.get("from") || range.from);
      const to = String(url.searchParams.get("to") || range.to);
      try {
        const data = await loadOzonFboSupplies(from, to);
        return json(res, 200, data);
      } catch (err) {
        const msg = String(err.message || err);
        console.error(err);
        return json(res, /дата/i.test(msg) ? 400 : 502, { error: msg });
      }
    }

    if (path === "/api/ozonfbofilters") {
      if (req.method !== "GET") return json(res, 405, { error: "Метод не поддерживается" });
      if (!userHasTab(user, "ozonfbofilters")) {
        return json(res, 403, { error: "Нет доступа к вкладке «Поставки ФБО с фильтрами»." });
      }
      const range = defaultOzonFboFilterRange();
      const from = String(url.searchParams.get("from") || range.from);
      const to = String(url.searchParams.get("to") || range.to);
      try {
        const data = await loadOzonFboSupplies(from, to);
        return json(res, 200, data);
      } catch (err) {
        const msg = String(err.message || err);
        console.error(err);
        return json(res, /дата/i.test(msg) ? 400 : 502, { error: msg });
      }
    }

    if (path === "/api/ozonstocks") {
      if (req.method !== "GET") return json(res, 405, { error: "Метод не поддерживается" });
      if (!userHasTab(user, "ozonstocks")) {
        return json(res, 403, { error: "Нет доступа к вкладке «Остатки по складам Озон»." });
      }
      const day = String(url.searchParams.get("date") || url.searchParams.get("day") || moscowDateKey());
      const warehouse = String(url.searchParams.get("warehouse") || "");
      const cluster = String(url.searchParams.get("cluster") || "");
      try {
        const data = await loadOzonStocksReport(day, warehouse, cluster);
        return json(res, 200, url.searchParams.get("cost") === "1" ? await attachOzonStocksCost(data) : data);
      } catch (err) {
        const msg = String(err.message || err);
        console.error(err);
        return json(res, /день|формат|поврежд/i.test(msg) ? 400 : 502, { error: msg });
      }
    }

    if (path === "/api/ozonstocks/live") {
      if (req.method !== "GET") return json(res, 405, { error: "Метод не поддерживается" });
      if (!userHasTab(user, "ozonstocks")) {
        return json(res, 403, { error: "Нет доступа к вкладке «Остатки по складам Озон»." });
      }
      const warehouse = String(url.searchParams.get("warehouse") || "");
      const cluster = String(url.searchParams.get("cluster") || "");
      try {
        const data = await loadOzonStocksLive(warehouse, cluster);
        return json(res, 200, url.searchParams.get("cost") === "1" ? await attachOzonStocksCost(data) : data);
      } catch (err) {
        const msg = String(err.message || err);
        console.error(err);
        return json(res, /настроен/i.test(msg) ? 400 : 502, { error: msg });
      }
    }

    if (path === "/api/ozontimer") {
      if (req.method !== "GET") return json(res, 405, { error: "Метод не поддерживается" });
      if (!userHasTab(user, "ozontimer")) {
        return json(res, 403, { error: "Нет доступа к вкладке «Таймер акций Озон»." });
      }
      const force = url.searchParams.get("refresh") === "1";
      try {
        const data = await refreshOzonTimerBoard({ force });
        return json(res, 200, { ...data, admin: !!user.admin });
      } catch (err) {
        const msg = String(err.message || err);
        console.error(err);
        return json(res, /настроен/i.test(msg) ? 400 : 502, { error: msg });
      }
    }

    if (path === "/api/ozontimer/state") {
      if (req.method !== "GET") return json(res, 405, { error: "Метод не поддерживается" });
      if (!userHasTab(user, "ozontimer")) {
        return json(res, 403, { error: "Нет доступа к вкладке «Таймер акций Озон»." });
      }
      return json(res, 200, getOzonTimerProgress());
    }

    if (path === "/api/ozontimer/run") {
      if (req.method !== "POST") return json(res, 405, { error: "Метод не поддерживается" });
      if (!user.admin) return json(res, 403, { error: "Только администратор может запускать продление." });
      if (!userHasTab(user, "ozontimer")) {
        return json(res, 403, { error: "Нет доступа к вкладке «Таймер акций Озон»." });
      }
      if (isOzonTimerRunning()) {
        return json(res, 409, { error: "Уже выполняется другой запуск таймера акций Ozon" });
      }
      try {
        const body = await readJson(req);
        if (body?.mode === "pilot") {
          const untilDate = String(body.untilDate || moscowTodayPlusDays(30));
          const check = validateUntilDate(untilDate);
          if (!check.ok) return json(res, 400, { error: check.error });
          // Запуск в фоне — клиент опрашивает /state
          runOzonActionTimer({
            type: "pilot",
            initiator: user.login || "admin",
            untilDate,
            productIds: Array.isArray(body.productIds) ? body.productIds : [],
          }).catch((err) => console.warn("Ozon timer pilot:", err.message || err));
          return json(res, 202, { accepted: true, mode: "pilot" });
        }
        const productIds = Array.isArray(body?.productIds) ? body.productIds.map(String) : [];
        if (!productIds.length) return json(res, 400, { error: "Не отмечено ни одного товара" });
        const untilDate = String(body?.untilDate || "");
        const check = validateUntilDate(untilDate);
        if (!check.ok) return json(res, 400, { error: check.error });
        runOzonActionTimer({
          type: "manual",
          initiator: user.login || "admin",
          productIds,
          untilDate,
        }).catch((err) => console.warn("Ozon timer manual:", err.message || err));
        return json(res, 202, { accepted: true, count: productIds.length });
      } catch (err) {
        const msg = String(err.message || err);
        const status = err.status === 400 ? 400 : err.status === 409 ? 409 : 502;
        return json(res, status, { error: msg });
      }
    }

    if (path === "/api/ozontimer/check") {
      if (req.method !== "POST") return json(res, 405, { error: "Метод не поддерживается" });
      if (!user.admin) return json(res, 403, { error: "Только администратор." });
      if (!userHasTab(user, "ozontimer")) {
        return json(res, 403, { error: "Нет доступа к вкладке «Таймер акций Озон»." });
      }
      try {
        const body = await readJson(req);
        if (body?.what !== "key") return json(res, 400, { error: "Ожидалось {what:\"key\"}" });
        const key = await checkOzonTimerKey();
        return json(res, 200, {
          configured: key.configured,
          hasAdmin: key.hasAdmin,
          expiresAt: key.expiresAt,
          expiresAtMsk: key.expiresAt
            ? new Intl.DateTimeFormat("ru-RU", {
                timeZone: "Europe/Moscow",
                year: "numeric",
                month: "2-digit",
                day: "2-digit",
                hour: "2-digit",
                minute: "2-digit",
                hour12: false,
              })
                .format(new Date(key.expiresAt))
                .replace(",", "")
            : "",
          roles: key.roles,
          warning: key.warning || null,
        });
      } catch (err) {
        return json(res, 502, { error: String(err.message || err) });
      }
    }

    if (path === "/api/ozontimer/settings") {
      if (!user.admin) return json(res, 403, { error: "Только администратор." });
      if (!userHasTab(user, "ozontimer")) {
        return json(res, 403, { error: "Нет доступа к вкладке «Таймер акций Озон»." });
      }
      if (req.method === "GET") {
        return json(res, 200, loadOzonTimerSettings());
      }
      if (req.method === "POST") {
        try {
          const body = await readJson(req);
          const saved = saveOzonTimerSettings(body || {});
          return json(res, 200, saved);
        } catch (err) {
          return json(res, 400, { error: String(err.message || err) });
        }
      }
      return json(res, 405, { error: "Метод не поддерживается" });
    }

    if (path === "/api/direct") {
      if (req.method !== "GET") return json(res, 405, { error: "Метод не поддерживается" });
      if (!userHasTab(user, "direct")) {
        return json(res, 403, { error: "Нет доступа к вкладке «Директ»." });
      }
      const range = defaultDirectRange();
      const from = String(url.searchParams.get("from") || range.from);
      const to = String(url.searchParams.get("to") || range.to);
      try {
        const data = await loadDirectReport(from, to);
        return json(res, 200, data);
      } catch (err) {
        const msg = String(err.message || err);
        console.error(err);
        return json(res, /период|токен|Дата/i.test(msg) ? 400 : 502, { error: msg });
      }
    }

    if (path === "/api/wb") {
      if (req.method !== "GET") return json(res, 405, { error: "Метод не поддерживается" });
      if (!userHasTab(user, "wb")) {
        return json(res, 403, { error: "Нет доступа к вкладке «WB»." });
      }
      const range = defaultWbRange();
      const from = String(url.searchParams.get("from") || range.from);
      const to = String(url.searchParams.get("to") || range.to);
      try {
        const skipCost = url.searchParams.get("cost") === "0";
        const data = await loadWbProfit(from, to, { skipCost });
        return json(res, 200, data);
      } catch (err) {
        const msg = String(err.message || err);
        console.error(err);
        return json(res, /период/i.test(msg) ? 400 : 502, { error: msg });
      }
    }

    if (path === "/api/wbfbs") {
      if (req.method !== "GET") return json(res, 405, { error: "Метод не поддерживается" });
      if (!userHasTab(user, "wbfbs")) {
        return json(res, 403, { error: "Нет доступа к вкладке «Поставки ФБС WB»." });
      }
      try {
        const data = await loadWbFbsSuppliesReport();
        return json(res, 200, data);
      } catch (err) {
        const msg = String(err.message || err);
        console.error(err);
        return json(res, 502, { error: msg });
      }
    }

    if (path === "/api/wbfbs/qr") {
      if (!userHasTab(user, "wbfbs")) {
        return json(res, 403, { error: "Нет доступа к вкладке «Поставки ФБС WB»." });
      }
      const supplyId = String(url.searchParams.get("id") || "").trim();
      if (!supplyId) return json(res, 400, { error: "Укажите id поставки" });
      try {
        if (req.method === "GET") {
          const data = await getWbFbsSupplyQr(supplyId, "png");
          return json(res, 200, data);
        }
        if (req.method === "POST") {
          // Передача в доставку + QR — явное действие со склада для сдачи ФБС.
          const data = await deliverWbFbsSupplyAndQr(supplyId);
          return json(res, 200, data);
        }
        return json(res, 405, { error: "Метод не поддерживается" });
      } catch (err) {
        const msg = String(err.message || err);
        console.error(err);
        const notDelivered = /не передана в доставку|not.*deliver/i.test(msg);
        return json(res, notDelivered ? 409 : 502, { error: msg, needDeliver: notDelivered });
      }
    }

    if (path === "/api/debtors") {
      if (req.method !== "GET") return json(res, 405, { error: "Метод не поддерживается" });
      if (!userHasTab(user, "debtors")) {
        return json(res, 403, { error: "Нет доступа к вкладке «Задолженность клиентов»." });
      }
      try {
        const organization = String(url.searchParams.get("organization") || "").trim();
        const data = await loadDebtors({ organization: organization || undefined, database: "trade" });
        return json(res, 200, data);
      } catch (err) {
        const msg = String(err.message || err);
        console.error(err);
        return json(res, 502, { error: msg });
      }
    }

    if (path === "/api/purchaseforecast/nomenclature") {
      if (req.method !== "GET") return json(res, 405, { error: "Метод не поддерживается" });
      if (!userHasTab(user, "purchaseforecast")) {
        return json(res, 403, { error: "Нет доступа к вкладке «Прогноз закупок»." });
      }
      try {
        const q = String(url.searchParams.get("q") || "").trim();
        const data = await searchNomenclature(q);
        return json(res, 200, data);
      } catch (err) {
        const msg = String(err.message || err);
        console.error(err);
        return json(res, 502, { error: msg });
      }
    }

    if (path === "/api/purchaseforecast") {
      if (!userHasTab(user, "purchaseforecast")) {
        return json(res, 403, { error: "Нет доступа к вкладке «Прогноз закупок»." });
      }
      if (req.method === "GET") {
        try {
          const settings = loadPurchaseForecastSettings(user.id);
          return json(res, 200, { settings });
        } catch (err) {
          const msg = String(err.message || err);
          console.error(err);
          return json(res, 502, { error: msg });
        }
      }
      if (req.method === "POST") {
        try {
          const body = await readJson(req);
          const data = await loadPurchaseForecast({
            userId: user.id,
            horizon: body?.horizon,
            items: body?.items,
            orders: body?.orders,
            persist: body?.persist !== false,
            ignoreReadyStock: body?.ignoreReadyStock,
          });
          return json(res, 200, data);
        } catch (err) {
          const msg = String(err.message || err);
          console.error(err);
          return json(res, 502, { error: msg });
        }
      }
      if (req.method === "PUT") {
        try {
          const body = await readJson(req);
          const settings = savePurchaseForecastSettings(user.id, body || {});
          return json(res, 200, { settings });
        } catch (err) {
          const msg = String(err.message || err);
          console.error(err);
          return json(res, 400, { error: msg });
        }
      }
      return json(res, 405, { error: "Метод не поддерживается" });
    }

    if (path.startsWith("/api/wbsupply")) {
      if (!userHasTab(user, "wbsupply")) {
        return json(res, 403, { error: "Нет доступа к вкладке «Расчёт поставки ВБ»." });
      }
      try {
        if (path === "/api/wbsupply" && req.method === "GET") {
          const meta = getWbSupplyMeta();
          // Первая загрузка или устаревшие данные — обновляем в фоне.
          if (meta.configured && (!meta.hasData || meta.stale)) startWbSupplyRefresh();
          // Справочник 1С со всеми товарными категориями — отдельно от WB, подгружаем сразу.
          if (meta.hasData && !meta.catalogFull) {
            await refreshWbSupplyCatalogOnly().catch((e) => console.warn("wbsupply catalog:", e.message || e));
          }
          return json(res, 200, {
            settings: loadWbSupplySettings(user.id),
            options: getWbSupplyOptions(),
            meta: getWbSupplyMeta(),
          });
        }
        if (path === "/api/wbsupply" && req.method === "POST") {
          const body = await readJson(req);
          const params = body?.params || {};
          const settings = body?.persist === false ? params : saveWbSupplySettings(user.id, params);
          const meta = getWbSupplyMeta();
          if (!meta.hasData) return json(res, 200, { noData: true, settings, meta });
          const asOf = String(url.searchParams.get("asOf") || "");
          const today = /^\d{4}-\d{2}-\d{2}$/.test(asOf) ? asOf : undefined;
          return json(res, 200, { report: buildWbSupplyReport(settings, { today }), settings });
        }
        if (path === "/api/wbsupply/refresh" && req.method === "POST") {
          const body = await readJson(req).catch(() => ({}));
          const started = startWbSupplyRefresh({ full: body?.full === true });
          return json(res, 200, { started, state: getWbSupplyRefreshState(), meta: getWbSupplyMeta() });
        }
        if (path === "/api/wbsupply/nomenclature" && req.method === "GET") {
          const data = await searchNomenclature(String(url.searchParams.get("q") || "").trim());
          const known = getWbSupplyKnownArticles();
          return json(res, 200, {
            ...data,
            rows: (data.rows || []).map((r) => ({ ...r, inWb: Boolean(r.article && known.has(r.article)) })),
          });
        }
        if (path === "/api/wbsupply/state" && req.method === "GET") {
          return json(res, 200, { meta: getWbSupplyMeta() });
        }
        return json(res, 404, { error: "Не найдено" });
      } catch (err) {
        const msg = String(err.message || err);
        console.error(err);
        return json(res, 502, { error: msg });
      }
    }

    if (path === "/api/mbalance") {
      if (req.method !== "GET") return json(res, 405, { error: "Метод не поддерживается" });
      if (!userHasTab(user, "mbalance")) {
        return json(res, 403, { error: "Нет доступа к вкладке «Управленческий баланс»." });
      }
      try {
        const dateFrom = String(url.searchParams.get("from") || "").trim();
        const dateTo = String(url.searchParams.get("to") || "").trim();
        const organization = String(url.searchParams.get("organization") || "").trim();
        const data = await loadMBalance({
          dateFrom: dateFrom || undefined,
          dateTo: dateTo || undefined,
          organization: organization || undefined,
          database: "trade",
        });
        return json(res, 200, data);
      } catch (err) {
        const msg = String(err.message || err);
        console.error(err);
        return json(res, /период|пустой/i.test(msg) ? 400 : 502, { error: msg });
      }
    }

    if (path === "/api/clientpay") {
      if (req.method !== "GET") return json(res, 405, { error: "Метод не поддерживается" });
      if (!userHasTab(user, "clientpay")) {
        return json(res, 403, { error: "Нет доступа к вкладке «Реестр оплат клиентов»." });
      }
      try {
        const dateFrom = String(url.searchParams.get("from") || "").trim();
        const dateTo = String(url.searchParams.get("to") || "").trim();
        const year = String(url.searchParams.get("year") || "").trim();
        const month = String(url.searchParams.get("month") || "").trim();
        const client = String(url.searchParams.get("client") || "").trim();
        const data = await loadClientPayments({
          dateFrom: dateFrom || undefined,
          dateTo: dateTo || undefined,
          year: year ? Number(year) : undefined,
          month: month ? Number(month) : undefined,
          client: client || undefined,
          onlyBankDate: url.searchParams.get("bankDate") === "1",
          database: "trade",
        });
        return json(res, 200, data);
      } catch (err) {
        const msg = String(err.message || err);
        console.error(err);
        return json(res, 502, { error: msg });
      }
    }

    if (path === "/api/clientquality") {
      if (req.method !== "GET") return json(res, 405, { error: "Метод не поддерживается" });
      if (!userHasTab(user, "clientquality")) {
        return json(res, 403, { error: "Нет доступа к вкладке «Качество работы с клиентами»." });
      }
      try {
        return json(res, 200, loadClientQuality());
      } catch (err) {
        const msg = String(err.message || err);
        console.error(err);
        return json(res, 502, { error: msg });
      }
    }

    if (path === "/api/clientqualitytv") {
      if (req.method !== "GET") return json(res, 405, { error: "Метод не поддерживается" });
      if (!userHasTab(user, "clientqualitytv")) {
        return json(res, 403, { error: "Нет доступа к вкладке «Качество работы с клиентами TV»." });
      }
      try {
        return json(res, 200, loadClientQualityTv());
      } catch (err) {
        const msg = String(err.message || err);
        console.error(err);
        return json(res, 502, { error: msg });
      }
    }

    if (path === "/api/seo" || path === "/api/seoqueries") {
      if (req.method !== "GET") return json(res, 405, { error: "Метод не поддерживается" });
      const tabKey = path === "/api/seoqueries" ? "seoqueries" : "seo";
      if (!userHasTab(user, tabKey)) {
        return json(
          res,
          403,
          { error: tabKey === "seoqueries" ? "Нет доступа к вкладке «SEO запросы»." : "Нет доступа к вкладке «Поиск SEO»." }
        );
      }
      try {
        const from = String(url.searchParams.get("from") || "").trim();
        const to = String(url.searchParams.get("to") || "").trim();
        const source = String(url.searchParams.get("source") || "all").trim();
        const site = String(url.searchParams.get("site") || "").trim();
        const limitRaw = String(url.searchParams.get("limit") || "").trim().toLowerCase();
        let queryLimit = tabKey === "seoqueries" ? 0 : 10;
        if (limitRaw === "all" || limitRaw === "0") queryLimit = 0;
        else if (limitRaw) {
          const n = Number(limitRaw);
          if (Number.isFinite(n) && n > 0) queryLimit = Math.floor(n);
        }
        const full = await ensureSeoQueryFull();
        const data = loadSeoReport({
          from: from || undefined,
          to: to || undefined,
          source,
          site: site || undefined,
          queryLimit,
        });
        data.warnings = full.warnings;
        if (tabKey === "seo") {
          await attachYandexSqi(data, { site: site || undefined });
        }
        return json(res, 200, data);
      } catch (err) {
        const msg = String(err.message || err);
        console.error(err);
        return json(res, /дата|период|продукт/i.test(msg) ? 400 : 502, { error: msg });
      }
    }

    if (path === "/api/seoproducts") {
      if (req.method !== "GET") return json(res, 405, { error: "Метод не поддерживается" });
      if (!userHasTab(user, "seoproducts")) {
        return json(res, 403, { error: "Нет доступа к вкладке «Все запросы по продуктам»." });
      }
      try {
        const from = String(url.searchParams.get("from") || "").trim();
        const to = String(url.searchParams.get("to") || "").trim();
        const source = String(url.searchParams.get("source") || "all").trim();
        const site = String(url.searchParams.get("site") || "").trim();
        const product = String(url.searchParams.get("product") || "all").trim();
        const data = await loadSeoProductsReport({
          from: from || undefined,
          to: to || undefined,
          source,
          site: site || undefined,
          product,
        });
        return json(res, 200, data);
      } catch (err) {
        const msg = String(err.message || err);
        console.error(err);
        return json(res, /дата|период|продукт/i.test(msg) ? 400 : 502, { error: msg });
      }
    }

    if (path === "/api/seopositions") {
      if (req.method !== "GET") return json(res, 405, { error: "Метод не поддерживается" });
      if (!userHasTab(user, "seopositions")) {
        return json(res, 403, { error: "Нет доступа к вкладке «Позиции в поисковиках»." });
      }
      try {
        const from = String(url.searchParams.get("from") || "").trim();
        const to = String(url.searchParams.get("to") || "").trim();
        const source = String(url.searchParams.get("source") || "all").trim();
        const site = String(url.searchParams.get("site") || "").trim();
        const product = String(url.searchParams.get("product") || "all").trim();
        const force = url.searchParams.get("force") === "1";
        const data = await loadSeoPositionsReport({
          from: from || undefined,
          to: to || undefined,
          source,
          site: site || undefined,
          product,
          force,
        });
        return json(res, 200, data);
      } catch (err) {
        const msg = String(err.message || err);
        console.error(err);
        return json(res, /дата|период|продукт/i.test(msg) ? 400 : 502, { error: msg });
      }
    }

    if (path === "/api/employees" || path === "/api/health") {
      const forceRequested = url.searchParams.get("force") === "1" || url.searchParams.get("refresh") === "1";
      const needs = sessionRefreshNeeds(user);
      // Не-админ без досок часов/активности не дергает 1С за часами в этом сеансе.
      const force = Boolean(forceRequested && needs.hours);
      const snap = await refresh(force, { wait: force });
      if (path === "/api/health") {
        return json(res, 200, {
          ok: true,
          generatedAt: snap.data?.generatedAt,
          employees: snap.data?.totals?.employees,
          tasks: snap.data?.totals?.tasks,
          stale: Boolean(snap.stale),
          error: snap.error || null,
        });
      }
      return json(res, 200, filterDashboardData(snap.data, user));
    }

    if (path === "/" || path === "/index.html") {
      maybeKickFirstOpenDayRefresh(user);
      const needs = sessionRefreshNeeds(user);
      const snap = await refresh(Boolean(needs.hours));
      return send(res, 200, renderHtml(snap.data, user), "text/html; charset=utf-8");
    }

    if (path.startsWith("/api/")) return json(res, 404, { error: "Нет такого адреса: " + path });
    send(res, 404, "Not found", "text/plain; charset=utf-8");
  } catch (err) {
    console.error(err);
    const msg = String(err.message || err);
    if (path.startsWith("/api/")) return json(res, 400, { error: msg });
    send(res, 502, `<!DOCTYPE html><meta charset="utf-8"><title>Ошибка</title><p>Не удалось получить данные.</p>`, "text/html; charset=utf-8");
  }
});

ensureAuthReady();
{
  const disk = loadSnapshotFromDisk();
  if (disk) {
    cache.data = disk;
    cache.stale = true;
    cache.at = 0;
    console.log(
      `Loaded hours snapshot from disk: employees ${disk.totals?.employees}, tasks ${disk.totals?.tasks}`
    );
  }
}

server.listen(PORT, "0.0.0.0", () => {
  console.log(`Dashboard http://localhost:${PORT}/`);
  if (APP_VERSION) console.log(`Version ${APP_VERSION}`);
  if (IIS_DIR && existsSync(join(IIS_DIR, "index.html"))) {
    console.log(`IIS snapshot http://localhost/employees/`);
  }
  startHoursRefreshLoop();
  startSeoRefreshLoop();
  startOzonStocksSnapshotLoop();
  startOzonActionTimerLoop();
  // Откладываем trailing, чтобы порт уже отвечал, даже если SEO ещё идёт.
  setTimeout(() => {
    runAllTrailingCacheRefresh("startup").catch((err) =>
      console.warn("Startup trailing cache refresh failed:", err.message || err)
    );
  }, 3000);
});

console.log("Updating hours cache from 1C in background...");
refresh(true, { wait: true })
  .then((snap) => {
    if (snap.error) {
      console.warn(`Startup hours refresh: ${snap.error}`);
    } else {
      const t = snap.data?.totals || {};
      console.log(
        `Startup hours OK: employees ${t.employees}, tasks ${t.tasks}, hours ${snap.data?.kpis?.hoursInWork}, done ${snap.data?.kpis?.hoursCompleted}`
      );
    }
    if (snap.publishError) console.log(`IIS publish skipped: ${snap.publishError}`);
  })
  .catch((err) => {
    console.warn("Startup hours refresh failed:", err.message || err);
  });

process.on("uncaughtException", (err) => {
  console.error("uncaughtException (дашборд продолжает работу):", err?.stack || err);
});
process.on("unhandledRejection", (reason) => {
  console.error("unhandledRejection (дашборд продолжает работу):", reason);
});