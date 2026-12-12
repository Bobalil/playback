import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, "public");

const PORT = Number(process.env.PORT || 8787);

const STEAM_KEY = process.env.STEAM_API_KEY || "";
const STEAMGRIDDB_KEY = process.env.STEAMGRIDDB_API_KEY || "";
const CURRENCY = process.env.CURRENCY_XML || "5";

const CACHE_TTL_MS = Number(process.env.CACHE_TTL_MINUTES || 30) * 60 * 1000;
const ART_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_ART_BYTES = 2 * 1024 * 1024;
const UPSTREAM_TIMEOUT_MS = 12000;
const REQUEST_BUDGET_PER_MIN = Number(process.env.STEAM_BUDGET_PER_MIN || 60);

const memory = new Map();
const artCache = new Map();
const budget = new Map();

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".txt": "text/plain; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json"
};

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff"
  });
  res.end(body);
}

function cacheGet(key) {
  const hit = memory.get(key);
  if (!hit) return null;
  if (Date.now() > hit.expires) {
    memory.delete(key);
    return null;
  }
  return hit.value;
}

function cacheSet(key, value, ttl = CACHE_TTL_MS) {
  if (memory.size > 4000) memory.clear();
  memory.set(key, { value, expires: Date.now() + ttl });
}

function takeBudget(ip) {
  const now = Date.now();
  const entry = budget.get(ip);
  if (!entry || now > entry.reset) {
    budget.set(ip, { count: 1, reset: now + 60000 });
    return true;
  }
  if (entry.count >= REQUEST_BUDGET_PER_MIN) return false;
  entry.count += 1;
  return true;
}

