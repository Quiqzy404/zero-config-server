// ZERO Marker Relay + Lizenz-Verify (Cloudflare Worker, kostenlos)
// Bindings: KV-Namespace an "MARKERS" binden. Secrets: "ZK" (optional, Marker), "ADMIN_KEY" (Verify-Admin).
// Endpunkte:
//   Marker:  POST /pub  (Body = Marker-Payload "C ..." / "P ...")   GET /sub  (JSON-Liste)
//   Verify:  POST /api/verify   {token, hwid}          -> {ok:true} | {ok:false, reason, hwid?}
//   Admin:   POST /api/register {discord_id, ms?|days?} -> {token}         (X-Admin-Key)
//            POST /api/revoke   {discord_id|token}     -> {ok:true}        (X-Admin-Key)
//            POST /api/unrevoke {discord_id|token}     -> {ok:true}        (X-Admin-Key)
//            POST /api/hwidreset{discord_id|token}     -> {ok:true}        (X-Admin-Key)
//            POST /api/grant    {discord_id|token, ms|days}  -> {expires}  (X-Admin-Key)  ms=0 -> dauerhaft
//            POST /api/extend   {discord_id|token, ms|days}  -> {expires}  (X-Admin-Key)
//            GET  /api/list                             -> {items:[...]}   (X-Admin-Key)
//            GET  /api/status   ?discord_id=|?token=    -> {token, hwid, revoked, expires, ...} (X-Admin-Key)
// KV:  lic:<token>  = {discord_id, hwid, revoked, created, bound_at, expires}
//      acc:<discord_id> = token
const TTL_MS = 5 * 60 * 1000;  // Marker leben 5 Minuten
const CACHE_TTL = 5;           // /sub Edge-Cache in Sekunden -> viele Viewer, wenige KV-Reads
const KEY = "markers";

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const path = url.pathname;

    // ---- Lizenz-Verify (oeffentlich, nur Token als Geheimnis) ----
    if (path === "/api/verify" && req.method === "POST") {
      return json(await verify(env, await readJson(req)));
    }

  // ---- Device-Lizenz (oeffentlich, Device-ID als Identitaet) ----
  if (path === "/api/device_verify" && req.method === "POST") {
    return json(await deviceVerify(env, await readJson(req)));
  }

    // ---- Admin-Endpoints (brauchen X-Admin-Key) ----
    if (path.startsWith("/api/")) {
      if (req.headers.get("X-Admin-Key") !== env.ADMIN_KEY)
        return json({ ok: false, reason: "forbidden" }, 403);
      if (path === "/api/register" && req.method === "POST")
        return json(await register(env, await readJson(req)));
      if (path === "/api/revoke" && req.method === "POST")
        return json(await setRevoked(env, await readJson(req), true));
      if (path === "/api/unrevoke" && req.method === "POST")
        return json(await setRevoked(env, await readJson(req), false));
      if (path === "/api/hwidreset" && req.method === "POST")
        return json(await hwidReset(env, await readJson(req)));
      if (path === "/api/grant" && req.method === "POST")
        return json(await grant(env, await readJson(req)));
      if (path === "/api/extend" && req.method === "POST")
        return json(await extend(env, await readJson(req)));
      if (path === "/api/list" && req.method === "GET")
        return json(await listLic(env));
      if (path === "/api/status" && req.method === "GET")
        return json(await status(env, url));
      if (path === "/api/device_register" && req.method === "POST")
        return json(await deviceRegister(env, await readJson(req)));
      if (path === "/api/device_revoke" && req.method === "POST")
        return json(await deviceSetRevoked(env, await readJson(req), true));
      if (path === "/api/device_unrevoke" && req.method === "POST")
        return json(await deviceSetRevoked(env, await readJson(req), false));
      if (path === "/api/device_grant" && req.method === "POST")
        return json(await deviceGrant(env, await readJson(req)));
      if (path === "/api/device_list" && req.method === "GET")
        return json(await deviceList(env));
      return json({ ok: false, reason: "unknown endpoint" }, 404);
    }

    // ---- Marker: optionaler gemeinsamer Schluessel (nur /pub absichern) ----
    if (path === "/pub" && req.method === "POST") {
      const ok = env.ZK ? req.headers.get("X-ZK") === env.ZK : true;
      if (!ok) return new Response("forbidden", { status: 403 });
      const payload = (await req.text()).trim();
      if (!payload || payload.length > 200) return new Response("bad", { status: 400 });
      const now = Date.now();
      let list = [];
      try { list = JSON.parse((await env.MARKERS.get(KEY)) || "[]"); } catch (e) {}
      // gleiche Payload ersetzt (frischt Zeitstempel auf), Abgelaufene raus
      list = list.filter((m) => m.p !== payload && now - m.t < TTL_MS);
      list.push({ p: payload, t: now });
      if (list.length > 200) list = list.slice(-200);
      await env.MARKERS.put(KEY, JSON.stringify(list), { expirationTtl: 600 });
      return new Response("ok", { status: 200 });
    }

    // ---- Marker abholen ----
    if (path === "/sub" && req.method === "GET") {
      const cache = caches.default;
      const cacheKey = new Request(url.toString(), { method: "GET" });
      const hit = await cache.match(cacheKey);
      if (hit) return hit;
      const now = Date.now();
      let list = [];
      try { list = JSON.parse((await env.MARKERS.get(KEY)) || "[]"); } catch (e) {}
      list = list.filter((m) => now - m.t < TTL_MS);
      const res = new Response(JSON.stringify(list), {
        status: 200,
        headers: {
          "Content-Type": "application/json",
          "Cache-Control": `public, max-age=${CACHE_TTL}`,
        },
      });
      await cache.put(cacheKey, res.clone());
      return res;
    }

    return new Response("ZERO Relay OK", { status: 200 });
  },
};



