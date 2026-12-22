import { randomBytes, scryptSync, timingSafeEqual, createHmac } from "node:crypto";
import { existsSync, readFileSync, writeFileSync, renameSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const USERS_FILE = join(root, "users.json");
const USERS_TMP = join(root, "users.json.tmp");
const COOKIE = "dash_session";
const SESSION_MS = 14 * 24 * 60 * 60 * 1000;
const TABS = ["hours", "activity", "pnl", "pnlecotidy", "units", "plan", "budget", "bitrix", "bitrixfreq", "ozondrr", "ozonfbs", "ozonfbo", "ozonfbofilters", "ozonstocks", "ozontimer", "wb", "wbfbs", "wbsupply", "direct", "debtors", "mbalance", "clientpay", "purchaseforecast", "clientquality", "clientqualitytv", "seo", "seoqueries", "seoproducts", "seopositions"];

const TAB_LABELS = {
  hours: "Часы",
  activity: "Активность",
  pnl: "Доходы и расходы",
  pnlecotidy: "ДИР Первый интегратор",
  units: "Сводка юнитов",
  plan: "Исполнение плана",
  budget: "Бюджет план-факт",
  bitrix: "Bitrix",
  bitrixfreq: "Чистота ведения Битрикс",
  ozondrr: "Озон ДРР",
  ozonfbs: "Отгрузки ФБС ozon",
  ozonfbo: "Отгрузки ФБО Озон",
  ozonfbofilters: "Поставки ФБО с фильтрами",
  ozonstocks: "Остатки по складам Озон",
  ozontimer: "Таймер акций Озон",
  wb: "WB рентабельность",
  wbfbs: "Поставки ФБС WB",
  wbsupply: "Расчёт поставки ВБ",
  direct: "Директ",
  debtors: "Задолженность клиентов",
  mbalance: "Управленческий баланс",
  clientpay: "Реестр оплат клиентов",
  purchaseforecast: "Прогноз закупок",
  clientquality: "Качество работы с клиентами",
  clientqualitytv: "Качество работы с клиентами TV",
  seo: "Поиск SEO",
  seoqueries: "SEO запросы",
  seoproducts: "Все запросы по продуктам",
  seopositions: "Позиции в поисковиках",
};

function envValues() {
  const values = { ...process.env };
  for (const file of [join(root, ".env"), join(root, "odata.env")]) {
    if (!existsSync(file)) continue;
    for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
      const text = line.trim();
      if (!text || text.startsWith("#")) continue;
      const eq = text.indexOf("=");
      if (eq < 1) continue;
      let val = text.slice(eq + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      const key = text.slice(0, eq).trim();
      if (values[key] == null || values[key] === "") values[key] = val;
    }
  }
  return values;
}

let memoryStore = null;

function loadStore() {
  if (!existsSync(USERS_FILE)) return memoryStore || { secret: "", users: [] };
  try {
    const raw = JSON.parse(readFileSync(USERS_FILE, "utf8"));
    memoryStore = {
      secret: String(raw.secret || ""),
      users: Array.isArray(raw.users) ? raw.users : [],
    };
    return memoryStore;
  } catch (err) {
    console.warn("users.json read failed, using memory copy:", err.message || err);
    if (memoryStore) return memoryStore;
    return { secret: "", users: [] };
  }
}

function saveStore(store) {
  memoryStore = store;
  const body = JSON.stringify(store, null, 2);
  try {
    writeFileSync(USERS_TMP, body, "utf8");
    try {
      unlinkSync(USERS_FILE);
    } catch {
      /* файла могло не быть */
    }
    renameSync(USERS_TMP, USERS_FILE);
  } catch (err) {
    console.warn("users.json atomic write failed, direct write:", err.message || err);
    writeFileSync(USERS_FILE, body, "utf8");
  }
}

function hashPassword(password, salt = randomBytes(16).toString("hex")) {
  const hash = scryptSync(password, salt, 32).toString("hex");
  return { salt, hash };
}

function verifyPassword(password, salt, hash) {
  const next = scryptSync(password, salt, 32);
  const prev = Buffer.from(hash, "hex");
  if (next.length !== prev.length) return false;
  return timingSafeEqual(next, prev);
}

function tabOn(tabs, key) {
  return !!(tabs && tabs[key] === true);
}

function normalizeTabs(tabs) {
  const src = tabs && typeof tabs === "object" ? tabs : {};
  const out = {};
  for (const key of TABS) out[key] = tabOn(src, key);
  return out;
}

/** Порядок вкладок: известные id без дублей, недостающие — в конец по умолчанию. */
function normalizeTabOrder(order) {
  const seen = new Set();
  const out = [];
  for (const raw of Array.isArray(order) ? order : []) {
    const name = String(raw || "").trim();
    if (!TABS.includes(name) || seen.has(name)) continue;
    seen.add(name);
    out.push(name);
  }
  for (const name of TABS) {
    if (!seen.has(name)) out.push(name);
  }
  return out;
}

function publicUser(user) {
  return {
    id: user.id,
    login: user.login,
    admin: !!user.admin,
    theme: normalizeTheme(user.theme),
    tabs: normalizeTabs(user.tabs),
    tabOrder: normalizeTabOrder(user.tabOrder),
  };
}

function normalizeTheme(theme) {
  return String(theme || "").trim().toLowerCase() === "dark" ? "dark" : "light";
}

export function cookieName() {
  return COOKIE;
}

export function ensureAuthReady() {
  const store = loadStore();
  let changed = false;
  if (!store.secret) {
    // Не пересоздаём секрет, если в памяти уже был — иначе слетают все сессии.
    store.secret =
      (memoryStore && memoryStore.secret) ||
      envValues().DASHBOARD_SESSION_SECRET ||
      randomBytes(32).toString("hex");
    changed = true;
  }
  if (!store.users.length) {
    if (memoryStore && Array.isArray(memoryStore.users) && memoryStore.users.length) {
      store.users = memoryStore.users.map((u) => ({ ...u }));
      if (memoryStore.secret) store.secret = memoryStore.secret;
      changed = true;
    } else {
      const env = envValues();
      const login = String(env.DASHBOARD_ADMIN_LOGIN || "admin").trim() || "admin";
      let password = String(env.DASHBOARD_ADMIN_PASSWORD || "").trim();
      let generated = false;
      if (!password) {
        password = randomBytes(6).toString("base64url");
        generated = true;
      }
      const { salt, hash } = hashPassword(password);
      store.users.push({
        id: randomBytes(8).toString("hex"),
        login,
        salt,
        hash,
        admin: true,
        theme: "light",
        tabs: {
          hours: true,
          activity: true,
          pnl: true,
          pnlecotidy: true,
          units: true,
          plan: true,
          budget: true,
          bitrix: true,
          bitrixfreq: true,
          ozon: true,
          ozondrr: true,
          ozonfbs: true,
          ozonfbo: true,
          ozonfbofilters: true,
          ozonstocks: true,
          ozontimer: true,
          wb: true,
          wbfbs: true,
          wbsupply: true,
          direct: true,
          debtors: true,
          mbalance: true,
          clientpay: true,
          clientquality: true,
          clientqualitytv: true,
        },
        tabOrder: [...TABS],
      });
      changed = true;
      console.log(`First admin login: ${login}`);
      if (generated) console.log(`First admin password: ${password}`);
      else console.log("First admin password taken from DASHBOARD_ADMIN_PASSWORD");
    }
  }
  for (const user of store.users) {
    if (user.theme !== "dark" && user.theme !== "light") {
      user.theme = "light";
      changed = true;
    }
    if (!user.tabs || typeof user.tabs !== "object") {
      // Старые учётки без tabs — сохраняем прежний полный доступ один раз.
      user.tabs = Object.fromEntries(TABS.map((key) => [key, true]));
      changed = true;
    }
    if (user.tabs.ozonfbs == null) {
      user.tabs.ozonfbs = !!user.tabs.ozon;
      changed = true;
    }
    if (user.tabs.ozonfbo == null) {
      user.tabs.ozonfbo = !!(user.tabs.ozonfbs || user.tabs.ozon);
      changed = true;
    }
    if (user.tabs.ozonfbofilters == null) {
      user.tabs.ozonfbofilters = !!(user.tabs.ozonfbo || user.tabs.ozonfbs || user.tabs.ozon);
      changed = true;
    }
    if (user.tabs.ozonstocks == null) {
      user.tabs.ozonstocks = !!(user.tabs.ozonfbo || user.tabs.ozonfbs || user.tabs.ozondrr || user.tabs.ozon);
      changed = true;
    }
    if (user.tabs.ozontimer == null) {
      // Новая доска: админам сразу, остальным — вручную.
      user.tabs.ozontimer = !!user.admin;
      changed = true;
    }
    if (user.tabs.wbfbs == null) {
      user.tabs.wbfbs = !!user.tabs.wb;
      changed = true;
    }
    if (user.tabs.wbsupply == null) {
      user.tabs.wbsupply = !!user.admin;
      changed = true;
    }
    if (user.tabs.direct == null) {
      user.tabs.direct = !!user.admin;
      changed = true;
    }
    if (user.tabs.purchaseforecast == null) {
      user.tabs.purchaseforecast = !!user.admin;
      changed = true;
    }
    if (user.tabs.clientquality == null) {
      // Новая доска: админам сразу, остальным — вручную.
      user.tabs.clientquality = !!user.admin;
      changed = true;
    }
    if (user.tabs.clientqualitytv == null) {
      user.tabs.clientqualitytv = !!user.tabs.clientquality;
      changed = true;
    }
    // Новые доски (ключ отсутствует) — выключены, включает только администратор.
    for (const key of TABS) {
      if (user.tabs[key] == null) {
        user.tabs[key] = false;
        changed = true;
      }
    }
    const nextOrder = normalizeTabOrder(user.tabOrder);
    if (!Array.isArray(user.tabOrder) || JSON.stringify(user.tabOrder) !== JSON.stringify(nextOrder)) {
      user.tabOrder = nextOrder;
      changed = true;
    }
  }
  if (changed) saveStore(store);
  else memoryStore = store;
  return store;
}

export function listPublicUsers() {
  return ensureAuthReady().users.map(publicUser);
}

export function findUserByLogin(login) {
  const name = String(login || "").trim().toLowerCase();
  return ensureAuthReady().users.find((u) => u.login.toLowerCase() === name) || null;
}

export function findUserById(id) {
  return ensureAuthReady().users.find((u) => u.id === id) || null;
}

export function checkLogin(login, password) {
  const user = findUserByLogin(login);
  if (!user || !password) return null;
  if (!verifyPassword(String(password), user.salt, user.hash)) return null;
  return user;
}

export function signSession(userId) {
  const store = ensureAuthReady();
  const exp = Date.now() + SESSION_MS;
  const payload = Buffer.from(JSON.stringify({ u: userId, e: exp })).toString("base64url");
  const sig = createHmac("sha256", store.secret).update(payload).digest("base64url");
  return `${payload}.${sig}`;
}

export function readSession(token) {
  if (!token || !token.includes(".")) return null;
  const store = ensureAuthReady();
  const [payload, sig] = token.split(".");
  const expect = createHmac("sha256", store.secret).update(payload).digest("base64url");
  const a = Buffer.from(sig);
  const b = Buffer.from(expect);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    if (!data?.u || Number(data.e) < Date.now()) return null;
    return findUserById(data.u) || null;
  } catch {
    return null;
  }
}

