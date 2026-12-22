/** Автоматическая оценка поискового запроса модуля маркетплейсов. */

const JUNK = [
  /qr/,
  /координат/,
  /виктори/,
  /битрикс/,
  /отзыв/,
  /калькулятор/,
  /юнит.?эконом/,
  /логистик/,
  /\bwms\b/,
  /официальн/,
  /скачать/,
  /бесплатн/,
  /ваканси/,
  /\bкурс/,
  /обучен/,
  /что такое/,
  /википед/,
];

const ADJACENT = [
  /бухгалтер/,
  /\bбп\b/,
  /выписк/,
  /сальдо/,
  /списан/,
  /\bбанк/,
];

const TARGET = [
  /1\s*[сc]/,
  /унф/,
  /\bут\b/,
  /\berp\b/,
  /\bка\b/,
  /ozon|озон/,
  /wildberries|вайлдбер|валбер|вб\b|\bwb\b/,
  /маркетплейс/,
  /интеграц/,
  /загруз/,
  /обмен/,
  /остатк/,
];

function hit(list, text) {
  return list.some((re) => re.test(text));
}

export function classifyDirectQuery(query) {
  const text = String(query || "").toLowerCase().replace(/ё/g, "е");
  if (!text.trim()) return { kind: "смежный", note: "Пустой запрос" };
  if (hit(JUNK, text)) return { kind: "мусор", note: "Запрос не про модуль 1С и маркетплейс" };
  if (hit(ADJACENT, text) && !/интеграц|загруз|обмен/.test(text)) {
    return { kind: "смежный", note: "Учёт, выписка или бухгалтерия рядом с темой" };
  }
  if (hit(ADJACENT, text) && /бухгалтер|\bбп\b/.test(text)) {
    return { kind: "смежный", note: "1С:Бухгалтерия, модуль рассчитан на УТ, УНФ, КА и ERP" };
  }
  if (hit(TARGET, text)) return { kind: "целевой", note: "Запрос про 1С и маркетплейс" };
  return { kind: "смежный", note: "Тема рядом, явного запроса на модуль нет" };
}