// ================= Device-Lizenz =================
// KV: dev:<device> = {device, buyer, revoked, created, expires}

const isDev = (s) => typeof s === "string" && /^[0-9A-Fa-f]{8,64}$/.test(s);
async function getDev(env, device) { return env.MARKERS.get("dev:" + device.toUpperCase(), "json"); }
async function putDev(env, rec) { rec.device = rec.device.toUpperCase(); await env.MARKERS.put("dev:" + rec.device, JSON.stringify(rec)); }

async function deviceVerify(env, body) {
  const device = ((body && body.device) || "").trim();
  if (!isDev(device)) return { ok: false, reason: "bad_request" };
  const rec = await getDev(env, device);
  if (!rec) return { ok: false, reason: "not_found" };
  if (rec.revoked) return { ok: false, reason: "revoked" };
  if (rec.expires && Date.now() > rec.expires)
    return { ok: false, reason: expiryText(rec.expires), code: "expired", expires: rec.expires };
  return { ok: true, buyer: rec.buyer || null, expires: rec.expires || null };
}

async function deviceRegister(env, body) {
  const device = ((body && body.device) || "").trim();
  const buyer = ((body && body.buyer) || "unknown").trim().slice(0, 64);
  if (!isDev(device)) return { ok: false, reason: "bad_request" };
  const ms = durationMs(body);
  const rec = { device: device.toUpperCase(), buyer, revoked: false, created: Date.now(), expires: ms && ms > 0 ? Date.now() + ms : null };
  await putDev(env, rec);
  return { ok: true, device: rec.device, expires: rec.expires };
}

async function deviceSetRevoked(env, body, revoked) {
  const device = ((body && body.device) || "").trim();
  if (!isDev(device)) return { ok: false, reason: "bad_request" };
  const rec = await getDev(env, device);
  if (!rec) return { ok: false, reason: "not_found" };
  rec.revoked = revoked;
  await putDev(env, rec);
  return { ok: true, device: rec.device, revoked };
}

async function deviceGrant(env, body) {
  const device = ((body && body.device) || "").trim();
  if (!isDev(device)) return { ok: false, reason: "bad_request" };
  const ms = durationMs(body);
  if (ms === null || ms < 0) return { ok: false, reason: "bad_request" };
  const rec = await getDev(env, device);
  if (!rec) return { ok: false, reason: "not_found" };
  rec.expires = ms > 0 ? Date.now() + ms : null;
  rec.revoked = false;
  await putDev(env, rec);
  return { ok: true, device: rec.device, expires: rec.expires };
}