export function createUser({ login, password, admin, tabs, tabOrder, theme }) {
  const store = ensureAuthReady();
  const name = String(login || "").trim();
  if (!name || name.length < 2) throw new Error("Логин слишком короткий");
  if (store.users.some((u) => u.login.toLowerCase() === name.toLowerCase())) {
    throw new Error("Такой логин уже есть");
  }
  if (!password || String(password).length < 4) throw new Error("Пароль слишком короткий");
  const isAdmin = !!admin;
  const { salt, hash } = hashPassword(String(password));
  const user = {
    id: randomBytes(8).toString("hex"),
    login: name,
    salt,
    hash,
    admin: isAdmin,
    theme: normalizeTheme(theme),
    tabs: normalizeTabs(tabs),
    tabOrder: normalizeTabOrder(tabOrder),
  };
  store.users.push(user);
  saveStore(store);
  return publicUser(user);
}

export function updateUser(id, patch) {
  const store = ensureAuthReady();
  const user = store.users.find((u) => u.id === id);
  if (!user) throw new Error("Пользователь не найден");
  if (patch.login != null) {
    const name = String(patch.login).trim();
    if (!name || name.length < 2) throw new Error("Логин слишком короткий");
    if (store.users.some((u) => u.id !== id && u.login.toLowerCase() === name.toLowerCase())) {
      throw new Error("Такой логин уже есть");
    }
    user.login = name;
  }
  if (patch.password) {
    if (String(patch.password).length < 4) throw new Error("Пароль слишком короткий");
    const next = hashPassword(String(patch.password));
    user.salt = next.salt;
    user.hash = next.hash;
  }
  if (patch.admin != null) {
    const nextAdmin = !!patch.admin;
    if (user.admin && !nextAdmin) {
      const admins = store.users.filter((u) => u.admin).length;
      if (admins <= 1) throw new Error("Нельзя снять права у последнего администратора");
    }
    user.admin = nextAdmin;
  }
  if (patch.tabs) user.tabs = normalizeTabs({ ...user.tabs, ...patch.tabs });
  if (patch.tabOrder) user.tabOrder = normalizeTabOrder(patch.tabOrder);
  if (patch.theme != null) user.theme = normalizeTheme(patch.theme);
  saveStore(store);
  return publicUser(user);
}

