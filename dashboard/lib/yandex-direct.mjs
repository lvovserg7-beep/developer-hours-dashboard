import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const dashboardDir = join(dirname(fileURLToPath(import.meta.url)), "..");
const API_V5 = "https://api.direct.yandex.com/json/v5";
const API_V4 = "https://api.direct.yandex.ru/live/v4/json/";

function readLocalEnvMap() {
  const envPath = join(dashboardDir, ".env");
  if (!existsSync(envPath)) return {};
  const values = {};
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
    values[key] = val;
  }
  return values;
}

function env(key) {
  const fromProc = process.env[key];
  if (fromProc != null && String(fromProc).trim() !== "") return String(fromProc).trim();
  const local = readLocalEnvMap();
  const v = local[key];
  return v != null && String(v).trim() !== "" ? String(v).trim() : "";
}

export function directToken() {
  return env("YANDEX_DIRECT_TOKEN");
}

export function directLogin() {
  return env("YANDEX_DIRECT_LOGIN") || "went7";
}

export function directConfigured() {
  return Boolean(directToken());
}

function requireToken() {
  const token = directToken();
  if (!token) {
    throw new Error("Нет токена Яндекс Директа. Укажите YANDEX_DIRECT_TOKEN в dashboard/.env");
  }
  return token;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function directV5(service, method, params) {
  const token = requireToken();
  const res = await fetch(`${API_V5}/${service}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Client-Login": directLogin(),
      "Accept-Language": "ru",
      "Content-Type": "application/json; charset=utf-8",
    },
    body: JSON.stringify({ method, params }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.error) {
    const err = data.error || {};
    const msg = err.error_detail || err.error_string || `Директ ответил ${res.status}`;
    throw new Error(msg);
  }
  return data.result || {};
}

export async function directBalance() {
  const token = requireToken();
  const login = directLogin();
  const res = await fetch(API_V4, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Accept-Language": "ru",
      "Content-Type": "application/json; charset=utf-8",
    },
    body: JSON.stringify({
      method: "AccountManagement",
      token,
      locale: "ru",
      param: {
        Action: "Get",
        SelectionCriteria: { Logins: [login] },
      },
    }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.error_code || data.error_str) {
    throw new Error(data.error_str || data.error_detail || `Баланс Директа: ответ ${res.status}`);
  }
  const accounts = data.data?.Accounts || data.Accounts || [];
  const acc = accounts.find((a) => String(a.Login || "").toLowerCase() === login.toLowerCase()) || accounts[0];
  if (!acc) throw new Error("Директ не вернул общий счёт кабинета");
  return {
    login: acc.Login || login,
    amount: Number(acc.Amount) || 0,
    available: Number(acc.AmountAvailableForTransfer) || 0,
    currency: acc.Currency || "RUB",
  };
}

function parseTsv(text) {
  const lines = String(text || "")
    .replace(/^\uFEFF/, "")
    .split(/\r?\n/)
    .filter((line) => line && !line.startsWith("Total rows"));
  if (!lines.length) return [];
  const headers = lines[0].split("\t");
  const rows = [];
  for (const line of lines.slice(1)) {
    const cells = line.split("\t");
    const row = {};
    headers.forEach((h, i) => {
      row[h] = cells[i] == null ? "" : cells[i];
    });
    rows.push(row);
  }
  return rows;
}

export async function directReport({ reportType, fields, from, to, goals, attribution }) {
  const token = requireToken();
  const body = {
    params: {
      SelectionCriteria: { DateFrom: from, DateTo: to },
      FieldNames: fields,
      ReportName: `cuk-${reportType}-${from}-${to}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`,
      ReportType: reportType,
      DateRangeType: "CUSTOM_DATE",
      Format: "TSV",
      IncludeVAT: "YES",
    },
  };
  if (goals?.length) {
    body.params.Goals = goals.map(String);
    body.params.AttributionModels = [attribution || "LSC"];
  }
  const started = Date.now();
  while (Date.now() - started < 90000) {
    const res = await fetch(`${API_V5}/reports`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Client-Login": directLogin(),
        "Accept-Language": "ru",
        "Content-Type": "application/json; charset=utf-8",
        processingMode: "auto",
        returnMoneyInMicros: "false",
        skipReportHeader: "true",
        skipReportSummary: "true",
      },
      body: JSON.stringify(body),
    });
    if (res.status === 200) return parseTsv(await res.text());
    if (res.status === 201 || res.status === 202) {
      const waitSec = Number(res.headers.get("retryIn") || res.headers.get("Retry-In") || 2);
      await sleep(Math.min(Math.max(waitSec, 1), 10) * 1000);
      continue;
    }
    const text = await res.text();
    let msg = `Отчёт Директа: ответ ${res.status}`;
    try {
      const data = JSON.parse(text);
      msg = data.error?.error_detail || data.error?.error_string || msg;
    } catch {
      if (text) msg = text.slice(0, 300);
    }
    throw new Error(msg);
  }
  throw new Error("Отчёт Директа не успел сформироваться");
}

export function num(value) {
  if (value == null || value === "" || value === "--") return 0;
  const n = Number(String(value).replace(",", "."));
  return Number.isFinite(n) ? n : 0;
}

export function conversionOf(row) {
  const key = Object.keys(row).find((k) => k === "Conversions" || k.startsWith("Conversions_"));
  return key ? num(row[key]) : 0;
}
