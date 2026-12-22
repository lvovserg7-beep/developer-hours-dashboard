import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const dashboardDir = join(dirname(fileURLToPath(import.meta.url)), "..");
const ENV_PATH = join(dashboardDir, ".env");
const ENV_TMP = join(dashboardDir, ".env.tmp");

/** Ключи и связанные настройки подключений. Секреты наружу не отдаём. */
export const KEY_GROUPS = [
  {
    id: "odata-trade",
    title: "1С trade — Аллсан Интеграция",
    fields: [
      { key: "ODATA_DB_TRADE_BASE_URL", label: "Адрес OData", secret: false },
      { key: "ODATA_DB_TRADE_USERNAME", label: "Пользователь", secret: false },
      { key: "ODATA_DB_TRADE_PASSWORD", label: "Пароль", secret: true },
    ],
  },
  {
    id: "odata-ecotidy",
    title: "1С ecotidy — Первый интегратор",
    fields: [
      { key: "ODATA_DB_ECOTIDY_BASE_URL", label: "Адрес OData", secret: false },
      { key: "ODATA_DB_ECOTIDY_USERNAME", label: "Пользователь", secret: false },
      { key: "ODATA_DB_ECOTIDY_PASSWORD", label: "Пароль", secret: true },
    ],
  },
  {
    id: "bitrix",
    title: "Bitrix24",
    fields: [{ key: "BITRIX24_WEBHOOK_URL", label: "Входящий webhook", secret: true }],
  },
  {
    id: "direct",
    title: "Яндекс Директ",
    fields: [
      { key: "YANDEX_DIRECT_TOKEN", label: "OAuth-токен", secret: true },
      { key: "YANDEX_DIRECT_LOGIN", label: "Логин кабинета", secret: false },
    ],
  },
  {
    id: "webmaster",
    title: "Яндекс Вебмастер",
    fields: [
      { key: "YANDEX_WEBMASTER_TOKEN", label: "OAuth-токен", secret: true },
      { key: "YANDEX_WEBMASTER_HOST_IDS", label: "Сайты", secret: false },
    ],
  },
  {
    id: "wordstat",
    title: "Яндекс Wordstat",
    fields: [
      { key: "YANDEX_WORDSTAT_API_KEY", label: "Ключ Search API", secret: true },
      { key: "YANDEX_FOLDER_ID", label: "Folder ID", secret: false },
      { key: "YANDEX_WORDSTAT_TOKEN", label: "Старый OAuth-токен", secret: true },
    ],
  },
  {
    id: "ozon",
    title: "Ozon Seller",
    fields: [
      { key: "OZON_SELLER_CLIENT_ID", label: "Client ID", secret: false },
      { key: "OZON_SELLER_API_KEY", label: "API-ключ", secret: true },
    ],
  },
  {
    id: "wb",
    title: "Wildberries",
    fields: [{ key: "WB_API_TOKEN", label: "Токен API", secret: true }],
  },
  {
    id: "gsc",
    title: "Google Search Console",
    fields: [
      { key: "GSC_CREDENTIALS_JSON", label: "JSON сервисного аккаунта", secret: true, multiline: true },
      { key: "GSC_CREDENTIALS_PATH", label: "Путь к JSON, если файл уже лежит на сервере", secret: false },
      { key: "GSC_SITE_URLS", label: "Сайты", secret: false },
    ],
  },
  {
    id: "quality",
    title: "Качество работы с клиентами",
    fields: [{ key: "CLIENT_QUALITY_INGEST_TOKEN", label: "Токен приёма событий", secret: true }],
  },
];

const FIELD_BY_KEY = new Map(KEY_GROUPS.flatMap((g) => g.fields.map((f) => [f.key, f])));

function readEnvText() {
  if (!existsSync(ENV_PATH)) return "";
  return readFileSync(ENV_PATH, "utf8");
}