/** Смена своих настроек: порядок вкладок и тема оформления. */
export function updateOwnSettings(userId, patch = {}) {
  const store = ensureAuthReady();
  const user = store.users.find((u) => u.id === userId);
  if (!user) throw new Error("Пользователь не найден");
  let touched = false;
  if (patch.tabOrder !== undefined) {
    user.tabOrder = normalizeTabOrder(patch.tabOrder);
    touched = true;
  }
  if (patch.theme !== undefined) {
    user.theme = normalizeTheme(patch.theme);
    touched = true;
  }
  if (!touched) throw new Error("Нечего сохранять");
  saveStore(store);
  return publicUser(user);
}

/** Порядок вкладок (обратная совместимость). */
export function updateOwnTabOrder(userId, tabOrder) {
  return updateOwnSettings(userId, { tabOrder });
}

export function removeUser(id, actorId) {
  const store = ensureAuthReady();
  const user = store.users.find((u) => u.id === id);
  if (!user) throw new Error("Пользователь не найден");
  if (user.id === actorId) throw new Error("Нельзя удалить свою учётку");
  if (user.admin && store.users.filter((u) => u.admin).length <= 1) {
    throw new Error("Нельзя удалить последнего администратора");
  }
  store.users = store.users.filter((u) => u.id !== id);
  saveStore(store);
}