async function fetchJson(url) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), UPSTREAM_TIMEOUT_MS);
  try {
    const res = await fetch(url, { signal: ctrl.signal, headers: { accept: "application/json" } });
    if (!res.ok) {
      const err = new Error("upstream " + res.status);
      err.status = res.status;
      throw err;
    }
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

function steamApi(method, params) {
  const url = new URL("https://api.steampowered.com/" + method);
  Object.keys(params).forEach((k) => url.searchParams.set(k, String(params[k])));
  url.searchParams.set("key", STEAM_KEY);
  url.searchParams.set("format", "json");
  return url.toString();
}

async function steamCall(method, params) {
  const key = method + "?" + new URLSearchParams(params).toString();
  const cached = cacheGet(key);
  if (cached) return cached;
  const data = await fetchJson(steamApi(method, params));
  cacheSet(key, data);
  return data;
}

function parseProfileInput(raw) {
  const text = String(raw || "").trim();
  if (!text) return null;
  const plain = text.replace(/^https?:\/\//i, "").replace(/^www\./i, "");
  const m = /^steamcommunity\.com\/(id|profiles)\/([A-Za-z0-9_\-.]+)/i.exec(plain);
  if (m) {
    const kind = m[1].toLowerCase();
    const value = m[2];
    if (kind === "profiles" && !/^\d{17}$/.test(value)) return null;
    return { kind, value };
  }
  if (/^7656119\d{10}$/.test(text)) return { kind: "profiles", value: text };
  return null;
}

async function resolveSteamId(profile) {
  if (profile.kind === "profiles") return profile.value;
  const data = await steamCall("ISteamUser/ResolveVanityURL/v1/", { vanityurl: profile.value });
  const out = data && data.response;
  if (!out || out.success !== 1 || !out.steamid) {
    const err = new Error("profile_not_found");
    err.code = "profile_not_found";
    throw err;
  }
  return out.steamid;
}

async function ownedGames(steamId) {
  const data = await steamCall("IPlayerService/GetOwnedGames/v1/", {
    steamid: steamId,
    include_appinfo: 1,
    include_played_free_games: 1
  });
  const response = (data && data.response) || {};
  const games = Array.isArray(response.games) ? response.games : [];
  if (!games.length && response.game_count === undefined) {
    const err = new Error("private");
    err.code = "profile_private";
    throw err;
  }
  return {
    steamId,
    count: response.game_count || games.length,
    games: games.map((g) => ({
      appid: g.appid,
      title: g.name || "App " + g.appid,
      playtime: g.playtime_forever || 0,
      playtime2w: g.playtime_2weeks || 0,
      icon: g.img_icon_url ? "https://media.steampowered.com/steamcommunity/public/images/apps/" + g.appid + "/" + g.img_icon_url + ".jpg" : "",
      lastPlayed: g.rtime_last_played || 0
    }))
  };
}

async function playerSummary(steamId) {
  const data = await steamCall("ISteamUser/GetPlayerSummaries/v2/", { steamids: steamId });
  const players = (data && data.response && data.response.players) || [];
  const p = players[0];
  if (!p) return null;
  return {
    steamId: p.steamid,
    persona: p.personaname,
    avatar: p.avatarfull,
    profileUrl: p.profileurl,
    communityVisible: p.communityvisibilitystate === 3,
    created: p.timecreated || 0,
    country: p.loccountrycode || ""
  };
}

async function storeMetadata(appid) {
  const key = "store:" + appid + ":" + CURRENCY;
  const cached = cacheGet(key);
  if (cached) return cached;
  const url = "https://store.steampowered.com/api/appdetails?appids=" + appid + "&cc=ru&l=russian&filters=basic";
  const data = await fetchJson(url);
  const entry = data && data[appid];
  const info = entry && entry.success && entry.data ? entry.data : {};
  const result = {
    appid,
    header: info.header_image || "",
    capsule: info.capsule_image || "",
    genres: (info.genres || []).map((g) => g.description).slice(0, 3),
    metacritic: info.metacritic ? info.metacritic.score : null,
    isGame: info.type === "game" || info.type === undefined
  };
  cacheSet(key, result, ART_CACHE_TTL_MS);
  return result;
}

async function gridArt(appid) {
  if (!STEAMGRIDDB_KEY) return null;
  const key = "grid:" + appid;
  const cached = cacheGet(key);
  if (cached !== null) return cached;
  try {
    const data = await fetchJson("https://www.steamgriddb.com/api/v2/grids/steam/" + appid + "?dimensions=600x900&limit=1");
    const list = (data && data.data) || [];
    const url = list.length ? list[0].url : "";
    cacheSet(key, url, ART_CACHE_TTL_MS);
    return url;
  } catch (e) {
    cacheSet(key, "", 60 * 60 * 1000);
    return "";
  }
}

async function enrichArt(items) {
  const out = [];
  for (const item of items) {
    let meta = { header: "", capsule: "", genres: [], metacritic: null };
    try {
      meta = await storeMetadata(item.appid);
    } catch (e) {
      meta = { header: "", capsule: "", genres: [], metacritic: null };
    }
    let grid = "";
    try {
      grid = await gridArt(item.appid);
    } catch (e) {
      grid = "";
    }
    out.push({
      appid: item.appid,
      header: meta.header || "",
      capsule: meta.capsule || "",
      grid: grid || "",
      genres: meta.genres || [],
      metacritic: meta.metacritic,
      source: meta.header ? "steam-cdn" : grid ? "steamgriddb" : "tiles"
    });
  }
  return out;
}

async function proxyArt(res, remoteUrl) {
  if (!/^https:\/\/(store\.steampowered\.com|shared\.steamstatic\.com|shared\.akamai\.steamstatic\.com|cdn\.akamai\.steamstatic\.com|avatars\.steamstatic\.com|avatars\.akamai\.steamstatic\.com|cdn\.cloudflare\.steamstatic\.com|media\.steampowered\.com|cdn2\.steamgriddb\.com|cdn3\.steamgriddb\.com)\//i.test(remoteUrl)) {
    return sendJson(res, 400, { error: "host_not_allowed" });
  }
  const cached = artCache.get(remoteUrl);
  if (cached && Date.now() < cached.expires) {
    res.writeHead(200, {
      "content-type": cached.type,
      "cache-control": "public, max-age=86400",
      "x-content-type-options": "nosniff"
    });
    return res.end(cached.buffer);
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), UPSTREAM_TIMEOUT_MS);
  try {
    const upstream = await fetch(remoteUrl, { signal: ctrl.signal });
    if (!upstream.ok) return sendJson(res, 502, { error: "art_unavailable" });
    const type = upstream.headers.get("content-type") || "image/jpeg";
    if (!/^image\//.test(type)) return sendJson(res, 415, { error: "not_an_image" });
    const buf = Buffer.from(await upstream.arrayBuffer());
    if (buf.length > MAX_ART_BYTES) return sendJson(res, 413, { error: "image_too_large" });
    if (artCache.size > 600) artCache.clear();
    artCache.set(remoteUrl, { buffer: buf, type, expires: Date.now() + ART_CACHE_TTL_MS });
    res.writeHead(200, {
      "content-type": type,
      "cache-control": "public, max-age=86400",
      "x-content-type-options": "nosniff"
    });
    res.end(buf);
  } finally {
    clearTimeout(timer);
  }
}

function serveStatic(res, pathname) {
  const safePath = pathname === "/" ? "/index.html" : pathname;
  const target = path.join(PUBLIC_DIR, path.normalize(safePath).replace(/^(\.\.[/\\])+/, ""));
  if (!target.startsWith(PUBLIC_DIR)) return sendJson(res, 403, { error: "forbidden" });
  fs.stat(target, (err, stat) => {
    if (err || !stat.isFile()) {
      res.writeHead(404, { "content-type": "text/html; charset=utf-8" });
      return res.end("<h1>404</h1><p>Страница не найдена. <a href=\"/\">На главную</a></p>");
    }
    const ext = path.extname(target).toLowerCase();
    res.writeHead(200, {
      "content-type": MIME[ext] || "application/octet-stream",
      "cache-control": ext === ".html" ? "no-cache" : "public, max-age=3600",
      "x-content-type-options": "nosniff"
    });
    fs.createReadStream(target).pipe(res);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://" + (req.headers.host || "localhost"));
  const p = url.pathname;

  if (req.method === "GET" && p === "/api/health") {
    return sendJson(res, 200, {
      ok: true,
      steamKey: Boolean(STEAM_KEY),
      steamGridDb: Boolean(STEAMGRIDDB_KEY),
      currency: CURRENCY,
      time: new Date().toISOString()
    });
  }

  if (p === "/api/library") {
    if (req.method !== "POST") return sendJson(res, 405, { error: "method_not_allowed" });
    if (!STEAM_KEY) return sendJson(res, 503, { error: "steam_key_missing", hint: "Задайте STEAM_API_KEY в переменных окружения." });
    const ip = (req.headers["x-forwarded-for"] || "").split(",")[0].trim() || req.socket.remoteAddress || "anon";
    if (!takeBudget(ip)) return sendJson(res, 429, { error: "rate_limited", hint: "Слишком много запросов, попробуйте через минуту." });

    let body = "";
    let tooBig = false;
    req.on("data", (chunk) => {
      body += chunk;
      if (body.length > 4096) tooBig = true;
    });
    req.on("end", async () => {
      if (tooBig) return sendJson(res, 413, { error: "payload_too_large" });
      let payload = {};
      try {
        payload = JSON.parse(body || "{}");
      } catch (e) {
        return sendJson(res, 400, { error: "bad_json" });
      }
      const profile = parseProfileInput(payload.profile);
      if (!profile) return sendJson(res, 400, { error: "bad_profile", hint: "Нужна ссылка steamcommunity.com/id/… или /profiles/7656119…" });
      try {
        const steamId = await resolveSteamId(profile);
        const [summary, owned] = await Promise.all([playerSummary(steamId), ownedGames(steamId)]);
        if (summary && summary.communityVisible === false) {
          return sendJson(res, 403, { error: "profile_private", hint: "Профиль закрыт: в Steam → Профиль → Изменить профиль → Приватность → «Мои игры: Открыто»." });
        }
        const top = owned.games
          .slice()
          .sort((a, b) => b.playtime - a.playtime);
        const topForArt = top
          .filter((g) => g.playtime > 0)
          .slice(0, 12)
          .map((g) => ({ appid: g.appid }));
        const art = await enrichArt(topForArt);
        return sendJson(res, 200, {
          ok: true,
          profile: summary || { steamId },
          count: owned.games.length,
          games: top,
          art,
          fetchedAt: new Date().toISOString(),
          cachedMinutes: Math.round(CACHE_TTL_MS / 60000)
        });
      } catch (e) {
        if (e && e.code === "profile_not_found") {
          return sendJson(res, 404, { error: "profile_not_found", hint: "Steam не знает такой vanity-адрес. Проверьте ссылку." });
        }
        if (e && e.code === "profile_private") {
          return sendJson(res, 403, { error: "profile_private", hint: "Библиотека скрыта. Откройте «Мои игры» в настройках приватности Steam." });
        }
        if (e && e.status === 429) {
          return sendJson(res, 429, { error: "steam_rate_limited", hint: "Steam ограничил запросы. Повторите позже." });
        }
        return sendJson(res, 502, { error: "steam_unavailable", hint: "Steam API не ответил. Попробуйте позже." });
      }
    });
    return;
  }

  if (req.method === "GET" && p === "/api/art") {
    const remote = url.searchParams.get("url") || "";
    if (!remote) return sendJson(res, 400, { error: "url_required" });
    return proxyArt(res, remote);
  }

  if (req.method === "GET") return serveStatic(res, p);
  return sendJson(res, 404, { error: "not_found" });
});

server.listen(PORT, () => {
  console.log("Playback: сервер на http://localhost:" + PORT);
  if (!STEAM_KEY) console.log("  ВНИМАНИЕ: STEAM_API_KEY не задан — импорт из Steam выключен, работает демо и ручной ввод.");
  if (!STEAMGRIDDB_KEY) console.log("  Обложки: только Steam CDN (заголовки игр). STEAMGRIDDB_API_KEY не задан — вертикальные сетки выключены.");
});