function parseEnv(text) {
  const values = {};
  for (const line of String(text || "").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq < 1) continue;
    const key = trimmed.slice(0, eq).trim();
    let val = trimmed.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    values[key] = val.replace(/\\n/g, "\n");
  }
  return values;
}

function currentValue(key) {
  const fromProc = process.env[key];
  if (fromProc != null && String(fromProc).trim() !== "") return String(fromProc);
  const file = parseEnv(readEnvText());
  return file[key] != null ? String(file[key]) : "";
}

function hintOf(value, secret) {
  const text = String(value || "");
  if (!text) return "";
  if (!secret) return text;
  if (text.length <= 4) return "задан";
  return "••••" + text.slice(-4);
}

function encodeValue(value) {
  const text = String(value ?? "");
  if (!text) return "";
  if (/[\s#"'\\]/.test(text) || text.includes("\n")) {
    return `"${text.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\r?\n/g, "\\n")}"`;
  }
  return text;
}

export function listAdminKeys({ reveal = false } = {}) {
  return {
    groups: KEY_GROUPS.map((group) => ({
      id: group.id,
      title: group.title,
      fields: group.fields.map((field) => {
        const value = currentValue(field.key);
        const row = {
          key: field.key,
          label: field.label,
          secret: !!field.secret,
          multiline: !!field.multiline,
          set: Boolean(value),
          hint: reveal ? hintOf(value, field.secret) : "",
        };
        if (reveal) row.value = value;
        return row;
      }),
    })),
  };
}

function writeEnv(updates) {
  const newline = readEnvText().includes("\r\n") ? "\r\n" : "\n";
  const lines = readEnvText() ? readEnvText().split(/\r?\n/) : [];
  const seen = new Set();
  const next = lines.map((line) => {
    const trimmed = line.trim();
    const bare = trimmed.startsWith("#") ? trimmed.replace(/^#\s*/, "") : trimmed;
    const eq = bare.indexOf("=");
    if (eq < 1) return line;
    const key = bare.slice(0, eq).trim();
    if (!Object.prototype.hasOwnProperty.call(updates, key)) return line;
    seen.add(key);
    return `${key}=${encodeValue(updates[key])}`;
  });
  for (const [key, value] of Object.entries(updates)) {
    if (seen.has(key)) continue;
    if (next.length && next[next.length - 1] !== "") next.push("");
    next.push(`${key}=${encodeValue(value)}`);
  }
  const body = next.join(newline).replace(/(?:\r?\n)*$/, newline);
  writeFileSync(ENV_TMP, body, "utf8");
  try {
    renameSync(ENV_TMP, ENV_PATH);
  } catch {
    writeFileSync(ENV_PATH, body, "utf8");
    try { unlinkSync(ENV_TMP); } catch {}
  }
}

export function saveAdminKeys(body) {
  const values = body?.values && typeof body.values === "object" ? body.values : {};
  const clear = Array.isArray(body?.clear) ? body.clear.map(String) : [];
  const updates = {};
  for (const key of clear) {
    if (!FIELD_BY_KEY.has(key)) throw new Error("Неизвестный ключ: " + key);
    updates[key] = "";
  }
  for (const [key, raw] of Object.entries(values)) {
    if (!FIELD_BY_KEY.has(key)) throw new Error("Неизвестный ключ: " + key);
    if (Object.prototype.hasOwnProperty.call(updates, key)) continue;
    const value = String(raw ?? "").trim();
    if (!value) continue;
    if (value.length > 20000) throw new Error("Слишком длинное значение: " + key);
    updates[key] = FIELD_BY_KEY.get(key).multiline ? value : value.replace(/\s+/g, " ").trim();
  }
  if (!Object.keys(updates).length) throw new Error("Нечего сохранять: заполните новое значение или отметьте очистку");
  writeEnv(updates);
  for (const [key, value] of Object.entries(updates)) {
    if (value) process.env[key] = value;
    else delete process.env[key];
  }
  return { saved: Object.keys(updates), keys: listAdminKeys({ reveal: true }) };
}
