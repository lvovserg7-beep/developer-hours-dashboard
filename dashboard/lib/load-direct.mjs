import { classifyDirectQuery } from "./direct-quality.mjs";
import {
  conversionOf,
  directBalance,
  directConfigured,
  directLogin,
  directReport,
  directV5,
  num,
} from "./yandex-direct.mjs";

const GOAL_ID = 706123903;
const CACHE_MS = 3 * 60 * 1000;
/** Лимиты стратегий и общий счёт Директ отдаёт без НДС, а отчёты мы берём с НДС. */
const VAT_RATE = 0.22;
const cache = new Map();

function moscowParts(date = new Date()) {
  const fmt = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Moscow",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  return fmt.format(date);
}

function parseYmd(value) {
  const m = String(value || "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
  return m ? m[0] : null;
}

function addDays(ymd, days) {
  const [y, m, d] = ymd.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  return dt.toISOString().slice(0, 10);
}

function weekStart(ymd) {
  const [y, m, d] = ymd.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  const day = dt.getUTCDay();
  const diff = day === 0 ? 6 : day - 1;
  dt.setUTCDate(dt.getUTCDate() - diff);
  return dt.toISOString().slice(0, 10);
}

export function defaultDirectRange() {
  const to = moscowParts();
  return { from: addDays(to, -6), to };
}

function resolveRange(fromRaw, toRaw) {
  const fallback = defaultDirectRange();
  const from = parseYmd(fromRaw) || fallback.from;
  const to = parseYmd(toRaw) || fallback.to;
  if (from > to) throw new Error("Дата «с» не может быть позже «по»");
  return { from, to };
}

function round2(v) {
  return Math.round((num(v) + Number.EPSILON) * 100) / 100;
}

function metrics(row) {
  const impressions = num(row.Impressions);
  const clicks = num(row.Clicks);
  const cost = round2(row.Cost);
  const leads = conversionOf(row);
  return {
    impressions,
    clicks,
    cost,
    ctr: impressions ? round2((clicks / impressions) * 100) : 0,
    cpc: clicks ? round2(cost / clicks) : 0,
    leads,
  };
}

function sumMetrics(rows) {
  const total = { impressions: 0, clicks: 0, cost: 0, leads: 0 };
  for (const row of rows) {
    total.impressions += row.impressions;
    total.clicks += row.clicks;
    total.cost += row.cost;
    total.leads += row.leads;
  }
  total.cost = round2(total.cost);
  total.ctr = total.impressions ? round2((total.clicks / total.impressions) * 100) : 0;
  total.cpc = total.clicks ? round2(total.cost / total.clicks) : 0;
  return total;
}

function shortCampaign(name) {
  return String(name || "")
    .replace(/^allsan-mp\s*\|\s*Поиск\s*\|\s*/i, "")
    .trim() || "Кампания";
}

function weeklyLimit(campaign) {
  const strategy = campaign.UnifiedCampaign?.BiddingStrategy?.Search || campaign.TextCampaign?.BiddingStrategy?.Search;
  if (!strategy) return 0;
  const bags = [
    strategy.WbMaximumClicks,
    strategy.WbMaximumConversionRate,
    strategy.AverageCpc,
    strategy.AverageCpa,
    strategy.HighestPosition,
    strategy.WeeklyClickPackage,
  ];
  for (const bag of bags) {
    const micros = Number(bag?.WeeklySpendLimit);
    if (Number.isFinite(micros) && micros > 0) return round2(micros / 1e6);
  }
  return 0;
}

function withVat(value) {
  return round2(num(value) * (1 + VAT_RATE));
}

async function reportOrPlain(opts, warnings) {
  try {
    return await directReport({ ...opts, goals: [GOAL_ID], attribution: "LSC" });
  } catch (err) {
    const msg = String(err.message || err);
    if (!/goal|цел|attribution|Goals/i.test(msg)) throw err;
    const note = "Директ не принял цель mp_lead: в колонке «Заявки» конверсии по всем целям.";
    if (!warnings.includes(note)) warnings.push(note);
    return directReport(opts);
  }
}

export async function loadDirectReport(fromRaw, toRaw) {
  if (!directConfigured()) {
    throw new Error("Нет токена Яндекс Директа. Укажите YANDEX_DIRECT_TOKEN в dashboard/.env");
  }
  const { from, to } = resolveRange(fromRaw, toRaw);
  const key = `${from}|${to}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.data;

  const warnings = [];
  const today = moscowParts();
  const weekFrom = weekStart(today);

  const campaignsResult = await directV5("campaigns", "get", {
    SelectionCriteria: {},
    FieldNames: ["Id", "Name", "State", "Status", "Type"],
    TextCampaignFieldNames: ["BiddingStrategy"],
    UnifiedCampaignFieldNames: ["BiddingStrategy"],
  });
  const campaigns = campaignsResult.Campaigns || [];

  let balance = null;
  try {
    const raw = await directBalance();
    balance = { ...raw, amount: withVat(raw.amount), available: withVat(raw.available) };
  } catch (err) {
    warnings.push(String(err.message || err));
  }

  const campaignRows = await reportOrPlain({
    reportType: "CAMPAIGN_PERFORMANCE_REPORT",
    fields: ["CampaignId", "CampaignName", "Impressions", "Clicks", "Cost", "Ctr", "AvgCpc", "Conversions"],
    from,
    to,
  }, warnings);
  const dayRows = await reportOrPlain({
    reportType: "CUSTOM_REPORT",
    fields: ["Date", "Impressions", "Clicks", "Cost", "Ctr", "AvgCpc", "Conversions"],
    from,
    to,
  }, warnings);
  const groupRows = await reportOrPlain({
    reportType: "ADGROUP_PERFORMANCE_REPORT",
    fields: ["CampaignName", "AdGroupName", "Impressions", "Clicks", "Cost", "Ctr", "Conversions"],
    from,
    to,
  }, warnings);
  const queryRows = await reportOrPlain({
    reportType: "SEARCH_QUERY_PERFORMANCE_REPORT",
    fields: ["Query", "CampaignName", "AdGroupName", "Clicks", "Cost", "Conversions"],
    from,
    to,
  }, warnings);
  const weekRows = await directReport({
    reportType: "CAMPAIGN_PERFORMANCE_REPORT",
    fields: ["CampaignId", "CampaignName", "Cost"],
    from: weekFrom,
    to: today,
  });

  const byId = new Map(campaigns.map((c) => [String(c.Id), c]));
  const weekSpent = new Map();
  for (const row of weekRows) weekSpent.set(String(row.CampaignId), round2(row.Cost));

  const campaignStats = campaignRows
    .map((row) => {
      const m = metrics(row);
      return {
        id: String(row.CampaignId),
        name: shortCampaign(row.CampaignName),
        fullName: row.CampaignName,
        state: byId.get(String(row.CampaignId))?.State || "",
        ...m,
      };
    })
    .filter((row) => row.impressions || row.clicks || row.cost || row.leads)
    .sort((a, b) => b.cost - a.cost);

  const days = dayRows
    .map((row) => ({ date: row.Date, ...metrics(row) }))
    .sort((a, b) => String(a.date).localeCompare(String(b.date)));

  const groups = groupRows
    .map((row) => ({
      campaign: shortCampaign(row.CampaignName),
      group: row.AdGroupName || "Без группы",
      ...metrics(row),
    }))
    .filter((row) => row.impressions || row.clicks || row.cost || row.leads)
    .sort((a, b) => b.cost - a.cost);

  const queries = queryRows
    .filter((row) => num(row.Clicks) > 0)
    .map((row) => {
      const quality = classifyDirectQuery(row.Query);
      const leads = conversionOf(row);
      return {
        query: row.Query,
        campaign: shortCampaign(row.CampaignName),
        group: row.AdGroupName || "",
        clicks: num(row.Clicks),
        cost: round2(row.Cost),
        leads,
        kind: quality.kind,
        note: leads > 0 ? "Директ отнёс к этому клику заявку mp_lead" : quality.note,
      };
    })
    .sort((a, b) => b.cost - a.cost);

  const quality = {
    target: { clicks: 0, cost: 0 },
    adjacent: { clicks: 0, cost: 0 },
    junk: { clicks: 0, cost: 0 },
  };
  for (const row of queries) {
    const bucket = row.kind === "целевой" ? quality.target : row.kind === "мусор" ? quality.junk : quality.adjacent;
    bucket.clicks += row.clicks;
    bucket.cost = round2(bucket.cost + row.cost);
  }
  const qualityCost = quality.target.cost + quality.adjacent.cost + quality.junk.cost;
  quality.targetShare = qualityCost ? round2((quality.target.cost / qualityCost) * 100) : 0;

  const live = campaigns.filter((c) => c.State === "ON" || c.State === "OFF" || c.State === "SUSPENDED");
  const weeks = live
    .map((c) => {
      const limit = withVat(weeklyLimit(c));
      const spent = weekSpent.get(String(c.Id)) || 0;
      return {
        id: String(c.Id),
        name: shortCampaign(c.Name),
        state: c.State,
        limit,
        spent,
        left: limit ? round2(Math.max(0, limit - spent)) : null,
      };
    })
    .filter((row) => row.limit || row.spent || row.state === "ON");

  const weekLimit = weeks.reduce((s, row) => s + (row.limit || 0), 0);
  const weekSpentSum = round2(weeks.reduce((s, row) => s + row.spent, 0));

  const totals = sumMetrics(campaignStats.length ? campaignStats : days);
  const data = {
    login: directLogin(),
    goal: { id: GOAL_ID, name: "mp_lead" },
    period: { from, to },
    week: { from: weekFrom, to: today },
    generatedAt: new Date().toISOString(),
    balance,
    totals,
    days,
    campaigns: campaignStats,
    groups,
    queries,
    quality,
    weeks,
    weekTotals: {
      limit: round2(weekLimit),
      spent: weekSpentSum,
      left: weekLimit ? round2(Math.max(0, weekLimit - weekSpentSum)) : null,
    },
    warnings,
  };
  cache.set(key, { at: Date.now(), data });
  return data;
}