export function userHasTab(user, tab) {
  return TABS.includes(tab) && publicUser(user).tabs[tab] === true;
}

/**
 * Какие фоновые обновления данных нужны в сеансе пользователя.
 * Админ — всё. Не-админ — только доски, на которые у него есть вкладки.
 */
export function sessionRefreshNeeds(user) {
  if (!user) return { hours: false, seo: false, ozon: false };
  if (user.admin) return { hours: true, seo: true, ozon: false };
  return {
    hours: userHasTab(user, "hours") || userHasTab(user, "activity"),
    seo:
      userHasTab(user, "seo") ||
      userHasTab(user, "seoqueries") ||
      userHasTab(user, "seoproducts") ||
      userHasTab(user, "seopositions"),
    ozon: false,
  };
}

export function filterDashboardData(data, user) {
  const tabs = publicUser(user).tabs;
  const out = { ...data };
  if (!tabs.hours) {
    out.charts = {};
    out.kpis = {};
    out.employees = [];
    out.statusTotals = {};
  }
  if (!tabs.activity) out.activity = [];
  if (!tabs.pnl) out.pnl = null;
  if (!tabs.pnlecotidy) out.pnlecotidy = null;
  if (!tabs.units) out.units = null;
  if (!tabs.plan) out.plan = null;
  if (!tabs.budget) out.budget = null;
  if (!tabs.bitrix) out.bitrix = null;
  if (!tabs.bitrixfreq) out.bitrixfreq = null;
  if (!tabs.ozon) out.ozon = null;
  if (!tabs.ozondrr) out.ozondrr = null;
  if (!tabs.ozonstocks) out.ozonstocks = null;
  if (!tabs.wb) out.wb = null;
  if (!tabs.debtors) out.debtors = null;
  if (!tabs.mbalance) out.mbalance = null;
  if (!tabs.clientpay) out.clientpay = null;
  if (!tabs.purchaseforecast) out.purchaseforecast = null;
  if (!tabs.clientquality) out.clientquality = null;
  if (!tabs.clientqualitytv) out.clientqualitytv = null;
  return out;
}