async function deviceList(env) {
  const items = [];
  let cursor;
  do {
    const page = await env.MARKERS.list({ prefix: "dev:", cursor });
    for (const k of page.keys || []) { const rec = await env.MARKERS.get(k.name, "json"); if (rec) items.push(rec); }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  return { ok: true, items };
}
// ================= Lizenz-Verify =================

async function readJson(req) {
  try { return await req.json(); } catch (e) { return {}; }
}

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

const isId = (s) => typeof s === "string" && /^[0-9]{5,25}$/.test(s);
const isToken = (s) => typeof s === "string" && /^[0-9a-f]{32}$/.test(s);
const isHwid = (s) => typeof s === "string" && /^[0-9a-f]{8,128}$/.test(s);
const DAY_MS = 24 * 60 * 60 * 1000;

/** Ablaufdatum als Klartext - landet 1:1 im Crashtext des Clients. */
function expiryText(ts) {
  const d = new Date(ts);
  const p = (x) => String(x).padStart(2, "0");
  return "Lizenz abgelaufen am " + p(d.getDate()) + "." + p(d.getMonth() + 1) + "." + d.getFullYear();
}

function num(v) {
  if (v === undefined || v === null || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

/** {ms} hat Vorrang, sonst {days}. 0 = dauerhaft, null = nicht angegeben. */
function durationMs(body) {
  const ms = num(body && body.ms);
  if (ms !== null) return ms;
  const days = num(body && body.days);
  if (days !== null) return days * DAY_MS;
  return null;
}

async function getLic(env, token) {
  return env.MARKERS.get("lic:" + token, "json");
}
async function putLic(env, lic) {
  await env.MARKERS.put("lic:" + lic.token, JSON.stringify(lic));
}

/** Beim ersten Start binden, danach nur noch die gebundene HWID. */
async function verify(env, body) {
  const { token, hwid } = body || {};
  if (!isToken(token) || !isHwid(hwid))
    return { ok: false, reason: "bad_request" };
  const lic = await getLic(env, token);
  if (!lic) return { ok: false, reason: "unknown_token" };
  if (lic.revoked) return { ok: false, reason: "revoked" };
  if (lic.expires && Date.now() > lic.expires)
    return { ok: false, reason: expiryText(lic.expires), code: "expired", expires: lic.expires };
  if (!lic.hwid) {
    lic.hwid = hwid;
    lic.bound_at = Date.now();
    await putLic(env, lic);
    return { ok: true, bound: true };
  }
  if (lic.hwid !== hwid)
    return { ok: false, reason: "hwid_mismatch", hwid: lic.hwid };
  return { ok: true, bound: false };
}

/** Bot legt pro Discord-Account genau 1 Token an (wiederverwendet bei erneutem /download). */
async function register(env, body) {
  const discord_id = body && body.discord_id;
  if (!isId(discord_id)) return { ok: false, reason: "bad_request" };
  const existing = await env.MARKERS.get("acc:" + discord_id);
  if (existing && isToken(existing)) {
    const lic = await getLic(env, existing);
    if (lic) return { ok: true, token: existing, existing: true };
  }
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  const token = [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
  const ms = durationMs(body);
  await putLic(env, {
    token,
    discord_id,
    hwid: null,
    revoked: false,
    created: Date.now(),
    bound_at: null,
    expires: ms && ms > 0 ? Date.now() + ms : null,
  });
  await env.MARKERS.put("acc:" + discord_id, token);
  return { ok: true, token, existing: false };
}

async function findLic(env, body) {
  if (body && isToken(body.token)) return getLic(env, body.token);
  if (body && isId(body.discord_id)) {
    const t = await env.MARKERS.get("acc:" + body.discord_id);
    if (t && isToken(t)) return getLic(env, t);
  }
  return null;
}

async function setRevoked(env, body, revoked) {
  const lic = await findLic(env, body);
  if (!lic) return { ok: false, reason: "not_found" };
  lic.revoked = revoked;
  await putLic(env, lic);
  return { ok: true, token: lic.token, revoked };
}

async function hwidReset(env, body) {
  const lic = await findLic(env, body);
  if (!lic) return { ok: false, reason: "not_found" };
  lic.hwid = null;
  lic.bound_at = null;
  await putLic(env, lic);
  return { ok: true, token: lic.token };
}

/** Laufzeit setzen (ab jetzt). 0 -> wieder dauerhaft. */
async function grant(env, body) {
  const ms = durationMs(body);
  if (ms === null || ms < 0) return { ok: false, reason: "bad_request" };
  const lic = await findLic(env, body);
  if (!lic) return { ok: false, reason: "not_found" };
  lic.expires = ms > 0 ? Date.now() + ms : null;
  await putLic(env, lic);
  return { ok: true, token: lic.token, expires: lic.expires };
}

/** Laufzeit verlaengern (ab Ablaufdatum bzw. jetzt, wenn noch keine gesetzt). */
async function extend(env, body) {
  const ms = durationMs(body);
  if (ms === null || ms <= 0) return { ok: false, reason: "bad_request" };
  const lic = await findLic(env, body);
  if (!lic) return { ok: false, reason: "not_found" };
  const base = Math.max(Date.now(), lic.expires || 0);
  lic.expires = base + ms;
  await putLic(env, lic);
  return { ok: true, token: lic.token, expires: lic.expires };
}

async function listLic(env) {
  const items = [];
  let cursor;
  do {
    const page = await env.MARKERS.list({ prefix: "lic:", cursor });
    for (const k of page.keys || []) {
      const lic = await env.MARKERS.get(k.name, "json");
      if (!lic) continue;
      items.push({
        token: lic.token,
        discord_id: lic.discord_id,
        hwid: lic.hwid,
        revoked: !!lic.revoked,
        expires: lic.expires || null,
        created: lic.created,
        bound_at: lic.bound_at,
      });
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  return { ok: true, items };
}

async function status(env, url) {
  const body = {
    discord_id: url.searchParams.get("discord_id") || undefined,
    token: url.searchParams.get("token") || undefined,
  };
  const lic = await findLic(env, body);
  if (!lic) return { ok: false, reason: "not_found" };
  return {
    ok: true,
    token: lic.token,
    discord_id: lic.discord_id,
    hwid: lic.hwid,
    revoked: !!lic.revoked,
    expires: lic.expires || null,
    created: lic.created,
    bound_at: lic.bound_at,
  };
}
