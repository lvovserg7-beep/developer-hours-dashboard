import { randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const dashboardDir = join(dirname(fileURLToPath(import.meta.url)), "..");
const LOCK_PATH = join(dashboardDir, "keys-lock.json");
const LOCK_TMP = join(dashboardDir, "keys-lock.json.tmp");
const UNLOCK_MS = 20 * 60 * 1000;
const MAX_FAILS = 5;
const FAIL_WINDOW_MS = 10 * 60 * 1000;

const unlockedUntil = new Map();
const fails = new Map();

function readLock() {
  if (!existsSync(LOCK_PATH)) return null;
  try {
    const raw = JSON.parse(readFileSync(LOCK_PATH, "utf8"));
    if (!raw?.salt || !raw?.hash) return null;
    return { salt: String(raw.salt), hash: String(raw.hash) };
  } catch {
    return null;
  }
}

function writeLock(salt, hash) {
  const body = JSON.stringify({ salt, hash }, null, 2);
  writeFileSync(LOCK_TMP, body, "utf8");
  try {
    renameSync(LOCK_TMP, LOCK_PATH);
  } catch {
    writeFileSync(LOCK_PATH, body, "utf8");
  }
}

function hashPassword(password, salt = randomBytes(16).toString("hex")) {
  return { salt, hash: scryptSync(password, salt, 32).toString("hex") };
}

function verifyPassword(password, salt, hash) {
  const next = scryptSync(password, salt, 32);
  const prev = Buffer.from(hash, "hex");
  if (next.length !== prev.length) return false;
  return timingSafeEqual(next, prev);
}

function failState(userId) {
  const row = fails.get(userId);
  if (!row || Date.now() - row.at > FAIL_WINDOW_MS) return { n: 0, at: Date.now() };
  return row;
}

export function keysLockConfigured() {
  return Boolean(readLock());
}

export function keysUnlocked(userId) {
  const until = unlockedUntil.get(String(userId)) || 0;
  if (until > Date.now()) return true;
  unlockedUntil.delete(String(userId));
  return false;
}

export function lockKeys(userId) {
  unlockedUntil.delete(String(userId));
}

export function keysLockStatus(userId) {
  return {
    configured: keysLockConfigured(),
    unlocked: keysUnlocked(userId),
  };
}

export function setupKeysPassword(userId, password, repeat) {
  if (keysLockConfigured()) throw new Error("Пароль ключей уже задан");
  const pass = String(password || "");
  if (pass.length < 8) throw new Error("Пароль ключей должен быть не короче 8 символов");
  if (pass !== String(repeat || "")) throw new Error("Пароли не совпадают");
  const { salt, hash } = hashPassword(pass);
  writeLock(salt, hash);
  unlockedUntil.set(String(userId), Date.now() + UNLOCK_MS);
  return keysLockStatus(userId);
}

export function unlockKeys(userId, password) {
  const lock = readLock();
  if (!lock) throw new Error("Сначала задайте пароль ключей");
  const state = failState(userId);
  if (state.n >= MAX_FAILS) {
    const wait = Math.ceil((FAIL_WINDOW_MS - (Date.now() - state.at)) / 1000);
    throw new Error("Слишком много попыток. Подождите " + Math.max(wait, 1) + " с");
  }
  if (!verifyPassword(String(password || ""), lock.salt, lock.hash)) {
    fails.set(userId, { n: state.n + 1, at: state.n ? state.at : Date.now() });
    throw new Error("Неверный пароль ключей");
  }
  fails.delete(userId);
  unlockedUntil.set(String(userId), Date.now() + UNLOCK_MS);
  return keysLockStatus(userId);
}