/** Защита входа от перебора: лимит по IP и по логину. */
const LOGIN_MAX_FAILS = 5;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_LOCK_MS = 15 * 60 * 1000;
const loginAttempts = new Map();

function attemptKey(kind, value) {
  return `${kind}:${String(value || "").trim().toLowerCase() || "-"}`;
}

function pruneAttempt(key, now = Date.now()) {
  const row = loginAttempts.get(key);
  if (!row) return null;
  if (row.lockedUntil && row.lockedUntil <= now) {
    loginAttempts.delete(key);
    return null;
  }
  if (!row.lockedUntil && now - row.firstAt > LOGIN_WINDOW_MS) {
    loginAttempts.delete(key);
    return null;
  }
  return row;
}

function lockedRetrySec(row, now = Date.now()) {
  if (!row?.lockedUntil || row.lockedUntil <= now) return 0;
  return Math.max(1, Math.ceil((row.lockedUntil - now) / 1000));
}

export function clientIp(req) {
  const xf = String(req.headers?.["x-forwarded-for"] || "")
    .split(",")[0]
    .trim();
  if (xf) return xf;
  const real = String(req.headers?.["x-real-ip"] || "").trim();
  if (real) return real;
  return String(req.socket?.remoteAddress || "unknown");
}

/** @returns {{ ok: true } | { ok: false, retryAfterSec: number, error: string }} */
export function checkLoginThrottle(ip, login) {
  const now = Date.now();
  let worst = 0;
  for (const key of [attemptKey("ip", ip), attemptKey("login", login)]) {
    const row = pruneAttempt(key, now);
    const sec = lockedRetrySec(row, now);
    if (sec > worst) worst = sec;
  }
  if (worst > 0) {
    const mins = Math.ceil(worst / 60);
    return {
      ok: false,
      retryAfterSec: worst,
      error: `Слишком много неудачных попыток. Повторите через ${mins} мин.`,
    };
  }
  return { ok: true };
}

export function registerLoginFailure(ip, login) {
  const now = Date.now();
  for (const key of [attemptKey("ip", ip), attemptKey("login", login)]) {
    let row = pruneAttempt(key, now);
    if (!row) row = { count: 0, firstAt: now, lockedUntil: 0 };
    row.count += 1;
    if (row.count >= LOGIN_MAX_FAILS) {
      row.lockedUntil = now + LOGIN_LOCK_MS;
    }
    loginAttempts.set(key, row);
  }
  if (loginAttempts.size > 5000) {
    for (const key of [...loginAttempts.keys()]) pruneAttempt(key, now);
  }
}

export function clearLoginFailures(ip, login) {
  loginAttempts.delete(attemptKey("ip", ip));
  loginAttempts.delete(attemptKey("login", login));
}

export { publicUser, TABS, TAB_LABELS, normalizeTabOrder };
