import { initializeApp, cert, getApps } from "firebase-admin/app";
import { getFirestore, FieldValue } from "firebase-admin/firestore";
import { createHash } from "crypto";
import { getValidMLToken } from "./integrations.js";
import { gadsCreds } from "./google-ads.js";
import { ttGastoPeriodo } from "./tiktok-ads.js";
import { guardUid, guardCron, isCronRequest } from "./_auth.js";
import { ensureShopifyToken } from "./integrations/_shared.js";
import { esDemo, leerDemo, tnOrderDemo, mlOrderDemo, gastoAdsDemo } from "./_demo.js";

// Tienda DEMO: código de cupón ficticio bajo el que se agrupan las ventas
// demo con descuento (Canjes → cupones y portal público de cupón).
const CUPON_DEMO = "BIENVENIDA10";
function cuponDemoAgg(ventas) {
  const conCupon = (ventas || []).filter(v => v.canal !== "ml" && (Number(v.descuento) || 0) > 0);
  return {
    usos: conCupon.length,
    ventas: conCupon.reduce((s, v) => s + (Number(v.total) || 0), 0),
    descuento: conCupon.reduce((s, v) => s + (Number(v.descuento) || 0), 0),
  };
}

function initAdmin() {
  if (getApps().length > 0) return getFirestore();
  initializeApp({
    credential: cert({
      projectId: process.env.FIREBASE_PROJECT_ID,
      clientEmail: process.env.FIREBASE_CLIENT_EMAIL,
      privateKey: process.env.FIREBASE_PRIVATE_KEY?.replace(/\\n/g, "\n").replace(/"/g, ""),
    }),
  });
  return getFirestore();
}

// ─── Rendimiento helpers (antiguo rendimiento.js) ────────────────────────
const META_V = "v23.0"; // mantener sincronizada con api/meta.js y api/meta-callback.js
const META_BASE = `https://graph.facebook.com/${META_V}`;

async function metaGet(path, params, token) {
  const url = new URL(`${META_BASE}/${path}`);
  url.searchParams.set("access_token", token);
  Object.entries(params).forEach(([k,v]) => url.searchParams.set(k, v));
  const r = await fetch(url.toString());
  const j = await r.json();
  if (j.error) throw new Error(`Meta API: ${j.error.message}`);
  return j;
}

async function fetchMetaDailySpend(cfg, since, until, errRef) {
  if (!cfg?.access_token || !cfg.ad_account_id) return {};
  try {
    const res = await metaGet(`${cfg.ad_account_id}/insights`, {
      level: "account",
      fields: "spend,actions,action_values,purchase_roas,impressions,clicks,reach",
      "time_range[since]": since, "time_range[until]": until,
      time_increment: "1",
      action_attribution_windows: JSON.stringify(["1d_click","1d_view"]),
      limit: "90",
    }, cfg.access_token);
    const byDate = {};
    for (const row of (res.data || [])) {
      const date = row.date_start; if (!date) continue;
      byDate[date] = {
        spend: parseFloat(row.spend) || 0,
        roas: parseFloat((row.purchase_roas || [])[0]?.value) || 0,
        purchases: parseFloat((row.actions || []).find(a => a.action_type==="purchase")?.value || 0),
        purchaseVal: parseFloat((row.action_values || []).find(a => a.action_type==="purchase")?.value || 0),
        impressions: parseInt(row.impressions) || 0, clicks: parseInt(row.clicks) || 0, reach: parseInt(row.reach) || 0,
      };
    }
    if (errRef) errRef.ok = (errRef.ok || 0) + 1;
    return byDate;
  } catch(e) {
    console.error("Meta daily spend error:", e.message);
    // CUALQUIER fallo de Meta tiene que avisarse. Antes solo se marcaba el
    // token vencido (190) y el resto pasaba como "gastaste $0": con la pauta
    // en cero el ROAS y el profit del Dashboard quedan INFLADOS y nadie se
    // entera. Es peor equivocarse callado que mostrar un cartel de más.
    const msg = String(e.message || "");
    if (errRef) {
      errRef.fallo = true;
      errRef.motivo = msg.slice(0, 300);
      // Qué cuenta falló: con varias cuentas publicitarias una vieja o
      // desactivada no puede prender el cartel de "no entra el gasto".
      (errRef.cuentas = errRef.cuentas || []).push({ id: String(cfg.ad_account_id || "").replace(/^act_/, ""), nombre: cfg.nombre || null, motivo: msg.slice(0, 160) });
      // Token vencido/revocado: se arregla reconectando desde Config.
      if (/expired|invalid.*token|oauth.*token|session|\b190\b|access token/i.test(msg)) errRef.expired = true;
      // Permisos de la APP (200 "API access blocked", 10, 803): reconectar NO
      // sirve — hay que tocar la app en developers.facebook.com o el rol sobre
      // la cuenta publicitaria.
      else if (/API access blocked|\(200|\(10[)/]|\b803\b|permiss/i.test(msg)) errRef.permisos = true;
    }
    return {};
  }
}

// ── Gasto de Meta por ANUNCIO, día por día (16/dic/2026) ──
// Para "Rentabilidad por producto": cada anuncio se asigna al producto de la
// tienda al que lleva su link (o, si el link no es de un producto, al que nombra
// la campaña). Devuelve [{f, id, camp, set, ad, spend}] en la moneda de la cuenta.
async function fetchMetaAdsDia(token, accId, since, until) {
  const out = [];
  let params = { level: "ad", fields: "ad_id,ad_name,adset_name,campaign_name,spend", "time_range[since]": since, "time_range[until]": until, time_increment: "1", limit: "500" };
  let path = `${accId}/insights`;
  for (let pag = 0; pag < 10; pag++) {
    const j = await metaGet(path, params, token);
    for (const r of (j.data || [])) { const sp = parseFloat(r.spend) || 0; if (sp > 0 && r.date_start) out.push({ f: r.date_start, id: String(r.ad_id), camp: r.campaign_name || "", set: r.adset_name || "", ad: r.ad_name || "", spend: sp }); }
    const after = j.paging?.cursors?.after;
    if (!j.paging?.next || !after) break;
    params = { ...params, after };
  }
  return out;
}
// Links de destino de cada anuncio (creativo). Se cachean 7 días por anuncio.
function linksDeCreativo(c) {
  const u = new Set(); const add = x => { if (x && typeof x === "string" && /^https?:/i.test(x)) u.add(x); };
  if (!c) return [];
  add(c.link_url); add(c.object_url); add(c.template_url);
  add(c.call_to_action?.value?.link); // publicación de Instagram ya existente usada como anuncio
  const os = c.object_story_spec || {};
  const ld = os.link_data || {}; add(ld.link); add(ld.call_to_action?.value?.link); (ld.child_attachments || []).forEach(ch => { add(ch.link); add(ch.call_to_action?.value?.link); });
  add(os.video_data?.call_to_action?.value?.link); add(os.template_data?.link); add(os.photo_data?.url);
  (c.asset_feed_spec?.link_urls || []).forEach(l => { add(l.website_url); add(l.display_url); });
  return [...u].slice(0, 12);
}
async function metaDestinos(token, ids, cache) {
  // v:2 = leído también con el botón del creativo (publicaciones de Instagram); los vacíos viejos se vuelven a pedir.
  const faltan = ids.filter(id => { const c = cache[id]; return !(c && (c.v === 2 || (c.u || []).length) && Date.now() - (c.ts || 0) < 7 * 86400000); });
  let cambio = false;
  const base = "object_story_spec,asset_feed_spec,link_url,object_url,template_url";
  let campos = base + ",call_to_action";
  for (let i = 0; i < faltan.length && i < 400; i += 50) {
    const lote = faltan.slice(i, i + 50);
    try {
      let j;
      try { j = await metaGet("", { ids: lote.join(","), fields: `creative{${campos}}` }, token); }
      catch (e) { if (campos === base) throw e; campos = base; j = await metaGet("", { ids: lote.join(","), fields: `creative{${campos}}` }, token); }
      for (const id of lote) { cache[id] = { u: linksDeCreativo(j?.[id]?.creative), ts: Date.now(), v: 2 }; cambio = true; }
    } catch (e) { console.warn("[meta destinos]", e?.message || e); break; }
  }
  return cambio;
}
// Reglas puras de asignación (tests: scripts/ads_producto_test.cjs).
// productos: [{pid, handle, nombre}] · ads: [{id, urls, camp, set, ad}] → {id: {pid, por}}
// Lo que no se puede asignar con fundamento NO va a ningún producto (27/dic/2026).
const nrmTxt = t => String(t || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
const slugDe = t => nrmTxt(t).replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
export function asignarAnuncios(ads, productos) {
  const res = {};
  const palabrasDe = x => [...new Set(nrmTxt(x.nombre).split(/[^a-z0-9]+/).filter(w => w.length >= 4))];
  const cuentaDe = lista => { const c = {}; lista.forEach(x => palabrasDe(x).forEach(w => { c[w] = (c[w] || 0) + 1; })); return c; };
  const unico = set => (set && set.size === 1 ? [...set][0] : null);
  // 1) Link a la página de un producto: /productos/<handle> (Tienda Nube) o /products/<handle> (Shopify).
  const porLink = ad => {
    for (const url of (ad.urls || [])) {
      let path = ""; try { path = decodeURIComponent(new URL(url).pathname); } catch (_) { continue; }
      const m = path.match(/\/(?:productos?|products?)\/([^/?#]+)/i);
      if (!m) continue;
      const h = slugDe(m[1]);
      const p = productos.find(x => x.handle && slugDe(x.handle) === h) || productos.find(x => slugDe(x.nombre) === h);
      if (p) return p.pid;
    }
    return null;
  };
  const deSet = {}, deCamp = {}, pautados = new Set();
  for (const ad of ads) {
    const pid = porLink(ad); if (!pid) continue;
    res[ad.id] = { pid, por: "link" }; pautados.add(pid);
    (deSet[ad.camp + "|" + ad.set] = deSet[ad.camp + "|" + ad.set] || new Set()).add(pid);
    (deCamp[ad.camp] = deCamp[ad.camp] || new Set()).add(pid);
  }
  const conPauta = productos.filter(x => pautados.has(x.pid));
  const cPauta = cuentaDe(conPauta), cTodos = cuentaDe(productos);
  // Palabras de la marca (están en casi todos los productos): no identifican a ninguno.
  const comun = w => productos.length >= 4 && cTodos[w] > productos.length * 0.6;
  for (const ad of ads) {
    if (res[ad.id]) continue;
    // 2) Los otros anuncios de su conjunto (o de su campaña) llevan todos al mismo producto.
    let pid = unico(deSet[ad.camp + "|" + ad.set]) || unico(deCamp[ad.camp]);
    if (pid) { res[ad.id] = { pid, por: "campana" }; continue; }
    const txt = " " + nrmTxt([ad.camp, ad.set, ad.ad].join(" ")).replace(/[^a-z0-9]+/g, " ") + " ";
    const esta = w => txt.includes(" " + w + " ");
    // 3) El nombre nombra UN solo producto de los que ya tienen anuncios con link.
    pid = unico(new Set(conPauta.filter(x => palabrasDe(x).some(w => cPauta[w] === 1 && !comun(w) && esta(w))).map(x => x.pid)));
    // 4) Si no, UN solo producto de la tienda. Habiendo otros anuncios con link, se piden TODAS las palabras que lo distinguen
    //    ("dormir" en una campaña no alcanza para adjudicársela a un "Kit Dormir Mejor").
    if (!pid) pid = unico(new Set(productos.filter(x => { const ws = palabrasDe(x).filter(w => cTodos[w] === 1); return ws.length > 0 && (conPauta.length ? ws.every(esta) : ws.some(esta)); }).map(x => x.pid)));
    if (pid) res[ad.id] = { pid, por: "nombre" };
  }
  return res;
}

// ── Cotización histórica del dólar, día por día ─────────────────────────
// El Ad Spend de Meta se factura en USD (habitualmente al tipo cripto) y se
// trae día por día — convertirlo con UNA sola cotización actual distorsiona
// los días viejos cuando el dólar se mueve. Serie completa por "casa"
// (oficial/blue/bolsa=mep/cripto), cacheada en memoria por instancia warm
// (los valores de días pasados no cambian; el de hoy se refresca solo).
const _dolarHistCache = new Map(); // casa -> { ts, map: Map(fecha->venta) }
const _mlAdvCache = new Map(); // uid -> { ts, id: advertiser_id, site } (Mercado Ads)
const _DOLAR_HIST_TTL = 3600000; // 1h — alcanza para no repegar en cada request
async function fetchDolarHistorico(casa) {
  const hit = _dolarHistCache.get(casa);
  if (hit && Date.now() - hit.ts < _DOLAR_HIST_TTL) return hit.map;
  try {
    const r = await fetch(`https://api.argentinadatos.com/v1/cotizaciones/dolares/${casa}`);
    const j = await r.json();
    const map = new Map();
    for (const row of (Array.isArray(j) ? j : [])) {
      const v = parseFloat(row.venta);
      if (row.fecha && isFinite(v) && v > 0) map.set(row.fecha, v);
    }
    if (map.size) { _dolarHistCache.set(casa, { ts: Date.now(), map }); return map; }
  } catch (e) { console.error("Dólar histórico error:", e.message); }
  return hit?.map || new Map(); // si falla y había cache vieja, mejor eso que nada
}
// Cotizaciones de OTRAS monedas contra el dólar (24/9/2026). Meta, TikTok y
// Google devuelven el gasto en la moneda propia de cada cuenta publicitaria y
// hasta ahora toda moneda ≠ ARS se trataba como USD: una cuenta en pesos
// colombianos (COP 100.327 ≈ US$ 31) se multiplicaba entera por el dólar. Ahora
// primero se pasa a USD con la tabla "unidades por 1 USD" (open.er-api.com, sin
// clave, actualizada a diario) y recién después al dólar operativo del cliente.
// Sin cotización para esa moneda el gasto se EXCLUYE (cuenta como día sin
// cotización), nunca se suma mal.
let _fxCache = null; // { ts, rates: {COP: 4100, ...} }
async function fetchFxPorUsd() {
  if (_fxCache && Date.now() - _fxCache.ts < 6 * 3600000) return _fxCache.rates;
  try {
    const r = await fetch("https://open.er-api.com/v6/latest/USD");
    const j = await r.json();
    if (j && j.result === "success" && j.rates && j.rates.USD === 1) { _fxCache = { ts: Date.now(), rates: j.rates }; return j.rates; }
  } catch (e) { console.error("FX error:", e.message); }
  return _fxCache?.rates || null;
}
// Convierte un monto en `cur` a USD. Devuelve null si no hay cotización.
function aUsd(monto, cur, fx) {
  const c = String(cur || "").toUpperCase();
  if (c === "USD") return monto;
  const u = fx && parseFloat(fx[c]);
  return u > 0 ? monto / u : null;
}
// Cotización de una fecha puntual: exacta si existe, sino el día hábil
// anterior más cercano (fines de semana/feriados no siempre tienen registro
// para oficial/blue/mep — cripto cotiza todos los días).
// Id de documento para el registro del warmer. Firestore no admite "/" en los
// ids, y las claves de caché pueden traer fechas y separadores.
function warmDocId(uid, key) {
  return `${uid}__${String(key||"").replace(/[^\w.-]/g, "_")}`.slice(0, 400);
}

function dolarDeFecha(map, fecha) {
  if (map.has(fecha)) return map.get(fecha);
  let d = fecha;
  for (let i = 0; i < 7; i++) {
    d = new Date(new Date(d + "T12:00:00Z").getTime() - 86400000).toISOString().slice(0, 10);
    if (map.has(d)) return map.get(d);
  }
  return null;
}

function buildRendRows(since, until, dailyRevenue, dailyOrders, metaDailySpend, commission) {
  const allDates = new Set([...Object.keys(dailyRevenue), ...Object.keys(dailyOrders), ...Object.keys(metaDailySpend)]);
  const start = new Date(since + "T12:00:00"); const end = new Date(until + "T12:00:00");
  for (let d = new Date(start); d <= end; d.setDate(d.getDate() + 1)) allDates.add(d.toISOString().slice(0,10));
  return [...allDates].sort().map(date => {
    const revenue = dailyRevenue[date] || 0; const orders = dailyOrders[date] || 0;
    const adSpend = metaDailySpend[date]?.spend || 0; const netRevenue = revenue * (1 - commission);
    const profit = netRevenue - adSpend; const roas = adSpend > 0 ? revenue / adSpend : 0;
    const trueRoas = adSpend > 0 ? netRevenue / adSpend : 0; const cpa = orders > 0 ? adSpend / orders : 0;
    return {
      Fecha: date, "Ordenes > $0": orders, Revenue: revenue, "Ad Spend": adSpend,
      "Net Revenue": parseFloat(netRevenue.toFixed(2)), Profit: parseFloat(profit.toFixed(2)),
      "Profit Margin": revenue > 0 ? parseFloat((profit/revenue).toFixed(6)) : 0,
      ROAS: parseFloat(roas.toFixed(4)), "True ROAS": parseFloat(trueRoas.toFixed(4)),
      CPA: parseFloat(cpa.toFixed(2)),
      _impressions: metaDailySpend[date]?.impressions || 0, _clicks: metaDailySpend[date]?.clicks || 0,
      _reach: metaDailySpend[date]?.reach || 0,
    };
  });
}

function computeRendTotals(rows) {
  const t = rows.reduce((acc, r) => ({
    orders: acc.orders + (r["Ordenes > $0"] || 0), revenue: acc.revenue + (r.Revenue || 0),
    adSpend: acc.adSpend + (r["Ad Spend"] || 0), netRevenue: acc.netRevenue + (r["Net Revenue"] || 0),
    profit: acc.profit + (r.Profit || 0), impressions: acc.impressions + (r._impressions || 0),
    clicks: acc.clicks + (r._clicks || 0),
  }), {orders:0,revenue:0,adSpend:0,netRevenue:0,profit:0,impressions:0,clicks:0});
  return { ...t, roas: t.adSpend>0?t.revenue/t.adSpend:0, trueRoas: t.adSpend>0?t.netRevenue/t.adSpend:0,
    cpa: t.orders>0?t.adSpend/t.orders:0, profitMargin: t.revenue>0?t.profit/t.revenue:0,
    ctr: t.impressions>0?t.clicks/t.impressions:0 };
}

function computeRendDow(rows) {
  const DAYS = ["Dom","Lun","Mar","Mié","Jue","Vie","Sáb"];
  const agg = Array.from({length:7}, (_,i) => ({dow:i, label:DAYS[i], revenue:0, adSpend:0, profit:0, orders:0, days:0}));
  rows.forEach(r => {
    const d = new Date(r.Fecha + "T12:00:00").getDay();
    agg[d].revenue += r.Revenue||0; agg[d].adSpend += r["Ad Spend"]||0;
    agg[d].profit += r.Profit||0; agg[d].orders += r["Ordenes > $0"]||0; agg[d].days++;
  });
  return agg.map(d => ({ ...d, avgRevenue: d.days>0?d.revenue/d.days:0, avgProfit: d.days>0?d.profit/d.days:0, avgOrders: d.days>0?d.orders/d.days:0 }));
}
// ─── fin Rendimiento helpers ──────────────────────────────────────────────

// Sin fallback — se requiere uid válido con tienda conectada

async function fetchPage(storeId, accessToken, extraParams, page, perPage=200) {
  const headers = {
    'Authentication': `bearer ${accessToken}`,
    'User-Agent': 'GrowithApp (contacto.growith@gmail.com)'
  };
  const url = `https://api.tiendanube.com/v1/${storeId}/orders?per_page=${perPage}&page=${page}${extraParams ? "&" + extraParams : ""}`;
  const res = await fetch(url, { headers });
  if (res.status === 404) return [];
  if (!res.ok) throw new Error(`TN API error ${res.status}`);
  const data = await res.json();
  return Array.isArray(data) ? data : [];
}

// Cuenta órdenes leyendo el header X-Total-Count de TN (1 request de ~1KB en vez
// de paginar payloads completos). Devuelve null si el header no viene, para que
// el caller caiga al conteo paginado.
async function fetchTNCount(storeId, accessToken, extraParams = "") {
  const headers = {
    'Authentication': `bearer ${accessToken}`,
    'User-Agent': 'GrowithApp (contacto.growith@gmail.com)'
  };
  const url = `https://api.tiendanube.com/v1/${storeId}/orders?per_page=1&page=1${extraParams ? "&" + extraParams : ""}`;
  const res = await fetch(url, { headers });
  if (res.status === 404) return 0;
  if (!res.ok) throw new Error(`TN API error ${res.status}`);
  const total = parseInt(res.headers.get("x-total-count"), 10);
  return Number.isFinite(total) ? total : null;
}

// Cache en memoria por instancia warm de Vercel — absorbe las llamadas duplicadas
// que hacen Home y Envíos al mismo tab con segundos de diferencia, sin re-pegar a TN.
const _tabCache = new Map();
const _TAB_CACHE_TTL = 60000;
function tabCacheGet(key) {
  const e = _tabCache.get(key);
  if (e && Date.now() - e.ts < _TAB_CACHE_TTL) return e.body;
  if (e) _tabCache.delete(key);
  return null;
}
function tabCacheSet(key, body) {
  if (_tabCache.size > 200) _tabCache.clear();
  _tabCache.set(key, { ts: Date.now(), body });
}

// Variante rápida: TN tarda ~14s en generar una página de 200 órdenes completas,
// pero ~4s una de 50. Con el count del header sabemos cuántas páginas de 50 pedir
// en paralelo → una sola ronda de ~4-5s en vez de 14-19s.
// Una página que falla (429/timeout de TN) se reintenta; si vuelve a fallar se
// TIRA error. Antes se tragaba como [] y una página fallida del medio devolvía
// la lista truncada como si fuera completa — pedidos invisibles que no se
// despachaban, cacheados 24h sin ningún indicio.
async function fetchPageRetry(storeId, accessToken, extraParams, page, perPage) {
  try { return await fetchPage(storeId, accessToken, extraParams, page, perPage); }
  catch (_) {
    await new Promise(r => setTimeout(r, 700));
    return await fetchPage(storeId, accessToken, extraParams, page, perPage);
  }
}
async function fetchAllPagesFast(storeId, accessToken, extraParams = "", perPage = 50) {
  let total = null;
  try { total = await fetchTNCount(storeId, accessToken, extraParams); } catch (_) {}
  if (total === 0) return [];
  const maxPage = total ? Math.min(Math.ceil(total / perPage), 40) : 20;
  const pages = await Promise.all(
    Array.from({ length: maxPage }, (_, i) =>
      fetchPageRetry(storeId, accessToken, extraParams, i + 1, perPage)
    )
  );
  let all = [];
  for (const pg of pages) { all = all.concat(pg); if (pg.length < perPage) break; }
  if (total != null && all.length < total && all.length < maxPage * perPage) {
    // Sanity: el count dijo más de lo que juntamos y no fue por el tope de páginas
    console.warn(`[orders] TN parcial: count=${total} juntadas=${all.length}`);
  }
  return all;
}

async function fetchAllPages(storeId, accessToken, extraParams = "") {
  const first = await fetchPage(storeId, accessToken, extraParams, 1);
  if (first.length === 0 || first.length < 200) return first;
  const extras = await Promise.all(
    [2,3,4,5,6,7,8,9,10].map(p =>
      fetchPageRetry(storeId, accessToken, extraParams, p, 200)
    )
  );
  let all = [...first];
  for (const page of extras) {
    if (page.length === 0) break;
    all = all.concat(page);
    if (page.length < 200) break;
  }
  return all;
}


// ── Recompra (19/oct/2026, pedido de Lautaro): qué % de la facturación viene de clientes que ya habían
// comprado antes. Índice users/{uid}/clientes_idx/s0..sf {m: {hash: "AAAA-MM-DD|idOrden"}} = primera compra
// conocida de cada cliente (hash del id, nunca el email). Se llena con cada cálculo del Dashboard y con el
// cron recompra_backfill (12 meses hacia atrás). Tienda y Mercado Libre son clientes distintos (no se
// pueden cruzar: ML no da el email). Puro salvo el hash.
export const RECOMPRA_SHARDS = "0123456789abcdef".split("").map(c => "s" + c);
export function recompraHash(k) { return createHash("sha1").update(String(k)).digest("hex").slice(0, 16); }
export function recompraVentas(raw) {
  const out = [];
  for (const o of (raw?.orders_detail || [])) {
    const c = String(o.cust || "").trim().toLowerCase(); const rev = parseFloat(o.revenue) || 0;
    if (!c || !(rev > 0)) continue;
    out.push({ h: recompraHash(`${o.platform || "tienda"}:${c}`), fecha: String(o.fecha || "").slice(0, 10), id: String(o.id || ""), rev });
  }
  for (const o of (raw?.ml_data?.ml_orders_detail || [])) {
    if (o.refunded) continue;
    const c = String(o.cust || "").trim(); const rev = parseFloat(o.revenue) || 0;
    if (!c || !(rev > 0)) continue;
    out.push({ h: recompraHash(`ml:${c}`), fecha: String(o.fecha || "").slice(0, 10), id: String(o.id || ""), rev });
  }
  return out.filter(v => /^\d{4}-\d{2}-\d{2}$/.test(v.fecha));
}
// Primeras compras que el índice todavía no tiene (o que son más viejas que lo guardado). Devuelve {hash: val}.
export function recompraNuevas(ventas, idx) {
  const out = {};
  for (const v of ventas) { const val = `${v.fecha}|${v.id}`; const prev = out[v.h] || idx[v.h]; if (!prev || val < prev) out[v.h] = val; }
  for (const k of Object.keys(out)) if (idx[k] && idx[k] <= out[k]) delete out[k];
  return out;
}
// Una venta es RECOMPRA si el cliente tiene una compra anterior (otra orden en una fecha previa, o el mismo día
// pero una orden distinta y más vieja según el índice).
export function recompraDe(ventas, idx) {
  let rev = 0, revR = 0, n = 0, nR = 0; const clientes = new Set(), volvieron = new Set();
  for (const v of ventas) {
    rev += v.rev; n++; clientes.add(v.h);
    const pri = idx[v.h]; if (!pri) continue;
    const [f, id] = pri.split("|");
    if (f < v.fecha || (f === v.fecha && id !== v.id && `${f}|${id}` < `${v.fecha}|${v.id}`)) { revR += v.rev; nR++; volvieron.add(v.h); }
  }
  return { facturacion: Math.round(rev), recompra: Math.round(revR), pct: rev > 0 ? Math.round(revR / rev * 1000) / 10 : 0,
    ordenes: n, ordenesRecompra: nR, pctOrdenes: n > 0 ? Math.round(nR / n * 1000) / 10 : 0, clientes: clientes.size, clientesVolvieron: volvieron.size };
}

// ── Dirección y documento de Shopify (15/oct/2026, auditoría del Excel de zensleep) ──────────
// Shopify mete calle, número y a veces piso/depto en address1: "Av. Siempreviva 742 piso 3",
// "Belgrano 1234, 3B", "Ruta 143 12330". Antes se tomaba el ÚLTIMO número ("3") como altura.
// Devuelve {calle, numero, extra}: el resto (piso, depto, torre…) va a `extra` para el campo Piso.
export function partirDireccion(addr1) {
  // Reescrita el 19/oct/2026 (auditoría para un cliente grande de Shopify): se lee palabra por palabra.
  // Un número es la ALTURA salvo que sea parte del nombre de la calle ("Calle 50", "Ruta 8", "Km 45",
  // "9 de Julio", "Av. 7") o de una unidad ("Mz 4", "Lote 12", "Torre 2", "Piso 3"). Lo que viene
  // después de la altura (piso, depto, timbre, "entre 7 y 8"…) va a `extra`. "nro/N° 123" manda.
  // Sin altura clara devuelve numero "" — nunca adivina (antes salía "0" o un número de otro lado).
  let t = String(addr1 || "").replace(/\s+/g, " ").trim();
  if (!t) return { calle: "", numero: "", extra: "" };
  t = t.replace(/\b(\d{1,3})\.(\d{3})\b/g, "$1$2"); // "1.234" → "1234"
  const limpiar = x => String(x || "").replace(/^[\s,;\-–—]+|[\s,;\-–—]+$/g, "").replace(/\s{2,}/g, " ").trim();
  const VIA = /^(calle|c\.?|ruta|rn|rp|r\.?n\.?|r\.?p\.?|av|av\.|avda\.?|avenida|diag\.?|diagonal|pasaje|pje\.?|psje\.?|camino|bv\.?|bvd\.?|boulevard|bulevar|km\.?|kil[oó]metro|autopista|acceso|colectora|circunvalaci[oó]n)$/i;
  const UNIDAD = /^(piso|p\.?|pb|planta|dto\.?|dpto\.?|depto\.?|departamento|dept\.?|torre|t\.?|casa|lote|lt\.?|of\.?|oficina|local|ph|unidad|uf|u\.?f\.?|block|blk|monoblock|monoblok|manzana|mz\.?|mza\.?|mzna\.?|esc\.?|escalera|timbre|int\.?|interno|sector|edificio|edif\.?|barrio|b°|bº|b\.?|entre|e\/|esq\.?|esquina|y|cuerpo|modulo|módulo|parcela|nave)$/i;
  // 1) Marca explícita de altura: "nro 123", "n° 123", "número 123".
  const mk = t.match(/^(.*?)[\s,]*\b(?:n[°ºo]\.?|nro\.?|num\.?|n[uú]mero|altura)\s*:?\s*(\d{1,6}[a-zA-Z]?)\b(.*)$/i);
  if (mk && /[a-zA-ZÀ-ÿ]/.test(mk[1])) {
    let calle = limpiar(mk[1]), extra = limpiar(mk[3]);
    const corte = calle.match(/^(.*?)\s+((?:entre|e\/|esq\.?|esquina)\b.*)$/i);
    if (corte) { calle = limpiar(corte[1]); extra = limpiar([corte[2], extra].filter(Boolean).join(" ")); }
    return { calle, numero: mk[2], extra };
  }
  const toks = t.split(" ");
  const esNum = w => /^\d{1,6}[a-zA-Z]?[,;]?$/.test(w);
  const num = w => w.replace(/[,;]$/, "");
  // 2) Altura al principio: "742 Siempreviva" (pero no "25 de Mayo 450" ni "9 de Julio").
  if (esNum(toks[0]) && toks.length > 1 && !/^de$/i.test(toks[1]) && /[a-zA-ZÀ-ÿ]/.test(toks[1]) && !toks.slice(1).some(esNum)) {
    return { calle: limpiar(toks.slice(1).join(" ")), numero: num(toks[0]), extra: "" };
  }
  // 3) Recorrer: el primer número que no sea parte de la calle ni de una unidad es la altura.
  let enUnidad = false;
  for (let i = 0; i < toks.length; i++) {
    const w = toks[i], prev = (toks[i - 1] || "").replace(/[,;]$/, ""), next = toks[i + 1] || "";
    if (UNIDAD.test(w.replace(/[,;:]$/, ""))) { enUnidad = true; continue; }
    if (!esNum(w)) { if (/[a-zA-ZÀ-ÿ]{3,}/.test(w) && !UNIDAD.test(w)) enUnidad = false; continue; }
    if (enUnidad) continue;                        // "Mz 4", "Lote 12", "entre 7 y 8"
    if (i === 0) continue;                         // número al principio con más números después ("25 de Mayo 450")
    if (/^de$/i.test(next)) continue;              // "9 de Julio", "25 de Mayo"
    if (VIA.test(prev) && !toks.slice(0, i - 1).some(x => /[a-zA-ZÀ-ÿ]{3,}/.test(x) && !VIA.test(x))) continue; // "Calle 50", "Ruta 8", "Av 7"
    if (/^km\.?$/i.test(prev)) continue;           // "Ruta 2 Km 45 1234"
    if (!toks.slice(0, i).some(x => /[a-zA-ZÀ-ÿ]/.test(x))) continue;
    return { calle: limpiar(toks.slice(0, i).join(" ")), numero: num(w), extra: limpiar(toks.slice(i + 1).join(" ")) };
  }
  return { calle: limpiar(t), numero: "", extra: "" };
}
// DNI / CUIT escrito solo (con o sin puntos): "31.737.977", "20-31737977-5". Si no es eso, "".
export function soloDocumento(v) {
  const t = String(v || "").trim().replace(/^(?:d\.?\s?n\.?\s?i\.?|dni|documento|doc\.?|cuit|cuil|c\.?u\.?i\.?t\.?)\s*(?:n[°ºo]\.?|nro\.?)?\s*[:#\-]?\s*/i, "");
  if (!/^[\d.\s\-]{7,15}$/.test(t)) return "";
  const d = t.replace(/\D/g, "");
  return d.length >= 7 && d.length <= 11 ? d : "";
}

// ── Cachés por venta del Dashboard fuera del doc del usuario ──
// users/{uid}/margenes_meta/{tn_fees|mp_fees|mp_refs} = { j: "<JSON>", at }.
// Como texto ocupan UNA entrada de índice (un mapa indexa cada subcampo y con
// miles de ventas el doc del usuario pasaba el límite de 40.000 de Firestore).
const CACHES_MARGENES = { tn_fees: "margenesTnFees", mp_fees: "margenesMpFees", mp_refs: "margenesMpRefs" };
const esMapa = v => v && typeof v === "object" && !Array.isArray(v);
async function guardarCacheMargenes(db, uid, k, obj) {
  try { await db.collection("users").doc(uid).collection("margenes_meta").doc(k).set({ j: JSON.stringify(obj || {}), at: Date.now() }); return true; }
  catch (e) { console.warn(`[margenes_meta] ${uid} ${k}:`, e?.message || e); return false; }
}
async function cachesMargenes(db, uid, userData) {
  const out = { tn_fees: {}, mp_fees: {}, mp_refs: {} };
  const col = db.collection("users").doc(uid).collection("margenes_meta");
  try {
    const snaps = await db.getAll(...Object.keys(out).map(k => col.doc(k)));
    snaps.forEach((s, i) => { const k = Object.keys(out)[i]; if (s.exists) { try { const o = JSON.parse(s.data().j || "{}"); if (esMapa(o)) out[k] = o; } catch (_) {} } });
  } catch (_) {}
  // Mudanza de los mapas viejos del doc del usuario.
  const viejos = Object.entries(CACHES_MARGENES).filter(([, campo]) => esMapa(userData[campo]));
  if (viejos.length) {
    let ok = true;
    for (const [k, campo] of viejos) {
      out[k] = { ...userData[campo], ...out[k] };
      let obj = out[k];
      if (k === "tn_fees" && Object.keys(obj).length > 9000) { const quedan = new Set(Object.keys(obj).sort((a,b)=>(Number(b)||0)-(Number(a)||0)).slice(0, 9000)); obj = Object.fromEntries(Object.entries(obj).filter(([x]) => quedan.has(x))); }
      if (!(await guardarCacheMargenes(db, uid, k, obj))) ok = false;
    }
    if (ok) {
      try {
        await db.collection("users").doc(uid).update(Object.fromEntries(viejos.map(([, campo]) => [campo, FieldValue.delete()])));
        console.log(`[margenes_meta] ${uid}: mudados ${viejos.map(([, c]) => c).join(", ")}`);
      } catch (e) { console.warn(`[margenes_meta] ${uid} no se pudieron borrar los mapas viejos:`, e?.message || e); }
    }
  }
  return out;
}

export default async function handler(req, res) {
  { const _o=String(req.headers.origin||""); res.setHeader("Access-Control-Allow-Origin", (["https://www.growithapp.com","https://growithapp.com","https://soluna-gestion.vercel.app"].includes(_o)||/^https:\/\/[a-z0-9-]+-soluna1\.vercel\.app$/.test(_o)||/^http:\/\/localhost(:\d+)?$/.test(_o))?_o:"https://www.growithapp.com"); } // allowlist CORS (regex anclada)
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') return res.status(200).end();

  const { uid, tab, countOnly, q, action } = req.query;
  // `countOnly` llega como '1' desde unos llamadores y como 'true' desde otros:
  // se normaliza UNA vez y todas las ramas cortan por esta variable. (Antes el
  // gate de auth miraba '1' y las ramas comparaban con 'true', así que un
  // countOnly=1 sin sesión devolvía el listado completo de pedidos con PII.)
  const _countOnly = countOnly === 'true' || countOnly === '1';

  // ── Autorización ──
  // Todo lo que devuelve este endpoint pertenece a UNA cuenta: pedidos con
  // nombre/DNI/teléfono/dirección, métricas, cupones. Se exige token válido Y
  // atado al uid pedido, sin excepciones por tab/acción/countOnly. Va ANTES
  // del cache de tabs para que tampoco se sirvan respuestas cacheadas.
  // Único camino sin sesión de usuario: los crons, que corren server-side con
  // CRON_SECRET y necesitan operar sobre uids ajenos (warm_margenes recalcula
  // la caché de Márgenes llamándose a sí mismo con action=daily_metrics).
  // ── Portal público de cupón (token compartible, sin sesión) ─────────────
  // El dueño de un código de descuento ve SUS ventas y comisión en tiempo
  // real. El token vive en cupon_links/{token} = {uid, code, comisionPct,
  // mpComision, influencer}. Devuelve SOLO agregados del cupón — nunca PII.
  if (action === 'cupon_publico') {
    const token = String(req.query.token || "").trim();
    if (!/^[a-f0-9]{20,64}$/.test(token)) return res.status(400).json({ error: "token inválido" });
    const db = initAdmin();
    const linkSnap = await db.collection("cupon_links").doc(token).get();
    if (!linkSnap.exists) return res.status(404).json({ error: "Este link no existe o fue dado de baja." });
    const link = linkSnap.data();
    const uSnap = await db.collection("users").doc(link.uid).get();
    const stores = uSnap.exists ? (uSnap.data().stores || []) : [];
    const tn = stores.find(s => s.type === "tiendanube" && s.accessToken && s.storeId);
    const shp = stores.find(s => s.type === "shopify" && s.accessToken && s.shop);
    const demoCup = uSnap.exists && esDemo(uSnap.data()); // tienda DEMO: sin barrido de plataforma
    if (shp && !demoCup) await ensureShopifyToken(db, link.uid, shp);
    if (!tn && !shp && !demoCup) return res.status(503).json({ error: "La tienda no está conectada en este momento." });
    const hoy = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Argentina/Buenos_Aires", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
    const mesAct = hoy.slice(0, 7);
    // Rango libre (desde/hasta YYYY-MM-DD) del selector de período; fallback:
    // mes (YYYY-MM) de links viejos, y sin nada → mes en curso.
    const isoRe = /^\d{4}-\d{2}-\d{2}$/;
    let desde = String(req.query.desde || "").trim();
    let hasta = String(req.query.hasta || "").trim();
    if (!isoRe.test(desde) || !isoRe.test(hasta)) {
      const mesQ = String(req.query.mes || "").trim();
      const mes = /^\d{4}-(0[1-9]|1[0-2])$/.test(mesQ) ? mesQ : mesAct;
      desde = mes + "-01";
      const finMes = new Date(+mes.slice(0, 4), +mes.slice(5, 7), 0).getDate();
      hasta = mes === mesAct ? hoy : `${mes}-${String(finMes).padStart(2, "0")}`;
    }
    if (hasta > hoy) hasta = hoy;
    if (desde > hasta) return res.status(400).json({ error: "rango inválido" });
    if ((new Date(hasta) - new Date(desde)) / 86400000 > 400) return res.status(400).json({ error: "El rango máximo es de un año." });
    const code = String(link.code || "").toUpperCase().trim();
    // % de comisión VIGENTE (17/nov/2026, PLANTPOWER: 6 ventas y $0): el link guardaba el % del
    // momento en que se generó y si fue con 0 quedaba en 0 para siempre. Ahora manda lo que hoy
    // dice Growith: el % de la pestaña Cupones (comisionOverrides), el canje más nuevo con ese
    // código, el perfil del influencer y recién después lo guardado en el link.
    const pctActual = async () => {
      const n = v => { const x = parseFloat(v); return isFinite(x) && x > 0 ? x : 0; };
      const ov = n(((uSnap.exists && uSnap.data().comisionOverrides) || {})[code]);
      if (ov) return ov;
      try {
        const cs = await db.collection("canjes").where("ownerId", "==", link.uid).where("codigoDescuento", "==", code).get();
        const c = cs.docs.map(d => d.data()).filter(x => n(x.comisionPct)).sort((a, b) => ((b.createdAt?.toMillis?.() || 0) - (a.createdAt?.toMillis?.() || 0)))[0];
        if (c) return n(c.comisionPct);
      } catch (_) {}
      try {
        const is = await db.collection("influencers").where("ownerId", "==", link.uid).where("codigoDescuento", "==", code).limit(5).get();
        const i = is.docs.map(d => d.data()).find(x => n(x.comisionPct));
        if (i) return n(i.comisionPct);
      } catch (_) {}
      return n(link.comisionPct);
    };
    const conPct = async (r) => { const pct = await pctActual(); return { ...r, comisionPct: pct, comision: Math.round((r.neto || 0) * (pct / 100)) }; };
    if (demoCup) {
      // Tienda DEMO: agregado desde las ventas ficticias (mismo formato, sin caché)
      const agg = code === CUPON_DEMO ? cuponDemoAgg((await leerDemo(db, link.uid, desde, hasta)).ventas) : { usos: 0, ventas: 0, descuento: 0 };
      const pctD = Number(link.comisionPct) || 0;
      const netoD = (agg.ventas - agg.descuento) * (1 - (Number(link.mpComision) || 0) / 100);
      return res.status(200).json({
        ok: true, code, influencer: link.influencer || "",
        periodo: { desde, hasta },
        usos: agg.usos, ventas: Math.round(agg.ventas), descuento: Math.round(agg.descuento),
        neto: Math.round(netoD), comisionPct: pctD, comision: Math.round(netoD * (pctD / 100)),
      });
    }
    // Cache en Firestore por rango: un período que ya terminó no cambia nunca
    // (TTL 24h por las dudas); uno que incluye hoy, 3 min. Abrir el link o
    // cambiar el período pega acá casi siempre en vez del barrido de TN.
    const cacheRef = db.collection("cupon_links").doc(token).collection("cache").doc(`${desde}_${hasta}`);
    const ttl = hasta < hoy ? 24 * 3600000 : 3 * 60000;
    // Modo diagnóstico (&debug=1): saltea la caché y devuelve qué rama corrió,
    // el status HTTP de cada página y cuántas órdenes/códigos vio — solo
    // agregados, sin PII. Para depurar "el panel muestra 0" sin acceso a logs.
    const _dbg = req.query.debug === "1" ? { rama: tn ? "tiendanube" : "shopify", paginas: [], codigos: {} } : null;
    try {
      const hit = await cacheRef.get();
      if (!_dbg && hit.exists && Date.now() - (hit.data().ts || 0) < ttl) return res.status(200).json(await conPct(hit.data().resp));
    } catch (_) {}
    let usos = 0, ventas = 0, descuento = 0;
    if (tn) {
      const tnHeaders = { 'Authentication': `bearer ${tn.accessToken}`, 'User-Agent': 'GrowithApp (contacto.growith@gmail.com)' };
      const urlPg = (p) => `https://api.tiendanube.com/v1/${tn.storeId}/orders?payment_status=paid&per_page=200&page=${p}&fields=id,coupon,total,discount_coupon&created_at_min=${encodeURIComponent(desde + "T00:00:00-0300")}&created_at_max=${encodeURIComponent(hasta + "T23:59:59-0300")}`;
      // Una página fallida (429/timeout de TN) se reintenta; si vuelve a fallar
      // devuelve null — NUNCA [] silencioso: antes un 429 en la página 1
      // cortaba el barrido, respondía ceros y encima los cacheaba ("no cargan
      // los datos" del panel de la influencer).
      const fetchPgUna = async (p) => {
        const r = await fetch(urlPg(p), { headers: tnHeaders, signal: AbortSignal.timeout(15000) });
        if (_dbg && (r.status !== 404 || p === 1)) _dbg.paginas.push({ p, status: r.status });
        if (r.status === 404) return []; // más allá de la última página
        if (!r.ok) throw new Error(`TN HTTP ${r.status}`);
        const j = await r.json();
        if (_dbg) _dbg.paginas[_dbg.paginas.length - 1].ordenes = Array.isArray(j) ? j.length : -1;
        return Array.isArray(j) ? j : [];
      };
      const fetchPg = async (p) => {
        try { return await fetchPgUna(p); }
        catch (_) {
          await new Promise(r => setTimeout(r, 700));
          try { return await fetchPgUna(p); }
          catch (e) { if (_dbg) _dbg.paginas.push({ p, error: String(e?.message || e).slice(0, 80) }); return null; }
        }
      };
      // Lotes de 5 páginas en paralelo (antes era secuencial: hasta 15 round-trips)
      let allOrders = [], falloTn = false;
      for (let start = 1; start <= 15; start += 5) {
        const chunk = await Promise.all([0, 1, 2, 3, 4].map(i => fetchPg(start + i)));
        let fin = false;
        for (const pg of chunk) {
          if (pg === null) { falloTn = true; fin = true; break; }
          allOrders = allOrders.concat(pg);
          if (pg.length < 200) { fin = true; break; }
        }
        if (fin) break;
      }
      if (falloTn) {
        const resp503 = { error: "La tienda no respondió en este momento — tocá Actualizar en unos segundos." };
        if (_dbg) resp503.debug = _dbg;
        return res.status(503).json(resp503);
      }
      for (const o of allOrders) {
        for (const c of (Array.isArray(o.coupon) ? o.coupon : [])) {
          const cc = (c.code || "").toUpperCase().trim();
          // Solo contamos el código pedido: mapear TODOS filtraría los demás
          // cupones del tenant a cualquiera que tenga un link público.
          if (_dbg && cc === code) _dbg.codigos[cc] = (_dbg.codigos[cc] || 0) + 1;
          if (cc !== code) continue;
          usos++; ventas += parseFloat(o.total || 0); descuento += parseFloat(o.discount_coupon || 0);
        }
      }
      if (_dbg) _dbg.totalOrdenes = allOrders.length;
    } else {
      // Shopify: mismo agregado leyendo discount_codes[] con paginación por cursor.
      const shHeaders = { 'X-Shopify-Access-Token': shp.accessToken, 'Content-Type': 'application/json' };
      let url = `https://${shp.shop}/admin/api/2026-07/orders.json?limit=250&status=any&financial_status=paid&fields=id,total_price,discount_codes,cancelled_at&created_at_min=${encodeURIComponent(desde + "T00:00:00-0300")}&created_at_max=${encodeURIComponent(hasta + "T23:59:59-0300")}`;
      let safety = 0, falloShp = false;
      while (url && safety < 12) {
        safety++;
        try {
          const r = await fetch(url, { headers: shHeaders, signal: AbortSignal.timeout(15000) });
          if (!r.ok) { falloShp = true; break; }
          const d = await r.json();
          for (const o of (d.orders || [])) {
            if (o.cancelled_at) continue;
            for (const c of (o.discount_codes || [])) {
              if ((c.code || "").toUpperCase().trim() !== code) continue;
              usos++; ventas += parseFloat(o.total_price || 0); descuento += parseFloat(c.amount || 0);
            }
          }
          const lk = r.headers.get("Link") || "";
          const nx = lk.match(/<([^>]+)>;\s*rel="next"/);
          url = nx ? nx[1] : null;
        } catch (_) { falloShp = true; break; }
      }
      // Igual que la rama TN: nunca responder (ni cachear) ceros falsos
      if (falloShp) return res.status(503).json({ error: "La tienda no respondió en este momento — tocá Actualizar en unos segundos." });
    }
    const pct = Number(link.comisionPct) || 0;
    const neto = (ventas - descuento) * (1 - (Number(link.mpComision) || 0) / 100);
    const resp = {
      ok: true, code, influencer: link.influencer || "",
      periodo: { desde, hasta },
      usos, ventas: Math.round(ventas), descuento: Math.round(descuento),
      neto: Math.round(neto), comisionPct: pct, comision: Math.round(neto * (pct / 100)),
    };
    if (_dbg) return res.status(200).json({ ...(await conPct(resp)), _debug: _dbg }); // sin cachear
    try { await cacheRef.set({ ts: Date.now(), resp }); } catch (_) {}
    return res.status(200).json(await conPct(resp));
  }

  // ── Recompra: carga del historial de clientes (cron cada 10 min, 19/oct/2026) ──────────────────
  // Por cuenta, UN mes por pasada, de atrás para adelante desde el mes actual hasta 12 meses: pide el
  // snapshot de ventas de ese mes a /api/stock (mismo origen que el Dashboard) y suma al índice las
  // primeras compras. users/{uid}.clientesIdxDesde = mes más viejo cargado; clientesIdxCompleto al llegar.
  if (action === 'recompra_backfill') {
    if (!guardCron(req, res)) return;
    try {
      const db = initAdmin(); const t0 = Date.now(); const out = { cuentas: 0, meses: 0, errores: 0, completas: 0 };
      const hoyAr = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Argentina/Buenos_Aires", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
      const mesMenos = (ym, n) => { const [y, m] = ym.split("-").map(Number); const d = new Date(Date.UTC(y, m - 1 - n, 1)); return d.toISOString().slice(0, 7); };
      const limite = mesMenos(hoyAr.slice(0, 7), 12);
      const us = await db.collection("users").select("stores", "clientesIdxDesde", "clientesIdxCompleto", "demo", "deleted").limit(800).get();
      const pend = us.docs.filter(d => { const x = d.data(); if (x.clientesIdxCompleto || x.deleted || esDemo(x)) return false; return (x.stores || []).some(st => ["tiendanube", "shopify", "mercadolibre"].includes(st.type)); })
        .sort((a, b) => String(b.data().clientesIdxDesde || "9999").localeCompare(String(a.data().clientesIdxDesde || "9999"))); // las que menos llevan, primero
      for (const d of pend) {
        if (Date.now() - t0 > 20000) break; // un mes en vivo puede tardar 15-50 s: no se encadenan muchos
        const x = d.data(); const desde = x.clientesIdxDesde || hoyAr.slice(0, 7); const mes = mesMenos(desde, 1);
        out.cuentas++;
        // Shopify sin read_all_orders (permiso protegido, ya no se pide desde el 26/oct/2026): la API solo da los
        // últimos 60 días, así que no se recorren meses que vendrían vacíos.
        const shSinHistoria = (x.stores || []).some(st => st.type === "shopify" && Array.isArray(st.scopes) && st.scopes.length > 0 && !st.scopes.includes("read_all_orders")) && !(x.stores || []).some(st => st.type === "tiendanube" || st.type === "mercadolibre");
        const limiteCuenta = shSinHistoria ? mesMenos(hoyAr.slice(0, 7), 2) : limite;
        if (mes < limiteCuenta) { await d.ref.set({ clientesIdxCompleto: true }, { merge: true }); out.completas++; continue; }
        try {
          const [y, m] = mes.split("-").map(Number); const ult = new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
          const u = new URL(`https://${req.headers.host}/api/stock`); u.searchParams.set("uid", d.id); u.searchParams.set("action", "products"); u.searchParams.set("date_from", `${mes}-01`); u.searchParams.set("date_to", ult);
          const r = await fetch(u.toString(), { headers: { host: req.headers.host, Authorization: `Bearer ${process.env.CRON_SECRET || ""}` }, signal: AbortSignal.timeout(60000) });
          if (!r.ok) throw new Error(`stock HTTP ${r.status}`);
          const raw = await r.json(); if (raw?.error) throw new Error(String(raw.error));
          const ventas = recompraVentas(raw);
          if (ventas.length) {
            const col = d.ref.collection("clientes_idx");
            const snaps = await db.getAll(...RECOMPRA_SHARDS.map(sh => col.doc(sh)));
            const idx = {}; snaps.forEach(sn => { if (sn.exists) Object.assign(idx, sn.data().m || {}); });
            const nuevas = recompraNuevas(ventas, idx);
            if (Object.keys(nuevas).length) { const porShard = {}; for (const [h, v] of Object.entries(nuevas)) { const sh = "s" + h[0]; (porShard[sh] = porShard[sh] || {})[h] = v; } const b = db.batch(); for (const [sh, mm] of Object.entries(porShard)) b.set(col.doc(sh), { m: mm }, { merge: true }); await b.commit(); }
          }
          await d.ref.set({ clientesIdxDesde: mes }, { merge: true }); out.meses++;
        } catch (e) { out.errores++; console.warn(`[recompra_backfill] ${d.id} ${mes}:`, e.message); }
      }
      return res.json({ ok: true, ...out, pendientes: pend.length });
    } catch (e) { return res.status(500).json({ error: e.message }); }
  }

  if (action === 'warm_margenes') {
    if (!guardCron(req, res)) return;
  } else if (!isCronRequest(req)) {
    if (!uid) return res.status(401).json({ error: "uid requerido" });
    // Sección exigida a los miembros de equipo según la acción: las métricas
    // del Dashboard son "margenes", los cupones "canjes", el resto "envios".
    const _seccion = (action === 'daily_metrics') ? 'margenes'
      : (action === 'coupons' || action === 'cupon_link' || action === 'crear_cupon' || action === 'cancelar_canje') ? 'canjes'
      : 'envios';
    if (!(await guardUid(req, res, uid, _seccion))) return;
  }

  // Cache 60s para los tabs de listado. `fresh=1` (botón Sincronizar) lo saltea.
  const _cacheableTabs = ['total', 'cobrar', 'empaquetar', 'enviar'];
  const _fresh = req.query.fresh === '1' || req.query.fresh === 'true';
  const _cacheKey = (!action && !q && uid && _cacheableTabs.includes(tab))
    ? `${uid}|${tab}|${_countOnly ? '1' : ''}|${req.query.quick || ''}`
    : null;
  if (_cacheKey && !_fresh) {
    const hit = tabCacheGet(_cacheKey);
    if (hit) {
      res.setHeader('X-Growith-Cache', 'hit');
      return res.status(200).json(hit);
    }
  }
  if (_cacheKey) {
    const _origJson = res.json.bind(res);
    res.json = (body) => {
      if (res.statusCode === 200 && Array.isArray(body)) tabCacheSet(_cacheKey, body);
      return _origJson(body);
    };
  }

  // ── Rendimiento: financial dashboard (antiguo /api/rendimiento) ──────────
  if (action === 'daily_metrics') {
    if (!uid) return res.status(400).json({ error: "Falta uid" });
    try {
      const db = initAdmin();
      const days = parseInt(req.query.days) || 30;
      // Día actual en zona Argentina (UTC-3) — alinea con api/stock.js (argTodayParts)
      // para que el rango no se corra de día (antes se calculaba en UTC y stock.js
      // lo reinterpretaba como AR, desalineando el revenue vs el tab Análisis).
      const argToday = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Argentina/Buenos_Aires", year:"numeric", month:"2-digit", day:"2-digit" }).format(new Date());
      const addDays = (ymd, n) => { const [y,m,d]=ymd.split("-").map(Number); return new Date(Date.UTC(y,m-1,d)+n*86400000).toISOString().slice(0,10); };
      const until = req.query.date_to || argToday;
      const since = req.query.date_from || addDays(argToday, -(days-1));
      const span = Math.round((Date.parse(until+"T00:00:00Z") - Date.parse(since+"T00:00:00Z"))/86400000); // nº de días - 1
      const prevUntil = addDays(since, -1);
      const prevSince = addDays(prevUntil, -span);
      // ── Capa de caché estilo Escalafy ──
      // El cálculo en vivo tarda 30-50s (TN rate-limitada + Meta + ML + MP): eso
      // NO puede estar en el camino del render. El dashboard pide primero
      // `cache=only` (respuesta guardada en Firestore, ~300ms) y pinta al
      // instante; después revalida en vivo de fondo. Un cron (warm_margenes,
      // cada 5 min) mantiene la caché fresca para que lo "instantáneo" también
      // sea reciente.
      const cacheKey = req.query.date_from ? `${since}_${until}` : `d${days}`;
      const cacheRef = db.collection("users").doc(uid).collection("margenes_cache").doc(cacheKey);
      const userSnap = await db.collection("users").doc(uid).get();
      const userData = userSnap.data() || {};
      const stores = userData.stores || [];
      // Cachés por venta (cargos de Tienda Nube, pagos de MP y referencias
      // orden → pago) en docs aparte, como TEXTO JSON (una sola entrada de
      // índice). Antes eran mapas dentro de users/{uid}: crecían con cada venta
      // y Firestore indexa cada subcampo, hasta que el doc pasó el límite de
      // 40.000 entradas de índice y CUALQUIER escritura en el usuario fallaba
      // ("too many index entries for entity", Soluna 15/dic/2026 al guardar
      // costos). Si el doc todavía tiene los mapas viejos, se mudan y se borran.
      const cachesM = await cachesMargenes(db, uid, userData);
      // Tienda DEMO: ventas ficticias (las arma /api/stock), comisión exacta de
      // cada venta y pauta determinística — nada sale a TN/ML/MP/Meta/Google/TikTok.
      const demoMode = esDemo(userData);
      const metaAccountsSnap = await db.collection("users").doc(uid).collection("meta_accounts").get();
      // Huella de integraciones del momento del cálculo. Si después se conecta
      // (o cambia) una tienda / ML / Meta / Google, la caché de ese rango deja
      // de valer: antes un mes cerrado calculado con la mitad de las fuentes
      // quedaba "guardado para siempre" como si fuera la verdad.
      const fp = [
        ...stores.map(s => `${s.type}:${s.storeId || s.shop || s.user_id || s.id || ""}`).sort(),
        `meta:${metaAccountsSnap.docs.filter(d => (d.data() || {}).access_token).length}`,
        `gads:${userData.googleAds?.refresh_token ? 1 : 0}`,
        `tt:${userData.tiktokAds?.access_token ? (userData.tiktokAds.advertisers || []).length : 0}`,
        // 24/9/2026: conversión de monedas ≠ ARS/USD a dólares — invalida las cachés
        // calculadas cuando esas cuentas se sumaban como si fueran USD.
        "fx:1",
        // 30/9/2026: detalle de Mercado Pago por venta (cuotas, financiación, origen del cargo)
        "mpi:1",
        // 7/oct/2026: percepciones y retenciones de Mercado Libre por pago
        "mlret:1",
        // 14/nov/2026: el aviso de Meta distingue "ninguna cuenta se leyó" de "falló una de varias"
        "metap:1",
        // 20/nov/2026: gasto de Meta por cuenta publicitaria en el desglose
        "metacta:1",
        // 16/dic/2026: pauta de Meta por producto asignada anuncio por anuncio (link / nombre de campaña)
        // 27/dic/2026: lo que no es de un producto queda aparte (no se reparte)
        "adsp:2",
        // 3/nov/2026: Shopify reparte la venta por lo cobrado en cada línea (2x1 de un producto)
        ...(stores.some(s => s.type === "shopify") ? ["lpv:1"] : []),
        // 26/oct/2026: el fulfillment propio ya no se suma a las ventas de ML Full (solo invalida a quien lo usa)
        ...(parseFloat(userData.margenesEnvioCfg?.fulfillment) > 0 ? ["mlfull:1"] : []),
        // Demo: cada cambio de las ventas ficticias sube demo.version → caché inválida
        ...(demoMode ? [`demo:${userData.demo?.version || 0}`] : []),
      ].join("|");
      const hoyArg = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Argentina/Buenos_Aires" }).format(new Date());
      const rangoCerrado = !!req.query.date_from && until < hoyArg;
      if (req.query.cache === "only") {
        // Registrar el rango en el warmer APENAS se detecta el miss (antes se
        // registraba recién al final del cálculo exitoso): así el cron
        // warm_margenes (cada 5 min) calienta este rango aunque el primer
        // intento en vivo timeoutee y nunca llegue a escribir la caché.
        // lastWarm en época 0 lo pone al frente de la cola del warmer.
        const registrarMiss = async () => {
          try {
            await db.collection("system_warm_margenes").doc(warmDocId(uid, cacheKey)).set({
              uid, key: cacheKey,
              days: req.query.date_from ? null : days,
              date_from: req.query.date_from || null, date_to: req.query.date_to || null,
              lastAccess: new Date().toISOString(),
              lastWarm: new Date(0).toISOString(),
            }, { merge: true });
          } catch(e) { console.error("margenes warm miss set error:", e.message); }
        };
        const cs = await cacheRef.get();
        if (!cs.exists) { await registrarMiss(); return res.json({ noCache: true }); }
        const cd = cs.data() || {};
        try {
          const body = JSON.parse(cd.body || "{}");
          // Caché inválida: huella de integraciones distinta, o rango cerrado
          // sin huella (motor viejo) o con 0 órdenes (se calculó cuando la
          // tienda todavía no tenía fuentes) → recalcular en vivo.
          const fpStale = body.fp !== undefined ? body.fp !== fp : rangoCerrado;
          const vacio = rangoCerrado && !((body.totals || {}).orders > 0);
          if (fpStale || vacio) { await registrarMiss(); return res.json({ noCache: true, stale: fpStale ? "integraciones" : "sin_ordenes" }); }
          body.cachedAt = cd.cachedAt || null;
          return res.json(body);
        } catch(_) { await registrarMiss(); return res.json({ noCache: true }); }
      }
      // Con varios ML conectados: qué cuenta se usa para leer los pagos de MP
      // (comisiones de Shopify) y cuál para importar las ventas de ML. Vacío =
      // primera cuenta (comportamiento de siempre con 1 solo ML).
      const mpStoreAcc  = (userData.stores || []).find(s => s.type === "mercadopago");
      const mlMpAcc     = String(userData.margenesMlMp || "") || (mpStoreAcc ? String(mpStoreAcc.userId) : null);
      const mlVentasAcc = String(userData.margenesMlVentas || "") || null;
      // El OAuth guarda type "mercadolibre" (integrations.js) — el chequeo viejo
      // por "meli" nunca matcheaba y Mercado Ads automático quedaba siempre en 0.
      const hasML = stores.some(s => s.type === "mercadolibre" || s.type === "meli");
      async function fetchStock(from, to) {
        // Sin catch silencioso: si la fuente de ventas falla, es MUCHO mejor
        // devolver un error explícito ("reintentá") que un dashboard con
        // facturación parcial que parece real. Con datos parciales el mismo
        // rango devolvía $39M/$64M/$12M en llamadas consecutivas.
        const stockUrl = new URL(`https://${req.headers.host}/api/stock`);
        stockUrl.searchParams.set("uid", uid); stockUrl.searchParams.set("action", "products");
        stockUrl.searchParams.set("date_from", from); stockUrl.searchParams.set("date_to", to);
        stockUrl.searchParams.set("catalogo", "cache"); // catálogo guardado de hasta 24 h (solo nombra las ventas)
        // /api/stock exige auth: este subrequest es server→server, así que va
        // con el CRON_SECRET (que stock.js acepta vía isCronRequest). El uid ya
        // fue validado contra el token del usuario en el gate de arriba.
        const stockHeaders = { host: req.headers.host, Authorization: `Bearer ${process.env.CRON_SECRET || ''}` };
        // Primero la caché del snapshot de stock (misma clave from_to que usa
        // stock.js): un rango CERRADO (until < hoy AR — el período previo de
        // cualquier rango siempre lo está) es inmutable, la caché sirve sin
        // importar su edad; un rango que incluye hoy solo si tiene <10 min.
        // Sin caché válida → cálculo en vivo como siempre. Esto le saca 15-50s
        // ×2 períodos al camino crítico de daily_metrics.
        let j = null, jcFallback = null;
        try {
          const cacheUrl = new URL(stockUrl); cacheUrl.searchParams.set("cache", "only");
          // Es un atajo: si tarda, no vale la pena esperarlo — se calcula en vivo.
          const rc = await fetch(cacheUrl.toString(), { headers: stockHeaders, signal: AbortSignal.timeout(12000) });
          if (rc.ok) {
            const jc = await rc.json();
            // Con Shopify, una caché sin lineasV no trae lo cobrado por línea: se recalcula (3/nov/2026), pero
            // solo si el rango está dentro de los 60 días que Shopify devuelve sin read_all_orders (más viejo,
            // la caché es lo único que hay y queda con el reparto viejo).
            const desde58 = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Argentina/Buenos_Aires" }).format(new Date(Date.now() - 58 * 86400000));
            const shSinLineas = stores.some(s => s.type === "shopify") && !(jc.lineasV >= 1) && String(from).slice(0, 10) >= desde58;
            if (!jc.noCache && !jc.error && jc.daily_revenue) {
              jcFallback = jc; // último snapshot completo — plan B si TN/ML no responden
              const rangoCerrado = String(to) < argToday;
              const edadMs = jc.cachedAt ? (Date.now() - Date.parse(jc.cachedAt)) : Infinity;
              // Un rango cerrado solo es inmutable si el snapshot se ESCRIBIÓ después
              // de la medianoche AR que cierra el rango. Un snapshot guardado mientras
              // el día seguía en curso (ej. mirando "Hoy" a las 19:00 → clave
              // 2026-08-09_2026-08-09) congelaba un conteo parcial para siempre: al
              // día siguiente "Ayer" mostraba 21 ventas cuando TN tenía 31.
              const cerradoCompleto = rangoCerrado && jc.cachedAt
                && Date.parse(jc.cachedAt) >= Date.parse(`${String(to).slice(0,10)}T23:59:59-03:00`);
              // fresh=1 (botón Actualizar): saltea TODA la caché — la del día actual
              // (para ver ventas al segundo) Y la de rangos cerrados. Antes los rangos
              // cerrados se servían de caché aun con fresh, pero una DEVOLUCIÓN de ML
              // cae días después de la venta (cuando el día ya cerró) y tiene que
              // BORRAR la venta original de su día → el rango cerrado NO es realmente
              // inmutable. Al recalcular en vivo se reescribe el snapshot corregido,
              // así los loads siguientes (sin fresh) vuelven a ser rápidos y ya sin la
              // venta devuelta. La navegación normal (sin fresh) mantiene el caché.
              if (!_fresh && !shSinLineas && (cerradoCompleto || (isFinite(edadMs) && edadMs < 10 * 60000))) j = jc;
            }
          }
        } catch (_) { /* la caché es un atajo — si falla, se calcula en vivo */ }
        if (!j) {
          // TN/ML lentos a ráfagas (timeout de 45s en stock → 504): si el cálculo
          // en vivo falla y hay un snapshot COMPLETO previo, mejor servir ese
          // marcando su edad (la UI avisa) que tirar TODO el dashboard con 500.
          // Datos PARCIALES siguen prohibidos — el fallback es un snapshot íntegro.
          let jr = null, failMsg = null;
          try {
            // TIMEOUT OBLIGATORIO. orders.js y stock.js tienen maxDuration 90s
            // CADA UNO, pero orders espera a stock DENTRO de sus propios 90: sin
            // tope, un stock lento consume todo el presupuesto y Vercel mata a
            // orders antes de que pueda responder. El resultado que veía el
            // usuario era el snapshot viejo con el cartel amarillo en cada
            // "Actualizar". Con 55s queda margen para responder algo útil.
            const r = await fetch(stockUrl.toString(), { headers: stockHeaders, signal: AbortSignal.timeout(55000) });
            if (!r.ok) {
              // El motivo real que da /api/stock (conexión vencida, límite de la tienda, error de la plataforma).
              let det = null; try { det = (await r.json())?.error || null; } catch (_) {}
              failMsg = det ? (/^Error interno/.test(det) ? `No se pudieron traer las ventas: ${det.replace(/^Error interno:\s*/, "")}` : det)
                : `No se pudieron traer las ventas (HTTP ${r.status}). Reintentá en unos segundos.`;
              console.error(`[daily_metrics] ${uid} stock HTTP ${r.status}:`, det);
            }
            else { jr = await r.json(); if (jr.error) { failMsg = `Ventas: ${jr.error}`; jr = null; } }
          } catch (e) {
            failMsg = (e?.name === "TimeoutError" || e?.name === "AbortError")
              ? "Tu tienda tardó más de 55 segundos en responder. Reintentá en un minuto."
              : "No se pudieron traer las ventas (red). Reintentá en unos segundos.";
          }
          if (jr) j = jr;
          else if (jcFallback) { j = jcFallback; j._degradado = jcFallback.cachedAt || "sin fecha"; j._degradadoMotivo = failMsg || null; }
          else throw new Error(failMsg || "No se pudieron traer las ventas.");
        }
        // Combinar TN/Shopify + Mercado Libre (ML viene aparte en ml_data),
        // igual que el tab Análisis del front (mergeDaily). Antes se ignoraba ML
        // → facturación incompleta en el tab Márgenes.
        const dailyRevenue = { ...(j.daily_revenue||{}) };
        const dailyOrders  = { ...(j.daily_orders||{}) };
        const mlRev = j.ml_data?.daily_revenue || {};
        const mlOrd = j.ml_data?.daily_orders  || {};
        for (const [day,v] of Object.entries(mlRev)) dailyRevenue[day] = (dailyRevenue[day]||0) + (v||0);
        for (const [day,v] of Object.entries(mlOrd)) dailyOrders[day]  = (dailyOrders[day]||0)  + (v||0);
        return { dailyRevenue, dailyOrders, raw: j, degradado: j._degradado || null, degradadoMotivo: j._degradadoMotivo || null };
      }
      // Comisión REAL de Mercado Pago en ventas que NO son ML (Shopify/TN vía MP
      // Checkout). Con el token de ML se consultan los pagos de MP y se suma el
      // fee_details de los pagos de tienda (external_reference alfanumérico tipo
      // rXXX = receipt_id de la transacción Shopify). Se excluyen: ML (ref
      // numérica, ya contada en sale_fee), cashback, INSTORE, y no aprobados.
      let mpTokenOk = false;
      // Con Recurrentes vinculado (users/{uid}.recurrentes), la comisión EXACTA de cada
      // cobro de suscripción viene de su API por payment_id y pisa/completa el cruce con
      // MP: sirve aunque la tienda no tenga MP conectado acá. Nunca rompe el cálculo.
      const MP_COMM_VACIO = { fee:0, rev:0, feeByRef:{}, feeByPayId:{}, appByPayId:{} };
      async function fetchMPCommission(sinceYmd, untilYmd) {
        // Red de contención final: la comisión de MP es un AJUSTE sobre los
        // costos, no la fuente de la facturación. Que falle tiene que degradar
        // la precisión del margen, nunca tumbar el Dashboard entero (que es lo
        // que venía pasando: un error acá dejaba al usuario con el snapshot
        // viejo y el cartel naranja en cada "Actualizar").
        try { return await fetchMPCommissionInner(sinceYmd, untilYmd); }
        catch (e) { console.warn("[mp-comision] falló, sigo sin ella:", e?.message || e); return MP_COMM_VACIO; }
      }
      async function fetchMPCommissionInner(sinceYmd, untilYmd) {
        const base = await fetchMPCommissionBase(sinceYmd, untilYmd);
        if (demoMode) return base;
        // Recurrentes es un EXTRA (la comisión real de MP de cada cobro
        // recurrente). Import DINÁMICO y dentro de try: el estático arrastra
        // integrations.js entero —que a su vez trae andreani, shopify-rates,
        // tiktok y drive— y si cualquiera de esos falla al cargar, el símbolo
        // queda undefined y REVIENTA TODO EL DASHBOARD con
        // "recurrentesFeesByPayId is not defined". Ningún extra puede tumbar el
        // cálculo principal: si algo falla, se sigue con la comisión base, que
        // es exactamente lo que había antes de integrar Recurrentes.
        let rec = {};
        if (userData?.recurrentes?.connected && userData?.recurrentes?.api_key) {
          try {
            const mod = await import("./integrations.js");
            if (typeof mod.recurrentesFeesByPayId === "function") {
              rec = (await mod.recurrentesFeesByPayId(userData, sinceYmd, untilYmd)) || {};
            }
          } catch (e) { console.warn("[recurrentes] comisiones:", e?.message || e); }
        }
        if (!Object.keys(rec).length) return base;
        return { ...base, feeByRef: base.feeByRef || {}, feeByPayId: { ...(base.feeByPayId || {}), ...rec }, appByPayId: base.appByPayId || {}, recurrentesFees: Object.keys(rec).length };
      }
      // Cargo que paga el VENDEDOR en un pago de MP: fee_details que no paga el
      // comprador; si viene vacío, charges_details (formato nuevo) cobrados al
      // collector; y si no hay nada pero neto = bruto, es un 0 confirmado.
      // Devuelve f (null = no se pudo saber), c (cuotas) y fin (financiación del vendedor).
      function mpFeeDePago(p) {
        const fds = (p.fee_details||[]).filter(fd => fd.fee_payer !== "payer");
        let f = null, fin = 0;
        if (fds.length) {
          f = fds.reduce((a,fd)=>a+(parseFloat(fd.amount)||0),0);
          fin = fds.filter(fd=>fd.type==="financing_fee").reduce((a,fd)=>a+(parseFloat(fd.amount)||0),0);
        } else {
          const chs = (p.charges_details||[]).filter(c => String(c?.accounts?.from||"").toLowerCase()==="collector" && /fee/i.test(String(c.type||"")));
          if (chs.length) {
            f = chs.reduce((a,c)=>a+(parseFloat(c?.amounts?.original)||0),0);
            fin = chs.filter(c=>/financ/i.test(String(c.name||""))).reduce((a,c)=>a+(parseFloat(c?.amounts?.original)||0),0);
          } else {
            const neto = parseFloat(p.transaction_details?.net_received_amount), bruto = parseFloat(p.transaction_amount);
            if (isFinite(neto) && isFinite(bruto) && bruto > 0 && Math.abs(neto - bruto) < 0.01) f = 0;
          }
        }
        return { f: f == null ? null : +f.toFixed(2), c: parseInt(p.installments)||1, fin: +fin.toFixed(2) };
      }
      // Percepciones / retenciones impositivas (IIBB, IVA, Ganancias) que MP le
      // descuenta al VENDEDOR en un cobro: charges_details de tipo "tax" cobrados
      // al collector, netos de lo devuelto. No se usa taxes_amount (impuestos del
      // comprador). Es lo que el cliente ve como "percepciones" en la liquidación.
      function mlTaxDePago(p) {
        const chs = (p.charges_details||[]).filter(c => String(c?.type||"").toLowerCase()==="tax" && String(c?.accounts?.from||"collector").toLowerCase()==="collector");
        return +chs.reduce((a,c)=>a+Math.max(0,(parseFloat(c?.amounts?.original)||0)-(parseFloat(c?.amounts?.refunded)||0)),0).toFixed(2);
      }
      async function fetchMPCommissionBase(sinceYmd, untilYmd, acc = mlMpAcc) {
        try {
          if (demoMode) return { fee:0, rev:0, feeByRef:{}, feeByPayId:{}, appByPayId:{} }; // demo: la comisión viene en cada venta (saleFee)
          if (acc === "__none__") return { fee:0, rev:0, feeByRef:{} }; // ninguna cuenta lee MP
          const tok = await getValidMLToken(db, uid, acc); // cuenta de MP (Shopify) o de ventas ML (retenciones)
          if (!tok?.accessToken) return { fee:0, rev:0 };
          if (acc === mlMpAcc) mpTokenOk = true;
          const begin = `${sinceYmd}T00:00:00.000-03:00`, end = `${untilYmd}T23:59:59.999-03:00`;
          let fee = 0, rev = 0, offset = 0; const feeByRef = {}; const feeByPayId = {}; const appByPayId = {};
          // Detalle por pago para auditar: cuotas y costo de financiación que paga
          // el VENDEDOR (cuotas sin interés). c = cuotas, fin = financiación.
          const infoByPayId = {};
          // Percepciones/retenciones por ORDEN de Mercado Libre (p.order.type === "mercadolibre").
          const retByMlOrder = {}; let retencionesML = 0;
          // Cashflow real de MP: profit ≠ caja. money_release_date dice cuándo MP
          // libera cada pago (0-18 días). Se acumula el NETO recibido (post fees)
          // liberado vs retenido, sobre TODOS los pagos aprobados de la cuenta en
          // el rango (tienda + ML). También: costo de financiación en cuotas
          // (fee_details type financing_fee) y retenciones impositivas que MP
          // aplica en la liquidación (taxes/charges) — informativas, para que el
          // usuario verifique que su % de impuestos las contempla.
          let liberado = 0, retenido = 0, financingFee = 0, retenciones = 0;
          const ahora = new Date().toISOString();
          for (let i=0; i<25; i++) {
            const url = `https://api.mercadopago.com/v1/payments/search?sort=date_created&criteria=desc&range=date_created&begin_date=${encodeURIComponent(begin)}&end_date=${encodeURIComponent(end)}&limit=100&offset=${offset}`;
            const r = await fetch(url, { headers: { Authorization: `Bearer ${tok.accessToken}` } });
            if (!r.ok) break;
            const j = await r.json();
            const results = j.results || [];
            for (const p of results) {
              const ref = String(p.external_reference || "");
              const esRegular = p.status==="approved" && p.operation_type==="regular_payment";
              // Índice por payment_id (TODOS los aprobados, incluidas suscripciones
              // recurring_payment): las órdenes de Recurrentes guardan su mp_payment_id
              // y no matchean por external_reference, así que se cruzan por ID directo.
              if (p.status==="approved") {
                const fx = mpFeeDePago(p);
                // fee 0 CONFIRMADO (neto = bruto: promoción sin comisión) también
                // cuenta como real — antes caía al 7,61 % estimado.
                if (fx.f != null) feeByPayId[String(p.id)] = fx.f;
                infoByPayId[String(p.id)] = { c: fx.c, fin: fx.fin };
                // application_fee = comisión del MARKETPLACE (Tienda Nube) cobrada
                // vía MP: es comisión de plataforma, no de pago.
                const fApp = (p.fee_details||[]).filter(fd=>fd.type==="application_fee" && fd.fee_payer!=="payer").reduce((s,fd)=>s+(parseFloat(fd.amount)||0),0);
                if (fApp>0) appByPayId[String(p.id)] = fApp;
                if (String(p.order?.type||"").toLowerCase()==="mercadolibre" && p.order?.id != null) {
                  const taxV = mlTaxDePago(p);
                  if (taxV > 0) { const k = String(p.order.id); retByMlOrder[k] = +((retByMlOrder[k]||0) + taxV).toFixed(2); retencionesML += taxV; }
                }
              }
              if (esRegular && !/^cashback|^INSTORE/i.test(ref)) {
                const neto = parseFloat(p.transaction_details?.net_received_amount);
                const monto = isFinite(neto) && neto>0 ? neto : (parseFloat(p.transaction_amount)||0);
                const rel = p.money_release_date ? String(p.money_release_date) : null;
                if (rel && rel > ahora) retenido += monto; else liberado += monto;
                financingFee += (p.fee_details||[]).filter(fd=>fd.type==="financing_fee").reduce((s,fd)=>s+(parseFloat(fd.amount)||0),0);
                retenciones  += (p.charges_details||[]).filter(c=>String(c.type||"").toLowerCase()==="tax").reduce((s,c)=>s+(parseFloat(c?.amounts?.original)||0),0)
                              + (parseFloat(p.taxes_amount)||0);
              }
              if (esRegular && /[a-zA-Z]/.test(ref) && !/^cashback|^INSTORE/i.test(ref)) {
                // Solo los fees que paga el VENDEDOR (collector). Excluimos el
                // financing_fee de cuotas que paga el COMPRADOR (fee_payer "payer") —
                // sino la comisión se dispara (ej: $57.920 cuando el cargo real de MP
                // fue $7.185 porque las cuotas las financia el cliente).
                const f = (p.fee_details||[]).filter(fd=>fd.fee_payer!=="payer").reduce((s,fd)=>s+(parseFloat(fd.amount)||0),0);
                fee += f;
                rev += parseFloat(p.transaction_amount)||0; // revenue cobrado por MP (para no doble-contar el % en estas ventas)
                feeByRef[ref] = (feeByRef[ref]||0) + f; // comisión real de MP por receipt_id (= external_reference)
              }
            }
            offset += results.length;
            if (results.length < 100 || offset >= (j.paging?.total||0)) break;
          }
          return { fee, rev, feeByRef, feeByPayId, appByPayId, infoByPayId, retByMlOrder, retencionesML:+retencionesML.toFixed(2), cashflow:{ liberado:+liberado.toFixed(2), retenido:+retenido.toFixed(2) }, financingFee:+financingFee.toFixed(2), retenciones:+retenciones.toFixed(2) };
        } catch(_) { return { fee:0, rev:0, feeByRef:{}, feeByPayId:{} }; }
      }
      // Solo exige token: fetchMetaAll descubre las cuentas publicitarias vía
      // /me/adaccounts, así que no necesita ad_account_id pre-elegido. (Antes el
      // filtro exigía ad_account_id y una reconexión que lo borraba dejaba el
      // Ad Spend en $0 aunque el token estuviera perfecto.)
      const metaAccounts = metaAccountsSnap.docs.map(d => d.data()).filter(a => a.access_token);
      const metaErr = {};
      // Suma el gasto de TODAS las cuentas publicitarias que el token puede ver
      // (CP5, CP7, etc.) — las descubre con /me/adaccounts, así no hay que
      // agregar cada CP a mano en la app. Antes usaba solo metaAccounts[0], por
      // eso daba Ad Spend $0 al cambiar de CP.
      // Si tenés VARIAS tiendas en la misma app, elegís en Costos qué cuenta de
      // Meta es la de ESTA tienda (margenesMetaAdAccount) → el margen usa SOLO ese
      // ad spend, no la suma de todas. Sin elegir, suma todas (como antes).
      // Puede ser una LISTA de cuentas elegidas (multi-selección). Fallback al
      // campo viejo (single) y, si no hay nada, suma todas.
      const metaAccChosenList = (Array.isArray(userData.margenesMetaAdAccounts) ? userData.margenesMetaAdAccounts : (userData.margenesMetaAdAccount ? [userData.margenesMetaAdAccount] : []))
        .map(x => String(x||"").trim()).filter(Boolean);
      // Cotización para convertir cuentas de Meta que facturan en USD — Meta
      // devuelve "spend" en la moneda PROPIA de cada ad account, no en ARS.
      // Sumar cuentas ARS + USD sin convertir sub-representa brutalmente el
      // gasto real (ej. USD 35.000 sumados como si fueran $35.000 ARS, ~1300x
      // menos de lo real). Se usa el dólar HISTÓRICO de cada día del período
      // (default: cripto, el más común para pautar) en vez de una cotización
      // única — así el gasto de una semana atrás no se recalcula con el dólar
      // de hoy cada vez que se mueve. Config propia (margenesDolarAds),
      // independiente del dólar de Costos Adicionales.
      const CASA_POR_TIPO = { oficial:"oficial", blue:"blue", mep:"bolsa", cripto:"cripto" };
      const dolarAdsCfg = userData.margenesDolarAds || {};
      const dolarAdsTipo = dolarAdsCfg.tipo || "cripto";
      // El "ajuste/cometa" del dólar de Ads: si no se configuró uno propio (0 o
      // vacío), HEREDA el ajuste del dólar de Costos Adicionales. Así la cometa que
      // el usuario carga arriba (ej. +2%) también se le suma al gasto de Ads —
      // "el dólar del día + la cometa" — sin tener que repetirla. Un ajuste propio
      // en el panel de Ads (≠ 0) siempre gana sobre el heredado.
      const costosAjustePct = parseFloat((userData.margenesDolar||{}).ajuste)||0;
      const adsAjustePropio = parseFloat(dolarAdsCfg.ajuste);
      const dolarAdsAjuste = ((isFinite(adsAjustePropio) && adsAjustePropio!==0 ? adsAjustePropio : costosAjustePct)||0)/100;
      const dolarAdsManual = (parseFloat(dolarAdsCfg.valor)||0) * (1 + dolarAdsAjuste);
      const dolarAdsHistProm = dolarAdsTipo !== "manual" && CASA_POR_TIPO[dolarAdsTipo]
        ? fetchDolarHistorico(CASA_POR_TIPO[dolarAdsTipo])
        : Promise.resolve(null);
      // Fallback si la serie histórica no está disponible (API caída, red, etc.):
      // valor manual de Ads → cotización de Costos → nunca dejar el Ad Spend en $0
      // por un problema de datos externos.
      const dolarCostosBase = parseFloat((userData.margenesDolar||{}).valor)||0;
      const dolarCostosEf = dolarCostosBase * (1 + costosAjustePct/100);
      // Fallback = dólar de Costos base × (1 + ajuste efectivo de Ads). Se parte del
      // valor BASE (no del efectivo) para no aplicar la cometa dos veces cuando el
      // ajuste de Ads se hereda del de Costos.
      const dolarAdsFallback = dolarAdsManual > 0 ? dolarAdsManual : (dolarCostosBase > 0 ? dolarCostosBase * (1 + dolarAdsAjuste) : 0);
      let dolarAdsHistDias = -1; // diagnóstico: cuántos días tiene la serie (-1 = no aplica)
      // Desglose del Ad Spend del período ACTUAL (para el panel "cómo se compone
      // la inversión" del dashboard): gasto original por moneda según Meta,
      // convertido a ARS, cotización promedio usada y días sin cotización.
      const adsBd = { porMoneda:{}, convertido:0, sinCotiz:0, rateSum:0, rateDias:0, feeMonto:0, fx:{}, porCuenta:[] };
      // Tabla de monedas → USD, se pide una sola vez por request y solo si hace falta.
      let _fxProm = null; const fxPorUsd = () => (_fxProm || (_fxProm = fetchFxPorUsd()));
      // Fee adicional POR CUENTA de Meta (recargo tarjeta/agencia). margenesMetaAdFees
      // = { adAccountId: % }. Migración: si no hay % por cuenta, se usa el fee global
      // legacy (margenesDolar.feeAdSpend) para TODAS las cuentas — así nadie pierde su %.
      const metaFees = (userData.margenesMetaAdFees && typeof userData.margenesMetaAdFees==="object" && !Array.isArray(userData.margenesMetaAdFees)) ? userData.margenesMetaAdFees : {};
      const metaDesde = (userData.margenesMetaAdDesde && typeof userData.margenesMetaAdDesde==="object") ? userData.margenesMetaAdDesde : {};
      const legacyMetaFeePct = parseFloat(userData.margenesDolar?.feeAdSpend)||0;
      const metaFeeFor = (accId) => { const bare=String(accId).replace(/^act_/,""); const v = (metaFees[bare]!=null)?metaFees[bare]:(metaFees["act_"+bare]!=null?metaFees["act_"+bare]:null); return ((v!=null?parseFloat(v):legacyMetaFeePct)||0)/100; };
      // Tienda DEMO: gasto de Meta ficticio día por día (ARS), con la MISMA forma
      // que fetchMetaAll — nunca se llama a Meta con las cuentas de mentira.
      function metaDemo(s, u, bdCollect) {
        const out = {};
        for (let d = s; d <= u; d = addDays(d, 1)) {
          const spend = gastoAdsDemo(d, "meta");
          const impressions = Math.round(spend / 4.2); // CPM ≈ $4.200
          const purchaseVal = Math.round(spend * 2.9);
          out[d] = { spend, impressions, clicks: Math.round(impressions * 0.013), reach: Math.round(impressions * 0.68), purchases: Math.round(purchaseVal / 42000), purchaseVal };
          if (bdCollect) { bdCollect.porMoneda.ARS = (bdCollect.porMoneda.ARS || 0) + spend; bdCollect.convertido += spend; }
        }
        return out;
      }
      let metaAdsCurr = [], metaAdsOk = true, metaAdsErr = null; // gasto de Meta por anuncio del período actual (en ARS)
      async function fetchMetaAll(s, u, eRef, bdCollect) {
        if (demoMode) return metaDemo(s, u, bdCollect);
        if (!metaAccounts.length) return {};
        const token = metaAccounts[0].access_token;
        let accounts = []; // [{id, currency}]
        if (metaAccChosenList.length) {
          accounts = metaAccChosenList.map(id => ({ id: id.startsWith("act_") ? id : "act_" + id, currency: null }));
          // Necesitamos la moneda de cada una para convertir — se resuelve abajo si falta.
        } else {
          try {
            const acc = await metaGet("me/adaccounts", { fields: "account_id,name,currency", limit: "100" }, token);
            accounts = (acc.data||[]).map(a => ({ id: "act_" + a.account_id, currency: a.currency || null, nombre: a.name || null }));
          } catch(e) { console.error("Meta adaccounts list error:", e.message); }
          if (!accounts.length) accounts = metaAccounts.map(a => ({ id: a.ad_account_id, currency: null })).filter(a => a.id);
        }
        // Si vino sin moneda (lista elegida a mano o fallback), la resolvemos 1x c/u.
        const sinMoneda = accounts.filter(a => !a.currency);
        if (sinMoneda.length) {
          await Promise.all(sinMoneda.map(async a => {
            try { const info = await metaGet(a.id, { fields: "currency,name" }, token); a.currency = info.currency || "ARS"; if (info.name) a.nombre = info.name; }
            catch (_) { a.currency = "ARS"; }
          }));
        }
        const histMap = await dolarAdsHistProm;
        dolarAdsHistDias = histMap ? histMap.size : -1;
        const fxMeta = accounts.some(a => a.currency && !["ARS", "USD"].includes(String(a.currency).toUpperCase())) ? await fxPorUsd() : null;
        const arr = await Promise.all(accounts.map(async a => {
          // Solo el período actual (bdCollect): gasto por anuncio para asignarlo a productos.
          const adsProm = bdCollect ? Promise.race([fetchMetaAdsDia(token, a.id, s, u), new Promise((_, rej) => setTimeout(() => rej(new Error("tiempo")), 15000))]).catch(e => { metaAdsErr = String(e?.message || e).slice(0, 160); return null; }) : null;
          const bd = await fetchMetaDailySpend({ access_token: token, ad_account_id: a.id, nombre: a.nombre }, s, u, eRef);
          const origDia = {}; for (const [f, v] of Object.entries(bd)) origDia[f] = v.spend || 0;
          // Cuenta activada después (margenesMetaAdDesde): se ignora el gasto anterior a la activación.
          { const dsd = metaDesde[String(a.id).replace(/^act_/,"")]; if (dsd) for (const f of Object.keys(bd)) if (f < dsd) delete bd[f]; }
          const curCode = String(a.currency || "ARS").toUpperCase();
          const origCuenta = Object.values(bd).reduce((t, v) => t + (v.spend || 0), 0); // gasto en la moneda de la cuenta, antes de convertir
          if (a.currency && a.currency !== "ARS") {
            // Moneda que no es USD ni ARS (COP, MXN, EUR…): primero a USD.
            const fxUnid = curCode === "USD" ? 1 : (fxMeta && parseFloat(fxMeta[curCode]) > 0 ? parseFloat(fxMeta[curCode]) : null);
            if (fxUnid && curCode !== "USD" && bdCollect) bdCollect.fx[curCode] = fxUnid;
            for (const [fecha, v] of Object.entries(bd)) {
              if (!fxUnid) { if (bdCollect) { bdCollect.sinCotiz++; bdCollect.porMoneda[curCode] = (bdCollect.porMoneda[curCode]||0) + (v.spend||0); } delete bd[fecha]; continue; }
              // UN SOLO DÓLAR OPERATIVO: el usuario compra USDT siempre en el mismo
              // lugar, así que el gasto en USD se pasa a ARS con la MISMA cotización
              // efectiva de Costos ($ del día + cometa) que todo lo demás del
              // dashboard. Solo si no hay dólar de Costos configurado se cae al
              // histórico día por día del dólar de Ads (o su manual/fallback), para
              // no dejar el Ad Spend en $0 por falta de config.
              let rate = dolarCostosEf > 0 ? dolarCostosEf : null;
              if (rate == null) {
                if (dolarAdsTipo === "manual") rate = dolarAdsManual > 0 ? dolarAdsManual : null;
                else { const base = histMap ? dolarDeFecha(histMap, fecha) : null; rate = base != null ? base * (1 + dolarAdsAjuste) : null; }
                if (!rate && dolarAdsFallback > 0) rate = dolarAdsFallback;
              }
              if (!rate) { if (bdCollect) bdCollect.sinCotiz++; delete bd[fecha]; continue; } // sin NINGUNA cotización: se excluye, no se suma mal
              const orig = v.spend||0, origUsd = orig / fxUnid;
              if (bdCollect) {
                bdCollect.porMoneda[curCode] = (bdCollect.porMoneda[curCode]||0) + orig;
                bdCollect.convertido += origUsd * rate;
                bdCollect.rateSum += rate; bdCollect.rateDias++;
              }
              v.spend = origUsd * rate;
              v.purchaseVal = (v.purchaseVal||0) / fxUnid * rate;
            }
          } else if (bdCollect) {
            for (const v of Object.values(bd)) {
              bdCollect.porMoneda.ARS = (bdCollect.porMoneda.ARS||0) + (v.spend||0);
              bdCollect.convertido += v.spend||0;
            }
          }
          // Fee adicional POR CUENTA sobre el spend ya convertido a ARS. Se hornea
          // acá; el feeAd global queda en 0 para no duplicar.
          const accFee = metaFeeFor(a.id);
          if (accFee) for (const v of Object.values(bd)) { const add=(v.spend||0)*accFee; if(bdCollect) bdCollect.feeMonto += add; v.spend=(v.spend||0)+add; }
          // Gasto por cuenta publicitaria (para el desglose del Dashboard): original en su moneda y lo que suma en ARS con fee.
          if (adsProm) {
            const ads = await adsProm;
            if (ads) for (const r of ads) { const o = origDia[r.f], v = bd[r.f]; if (!(o > 0) || !v) continue; metaAdsCurr.push({ ...r, ars: r.spend * (v.spend || 0) / o }); }
            else metaAdsOk = false;
          }
          if (bdCollect) bdCollect.porCuenta.push({ id: a.id, nombre: a.nombre || a.id, moneda: curCode, orig: +origCuenta.toFixed(2), ars: +Object.values(bd).reduce((t, v) => t + (v.spend || 0), 0).toFixed(2), feePct: +(accFee * 100).toFixed(2) });
          return bd;
        }));
        const merged = {};
        for (const bd of arr) for (const [d,v] of Object.entries(bd)) {
          const m = merged[d] || (merged[d] = { spend:0, impressions:0, clicks:0, reach:0, purchases:0, purchaseVal:0 });
          m.spend+=v.spend||0; m.impressions+=v.impressions||0; m.clicks+=v.clicks||0; m.reach+=v.reach||0; m.purchases+=v.purchases||0; m.purchaseVal+=v.purchaseVal||0;
        }
        return merged;
      }
      // Techo duro para toda la carga: metaGet() no tiene timeout propio (fetch
      // nativo sin AbortController) y puede colgarse sin límite si Meta responde
      // lento. Sin este freno, la función entera se cuelga hasta que Vercel la
      // mata en seco (0 bytes al cliente) en vez de devolver un error claro.
      // Mercado Ads y Google Ads (×2 períodos) no dependen de nada de la fase
      // anterior: van dentro del MISMO Promise.all en vez de una segunda tanda
      // secuencial. Ambas funciones (declaradas más abajo — hoisting) atrapan
      // sus errores y devuelven null → el dashboard sale sin ese gasto, igual
      // que antes.
      const _tFuentes = Date.now();
      const mlAdsDebug = {};
      let gadsDiag = null; // por qué Google Ads no devolvió gasto (se muestra como aviso en el Dashboard)
      let ttDiag = null;   // ídem TikTok Ads
      const gadsAttr = {}; // conversiones/valor atribuidos por Google, por rango: {"since_until": {conv, convValue}}
      const [curr, prev, metaCurr, metaPrev, mpCommCurr, mpCommPrev, mlAdsAutoCurr, mlAdsAutoPrev, gAdsAutoCurr, gAdsAutoPrev, ttAutoCurr, ttAutoPrev] = await Promise.race([
        Promise.all([
          fetchStock(since, until), fetchStock(prevSince, prevUntil),
          fetchMetaAll(since, until, metaErr, adsBd), fetchMetaAll(prevSince, prevUntil),
          fetchMPCommission(since, until), fetchMPCommission(prevSince, prevUntil),
          fetchMlAdsSpend(since, until, mlAdsDebug), fetchMlAdsSpend(prevSince, prevUntil),
          fetchGoogleAdsAuto(since, until), fetchGoogleAdsAuto(prevSince, prevUntil),
          fetchTiktokAdsAuto(since, until), fetchTiktokAdsAuto(prevSince, prevUntil),
        ]),
        new Promise((_, rej) => setTimeout(() => rej(new Error("Tiempo agotado trayendo métricas (55s) — la tienda, Meta o Mercado Libre están respondiendo muy lento. Reintentá en unos segundos.")), 55000)),
      ]);
      // Percepciones/retenciones de Mercado Libre: salen de los pagos de la cuenta
      // de VENTAS de ML. Si es la misma cuenta que lee MP ya vienen en mpComm; si
      // no, una lectura aparte con el token de ventas. Nunca rompe el cálculo.
      async function fetchMlRetenciones(sinceYmd, untilYmd, mpComm) {
        const vacio = { retByMlOrder:{}, retencionesML:0 };
        try {
          if (demoMode || !hasML) return vacio;
          const vAcc = mlVentasAcc || null;
          if (vAcc === "__none__") return vacio;
          if (!vAcc || vAcc === String(mlMpAcc||"")) return { retByMlOrder: mpComm?.retByMlOrder||{}, retencionesML: mpComm?.retencionesML||0 };
          const r = await fetchMPCommissionBase(sinceYmd, untilYmd, vAcc);
          return { retByMlOrder: r?.retByMlOrder||{}, retencionesML: r?.retencionesML||0 };
        } catch (e) { console.warn("[ml-retenciones]", e?.message||e); return vacio; }
      }
      const [mlRetCurr, mlRetPrev] = await Promise.all([fetchMlRetenciones(since, until, mpCommCurr), fetchMlRetenciones(prevSince, prevUntil, mpCommPrev)]);
      // Presupuesto de tiempo para los detalles por venta (28/nov/2026, "cada período nuevo tarda 1 minuto"):
      // los cargos reales de cada venta (Tienda Nube, envíos de ML, pagos de Shopify) se consultan de a una y
      // quedan guardados para siempre. En un período que nunca se miró eran cientos de consultas en fila ANTES
      // de responder. Ahora, pasado el presupuesto, se responde con lo que ya se sabe (las ventas que faltan van
      // con la tarifa de respaldo, como siempre) y el resto lo completan la revalidación de fondo y el cron.
      const _tEnr = Date.now();
      const _enrMs = req.query.warm === "1" ? 30000 : 7000;
      const sinTiempo = () => Date.now() - _tEnr > _enrMs;
      let enrParcial = false;
      const _ms = { fuentes: _tEnr - _tFuentes };
      // commission=0: las filas se re-derivan después con el motor real
      // (alinearRowsExacto) — el % legacy quedó eliminado.
      let rows = buildRendRows(since, until, curr.dailyRevenue, curr.dailyOrders, metaCurr, 0);
      let prevRows = buildRendRows(prevSince, prevUntil, prev.dailyRevenue, prev.dailyOrders, metaPrev, 0);
      let totals = computeRendTotals(rows); let prevTotals = computeRendTotals(prevRows);

      // ── Capas de costo configuradas en Márgenes → margen real estilo Escalafy ──
      const cogsMap   = userData.margenesCogs && typeof userData.margenesCogs==="object" && !Array.isArray(userData.margenesCogs) ? userData.margenesCogs : {};
      // COGS por producto/variante. Formatos soportados (retrocompatibles):
      //   • número / string       → $ fijo (siempre)
      //   • { t:"pct", v }         → % del precio de venta (siempre)
      //   • { hist:[{desde,hasta?,v,t}] } → HISTORIAL por fecha: cada tramo vale
      //     entre `desde` y `hasta` (YYYY-MM-DD). Si `hasta` está vacío el tramo
      //     corre hasta el próximo cambio (o hasta hoy si es el último). Una venta
      //     toma el costo que regía SU fecha (los proveedores cambian precio).
      //   • [ {desde,hasta?,v,t}, ... ] → mismo historial en forma de array pelado.
      // `fecha` (YYYY-MM-DD de la orden) elige el tramo. Sin fecha → el más nuevo.
      const cogsCosto = (entry, price, fecha) => {
        if (entry == null) return 0;
        const val = (t, v) => { const p = parseFloat(v); if (!isFinite(p)) return 0; return t === "pct" ? (parseFloat(price)||0)*(p/100) : p; };
        const hist = Array.isArray(entry) ? entry : (entry && Array.isArray(entry.hist) ? entry.hist : null);
        if (hist) {
          const sorted = hist.filter(h => h && h.v != null && String(h.v).trim() !== "").sort((a,b)=>String(a.desde||"").localeCompare(String(b.desde||"")));
          if (!sorted.length) return 0;
          let chosen = null;
          if (fecha) {
            for (const h of sorted) {
              if (String(h.desde||"") <= fecha) {
                // `hasta` explícito vencido → este tramo ya no aplica a esa fecha.
                if (h.hasta && String(h.hasta) < fecha) continue;
                chosen = h;
              } else break;
            }
            if (!chosen) chosen = sorted[0]; // antes del 1er tramo (o en un hueco) → el más viejo
          } else chosen = sorted[sorted.length-1]; // sin fecha → el vigente (más nuevo)
          return val(chosen.t, chosen.v);
        }
        if (typeof entry === "object") return val(entry.t, entry.v);
        const n = parseFloat(entry); return isFinite(n) ? n : 0;
      };
      // Resolver de key CANÓNICA por catálogo: mapea el item de una orden a la key
      // actual de su variante por variant_id (estable ante rename/cambio de SKU) y,
      // si no, por SKU. Así ventas viejas y nuevas de la misma variante se unifican.
      // Producto REAL de cada item (por variant_id). Un mismo SKU puede estar en dos
      // productos (anteojo suelto y kit): ahí la fila por producto lleva el pid en la
      // key, si no el kit y el anteojo se mezclaban en una sola fila con un solo nombre.
      const _catCache = new WeakMap();
      const catalogoDe = (raw) => {
        if (!raw) return { byVid: {}, porSku: {}, compartido: () => false };
        if (_catCache.has(raw)) return _catCache.get(raw);
        const byVid = {}, porSku = {}, skuPids = {};
        for (const p of (raw.products||[])) for (const v of (p.variants||[])) {
          const pid = String(p.id), e = { pid, p, v };
          if (!byVid[String(v.id)]) byVid[String(v.id)] = e;
          if (v.sku) { if (!porSku[v.sku]) porSku[v.sku] = e; (skuPids[v.sku] = skuPids[v.sku] || new Set()).add(pid); }
        }
        const c = { byVid, porSku, compartido: sku => (skuPids[sku]?.size || 0) > 1 };
        _catCache.set(raw, c);
        return c;
      };
      const makeKeyResolver = (raw) => {
        const byVid = {}, bySku = {};
        for (const p of (raw?.products||[])) for (const v of (p.variants||[])) {
          const canon = v.sku || String(v.id);
          if (byVid[String(v.id)] == null) byVid[String(v.id)] = canon;
          if (v.sku && bySku[v.sku] == null) bySku[v.sku] = canon;
        }
        return (it) => (it.vid != null && byVid[String(it.vid)]) || bySku[it.key] || it.key;
      };
      // ── Índice de costos por CUALQUIER identificador ──────────────────────
      // El costo puede quedar cargado bajo el SKU o bajo el variant_id, y la venta
      // puede traer como key el SKU o el variant_id (según si tenía SKU al momento
      // de la orden). Antes se buscaba SOLO por la key canónica → si no coincidían
      // exactamente, COGS 0. Ahora se indexa por SKU y variant_id (normalizados,
      // sin espacios de más) apuntando al MISMO costo, y la venta lo encuentra por
      // cualquiera de los dos. Las publicaciones de ML ("ml:id") entran igual.
      const _norm = s => String(s == null ? "" : s).trim();
      const _costIdxCache = new WeakMap();
      const costIndexOf = (raw) => {
        if (!raw) return {};
        if (_costIdxCache.has(raw)) return _costIdxCache.get(raw);
        const idx = {};
        for (const [k, entry] of Object.entries(cogsMap)) { if (entry != null) idx[_norm(k)] = entry; }
        for (const p of (raw?.products || [])) for (const v of (p.variants || [])) {
          const sku = _norm(v.sku), vid = _norm(v.id);
          const entry = (sku && idx[sku] != null) ? idx[sku] : (vid && idx[vid] != null ? idx[vid] : null);
          if (entry == null) continue;
          if (sku && idx[sku] == null) idx[sku] = entry;
          if (vid && idx[vid] == null) idx[vid] = entry;
        }
        _costIdxCache.set(raw, idx);
        return idx;
      };
      const costEntryOf = (idx, it) => {
        const kk = _norm(it.key);
        if (kk && idx[kk] != null) return idx[kk];
        if (it.vid != null) { const vv = _norm(it.vid); if (vv && idx[vv] != null) return idx[vv]; }
        return null;
      };
      // COGS total POR ORDEN (fecha-aware) separado por canal. Antes se calculaba
      // unidades_vendidas_del_período × costo_actual — eso ignora los cambios de
      // costo por fecha. Ahora se recorre orden por orden y cada una toma el costo
      // que regía su día. Con costos SIN historial da idéntico al método viejo.
      const _cogsCache = new WeakMap();
      const cogsPorCanal = (raw) => {
        if (!raw) return { tienda: 0, ml: 0 };
        if (_cogsCache.has(raw)) return _cogsCache.get(raw);
        const rk = makeKeyResolver(raw);
        const idx = costIndexOf(raw);
        const priceByKey = {};
        for (const p of (raw?.products||[])) for (const v of (p.variants||[])) { const k=v.sku||String(v.id); if (priceByKey[k]==null) priceByKey[k]=v.price; }
        const priceMl = {};
        for (const m of (raw?.ml_data?.ml_products||[])) priceMl["ml:"+m.id]=m.price;
        let tienda = 0, ml = 0;
        for (const o of (raw?.orders_detail||[])) {
          const f = String(o.fecha||"").slice(0,10);
          for (const it of (o.items||[])) { const c=cogsCosto(costEntryOf(idx, it), priceByKey[rk(it)], f); if (c>0) tienda += c*(it.qty||0); }
        }
        for (const o of (raw?.ml_data?.ml_orders_detail||[])) {
          if (o.refunded) continue;
          const f = String(o.fecha||"").slice(0,10);
          for (const it of (o.items||[])) { const c=cogsCosto(costEntryOf(idx, it), priceMl[it.key], f); if (c>0) ml += c*(it.qty||0); }
        }
        const res = { tienda, ml };
        _cogsCache.set(raw, res);
        return res;
      };
      const comCfg    = userData.margenesComisionesCfg || {};
      // Descontar del canal ML las percepciones/retenciones REALES de cada cobro
      // (opt-in: si el % de impuestos de ML ya las contempla, activarlo las duplicaría).
      const mlRetOn   = comCfg.mlRetencionesReales === true || comCfg.mlRetencionesReales === "1";
      const mlRetDeOrden = o => { const k = String(o?.id||""); return (mlRetCurr.retByMlOrder[k] ?? mlRetPrev.retByMlOrder[k] ?? 0) || 0; };
      const metodos   = comCfg.metodos && typeof comCfg.metodos==="object" ? comCfg.metodos : {};
      const envioProm = parseFloat(userData.margenesEnvioProm) || 0;
      // Config de envío v2: la tienda puede usar el costo REAL de cada orden
      // (shipping_cost_owner de TN) en vez del promedio; ML Flex puede tener su
      // propio costo por envío distinto del promedio de tienda.
      const envioCfg = userData.margenesEnvioCfg && typeof userData.margenesEnvioCfg==="object" ? userData.margenesEnvioCfg : {};
      const envioModoTienda = envioCfg.modoTienda === "orden" ? "orden" : "fijo";
      const envioMlFlex = (envioCfg.mlFlex!=null && envioCfg.mlFlex!=="" && isFinite(parseFloat(envioCfg.mlFlex))) ? parseFloat(envioCfg.mlFlex) : null;
      // Fulfillment: costo fijo por paquete despachado (lo que cobra el fulfillment
      // por orden). Se suma a la logística de CADA orden (tienda y ML).
      const fulfillFee = parseFloat(envioCfg.fulfillment) || 0;
      // La carga MANUAL de gasto de Mercado Ads y Google Ads se eliminó (19/09/2026):
      // las dos plataformas informan el gasto real por API. Los campos viejos
      // (margenesMlAds / margenesGoogleAds) siguen en Firestore pero YA NO SE LEEN,
      // para que un monto cargado hace meses no reaparezca como gasto fantasma
      // el día que la API no conteste.
      // ── Mercado Ads AUTOMÁTICO (Product Ads API) ──
      // Si la cuenta de ML tiene Product Ads, el gasto real del período se trae
      // solo: advertisers (Api-Version 1) → campaigns/search con metrics=cost
      // (Api-Version 2). Si la API falla o no hay campañas, rige el gasto manual
      // cargado por períodos (mlAdsPeriodo) — nunca se suman los dos.
      // dbg: colector de diagnóstico (solo el período actual lo pasa) — sin él
      // cada `return null` era invisible y "Ad Spend ML en $0" no se podía debuggear.
      async function fetchMlAdsSpend(sinceR, untilR, dbg) {
        const D = (step, extra) => { if (dbg) { dbg.step = step; Object.assign(dbg, extra||{}); } };
        try {
          if (demoMode) { D("demo"); return null; } // demo: sin Mercado Ads (rige la carga manual, si hay)
          if (!hasML) { D("sin_cuenta_ml"); return null; }
          const tokML = mlVentasAcc === "__none__" ? null : await getValidMLToken(db, uid, mlVentasAcc);
          if (!tokML?.accessToken) { D("sin_token"); return null; }
          let adv = _mlAdvCache.get(uid);
          if (!adv || Date.now() - adv.ts > 3600000) {
            const r = await fetch("https://api.mercadolibre.com/advertising/advertisers?product_id=PADS", { headers: { Authorization: `Bearer ${tokML.accessToken}`, "Api-Version": "1" } });
            if (!r.ok) { D("advertisers_http", { status: r.status, body: (await r.text().catch(()=>"")).slice(0,300) }); return null; }
            const j = await r.json();
            const a = (j.advertisers || [])[0];
            if (!a?.advertiser_id) { D("sin_advertiser", { body: JSON.stringify(j).slice(0,300) }); return null; }
            adv = { ts: Date.now(), id: a.advertiser_id, site: a.site_id || "MLA" };
            _mlAdvCache.set(uid, adv);
          }
          const url = `https://api.mercadolibre.com/marketplace/advertising/${adv.site}/advertisers/${adv.id}/product_ads/campaigns/search?limit=50&metrics=cost&metrics_summary=true&date_from=${sinceR}&date_to=${untilR}`;
          const r2 = await fetch(url, { headers: { Authorization: `Bearer ${tokML.accessToken}`, "Api-Version": "2" } });
          if (!r2.ok) { D("campaigns_http", { status: r2.status, advertiser: adv.id, site: adv.site, body: (await r2.text().catch(()=>"")).slice(0,300) }); return null; }
          const j2 = await r2.json();
          let cost = parseFloat(j2?.metrics_summary?.cost);
          if (!isFinite(cost)) cost = (j2.results || []).reduce((s, c) => s + (parseFloat(c?.metrics?.cost) || 0), 0);
          D("ok", { cost: isFinite(cost)?cost:null, campanias: (j2.results||[]).length });
          return isFinite(cost) && cost > 0 ? +cost.toFixed(2) : null;
        } catch (e) { D("exception", { error: String(e.message).slice(0,200) }); console.error("Mercado Ads spend error:", e.message); return null; }
      }
      const fijos     = Array.isArray(userData.margenesCostosFijos) ? userData.margenesCostosFijos : [];
      const dolarCfg  = userData.margenesDolar || {};
      const factExt   = Array.isArray(userData.margenesFactExterna) ? userData.margenesFactExterna : [];
      const fijosMensual = fijos.reduce((s,f)=>s+(parseFloat(f.monto)||0),0);
      // Costos variables = % de la facturación (ej: 2% a un growth partner).
      const costosVar = Array.isArray(userData.margenesCostosVar) ? userData.margenesCostosVar : [];
      const pctVar = costosVar.reduce((s,v)=>s+(parseFloat(v.pct)||0),0)/100;
      // ── Costos Adicionales v2 ──────────────────────────────────────────
      // Entradas: {nombre, categoria, tipo:"fijo"|"variable", moneda:"ARS"|"USD",
      // monto|pct, recurrente, desde, hasta, sumaAds}. Los fijos recurrentes se
      // prorratean por día (monto/30); los fijos por período reparten el monto en
      // sus días; los variables son % del revenue. USD se convierte con la
      // cotización (con su ajuste manual). sumaAds=true → va al Ad Spend, no a
      // Costos Adicionales (afecta ROAS/CPA como en Escalafy).
      // Conviven con los campos legacy margenesCostosFijos/Var hasta que el panel
      // los migre (al guardar el panel nuevo, los legacy quedan vacíos).
      const costosAdicList = Array.isArray(userData.margenesCostosAdic) ? userData.margenesCostosAdic : [];
      const dolarValorEf = (parseFloat(dolarCfg.valor)||0) * (1 + (parseFloat(dolarCfg.ajuste)||0)/100);
      function costosAdicPeriodo(sinceR, untilR, revenueR) {
        let gasto = 0, gastoAds = 0;
        for (const c of costosAdicList) {
          const enUsd = c.moneda === "USD";
          if (enUsd && !(dolarValorEf > 0)) continue; // sin cotización no hay conversión
          const conv = enUsd ? dolarValorEf : 1;
          if (c.tipo === "variable") {
            const p = parseFloat(c.pct) || 0;
            if (p <= 0) continue;
            if ((c.desde && c.desde > untilR) || (c.hasta && c.hasta < sinceR)) continue;
            const g = revenueR * (p/100);
            if (c.sumaAds) gastoAds += g; else gasto += g;
            continue;
          }
          const m = (parseFloat(c.monto) || 0) * conv;
          if (m <= 0) continue;
          const lo = (c.desde && c.desde > sinceR) ? c.desde : sinceR;
          const hi = (c.hasta && c.hasta < untilR) ? c.hasta : untilR;
          if (lo > hi) continue;
          const overlap = Math.round((new Date(hi) - new Date(lo)) / 86400000) + 1;
          if (overlap <= 0) continue;
          let g = 0;
          if (c.recurrente || !c.desde || !c.hasta) {
            g = (m/30) * overlap;        // mensual recurrente, prorrateado por día
          } else {
            const entryDays = Math.round((new Date(c.hasta) - new Date(c.desde)) / 86400000) + 1;
            if (entryDays <= 0) continue;
            g = (m/entryDays) * overlap; // monto único repartido en su período
          }
          if (c.sumaAds) gastoAds += g; else gasto += g;
        }
        return { gasto, gastoAds };
      }
      const pctImp    = (parseFloat(comCfg.impuestos)||0)/100;
      // Impuestos de ML separados de los de la tienda (fallback: mismo % de tienda).
      const pctImpML  = (comCfg.impuestosML!=null && comCfg.impuestosML!=="") ? (parseFloat(comCfg.impuestosML)||0)/100 : pctImp;
      const pctPlat   = (parseFloat(comCfg.shopify)||0)/100;
      const metPcts   = Object.values(metodos).map(m=>parseFloat(m.pct)||0).filter(x=>x>0);
      const pctPago   = metPcts.length ? (metPcts.reduce((a,b)=>a+b,0)/metPcts.length)/100 : 0;
      // Comisión de pago POR MÉTODO: cada venta usa la tasa de SU método real
      // (ej: transferencia 1,21%), no el promedio. metodos está keyed por nombre
      // de gateway (= o.pay). Match exacto y, si no, normalizado/parcial.
      const normPay = s => String(s||"").toLowerCase().replace(/[^a-z0-9]/g,"");
      const metodosNorm = {};
      for (const [k,v] of Object.entries(metodos)) { const p = parseFloat(v?.pct); if (isFinite(p) && p>0) metodosNorm[normPay(k)] = p/100; }
      // Comisión de Mercado Pago explícita (para órdenes MP sin fee real matcheado,
      // ej: todas las de TN). Sin configurar = 0 — el promedio de otros métodos
      // (transferencia, etc.) no representa a MP.
      // Sin cargo real (TN no lo informó / MP no conectado) y sin % cargado, se
      // ESTIMA con la tarifa publicada de MP para dinero al instante (6,29% +
      // IVA = 7,61%) en vez de contar $0 — y el Dashboard lo marca como estimado.
      const MP_PCT_ESTIMADO = 0.0761;
      const mpPctEstimado = !(parseFloat(comCfg.mpPct)>0);
      const mpPctCfg = mpPctEstimado ? MP_PCT_ESTIMADO : parseFloat(comCfg.mpPct)/100;
      const esMPPay = s => /mercadopago|mercadolibre/.test(normPay(s));
      function pctPagoFor(payStr) {
        const np = normPay(payStr);
        if (!np) return pctPago;
        if (metodosNorm[np] != null) return metodosNorm[np];
        for (const [k,v] of Object.entries(metodosNorm)) { if (k && (k.includes(np) || np.includes(k))) return v; }
        if (esMPPay(payStr)) return mpPctCfg;
        return pctPago;
      }
      // Impuesto por método de pago: sustituye el % de tienda para esas ventas
      // (ej: pagos personalizados/efectivo con otra carga impositiva).
      const metodosImpNorm = {};
      for (const [k,v] of Object.entries(metodos)) { if (v && v.imp!=null && v.imp!=="") { const ip = parseFloat(v.imp); if (isFinite(ip)) metodosImpNorm[normPay(k)] = ip/100; } }
      function impFor(payStr) {
        const np = normPay(payStr);
        if (!np) return pctImp;
        if (metodosImpNorm[np] != null) return metodosImpNorm[np];
        for (const [k,v] of Object.entries(metodosImpNorm)) { if (k && (k.includes(np) || np.includes(k))) return v; }
        return pctImp;
      }
      const feeAd     = 0; // el fee adicional ahora es POR CUENTA (horneado en fetchMetaAll)

      function aplicarCostos(tot, raw, sinceR, untilR, dias, mpComm, mlEnvio, mlAdsAuto, gAdsAuto, ttAuto, retMl = 0) {
        // COGS = costo por producto/variante, ORDEN por ORDEN (cada una toma el
        // costo vigente a su fecha; con costos sin historial = método viejo exacto).
        const _cg = cogsPorCanal(raw);
        const cogs = _cg.tienda + _cg.ml;
        const storeRev = Object.values(raw?.daily_revenue||{}).reduce((a,b)=>a+b,0);
        const factRows = factExt.filter(r => r.fecha && r.fecha>=sinceR && r.fecha<=untilR);
        const factExtTot = factRows.reduce((s,r)=>s+(parseFloat(r.monto)||0),0);
        const factExtOrd = factRows.reduce((s,r)=>s+(parseInt(r.ord)||0),0);
        const revenue   = (tot.revenue||0) + factExtTot;
        const ordersTot = (tot.orders||0) + factExtOrd;
        // Impuestos: % de tienda sobre (tienda + externa) y % propio de ML sobre
        // ML. Los métodos con impuesto propio sustituyen el % de tienda en SUS ventas.
        const mlRev = Object.values(raw?.ml_data?.daily_revenue||{}).reduce((a,b)=>a+b,0);
        let impuestos = Math.max(0, revenue - mlRev) * pctImp + mlRev * pctImpML + (mlRetOn ? (parseFloat(retMl)||0) : 0);
        for (const o of (raw?.orders_detail||[])) {
          const rate = impFor(o.pay);
          if (rate !== pctImp) impuestos += (parseFloat(o.revenue)||0) * (rate - pctImp);
        }
        // Comisión de plataforma = % configurado del store (Shopify/TN) + comisión
        // REAL de Mercado Libre (sale_fee de cada orden, ya incluye el pago de MP).
        const comML     = parseFloat(raw?.ml_data?.ml_commission)||0;
        const tnPlat    = tnPlatComm(raw);
        const comPlat   = storeRev * pctPlat + comML + tnPlat;
        // Comisión de pago = comisión REAL de MP (sus ventas) + % configurado SOLO
        // sobre las ventas que NO pasaron por MP (transferencia, etc.). Antes el %
        // se aplicaba a TODO el revenue y encima se sumaba MP → doble-conteo.
        const comPago   = parseFloat(mpComm)||0; // shopifyPayComm (solo esta tienda): ya sin la comisión del marketplace
        // Envío tienda: costo REAL por orden (si está el modo "orden" y hay detalle)
        // o promedio × órdenes. ML: Flex a su costo propio, Mercado Envíos al real.
        const storeOrders = Object.values(raw?.daily_orders||{}).reduce((a,b)=>a+b,0);
        const envioTienda = (envioModoTienda==="orden" && (raw?.orders_detail||[]).length)
          ? (raw.orders_detail||[]).reduce((s,o)=>s+(parseFloat(o.envioCosto)||0),0)
          : storeOrders * envioProm;
        // Fulfillment por paquete: se aplica a cada orden real (tienda + ML),
        // no a la facturación externa.
        const mlOrders  = Object.values(raw?.ml_data?.daily_orders||{}).reduce((a,b)=>a+b,0);
        const fulfill   = fulfillFee * (storeOrders + Math.max(0, mlOrders - mlFullN(raw)));
        const envio     = envioTienda + (parseFloat(mlEnvio)||0) + fulfill;
        // Costos adicionales: legacy (fijos mensuales + % variable) + lista v2.
        const adic      = costosAdicPeriodo(sinceR, untilR, revenue);
        const costosAdic= (dias>0 ? (fijosMensual/30)*dias : 0) + revenue*pctVar + adic.gasto;
        // Ad Spend general = Meta (con fee del dólar) + Mercado Ads manual prorrateado
        // + costos adicionales marcados como inversión publicitaria (sumaAds).
        const adSpendMeta = (tot.adSpend||0) * (1+feeAd);
        // Mercado Ads y Google Ads: SOLO el gasto real de la API. Si la API no
        // contesta el gasto queda en 0 y el front lo avisa (mlAdsFuente /
        // googleAdsFuente = "sin_datos"): preferimos un 0 visible a un número
        // viejo cargado a mano que nadie puede corregir.
        const adSpendMl     = (mlAdsAuto!=null) ? mlAdsAuto : 0;
        const adSpendGoogle = (gAdsAuto!=null) ? gAdsAuto : 0;
        // TikTok Ads: gasto REAL de la API (ya en ARS); sin conexión = 0.
        const adSpendTiktok = (ttAuto!=null) ? ttAuto : 0;
        const adSpendEf = adSpendMeta + adSpendMl + adSpendGoogle + adSpendTiktok + adic.gastoAds;
        const profit    = revenue - cogs - impuestos - comPlat - comPago - envio - costosAdic - adSpendEf;
        // Net Revenue = TODO descontado menos la pauta (contribución antes de ads).
        // Así la cascada es limpia: Revenue → Net Revenue → (− pauta) → Profit,
        // y True ROAS (netRevenue/adSpend) se lee directo: ≥1x = la pauta gana plata.
        const netRevenue= profit + adSpendEf;
        return { ...tot,
          revenue, orders: ordersTot, adSpend: adSpendEf, adSpendMeta: +adSpendMeta.toFixed(2), adSpendMl: +adSpendMl.toFixed(2), adSpendGoogle: +adSpendGoogle.toFixed(2), adSpendTiktok: +adSpendTiktok.toFixed(2), adSpendExtra: +adic.gastoAds.toFixed(2), netRevenue: +netRevenue.toFixed(2), profit: +profit.toFixed(2),
          costoProductos: +cogs.toFixed(2), impuestos: +impuestos.toFixed(2),
          comisionPlataforma: +comPlat.toFixed(2), comisionPago: +comPago.toFixed(2),
          costoEnvio: +envio.toFixed(2), fulfillment: +fulfill.toFixed(2), costosAdicionales: +costosAdic.toFixed(2),
          facturacionExterna: +factExtTot.toFixed(2), facturacionExternaOrd: factExtOrd,
          profitMargin: revenue>0 ? profit/revenue : 0,
          roas: adSpendEf>0 ? revenue/adSpendEf : 0,
          trueRoas: adSpendEf>0 ? netRevenue/adSpendEf : 0,
          cpa: ordersTot>0 ? adSpendEf/ordersTot : 0,
          aov: ordersTot>0 ? revenue/ordersTot : 0,
          aovNeto: ordersTot>0 ? netRevenue/ordersTot : 0,
          mer: revenue>0 ? adSpendEf/revenue : 0,
          // Break even REAL contando TODOS los costos (incluidos los fijos): es la
          // contribución antes de pauta = profit + adSpend. Si da negativo, el CPA
          // break even queda negativo a propósito: significa que perdés incluso con
          // CPA $0 (los costos ya superan al revenue) — es una señal válida.
          breakEvenRoas: (profit + adSpendEf)>0 ? revenue/(profit + adSpendEf) : 0,
          cpaBreakEven: ordersTot>0 ? (profit + adSpendEf)/ordersTot : 0,
        };
      }
      // ── Envío de ML: el COSTO REAL que ML le cobra al vendedor ──
      // Mercado Envíos: /shipments/{id}/costs → senders[].cost = lo que ML le
      // cobra al VENDEDOR de verdad: con los descuentos por reputación aplicados
      // y en $0 si el envío lo pagó el comprador. Antes usábamos
      // shipping_option.list_cost (tarifa plena) y el costo quedaba INFLADO
      // (ej: $3.1M vs ~$2.2M reales en un rango de 19 días). Fallback si /costs
      // falla: list_cost (mejor pasarse que $0). Flex (self_service, el vendedor
      // le paga al correo por fuera) → costo propio configurado.
      const mlLogi = {};
      // Diagnóstico del costo de envío ML: cuántos shipments resolvieron por cada
      // fuente + una respuesta cruda de /costs de muestra (para auditar campos).
      const mlEnvioDebug = { costsOk:0, costsFallback:0, flex:0, sumCost:0, sumSave:0, sample:null, cacheHits:0 };
      if (demoMode) {
        // Tienda DEMO: el costo de envío ML de cada venta ficticia, por el mismo
        // shippingId que arma mlOrderDemo (sin consultar /shipments de ML).
        try {
          const { ventas: ventasDemo } = await leerDemo(db, uid, prevSince, until);
          for (const v of ventasDemo) {
            if (v.canal !== "ml") continue;
            const sid = mlOrderDemo(v).shipping?.id;
            if (!sid) continue;
            mlLogi[sid] = { lt: null, cost: parseFloat(v.envioCosto) || 0 };
            mlEnvioDebug.costsOk++; mlEnvioDebug.sumCost += mlLogi[sid].cost;
          }
        } catch(_) {}
      }
      try {
        const tokML = (demoMode || mlVentasAcc === "__none__") ? null : await getValidMLToken(db, uid, mlVentasAcc); // cuenta de ventas ML
        if (tokML?.accessToken) {
          const allIds = [...new Set([
            ...(curr.raw?.ml_data?.ml_orders_detail||[]),
            ...(prev.raw?.ml_data?.ml_orders_detail||[]),
          ].map(o=>o.shippingId).filter(Boolean))].slice(0, 400);
          // Caché persistente: el costo de un envío YA DESPACHADO es inmutable —
          // se guarda {shippingId: {lt, cost}} en margenes_meta/ml_shipping_costs
          // (doc único) y los ids conocidos se saltan por completo (0 requests).
          const shipCostsRef = db.collection("users").doc(uid).collection("margenes_meta").doc("ml_shipping_costs");
          let shipCostsKnown = {};
          try { const scs = await shipCostsRef.get(); if (scs.exists) shipCostsKnown = (scs.data()||{}).map || {}; } catch(_) {}
          const nuevos = {};
          const ids = [];
          for (const id of allIds) {
            const k = shipCostsKnown[id];
            if (k && typeof k === "object" && isFinite(parseFloat(k.cost))) {
              mlLogi[id] = { lt: k.lt || null, cost: parseFloat(k.cost) || 0 };
              mlEnvioDebug.cacheHits++;
              if (mlLogi[id].lt === "self_service") mlEnvioDebug.flex++; else { mlEnvioDebug.costsOk++; mlEnvioDebug.sumCost += mlLogi[id].cost; }
            } else ids.push(id);
          }
          for (let i=0; i<ids.length; i+=20) {
            if (sinTiempo()) { enrParcial = true; break; }
            const rs = await Promise.all(ids.slice(i,i+20).map(async id => {
              try {
                // /shipments/{id} y /shipments/{id}/costs en PARALELO (antes iban
                // encadenados por item — el lote tardaba el doble). Para Flex la
                // respuesta de /costs no se usa; el costo extra es despreciable
                // frente a la mitad de latencia por lote.
                const [r, rc] = await Promise.all([
                  fetch(`https://api.mercadolibre.com/shipments/${id}`, { headers: { Authorization:`Bearer ${tokML.accessToken}` } }),
                  fetch(`https://api.mercadolibre.com/shipments/${id}/costs`, { headers: { Authorization:`Bearer ${tokML.accessToken}` } }).catch(()=>null),
                ]);
                if (!r.ok) return [id, null];
                const j = await r.json();
                const lt = j.logistic_type || null;
                let cost = parseFloat(j.shipping_option?.list_cost) || 0;
                if (lt === "self_service") { mlEnvioDebug.flex++; }
                else {
                  let ok = false;
                  try {
                    if (rc && rc.ok) {
                      const jc = await rc.json();
                      if (Array.isArray(jc.senders) && jc.senders.length) {
                        cost = jc.senders.reduce((s,x)=>s+(parseFloat(x.cost)||0),0);
                        mlEnvioDebug.sumCost += cost;
                        mlEnvioDebug.sumSave += jc.senders.reduce((s,x)=>s+(parseFloat(x.save)||0),0);
                        if (!mlEnvioDebug.sample) mlEnvioDebug.sample = JSON.stringify(jc).slice(0,900);
                        ok = true;
                      }
                    }
                  } catch(_) {}
                  if (ok) mlEnvioDebug.costsOk++; else mlEnvioDebug.costsFallback++;
                }
                // Solo se cachea lo inmutable: envíos ya despachados/entregados.
                // Un envío pendiente puede cambiar de costo hasta el despacho.
                if (/^(shipped|delivered|not_delivered)$/.test(String(j.status||""))) nuevos[id] = { lt, cost };
                return [id, { lt, cost }];
              } catch(_) { return [id, null]; }
            }));
            for (const [id,v] of rs) if (v) mlLogi[id] = v;
          }
          // Escritura best-effort al final. Cap del doc: con ~8000 entradas
          // (~400KB) deja de crecer — nunca acercarse al límite de 1MB/doc.
          if (Object.keys(nuevos).length && Object.keys(shipCostsKnown).length < 8000) {
            try { await shipCostsRef.set({ map: nuevos }, { merge: true }); } catch(_) {}
          }
        }
      } catch(_) {}
      const mlEnvioDe  = o => {
        // Venta devuelta/reembolsada: ML anula el cargo de envío en la facturación
        // ("Anulaciones de cargos") — no es un costo real, no se cuenta.
        if (o?.refunded) return 0;
        const s = mlLogi[o?.shippingId];
        if (!s) return 0;
        // Flex: costo propio configurado (fallback: promedio de tienda) · Mercado Envíos: costo real
        return s.lt === "self_service" ? (envioMlFlex!=null ? envioMlFlex : envioProm) : (s.cost || 0);
      };
      const mlEnvioTot = raw => (raw?.ml_data?.ml_orders_detail||[]).reduce((s,o)=>s+mlEnvioDe(o),0);
      // Fulfillment propio por paquete: NO va en las ventas de Mercado Libre FULL
      // (las arma y despacha el depósito de ML, que ya cobra lo suyo). Colecta,
      // Flex y Mercado Envíos despachados por el vendedor sí lo llevan.
      const esMlFull = o => mlLogi[o?.shippingId]?.lt === "fulfillment";
      const mlFulfillDe = o => esMlFull(o) ? 0 : fulfillFee;
      const mlFullN = raw => (raw?.ml_data?.ml_orders_detail||[]).filter(esMlFull).length;

      // ── Comisión REAL de MP por venta (Shopify) — matcheo por receipt_id ──
      // Se resuelve ANTES de los totales para que el agregado sume SOLO las ventas
      // de ESTA tienda (no el total del MP, que con MP compartido entre tiendas/ML
      // incluye pagos ajenos). Se cachea en Firestore; cada orden se consulta 1 vez.
      const feeByRef = mpCommCurr.feeByRef || {};
      const feeByRefPrev = mpCommPrev.feeByRef || {};
      // Fee real de MP por payment_id — para cruzar las órdenes de Recurrentes
      // (suscripciones) que guardan su mp_payment_id y no matchean por ref.
      const feeByPayId = mpCommCurr.feeByPayId || {};
      const appByPayId = mpCommCurr.appByPayId || {};
      const feeByPayIdPrev = mpCommPrev.feeByPayId || {};
      // Fee real de una orden: prioridad al fee exacto embebido (saleFee), después
      // el cruce por payment_id, después el cruce por ref. Null = usar el %.
      const realMpDe = (o, fbRef, fbPay) => {
        // Tienda DEMO: la comisión del medio de pago elegido viene EXACTA en la
        // venta (saleFee, puede ser 0 en transferencia) y cuenta como real.
        if ((demoMode || o._demo) && o.saleFee != null && isFinite(parseFloat(o.saleFee))) return parseFloat(o.saleFee);
        // Tienda Nube: cargo real de la pasarela leído de las transacciones de
        // la orden (merchant_charges) — sin conectar MP. Vale para MP, Pago
        // Nube, etc. Se cachea por orden en users/{uid}.margenesTnFees.
        // Tienda Nube: 1) pago REAL de MP por gateway_id (cuenta de cobro
        // conectada: una sola pasada, sin límite por orden); 2) cargo informado
        // por TN en la orden; 3) tarifa declarada por la app de pago.
        if (o.platform === "tiendanube") {
          // Pago real de MP menos la comisión del marketplace (va a Plataforma).
          if (o.mpPayId && fbPay && fbPay[o.mpPayId] != null) return Math.max(0, (parseFloat(fbPay[o.mpPayId]) || 0) - (parseFloat(appByPayId[o.mpPayId]) || 0));
          const c = tnFeeCache[o.id]; if (c && c.f != null) return Math.max(0, (parseFloat(c.f) || 0) - (parseFloat(c.c) || 0));
          const rf = tnRateFee(o); if (rf != null) return rf;
        }
        if (parseFloat(o.saleFee) > 0) return parseFloat(o.saleFee);
        // Suscripciones Recurrentes: payment_id explícito en la orden.
        { const f = payFeeDe(o.mpPayId, fbPay); if (f != null) return parseFloat(f) || 0; }
        // Ventas normales de MP: mpRefCache guarda el payment_id del receipt de la
        // transacción Shopify. Se prueba tanto el índice por payment_id (el que
        // matchea de verdad) como el de external_reference, en ese orden.
        const ref = mpRefCache[o.id];
        if (ref) {
          const f = payFeeDe(ref, fbPay); if (f != null) return parseFloat(f) || 0;
          if (fbRef && fbRef[ref] != null) return parseFloat(fbRef[ref]) || 0;
          if (feeByRef[ref] != null) return parseFloat(feeByRef[ref]) || 0;
          if (feeByRefPrev[ref] != null) return parseFloat(feeByRefPrev[ref]) || 0;
        }
        return null;
      };
      // Un pago puede haberse creado en el período vecino al de su orden (venta
      // al borde del rango, o pago aprobado pasada la medianoche): se busca en
      // el mapa pedido y después en los dos períodos leídos. Antes una venta así
      // caía al % de respaldo aunque su pago real estuviera leído.
      // Pagos consultados uno por uno en MP (los que el listado por fechas no
      // trajo): users/{uid}.margenesMpFees {payId: {f, c, fin, st, ts}}.
      const mpFeeCache = { ...cachesM.mp_fees };
      const payFeeDe = (id, fbPay) => {
        if (!id) return null; const k = String(id);
        if (fbPay && fbPay[k] != null) return fbPay[k];
        if (feeByPayId[k] != null) return feeByPayId[k];
        if (feeByPayIdPrev[k] != null) return feeByPayIdPrev[k];
        if (mpFeeCache[k] && mpFeeCache[k].f != null) return mpFeeCache[k].f;
        return null;
      };
      const infoByPayIdAll = { ...(mpCommPrev.infoByPayId || {}), ...(mpCommCurr.infoByPayId || {}) };
      const mpInfoDe = o => { const id = o.mpPayId || mpRefCache[o.id]; if (!id) return null; const k = String(id); return infoByPayIdAll[k] || (mpFeeCache[k] && mpFeeCache[k].f != null ? { c: mpFeeCache[k].c || 1, fin: mpFeeCache[k].fin || 0 } : null); };
      // Diagnóstico de las ventas de Shopify+MP que no cruzan (para el cartel de precisión).
      const shMpDiag = { sinRef: 0, consultados: 0, estados: {} };
      const mpRefCache = { ...cachesM.mp_refs };
      let shFeesMuestra = null;
      const shStoreRef = (userData.stores||[]).find(s => s.type==="shopify");
      if (shStoreRef && !demoMode) await ensureShopifyToken(db, uid, shStoreRef);
      if (!demoMode && shStoreRef?.shop && shStoreRef?.accessToken) {
        const tsPend = f => { const s=String(f||""); if(!s) return 0; const t=Date.parse(/(Z|[+-]\d{2}:?\d{2})$/.test(s)?s:s+"-03:00"); return isNaN(t)?0:t; };
        const pendAll = [...(curr.raw?.orders_detail||[]), ...(prev.raw?.orders_detail||[])]
          .filter(o => o.platform==="shopify" && /mercado[\s_-]*pago/i.test(o.pay||"") && !mpRefCache[o.id])
          .sort((a,b)=>tsPend(b.fecha)-tsPend(a.fecha));
        let changed = false;
        // El id del pago de MP puede venir en distintos campos del receipt según
        // la versión de la app de MP para Shopify.
        const refDeReceipt = (rc, auth) => rc.id || rc.payment_id || rc.mp_payment_id || rc.transaction_id || rc.paymentId || (auth && /^\d{6,}$/.test(String(auth)) ? auth : null) || null;
        // 1) GraphQL por lotes: 50 órdenes por consulta, hasta 400 por cálculo.
        // Antes solo se resolvían 40 órdenes por cálculo (límite de la API REST):
        // una tienda con volumen quedaba con la mayoría de sus ventas en el % de
        // respaldo durante días. Si GraphQL falla, sigue el camino REST de siempre.
        let gqlOk = false;
        try {
          const lote = pendAll.slice(0, 400);
          for (let i=0; i<lote.length; i+=50) {
            if (sinTiempo()) { enrParcial = true; break; }
            const ids = lote.slice(i,i+50).map(o => `gid://shopify/Order/${o.id}`);
            const r = await fetch(`https://${shStoreRef.shop}/admin/api/2026-07/graphql.json`, {
              method: "POST", headers: { "X-Shopify-Access-Token": shStoreRef.accessToken, "Content-Type": "application/json" },
              body: JSON.stringify({ query: "query($ids:[ID!]!){nodes(ids:$ids){... on Order{id transactions(first:10){kind status gateway authorizationCode receiptJson}}}}", variables: { ids } }),
              signal: AbortSignal.timeout(12000),
            });
            if (!r.ok) break;
            const j = await r.json();
            if (j.errors || !Array.isArray(j.data?.nodes)) { console.warn("[mp-refs] graphql:", JSON.stringify(j.errors||"sin nodes").slice(0,300)); break; }
            gqlOk = true;
            for (const n of j.data.nodes) {
              if (!n?.id) continue;
              const oid = String(n.id).split("/").pop();
              const ok = (n.transactions||[]).filter(t => /^(sale|capture)$/i.test(String(t.kind)) && /^success$/i.test(String(t.status)));
              const t = ok[ok.length-1]; if (!t) continue;
              let rc = t.receiptJson; if (typeof rc === "string") { try { rc = JSON.parse(rc); } catch(_) { rc = {}; } }
              const ref = refDeReceipt(rc && typeof rc==="object" ? rc : {}, t.authorizationCode);
              if (ref) { mpRefCache[oid] = String(ref); changed = true; }
            }
          }
        } catch (e) { console.warn("[mp-refs] graphql falló:", e?.message || e); }
        // 2) REST: lo que quedó sin resolver (y la muestra de diagnóstico).
        const pend = pendAll.filter(o => !mpRefCache[o.id]).slice(0, gqlOk ? 8 : 40);
        for (let i=0; i<pend.length; i+=8) {
          if (sinTiempo()) { enrParcial = true; break; }
          const rs = await Promise.all(pend.slice(i,i+8).map(async o => {
            try {
              const r = await fetch(`https://${shStoreRef.shop}/admin/api/2026-07/orders/${o.id}/transactions.json`, { headers: { "X-Shopify-Access-Token": shStoreRef.accessToken } });
              if (!r.ok) return [o.id, null];
              const j = await r.json();
              const ok = (j.transactions||[]).filter(t => t.kind==="sale" && t.status==="success");
              const t = ok[ok.length-1];
              // El id del pago de MP puede venir en distintos campos del receipt
              // según la versión de la app de MP para Shopify.
              const rc = t?.receipt || {};
              const ref = refDeReceipt(rc, t?.authorization);
              if (!ref && t && !shFeesMuestra) shFeesMuestra = { orden: o.nombre, gateway: t.gateway || "", kind: t.kind, status: t.status, authorization: t.authorization || null, receiptKeys: Object.keys(rc).slice(0, 15) };
              return [o.id, ref ? String(ref) : null];
            } catch(_) { return [o.id, null]; }
          }));
          for (const [id,ref] of rs) { if (ref) { mpRefCache[id] = ref; changed = true; } }
        }
        if (changed) {
          // Tope de tamaño: pasado cierto número se conservan solo las órdenes
          // de los períodos que se están mirando.
          let guardar = mpRefCache;
          if (Object.keys(mpRefCache).length > 6000) {
            const vivos = new Set([...(curr.raw?.orders_detail||[]), ...(prev.raw?.orders_detail||[])].map(o => String(o.id)));
            guardar = Object.fromEntries(Object.entries(mpRefCache).filter(([k]) => vivos.has(String(k))));
          }
          await guardarCacheMargenes(db, uid, "mp_refs", guardar);
        }
      }
      // ── Shopify + MP: pagos con referencia que el listado por fechas NO trajo ──
      // Pasa cuando el pago se creó fuera del rango leído, la cuenta tiene más
      // de 2.500 pagos en el período, o el pago está en otro estado. Se consulta
      // cada uno por id (GET /v1/payments/{id}), hasta 25 por cálculo, y el
      // resultado queda cacheado para siempre (un pago no cambia de comisión).
      if (!demoMode && mlMpAcc !== "__none__" && mpTokenOk) {
        try {
          const ordsMp = [...(curr.raw?.orders_detail||[]), ...(prev.raw?.orders_detail||[])].filter(o => o.platform==="shopify" && /mercado[\s_-]*pago/i.test(o.pay||""));
          shMpDiag.sinRef = ordsMp.filter(o => !mpRefCache[o.id]).length;
          const faltan = [...new Set(ordsMp.map(o => mpRefCache[o.id]).filter(Boolean).map(String).filter(k => payFeeDe(k, null) == null && !(mpFeeCache[k] && Date.now() - (mpFeeCache[k].ts||0) < 6*3600000)))].slice(0, 25);
          if (faltan.length) {
            const tokMp = await getValidMLToken(db, uid, mlMpAcc);
            if (tokMp?.accessToken) {
              let cambio = false;
              await Promise.all(faltan.map(async k => {
                try {
                  const r = await fetch(`https://api.mercadopago.com/v1/payments/${encodeURIComponent(k)}`, { headers: { Authorization: `Bearer ${tokMp.accessToken}` }, signal: AbortSignal.timeout(8000) });
                  shMpDiag.consultados++;
                  if (r.status === 404 || r.status === 403 || r.status === 401) { mpFeeCache[k] = { f: null, st: r.status === 404 ? "no_existe" : "otra_cuenta", ts: Date.now() }; cambio = true; return; }
                  if (!r.ok) return;
                  const p = await r.json();
                  const fx = mpFeeDePago(p);
                  const st = String(p.status || "");
                  // Aprobado (o acreditado/devuelto: la comisión existió): cargo real.
                  // Rechazado/cancelado/pendiente: no hay cargo que contar → 0 real.
                  const f = /^(approved|refunded|charged_back|in_mediation)$/.test(st) ? fx.f : (/^(rejected|cancelled|pending|in_process|authorized)$/.test(st) ? 0 : fx.f);
                  mpFeeCache[k] = { f, c: fx.c, fin: fx.fin, st, ts: Date.now() }; cambio = true;
                } catch(_) {}
              }));
              if (cambio) {
                for (const k of faltan) if (mpFeeCache[k]) shMpDiag.estados[mpFeeCache[k].st || "?"] = (shMpDiag.estados[mpFeeCache[k].st || "?"]||0) + 1;
                let guardar = mpFeeCache;
                if (Object.keys(guardar).length > 4000) { const vivos = new Set(ordsMp.map(o => String(mpRefCache[o.id]||""))); guardar = Object.fromEntries(Object.entries(mpFeeCache).filter(([k]) => vivos.has(k))); }
                await guardarCacheMargenes(db, uid, "mp_fees", guardar);
              }
            }
          }
        } catch (e) { console.warn("[mp-fees] consulta individual:", e?.message || e); }
      }
      // ── Tienda Nube: cargos REALES de pago por orden ──
      // GET /orders/{id}/transactions trae, por transacción, merchant_charges
      // [{type: payment_processing_fee | cost_per_transaction | financing_cost |
      // tax | other, amount:{value,currency}}]: la comisión de la pasarela (MP,
      // Pago Nube…), el costo por transacción de TN, la financiación de cuotas
      // a cargo del vendedor y el IVA. Es lo que Escalafy muestra como
      // "Comisiones de pago de Tiendanube · Automático". No hace falta MP.
      // Cache permanente por orden (users/{uid}.margenesTnFees: id → {f,p,c,n,t}
      // o {f:null,ts} si TN no informó cargos, que se reintenta a los 7 días).
      // Como máximo 60 órdenes por cálculo, de a 3, para respetar el rate de TN.
      const tnFeeCache = { ...cachesM.tn_fees };
      let tnRates = null;
      // Cargo de una venta de TN según la tarifa declarada por su app de pago.
      // Método de la orden (payment_details.method) → payment_method_type; con
      // varias definiciones (por días de liberación) se usa la que eligió el
      // vendedor (comCfg.tnDiasLiberacion) o, si no la cargó, la más cara
      // (dinero al instante) para no sobreestimar el profit. Base: total cobrado
      // (productos + envío que pagó el cliente). plus_tax → IVA 21 %.
      function tnRateFee(o) {
        if (!tnRates || !Array.isArray(tnRates.providers) || !tnRates.providers.length || o.platform !== "tiendanube") return null;
        const g = normPay(o.pay);
        const prov = tnRates.providers.find(p => { const n = normPay(p.name); return n && g && (g.includes(n) || n.includes(g)); }) || (/mercadopago/.test(g) ? tnRates.providers.find(p => /mercadopago/.test(normPay(p.name))) : null);
        if (!prov || !prov.rates.length) return null;
        const m = String(o.payMethod || "").toLowerCase();
        const tipo = /credit/.test(m) ? "credit_card" : /debit/.test(m) ? "debit_card" : /wallet|account_money|balance/.test(m) ? "wallet" : /ticket|boleto|rapipago|pagofacil/.test(m) ? "ticket" : /transfer|bank/.test(m) ? "wire_transfer" : /pix/.test(m) ? "pix" : /cash|efectivo/.test(m) ? "cash" : "";
        const rt = (tipo && prov.rates.find(r => r.payment_method_type === tipo)) || prov.rates.find(r => r.payment_method_type === "credit_card") || prov.rates[0];
        const defs = rt && rt.rates_definition ? rt.rates_definition.filter(d => isFinite(parseFloat(d.percent_fee))) : [];
        if (!defs.length) return null;
        const dias = parseInt(comCfg.tnDiasLiberacion);
        const d = (isFinite(dias) ? defs.find(x => Number(x.days_to_withdraw_money) === dias) : null) || defs.slice().sort((a,b)=>parseFloat(b.percent_fee)-parseFloat(a.percent_fee))[0];
        const base = (parseFloat(o.revenue)||0) + (parseFloat(o.envioCliente)||0);
        let fee = base * (parseFloat(d.percent_fee)||0) / 100 + (parseFloat(d.flat_fee)||0);
        if (d.plus_tax) fee *= 1.21;
        return +fee.toFixed(2);
      }
      let tnFeesDiag = null, tnFeesNuevas = 0, tnFeesMuestra = null;
      const TN_SIN_PERMISO_PAGOS = "Tienda Nube no otorgó el permiso de pagos (read_payments) a Growith: reconectá la tienda desde Configuración → Integraciones y las comisiones de pago se leen solas";
      const tnStoreRef = (userData.stores||[]).find(s => s.type==="tiendanube" && s.accessToken && s.storeId);
      if (tnStoreRef && !demoMode) {
        const tnH = { 'Authentication': `bearer ${tnStoreRef.accessToken}`, 'User-Agent': 'GrowithApp (contacto.growith@gmail.com)' };
        const tsPendT = f => { const s=String(f||""); if(!s) return 0; const t=Date.parse(/(Z|[+-]\d{2}:?\d{2})$/.test(s)?s:s+"-03:00"); return isNaN(t)?0:t; };
        const ahoraMs = Date.now();
        const vistos = new Set();
        const pendT = [...(curr.raw?.orders_detail||[]), ...(prev.raw?.orders_detail||[])]
          .filter(o => o.platform==="tiendanube" && !vistos.has(o.id) && vistos.add(o.id))
          .filter(o => { const c = tnFeeCache[o.id]; return !c || (c.f == null && !(c.ts && ahoraMs - c.ts < 7*86400000)); })
          .sort((a,b)=>tsPendT(b.fecha)-tsPendT(a.fecha))
          .slice(0, 60);
        const val = a => { if (a == null) return 0; if (typeof a === "object") return parseFloat(a.value) || 0; return parseFloat(a) || 0; };
        let changedT = false, bloqueado = false;
        for (let i=0; i<pendT.length && !bloqueado; i+=3) {
          if (sinTiempo()) { enrParcial = true; break; }
          const rs = await Promise.all(pendT.slice(i,i+3).map(async o => {
            try {
              // Vía oficial indicada por Tienda Nube (Partners, 14/9): las
              // transacciones (con merchant_charges) vienen embebidas en la orden
              // con ?aggregates=transactions, sin necesidad del scope read_payments.
              const r = await fetch(`https://api.tiendanube.com/v1/${tnStoreRef.storeId}/orders/${o.id}?aggregates=transactions`, { headers: tnH, signal: AbortSignal.timeout(8000) });
              if (r.status===401 || r.status===403) { bloqueado = true; tnFeesDiag = TN_SIN_PERMISO_PAGOS; return [o.id, undefined]; }
              if (r.status===429) { bloqueado = true; return [o.id, undefined]; }
              if (!r.ok) { tnFeesDiag = tnFeesDiag || `Tienda Nube respondió HTTP ${r.status} al pedir las transacciones`; return [o.id, undefined]; }
              const ordJ = await r.json();
              const txs = Array.isArray(ordJ) ? ordJ : (ordJ?.transactions || ordJ?.aggregates?.transactions || []);
              tnFeesMuestra = tnFeesMuestra || { orden: o.nombre, transacciones: Array.isArray(txs)?txs.length:-1, estados: (Array.isArray(txs)?txs:[]).map(t=>String(t.status||"")).slice(0,4), conCargos: (Array.isArray(txs)?txs:[]).some(t=>(t.info?.merchant_charges||[]).length>0), claves: Array.isArray(txs)&&txs[0]?Object.keys(txs[0].info||{}).slice(0,12):[] };
              const okTx = (Array.isArray(txs)?txs:[]).filter(t => /^(paid|authorized|partially_refunded)$/i.test(String(t.status||"")) || val(t.captured_amount) > 0);
              let p=0, c=0, fin=0, t=0, otr=0, hay=false;
              for (const tx of okTx) for (const ch of (tx.info?.merchant_charges||[])) {
                const a = val(ch.amount); if (!(a>0)) continue; hay = true;
                const ty = String(ch.type||"").toLowerCase();
                if (ty==="payment_processing_fee") p+=a; else if (ty==="cost_per_transaction") c+=a; else if (ty==="financing_cost") fin+=a; else if (ty==="tax") t+=a; else otr+=a;
              }
              if (!hay) return [o.id, { f:null, ts: ahoraMs }];
              const f = +(p+c+fin+t+otr).toFixed(2);
              return [o.id, { f, p:+p.toFixed(2), c:+c.toFixed(2), n:+fin.toFixed(2), t:+t.toFixed(2) }];
            } catch(_) { return [o.id, undefined]; }
          }));
          for (const [id,v] of rs) { if (v !== undefined) { tnFeeCache[id] = v; changedT = true; if (v.f != null) tnFeesNuevas++; } }
          if (i+3 < pendT.length && !bloqueado) await new Promise(r => setTimeout(r, 400));
        }
        if (changedT) {
          // Tope: las 9.000 ventas más nuevas (el id de TN crece con el tiempo).
          let guardarT = tnFeeCache;
          const kT = Object.keys(tnFeeCache);
          if (kT.length > 9000) { const quedan = new Set(kT.sort((a,b)=>(Number(b)||0)-(Number(a)||0)).slice(0, 9000)); guardarT = Object.fromEntries(Object.entries(tnFeeCache).filter(([k]) => quedan.has(k))); }
          await guardarCacheMargenes(db, uid, "tn_fees", guardarT);
        }
        // Tarifas DECLARADAS por cada app de pago instalada (GET /payment_providers,
        // exige scope read_payments): [{name, rates:[{payment_method_type,
        // rates_definition:[{percent_fee, flat_fee:{value}, plus_tax,
        // days_to_withdraw_money}]}]}]. Es la tabla que TN muestra al vendedor y
        // la fuente de "Comisiones de pago · Automático" cuando la transacción
        // no trae el cargo. Cache 24 h en users/{uid}.margenesTnProviders.
        const cacheP = userData.margenesTnProviders;
        if (cacheP && cacheP.ts && Date.now() - cacheP.ts < 86400000 && Array.isArray(cacheP.providers)) tnRates = cacheP;
        else {
          try {
            const r = await fetch(`https://api.tiendanube.com/v1/${tnStoreRef.storeId}/payment_providers`, { headers: tnH, signal: AbortSignal.timeout(8000) });
            if (r.ok) {
              const j = await r.json();
              tnRates = { ts: Date.now(), providers: (Array.isArray(j)?j:[]).map(p => ({ id: String(p.id||""), name: String(p.name||""), enabled: p.enabled !== false, rates: (Array.isArray(p.rates)?p.rates:[]).map(rt => ({ payment_method_type: String(rt.payment_method_type||""), rates_definition: (Array.isArray(rt.rates_definition)?rt.rates_definition:[]).map(d => ({ percent_fee: String(d.percent_fee ?? ""), flat_fee: d.flat_fee && typeof d.flat_fee==="object" ? String(d.flat_fee.value ?? "") : String(d.flat_fee ?? ""), plus_tax: !!d.plus_tax, days_to_withdraw_money: d.days_to_withdraw_money ?? null })) })) })) };
              try { await db.collection("users").doc(uid).set({ margenesTnProviders: tnRates }, { merge:true }); } catch(_) {}
            }
            // 401/403 acá NO es diagnóstico: TN restringe payment_providers para
            // todas las apps (Partners, 14/9); los cargos reales salen de la orden.
          } catch(_) {}
        }
      }
      // Comisión de pago de Shopify: por orden, si matcheó su pago de MP real (por
      // receipt_id) usamos ESE fee; sino el % configurado del método. Suma SOLO las
      // órdenes de esta tienda → nunca arrastra otras tiendas/ML del MP compartido.
      // Costo por transacción de Tienda Nube (cargo "cost_per_transaction" de la
      // transacción): es comisión de PLATAFORMA, no de pago. Viene incluido en el
      // cargo total (tnFeeCache.f) → se resta de Pago y se suma a Plataforma,
      // como lo muestra Escalafy ("Comisiones de Plataformas" vs "de Pago").
      function tnPlatComm(raw) {
        let s = 0;
        for (const o of (raw?.orders_detail||[])) {
          if (o.platform!=="tiendanube") continue;
          if (o.mpPayId && appByPayId[o.mpPayId] != null) { s += parseFloat(appByPayId[o.mpPayId])||0; continue; }
          const c = tnFeeCache[o.id]; if (c && c.f != null) s += parseFloat(c.c)||0;
        }
        return s;
      }
      function shopifyPayComm(raw, feeMap, feeMapPay) {
        let s = 0;
        for (const o of (raw?.orders_detail||[])) {
          const rev = parseFloat(o.revenue)||0;
          const realMp = realMpDe(o, feeMap, feeMapPay);
          s += (realMp!=null) ? realMp : rev * pctPagoFor(o.pay);
        }
        return s;
      }

      // ── Google Ads AUTOMÁTICO (Google Ads API) ──
      // Con la cuenta conectada (users/{uid}.googleAds.refresh_token) y las
      // credenciales en Vercel, el gasto real sale de GAQL (metrics.cost_micros).
      // Cualquier falta (token, credenciales, permisos) → null → rige el manual.
      async function fetchGoogleAdsAuto(sinceR, untilR) {
        try {
          if (demoMode) {
            // Tienda DEMO: gasto de Google ficticio día por día + conversiones
            // atribuidas aproximadas (fila "Google" de la tabla de Canales).
            let totalD = 0;
            for (let d = sinceR; d <= untilR; d = addDays(d, 1)) totalD += gastoAdsDemo(d, "google");
            gadsAttr[`${sinceR}_${untilR}`] = { conv: Math.round(totalD / 14000), convValue: Math.round(totalD * 3.4) };
            return +totalD.toFixed(2);
          }
          const g = userData.googleAds;
          // 2026: Google ya no exige developer token (el nivel de acceso lo da el
          // proyecto de Google Cloud). Si está en Vercel se manda igual; si no, no bloquea.
          // Conexiones viejas (sin clientId guardado) → cliente legacy; nuevas → el del proyecto verificado.
          const _gc = gadsCreds(g?.clientId === undefined ? (process.env.GOOGLE_ADS_CLIENT_ID || "") : g.clientId);
          const cid = _gc.clientId, cs = _gc.clientSecret, dt = (process.env.GOOGLE_ADS_SEND_DEV_TOKEN === "1" ? (process.env.GOOGLE_ADS_DEVELOPER_TOKEN || "") : ""); // developer token opcional desde 09/2026; rechazado desde 2027
          if (!g?.refresh_token || !cid || !cs) return null;
          const tr = await fetch("https://oauth2.googleapis.com/token", {
            method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({ client_id: cid, client_secret: cs, refresh_token: g.refresh_token, grant_type: "refresh_token" }),
          });
          if (!tr.ok) { gadsDiag = `Google rechazó la sesión (HTTP ${tr.status}) — desvinculá y volvé a conectar Google Ads`; return null; }
          const at = (await tr.json()).access_token;
          if (!at) { gadsDiag = "Google no devolvió token de acceso — reconectá Google Ads"; return null; }
          // Self-healing de cuentas: si la conexión se hizo antes de que Google
          // aprobara el developer token, el callback guardó customers=[] y nadie
          // volvía a resolverlas — el gasto quedaba en manual para siempre. Acá
          // se re-listan y se persisten para las próximas cargas.
          let customers = g.customers || [];
          if (!customers.length) {
            // v25 (ago 2026): Google pasó a releases mensuales — v18 murió y devolvía
            // 404 en todo. Si esto vuelve a dar 404 en el futuro, subir la versión acá
            // y en google-ads-callback.js (developers.google.com/google-ads/api/docs/sunset-dates).
            const cr = await fetch("https://googleads.googleapis.com/v25/customers:listAccessibleCustomers", {
              headers: { Authorization: `Bearer ${at}`, ...(dt ? { "developer-token": dt } : {}) },
            });
            if (cr.ok) {
              customers = ((await cr.json()).resourceNames || []).map(r => String(r).replace("customers/", ""));
              if (customers.length) db.collection("users").doc(uid).set({ googleAds: { ...g, customers } }, { merge: true }).catch(()=>{});
              else gadsDiag = "la cuenta de Google conectada no tiene cuentas de Google Ads accesibles";
            } else {
              const txt = (await cr.text().catch(()=>"" )).slice(0, 300);
              gadsDiag = `Google Ads API rechazó el listado de cuentas (HTTP ${cr.status}${/DEVELOPER_TOKEN/i.test(txt) ? " — developer token sin aprobar por Google" : ""})`;
              console.error("gads listAccessibleCustomers HTTP", cr.status, txt.slice(0,200));
            }
          }
          let total = 0, any = false;
          const searchErrs = [];
          for (const c of (customers || []).slice(0, 5)) {
            const cn = String(c).replace(/^customers\//, "").replace(/-/g, "");
            const r = await fetch(`https://googleads.googleapis.com/v25/customers/${cn}/googleAds:search`, {
              method: "POST",
              headers: { Authorization: `Bearer ${at}`, ...(dt ? { "developer-token": dt } : {}), "Content-Type": "application/json",
                ...(process.env.GOOGLE_ADS_LOGIN_CUSTOMER_ID ? { "login-customer-id": String(process.env.GOOGLE_ADS_LOGIN_CUSTOMER_ID).replace(/-/g, "") } : {}) },
              body: JSON.stringify({ query: `SELECT metrics.cost_micros, metrics.conversions, metrics.conversions_value, segments.date FROM customer WHERE segments.date BETWEEN '${sinceR}' AND '${untilR}'` }),
            });
            if (!r.ok) {
              const txt = (await r.text().catch(()=>"" )).slice(0, 1200);
              searchErrs.push(`HTTP ${r.status}${/DEVELOPER_TOKEN_NOT_APPROVED/i.test(txt) ? " (developer token sin aprobar)" : /DEVELOPER_TOKEN_PROHIBITED/i.test(txt) ? " (el developer token no puede usarse con este proyecto de Google Cloud)" : /USER_PERMISSION_DENIED/i.test(txt) ? " (la cuenta Google conectada no tiene acceso directo a esa cuenta de Ads — puede faltar login-customer-id del MCC)" : /CUSTOMER_NOT_ENABLED/i.test(txt) ? " (la cuenta de Ads está desactivada)" : /REQUESTED_METRICS_FOR_MANAGER/i.test(txt) ? " (cuenta administrador MCC, sin métricas propias)" : ""}`);
              console.error("gads search HTTP", r.status, txt);
              continue;
            }
            const j = await r.json();
            for (const row of (j.results || [])) {
              total += (parseFloat(row.metrics?.costMicros) || 0) / 1e6; any = true;
              const k = `${sinceR}_${untilR}`;
              const a = gadsAttr[k] || (gadsAttr[k] = { conv: 0, convValue: 0 });
              a.conv += parseFloat(row.metrics?.conversions) || 0;
              a.convValue += parseFloat(row.metrics?.conversionsValue) || 0;
            }
          }
          if (!any && !gadsDiag) {
            gadsDiag = searchErrs.length ? `la consulta de gasto falló: ${searchErrs[0]}` : (customers.length ? "la API respondió sin gasto para el período" : gadsDiag);
          }
          return any ? +total.toFixed(2) : null;
        } catch (e) { gadsDiag = gadsDiag || ("error de red: " + e.message); console.error("Google Ads spend error:", e.message); return null; }
      }

      // ── TikTok Ads AUTOMÁTICO (Marketing API) ──
      // Con users/{uid}.tiktokAds.access_token el gasto sale del reporte BASIC de
      // cada cuenta (hasta 5). Cuentas en otra moneda (USD) → ARS con el MISMO dólar
      // operativo que Meta (dolarCostosEf; si no hay, el de Ads). Sin conexión → null.
      async function fetchTiktokAdsAuto(sinceR, untilR) {
        try {
          if (demoMode) return null; // demo: sin TikTok Ads (gasto 0)
          const t = userData.tiktokAds;
          if (!t?.access_token || !(t.advertisers || []).length) return null;
          const { cuentas, errs } = await ttGastoPeriodo(t, sinceR, untilR);
          if (!cuentas.length) { ttDiag = errs[0] || "TikTok no devolvió gasto para el período"; return null; }
          let total = 0;
          const fxTt = cuentas.some(c => !["ARS", "USD"].includes(String(c.currency || "ARS").toUpperCase())) ? await fxPorUsd() : null;
          for (const c of cuentas) {
            const cur = String(c.currency || "ARS").toUpperCase();
            if (cur === "ARS") { total += c.spend; continue; }
            const rate = dolarCostosEf > 0 ? dolarCostosEf : (dolarAdsManual > 0 ? dolarAdsManual : dolarAdsFallback);
            if (!(rate > 0)) { ttDiag = `la cuenta de TikTok está en ${cur} y no hay dólar configurado en Costos`; continue; }
            const usd = aUsd(c.spend, cur, fxTt);
            if (usd == null) { ttDiag = `no hay cotización de ${cur} a dólares; ese gasto quedó afuera`; continue; }
            total += usd * rate;
          }
          if (errs.length && !ttDiag) ttDiag = errs[0];
          return +total.toFixed(2);
        } catch (e) { ttDiag = ttDiag || ("error de red: " + e.message); console.error("TikTok Ads spend error:", e.message); return null; }
      }

      // Gasto real de Mercado Ads y Google Ads (API): ya se trajo en el
      // Promise.all principal de arriba (mlAdsAutoCurr/Prev, gAdsAutoCurr/Prev).
      totals     = aplicarCostos(totals,     curr.raw, since,     until,     span+1, shopifyPayComm(curr.raw, feeByRef, feeByPayId),     mlEnvioTot(curr.raw), mlAdsAutoCurr, gAdsAutoCurr, ttAutoCurr, mlRetCurr.retencionesML);
      prevTotals = aplicarCostos(prevTotals, prev.raw, prevSince, prevUntil, span+1, shopifyPayComm(prev.raw, feeByRefPrev, feeByPayIdPrev), mlEnvioTot(prev.raw), mlAdsAutoPrev, gAdsAutoPrev, ttAutoPrev, mlRetPrev.retencionesML);

      // ── Comparativa estilo Shopify: "Hoy" vs AYER HASTA LA MISMA HORA ──
      // Con rango = hoy, comparar el día parcial contra ayer COMPLETO infla los
      // deltas. Se arma prevTotalsHora (solo informativo — prevTotals queda
      // intacto para gráficos/canales): ventas y órdenes de ayer REALES hasta la
      // hora actual (hora AR de cada orden), costos proporcionales a esas ventas,
      // y pauta prorrateada por hora del día (corre todo el día). El front usa
      // esto SOLO para los chips de comparación de las cards.
      let prevTotalsHora = null, prevHasta = null;
      if (since === argToday && until === argToday) {
        try {
          const horaFmt = new Intl.DateTimeFormat("en-GB",{timeZone:"America/Argentina/Buenos_Aires",hour:"2-digit",minute:"2-digit",hour12:false});
          prevHasta = horaFmt.format(new Date()); // "08:20"
          const [hN,mN] = prevHasta.split(":").map(Number);
          const minsAhora = hN*60 + mN;
          const fTime = Math.max(0.01, Math.min(1, minsAhora/1440));
          const minAR = f => { const s=String(f||""); if(!s) return null; const t=Date.parse(/(Z|[+-]\d{2}:?\d{2})$/.test(s)?s:s+"-03:00"); if(isNaN(t)) return null; const [h,m]=horaFmt.format(new Date(t)).split(":").map(Number); return h*60+m; };
          // Ventas de ayer hasta esta hora (tienda + ML) — hora real de cada orden
          let revH = 0, ordH = 0, revDia = 0, ordDia = 0;
          for (const o of [...(prev.raw?.orders_detail||[]), ...(prev.raw?.ml_data?.ml_orders_detail||[])]) {
            if (o.refunded) continue; // devoluciones ML: excluidas de los totales, también acá
            const r = parseFloat(o.revenue)||0;
            revDia += r; ordDia++;
            const m = minAR(o.fecha);
            if (m == null || m <= minsAhora) { revH += r; ordH++; }
          }
          // Fracción real de ventas transcurridas a esta hora (fallback: fracción del día)
          const fRev = revDia > 0 ? Math.min(1, revH/revDia) : fTime;
          const fOrd = ordDia > 0 ? Math.min(1, ordH/ordDia) : fTime;
          const revenueH = +((prevTotals.revenue||0) * fRev).toFixed(2);
          const ordersH  = Math.round((prevTotals.orders||0) * fOrd);
          // La pauta se prorratea con la MISMA curva que las ventas, no con el
          // reloj. Con fTime, a media mañana la base de ayer cargaba ~46 % de la
          // pauta contra ~20 % de las ventas (el e-commerce AR vende de tarde):
          // el profit de ayer se hundía o se iba a negativo, y el chip de
          // comparación mostraba saltos de +300 % sin que nada hubiera mejorado.
          // Meta/Google gastan más cuando hay más tráfico, así que seguir la
          // curva de ventas se acerca mucho más que repartir parejo por hora.
          const adSpendH = +((prevTotals.adSpend||0) * fRev).toFixed(2);
          // Costos proporcionales a las ventas × fRev; fijos/adicionales × fTime
          // Los costos variables siguen a las ventas; los fijos/adicionales sí se
          // reparten por reloj (el alquiler corre igual aunque no vendas).
          const costesH  = ((prevTotals.costoProductos||0) + (prevTotals.impuestos||0) + (prevTotals.comisionPlataforma||0) + (prevTotals.comisionPago||0) + (prevTotals.costoEnvio||0)) * fRev
                         + (prevTotals.costosAdicionales||0) * fTime;
          const profitH  = +(revenueH - costesH - adSpendH).toFixed(2);
          const netRevH  = +(profitH + adSpendH).toFixed(2);
          prevTotalsHora = {
            revenue: revenueH, orders: ordersH, adSpend: adSpendH, profit: profitH, netRevenue: netRevH,
            profitMargin: revenueH>0 ? profitH/revenueH : 0,
            roas: adSpendH>0 ? revenueH/adSpendH : 0,
            trueRoas: adSpendH>0 ? netRevH/adSpendH : 0,
            cpa: ordersH>0 ? adSpendH/ordersH : 0,
            aov: ordersH>0 ? revenueH/ordersH : 0,
            breakEvenRoas: netRevH>0 ? revenueH/netRevH : 0,
            cpaBreakEven: ordersH>0 ? netRevH/ordersH : 0,
          };
        } catch (_) { prevTotalsHora = null; prevHasta = null; /* comparación normal si algo falla */ }
      }

      // ── Filas diarias alineadas con el motor real ──
      // Antes las filas usaban la "commission" legacy (aprox. 3%/10%): los
      // sparklines y deltas diarios NO cerraban contra los totales reales.
      // Ahora: (1) la facturación externa entra a su día; (2) los costos
      // proporcionales al revenue (COGS, impuestos, comisiones, envío) se
      // aplican por día con la tasa real del período; (3) los adicionales se
      // prorratean por día; (4) el Ad Spend diario incluye fee del dólar y el
      // reparto diario de Mercado Ads + costos marcados como pauta.
      // La suma de las filas = el total del motor.
      function mergeFactExtRows(rowsArr) {
        if (!factExt.length) return rowsArr;
        const byF = {};
        for (const r of factExt) if (r.fecha) { const e = byF[r.fecha] || (byF[r.fecha] = {m:0,o:0}); e.m += parseFloat(r.monto)||0; e.o += parseInt(r.ord)||0; }
        return rowsArr.map(r => { const e = byF[r.Fecha]; return e ? { ...r, Revenue: +((r.Revenue||0)+e.m).toFixed(2), "Ordenes > $0": (r["Ordenes > $0"]||0)+e.o } : r; });
      }
      function alinearRows(rowsArr, tot, dias) {
        const rev = tot.revenue || 0;
        const ratioDesc  = rev>0 ? ((tot.impuestos||0)+(tot.comisionPlataforma||0)+(tot.comisionPago||0))/rev : 0;
        const ratioCosto = rev>0 ? ((tot.costoProductos||0)+(tot.costoEnvio||0))/rev : 0;
        const fijoDia      = dias>0 ? (tot.costosAdicionales||0)/dias : 0;
        const adRepartoDia = dias>0 ? ((tot.adSpendMl||0)+(tot.adSpendGoogle||0)+(tot.adSpendTiktok||0)+(tot.adSpendExtra||0))/dias : 0;
        return rowsArr.map(r => {
          const revD = r.Revenue||0;
          const adD  = (r["Ad Spend"]||0)*(1+feeAd) + adRepartoDia;
          const profitD = revD*(1-ratioDesc-ratioCosto) - fijoDia - adD;
          const netD = profitD + adD; // neto = contribución antes de pauta
          const ordD = r["Ordenes > $0"]||0;
          return { ...r, "Ad Spend": +adD.toFixed(2), "Net Revenue": +netD.toFixed(2), Profit: +profitD.toFixed(2),
            "Profit Margin": revD>0 ? parseFloat((profitD/revD).toFixed(6)) : 0,
            ROAS: adD>0 ? parseFloat((revD/adD).toFixed(4)) : 0,
            "True ROAS": adD>0 ? parseFloat((netD/adD).toFixed(4)) : 0,
            CPA: ordD>0 ? parseFloat((adD/ordD).toFixed(2)) : 0 };
        });
      }
      // dias = cantidad real de filas, no span+1: Meta a veces devuelve un día
      // de más/menos en los daily insights (time_range se interpreta en el huso
      // horario de la cuenta publicitaria, no en el nuestro), y esa fila extra
      // entra al Set de allDates de buildRendRows. Prorratear con la cantidad
      // real de filas evita que costosAdicionales quede levemente sobre/sub
      // contado en la suma diaria vs el total.

      // ── Costos VARIABLES reales por día (desde cada orden) ──
      // Antes el profit diario era proporcional (revenue del día × ratio del
      // período): un día que vendió solo productos de bajo margen mostraba el
      // mismo margen % que el resto. Ahora COGS/impuestos/comisiones/envío se
      // computan orden por orden a su fecha real. El pequeño residuo (fact.
      // externa, redondeos, fórmula agregada de impuestos) se reparte por
      // revenue para que la suma diaria siga cerrando EXACTA contra el total.
      function costosDiarios(raw) {
        const porDia = {};                       // fecha -> costo variable del día
        const chContrib = { tienda:{}, ml:{} };  // fecha -> contribución (rev-costos, sin pauta) por canal
        const priceByKey = {};
        for (const p of (raw?.products||[])) for (const v of (p.variants||[])) { const k=v.sku||String(v.id); if (priceByKey[k]==null) priceByKey[k]=v.price; }
        const rk = makeKeyResolver(raw);
        const idx = costIndexOf(raw);
        const cogsDe = o => (o.items||[]).reduce((s,it)=>s+cogsCosto(costEntryOf(idx, it), priceByKey[rk(it)], String(o.fecha||"").slice(0,10))*(it.qty||0),0);
        const add = (fecha, ch, cost, rev) => {
          const f = String(fecha||"").slice(0,10); if (!f) return;
          porDia[f] = (porDia[f]||0) + cost;
          chContrib[ch][f] = (chContrib[ch][f]||0) + (rev - cost);
        };
        for (const o of (raw?.orders_detail||[])) {
          const rev=parseFloat(o.revenue)||0, cogs=cogsDe(o), imp=rev*impFor(o.pay);
          const env=((envioModoTienda==="orden")?(parseFloat(o.envioCosto)||0):envioProm)+fulfillFee;
          const realMp=realMpDe(o, feeByRef, feeByPayId);
          const comis=(realMp!=null)?(rev*pctPlat+realMp):(rev*(pctPlat+pctPagoFor(o.pay)));
          add(o.fecha, "tienda", cogs+imp+comis+env, rev);
        }
        for (const o of (raw?.ml_data?.ml_orders_detail||[])) {
          if (o.refunded) continue; // devoluciones/contracargos ML: fuera de los totales (processML ya las excluye)
          const rev=parseFloat(o.revenue)||0;
          add(o.fecha, "ml", cogsDe(o) + rev*pctImpML + (mlRetOn ? mlRetDeOrden(o) : 0) + (parseFloat(o.saleFee)||0) + mlEnvioDe(o)+mlFulfillDe(o), rev);
        }
        return { porDia, chContrib };
      }
      function alinearRowsExacto(rowsArr, tot, dias, porDia) {
        const rev = tot.revenue || 0;
        const totVar = (tot.costoProductos||0)+(tot.impuestos||0)+(tot.comisionPlataforma||0)+(tot.comisionPago||0)+(tot.costoEnvio||0);
        const sumDc = Object.values(porDia).reduce((a,b)=>a+b,0);
        const residRatio = rev>0 ? (totVar - sumDc)/rev : 0;
        const ratioDesc  = rev>0 ? ((tot.impuestos||0)+(tot.comisionPlataforma||0)+(tot.comisionPago||0))/rev : 0;
        const fijoDia      = dias>0 ? (tot.costosAdicionales||0)/dias : 0;
        const adRepartoDia = dias>0 ? ((tot.adSpendMl||0)+(tot.adSpendGoogle||0)+(tot.adSpendTiktok||0)+(tot.adSpendExtra||0))/dias : 0;
        return rowsArr.map(r => {
          const revD = r.Revenue||0;
          const adD  = (r["Ad Spend"]||0)*(1+feeAd) + adRepartoDia;
          const costD = (porDia[r.Fecha]||0) + revD*residRatio;
          const profitD = revD - costD - fijoDia - adD;
          const netD = profitD + adD; // neto = contribución antes de pauta
          const ordD = r["Ordenes > $0"]||0;
          return { ...r, "Ad Spend": +adD.toFixed(2), "Net Revenue": +netD.toFixed(2), Profit: +profitD.toFixed(2),
            "Profit Margin": revD>0 ? parseFloat((profitD/revD).toFixed(6)) : 0,
            ROAS: adD>0 ? parseFloat((revD/adD).toFixed(4)) : 0,
            "True ROAS": adD>0 ? parseFloat((netD/adD).toFixed(4)) : 0,
            CPA: ordD>0 ? parseFloat((adD/ordD).toFixed(2)) : 0 };
        });
      }
      const cdCurr = costosDiarios(curr.raw);
      const rowsPreAlign = mergeFactExtRows(rows);
      const prevRowsPreAlign = mergeFactExtRows(prevRows);
      rows     = alinearRowsExacto(rowsPreAlign, totals, rowsPreAlign.length || (span+1), cdCurr.porDia);
      prevRows = alinearRows(prevRowsPreAlign, prevTotals, prevRowsPreAlign.length || (span+1));
      const byDow = computeRendDow(rows);

      // ── Desglose por canal (Tienda vs Mercado Libre) para los tableros ──
      // adSpend: Tienda = Meta Ads (toda la pauta de Meta empuja la tienda);
      // ML = publicidad de Mercado Ads (pendiente de integrar; por ahora 0).
      function canal(raw, isMl, mpComm, adSpend, mlEnv, mpRev, retMl = 0) {
        const dr = isMl ? (raw?.ml_data?.daily_revenue||{}) : (raw?.daily_revenue||{});
        const dord = isMl ? (raw?.ml_data?.daily_orders||{}) : (raw?.daily_orders||{});
        const rev = Object.values(dr).reduce((a,b)=>a+b,0);
        const ord = Object.values(dord).reduce((a,b)=>a+b,0);
        const cogs = isMl ? cogsPorCanal(raw).ml : cogsPorCanal(raw).tienda;
        // Impuestos: tienda con su % (+ ajuste por método), ML con el suyo.
        let impuestos;
        if (isMl) { impuestos = rev*pctImpML + (mlRetOn ? (parseFloat(retMl)||0) : 0); }
        else {
          impuestos = rev*pctImp;
          for (const o of (raw?.orders_detail||[])) {
            const rate = impFor(o.pay);
            if (rate !== pctImp) impuestos += (parseFloat(o.revenue)||0) * (rate - pctImp);
          }
        }
        // Comisión separada como en el general: Plataforma vs Pago.
        const tnPlatC = isMl ? 0 : tnPlatComm(raw);
        const comPlat = isMl ? (parseFloat(raw?.ml_data?.ml_commission)||0) : rev*pctPlat + tnPlatC;
        const comPago = isMl ? 0 : (parseFloat(mpComm)||0); // mpComm ya = shopifyPayComm de esta tienda, sin la comisión del marketplace
        const comis = comPlat + comPago;
        const envio = (isMl
          ? (parseFloat(mlEnv)||0)
          : ((envioModoTienda==="orden" && (raw?.orders_detail||[]).length)
              ? (raw.orders_detail||[]).reduce((s,o)=>s+(parseFloat(o.envioCosto)||0),0)
              : ord*envioProm)) + fulfillFee*(isMl ? Math.max(0, ord - mlFullN(raw)) : ord);
        const ads = parseFloat(adSpend)||0;
        const profit = rev - cogs - impuestos - comis - envio - ads;
        const netRev = profit + ads; // neto = contribución antes de pauta
        return { orders:ord, revenue:+rev.toFixed(2), netRevenue:+netRev.toFixed(2), adSpend:+ads.toFixed(2),
          costoProductos:+cogs.toFixed(2), impuestos:+impuestos.toFixed(2),
          comisiones:+comis.toFixed(2), comisionPlataforma:+comPlat.toFixed(2), comisionPago:+comPago.toFixed(2),
          costoEnvio:+envio.toFixed(2), costosAdicionales:0,
          profit:+profit.toFixed(2), margin: rev>0?profit/rev:0,
          roas: ads>0?rev/ads:0, trueRoas: ads>0?netRev/ads:0,
          cpa: ord>0?ads/ord:0, cpaBreakEven: ord>0?(profit+ads)/ord:0,
          mer: rev>0?ads/rev:0, breakEvenRoas: (profit+ads)>0?rev/(profit+ads):0,
          aov: ord>0?rev/ord:0, aovNeto: ord>0?netRev/ord:0 };
      }
      const byChannel = {
        // Fila propia de Google Ads para la tabla de Canales: el gasto es real
        // (API) y órdenes/revenue son las conversiones ATRIBUIDAS POR GOOGLE
        // (su modelo) — no se pueden cruzar con las órdenes de la tienda, así
        // que la fila se marca como atribución de Google. Sin conexión o sin
        // gasto en el período no aparece.
        google: (()=>{
          const ads = totals.adSpendGoogle||0;
          if (!(ads>0) || gAdsAutoCurr==null) return null;
          const a = gadsAttr[`${since}_${until}`] || null;
          const conv = a ? Math.round(a.conv||0) : 0;
          const cval = a ? (a.convValue||0) : 0;
          return { adSpend:+ads.toFixed(2), atribGoogle:true,
            ...(conv>0||cval>0 ? {
              orders: conv, revenue:+cval.toFixed(2),
              roas: +(cval/ads).toFixed(2),
              cpa: conv>0 ? +(ads/conv).toFixed(2) : undefined,
              aov: conv>0 ? +(cval/conv).toFixed(2) : undefined,
            } : {}) };
        })(),
        tienda: canal(curr.raw, false, shopifyPayComm(curr.raw, feeByRef, feeByPayId), totals.adSpendMeta + (totals.adSpendGoogle||0) + (totals.adSpendTiktok||0), 0, mpCommCurr.rev),
        ml:     canal(curr.raw, true,  0, totals.adSpendMl, mlEnvioTot(curr.raw), 0, mlRetCurr.retencionesML),
        tiendaPrev: canal(prev.raw, false, shopifyPayComm(prev.raw, feeByRefPrev, feeByPayIdPrev), prevTotals.adSpendMeta + (prevTotals.adSpendGoogle||0) + (prevTotals.adSpendTiktok||0), 0, mpCommPrev.rev),
        mlPrev:     canal(prev.raw, true,  0, prevTotals.adSpendMl, mlEnvioTot(prev.raw), 0, mlRetPrev.retencionesML),
        platform: curr.raw?.platform || (curr.raw?.products?.[0]?.platform) || "tiendanube",
        hasMl: !!(curr.raw?.ml_data),
      };
      // Series diarias POR CANAL — para que las vistas Tienda/ML tengan su
      // propio gráfico de evolución (revenue y órdenes del canal, día a día).
      const byChannelDaily = {
        tienda: { revenue: curr.raw?.daily_revenue||{}, orders: curr.raw?.daily_orders||{}, contrib: cdCurr.chContrib.tienda },
        ml:     { revenue: curr.raw?.ml_data?.daily_revenue||{}, orders: curr.raw?.ml_data?.daily_orders||{}, contrib: cdCurr.chContrib.ml },
      };


      // Nombre legible producto+variante. Regla: si el producto tiene VARIAS
      // variantes, se muestra "Producto · <nombre de variante>", y si la variante
      // no tiene nombre real (Default/Default Title) se cae al SKU — NUNCA al id
      // random. Si el producto tiene una sola variante (Default Title), se muestra
      // solo el nombre del producto (sin el "· Default Title" feo).
      const prodLabel = (p, v) => {
        const nombre = p.nombre || v.sku || String(v.id);
        const multiVar = (p.variants || []).length > 1;
        const vn = String(v.nombre || "").trim();
        const vnReal = vn && vn !== "Default" && vn !== "Default Title" ? vn : "";
        const sku = String(v.sku || "").trim();
        // suffix: nombre de variante real; si no y es multi-variante, el SKU.
        const suffix = vnReal || (multiVar ? sku : "");
        return nombre + (suffix ? " · " + suffix : "");
      };
      // Nombres legibles por key (sku/variant/publicación ML) — para el detalle
      // de cada venta (drill-down) y la tabla de productos.
      const nameByKeyGlobal = {};
      for (const p of (curr.raw?.products||[])) for (const v of (p.variants||[])) { const k=v.sku||String(v.id); if (nameByKeyGlobal[k]==null) nameByKeyGlobal[k]=prodLabel(p,v); }
      for (const m of (curr.raw?.ml_data?.ml_products||[])) { if (nameByKeyGlobal["ml:"+m.id]==null) nameByKeyGlobal["ml:"+m.id]=m.nombre||("ML "+m.id); }

      // ── Venta por venta: cada orden con sus costos reales ──
      function buildSales(raw) {
        const list = [];
        // Precio de venta por key (sku/variant id) para poder resolver COGS en %.
        const priceByKey = {};
        for (const p of (raw?.products||[])) for (const v of (p.variants||[])) { const k=v.sku||String(v.id); if (priceByKey[k]==null) priceByKey[k]=v.price; }
        const rk = makeKeyResolver(raw);
        const idx = costIndexOf(raw);
        const cogsDe = o => (o.items||[]).reduce((s,it)=>s+cogsCosto(costEntryOf(idx, it), priceByKey[rk(it)], String(o.fecha||"").slice(0,10))*(it.qty||0),0);
        const cat = catalogoDe(raw);
        const itemsDe = items => (items||[]).map(it=>{ const k=rk(it); const e = it.vid!=null ? cat.byVid[String(it.vid)] : null; return { n: (e && cat.compartido(k) ? prodLabel(e.p, e.v) : null)||nameByKeyGlobal[k]||it.n||k, q: it.qty||0 }; });
        for (const o of (raw?.orders_detail||[])) {
          const rev=parseFloat(o.revenue)||0, cogs=cogsDe(o), imp=rev*impFor(o.pay);
          const env = ((envioModoTienda==="orden") ? (parseFloat(o.envioCosto)||0) : envioProm) + fulfillFee;
          // Comisión = % plataforma + comisión de pago: fee exacto embebido, cruce
          // por payment_id (Recurrentes) o por receipt_id; si no, el % configurado.
          const realMp = realMpDe(o, feeByRef, feeByPayId);
          const comis = (realMp!=null) ? (rev*pctPlat + realMp) : (rev*(pctPlat+pctPagoFor(o.pay)));
          const profit=rev-cogs-imp-comis-env;
          // Para auditar la comisión de pago venta por venta: monto, cuotas,
          // financiación a cargo del vendedor y de dónde salió el número.
          const pagoFee = (realMp!=null) ? realMp : rev*pctPagoFor(o.pay);
          const mi = (realMp!=null) ? mpInfoDe(o) : null;
          const feeOrigen = (realMp!=null) ? "real" : (esMPPay(o.pay) && mpPctEstimado && pctPagoFor(o.pay)===mpPctCfg ? "estimado" : "config");
          list.push({ id:o.id, nombre:o.nombre, fecha:o.fecha, canal:(curr.raw?.platform==="shopify"?"Shopify":"Tienda Nube"), revenue:+rev.toFixed(2), cogs:+cogs.toFixed(2), impuestos:+imp.toFixed(2), comisiones:+comis.toFixed(2), envio:+env.toFixed(2), profit:+profit.toFixed(2), margin: rev>0?profit/rev:0,
            pay:o.pay||"", cust:o.cust||"", items:itemsDe(o.items), feeReal: realMp!=null,
            pagoFee:+pagoFee.toFixed(2), platFee:+(rev*pctPlat).toFixed(2), feeOrigen, cuotas: mi?.c||null, finFee: mi?.fin||0 });
        }
        for (const o of (raw?.ml_data?.ml_orders_detail||[])) {
          if (o.refunded) continue; // devoluciones/contracargos ML: no van en la tabla (los totales ya las excluyen)
          const retO=mlRetDeOrden(o);
          const rev=parseFloat(o.revenue)||0, cogs=cogsDe(o), imp=rev*pctImpML+(mlRetOn?retO:0), comis=parseFloat(o.saleFee)||0, env=mlEnvioDe(o)+mlFulfillDe(o);
          const profit=rev-cogs-imp-comis-env;
          list.push({ id:o.id, nombre:o.nombre, fecha:o.fecha, canal:o.shippingId&&mlLogi[o.shippingId]?.lt==="self_service"?"ML Flex":"Mercado Libre", revenue:+rev.toFixed(2), cogs:+cogs.toFixed(2), impuestos:+imp.toFixed(2), comisiones:+comis.toFixed(2), envio:+env.toFixed(2), profit:+profit.toFixed(2), margin: rev>0?profit/rev:0,
            pay:"Mercado Pago", cust:o.cust||"", items:itemsDe(o.items), feeReal: true, retMl:+retO.toFixed(2), retMlOn: mlRetOn, mlLink:`https://www.mercadolibre.com.ar/ventas/${o.id}/detalle` });
        }
        // Orden por INSTANTE real, no por texto: cada canal trae la fecha en un
        // formato distinto (TN hora AR sin offset, Shopify -03:00, ML -04:00) y
        // el compare lexicográfico mandaba las ventas recién caídas de ML abajo.
        // Sin offset en el string se asume hora Argentina (-03:00).
        const tsDe = f => { const s=String(f||""); if(!s) return 0; const t=Date.parse(/(Z|[+-]\d{2}:?\d{2})$/.test(s)?s:s+"-03:00"); return isNaN(t)?0:t; };
        list.sort((a,b)=>tsDe(b.fecha)-tsDe(a.fecha));
        return list.slice(0, 600);
      }
      const sales = buildSales(curr.raw);

      // ── Rentabilidad por producto/SKU ──
      // Los costos por orden (impuestos, comisiones, envío) se reparten entre los
      // items de la orden por peso precio×cantidad; el COGS es directo por item.
      // NO incluye Ad Spend (es a nivel cuenta): es margen de contribución.
      function buildByProduct(raw) {
        const nameByKey = {}, priceByKey = {}, baseByKey = {}, pidByKey = {};
        for (const p of (raw?.products||[])) for (const v of (p.variants||[])) {
          const k = v.sku || String(v.id);
          if (nameByKey[k]==null) nameByKey[k] = prodLabel(p, v);
          if (priceByKey[k]==null) priceByKey[k] = parseFloat(v.price)||0;
          if (baseByKey[k]==null) baseByKey[k] = p.nombre || null;
          if (pidByKey[k]==null) pidByKey[k] = String(p.id);
        }
        for (const m of (raw?.ml_data?.ml_products||[])) { if (nameByKey["ml:"+m.id]==null) nameByKey["ml:"+m.id] = m.nombre || ("ML "+m.id); if (baseByKey["ml:"+m.id]==null) baseByKey["ml:"+m.id] = m.nombre || null; }
        // Canonicaliza cada item a la key actual de su variante (por variant_id
        // estable, luego SKU) para que rename/cambio de SKU no parta el recuento.
        const rk = makeKeyResolver(raw);
        const idx = costIndexOf(raw);
        const cat = catalogoDe(raw);
        const agg = {};
        // fallbackName = nombre embebido en la orden (it.n): se usa solo si la
        // variante ya no está en el catálogo, así nunca mostramos el id pelado.
        // Variante que ya no está en el catálogo (se borró o se rehízo): se junta con su
        // producto por nombre ("Anteojos X (Rojo, Negro)" → "Anteojos X"), no queda suelta.
        const prodPorNombre = n => { const t = String(n||"").trim().toLowerCase(); let mejor = null; if (t) for (const p of (raw?.products||[])) { const b = String(p.nombre||"").trim().toLowerCase(); if (b && (t === b || (t.startsWith(b) && /^\s*[(·\-\/,]/.test(t.slice(b.length)))) && (!mejor || b.length > mejor.nombre.trim().length)) mejor = p; } return mejor; };
        const slot = (key, canal, fallbackName) => { if (!agg[key] && canal === "tienda" && !baseByKey[key]) { const p = prodPorNombre(fallbackName); if (p) { baseByKey[key] = p.nombre; pidByKey[key] = String(p.id); } } return agg[key] || (agg[key] = { key, pid:pidByKey[key]||null, nombre:nameByKey[key]||fallbackName||key, prod:baseByKey[key]||nameByKey[key]||fallbackName||key, canal, units:0, orders:0, revenue:0, cogs:0, impuestos:0, comisiones:0, envio:0, sinCogs:false, dias:{} }); };
        const repartir = (o, items, imp, comis, env, canal, mlKey) => {
          const rev = parseFloat(o.revenue)||0;
          const f = String(o.fecha||"").slice(0,10);
          // Peso de cada línea: lo cobrado por la línea (pv, Shopify: con sus descuentos) si TODAS lo traen;
          // si no, precio de lista × cantidad como antes.
          const conPv = (items||[]).length>0 && (items||[]).every(it=>Number.isFinite(Number(it.pv)));
          const its = (items||[]).map(it=>{
            const k = rk(it), e = canal==="tienda" && it.vid!=null ? cat.byVid[String(it.vid)] : null;
            let fila = k;
            if (e && cat.compartido(k)) { fila = k + "@" + e.pid; if (nameByKey[fila]==null) { nameByKey[fila] = prodLabel(e.p, e.v); baseByKey[fila] = e.p.nombre || null; pidByKey[fila] = e.pid; } }
            const precio = e ? (parseFloat(e.v.price)||0) : (priceByKey[k]||0);
            return { ...it, k, fila, w: conPv ? Number(it.pv) : precio*(it.qty||0) };
          });
          let wSum = its.reduce((s,it)=>s+it.w,0);
          if (wSum<=0) { its.forEach(it=>it.w=it.qty||0); wSum = its.reduce((s,it)=>s+it.w,0)||1; }
          for (const it of its) {
            const sh = it.w/wSum;
            const a = slot(it.fila, canal, it.n);
            const entry = costEntryOf(idx, it);
            const cg = cogsCosto(entry, priceByKey[it.k], f)*(it.qty||0);
            a.units += it.qty||0; a.orders += 1;
            a.revenue += rev*sh; a.impuestos += imp*sh; a.comisiones += comis*sh; a.envio += env*sh;
            a.cogs += cg;
            // Serie diaria por producto (rendimiento día a día, comparativa, CPA)
            if (f) { const d = a.dias[f] || (a.dias[f] = { u:0, o:0, rev:0, cogs:0, imp:0, com:0, env:0 });
              d.u += it.qty||0; d.o += 1; d.rev += rev*sh; d.cogs += cg; d.imp += imp*sh; d.com += comis*sh; d.env += env*sh; }
            if (entry == null) a.sinCogs = true; // alguna venta de este producto no matcheó costo
          }
        };
        for (const o of (raw?.orders_detail||[])) {
          const rev = parseFloat(o.revenue)||0;
          const realMp = realMpDe(o, feeByRef, feeByPayId);
          const comis = (realMp!=null) ? (rev*pctPlat + realMp) : (rev*(pctPlat+pctPagoFor(o.pay)));
          const env = ((envioModoTienda==="orden") ? (parseFloat(o.envioCosto)||0) : envioProm) + fulfillFee;
          repartir(o, o.items, rev*impFor(o.pay), comis, env, "tienda");
        }
        for (const o of (raw?.ml_data?.ml_orders_detail||[])) {
          if (o.refunded) continue; // devoluciones/contracargos ML: fuera del desglose por producto
          const rev = parseFloat(o.revenue)||0;
          repartir(o, o.items, rev*pctImpML + (mlRetOn ? mlRetDeOrden(o) : 0), parseFloat(o.saleFee)||0, mlEnvioDe(o)+mlFulfillDe(o), "ml");
        }
        return Object.values(agg).map(a=>{
          const profit = a.revenue - a.cogs - a.impuestos - a.comisiones - a.envio;
          return { ...a, revenue:+a.revenue.toFixed(2), cogs:+a.cogs.toFixed(2), impuestos:+a.impuestos.toFixed(2),
            comisiones:+a.comisiones.toFixed(2), envio:+a.envio.toFixed(2), profit:+profit.toFixed(2),
            margin: a.revenue>0 ? profit/a.revenue : 0, sinCogs: a.sinCogs };
        }).sort((x,y)=>y.revenue-x.revenue).slice(0, 200);
      }
      const byProduct = buildByProduct(curr.raw);
      // Ad Spend por producto (27/dic/2026): un producto lleva SOLO la pauta de sus
      // anuncios de Meta (asignarAnuncios). Lo que no es de un producto (posts sin
      // link cuya campaña no nombra ninguno, Google, TikTok, Mercado Ads, gastos
      // extra) NO se reparte: va aparte en adsAtrib.general. Antes se repartía por
      // facturación y los kits y las publicaciones de Mercado Libre aparecían con
      // pauta (y pérdida) que no era de ellos. Única excepción: la tienda demo, que
      // no tiene anuncios reales y reparte la de cada canal entre SUS productos.
      let adsAtrib = null;
      {
        const prods = (curr.raw?.products||[]).map(p => ({ pid: String(p.id), handle: p.handle || null, nombre: p.nombre || "" }));
        const directoDia = {}; // pid -> {fecha: ars}
        const directoTot = {}, sinAsignar = {};
        let directo = 0;
        const porAnuncio = !demoMode && metaAdsOk && metaAdsCurr.length > 0 && prods.length > 0;
        if (porAnuncio) {
          let destCache = {};
          const destRef = db.collection("users").doc(uid).collection("margenes_meta").doc("meta_ad_dest");
          try { const sn = await destRef.get(); if (sn.exists) destCache = JSON.parse(sn.data().j || "{}") || {}; } catch (_) {}
          const ids = [...new Set(metaAdsCurr.map(r => r.id))];
          const tok = metaAccounts[0]?.access_token;
          if (tok && !sinTiempo()) { const cambio = await metaDestinos(tok, ids, destCache); if (cambio) { const vivos = new Set(ids); const ent = Object.entries(destCache); const guardar = ent.length > 3000 ? Object.fromEntries(ent.filter(([k]) => vivos.has(k))) : destCache; try { await destRef.set({ j: JSON.stringify(guardar), at: Date.now() }); } catch (_) {} } }
          const adsUnicos = {}; for (const r of metaAdsCurr) adsUnicos[r.id] = { id: r.id, urls: destCache[r.id]?.u || [], camp: r.camp, set: r.set, ad: r.ad };
          const asigs = asignarAnuncios(Object.values(adsUnicos), prods);
          for (const r of metaAdsCurr) {
            const pid = asigs[r.id]?.pid;
            if (pid) { const m = directoDia[pid] || (directoDia[pid] = {}); m[r.f] = (m[r.f]||0) + r.ars; directoTot[pid] = (directoTot[pid]||0) + r.ars; directo += r.ars; }
            else { const c = r.camp || "(sin nombre)"; sinAsignar[c] = (sinAsignar[c]||0) + r.ars; }
          }
        }
        // Gasto por día de cada producto, repartido entre SUS variantes por facturación del día
        // (si no vendió ese día, a la variante con más facturación del período).
        const filasDe = {}; byProduct.forEach(p => { if (p.pid && p.canal === "tienda") (filasDe[p.pid] = filasDe[p.pid] || []).push(p); });
        for (const [pid, porDia] of Object.entries(directoDia)) {
          let filas = filasDe[pid];
          if (!filas) { // con anuncios y sin ventas en el período: fila propia, así se ve lo que gastó
            const nombre = prods.find(x => x.pid === pid)?.nombre || pid;
            const fila = { key: "ads:" + pid, pid, nombre, prod: nombre, canal: "tienda", units: 0, orders: 0, revenue: 0, cogs: 0, impuestos: 0, comisiones: 0, envio: 0, profit: 0, margin: 0, sinCogs: false, dias: {} };
            byProduct.push(fila); filas = [fila];
          }
          for (const [f, monto] of Object.entries(porDia)) {
            const revF = filas.reduce((t, p) => t + (p.dias?.[f]?.rev || 0), 0);
            filas.forEach((p, j) => { const sh = revF > 0 ? (p.dias?.[f]?.rev || 0) / revF : (j === 0 ? 1 : 0); if (!sh) return; p._ads = (p._ads || {}); p._ads[f] = (p._ads[f]||0) + monto * sh; });
          }
        }
        if (demoMode) for (const [canalD, totalD] of [["ml", totals.adSpendMl||0], ["tienda", (totals.adSpend||0) - (totals.adSpendMl||0)]]) {
          const filas = byProduct.filter(p => p.canal === canalD); const revC = filas.reduce((t, p) => t + p.revenue, 0);
          if (!(totalD > 0) || !(revC > 0)) continue;
          for (const p of filas) { p._ads = {}; for (const [f, d] of Object.entries(p.dias||{})) p._ads[f] = totalD * d.rev / revC; }
        }
        for (const p of byProduct) {
          let ads = 0;
          for (const f of new Set([...Object.keys(p.dias||{}), ...Object.keys(p._ads||{})])) {
            const d = p.dias[f] || (p.dias[f] = { u:0, o:0, rev:0, cogs:0, imp:0, com:0, env:0 });
            const a = p._ads?.[f] || 0; ads += a;
            d.ads = +a.toFixed(2); d.prof = +(d.rev - d.cogs - d.imp - d.com - d.env - a).toFixed(2);
            d.rev = +d.rev.toFixed(2); d.cogs = +d.cogs.toFixed(2); d.imp = +d.imp.toFixed(2); d.com = +d.com.toFixed(2); d.env = +d.env.toFixed(2);
          }
          delete p._ads;
          p.adSpend = +ads.toFixed(2); p.adsDirecto = p.adSpend; p.adsRepartido = 0; p.conPauta = ads > 0;
          p.profitNeto = +(p.profit - ads).toFixed(2); p.cpa = p.orders > 0 ? +(ads/p.orders).toFixed(2) : 0;
        }
        // Los que más mueven primero (lo que vendió o lo que gastó), así un producto con pauta
        // y sin ventas no queda al fondo ni pierde su serie diaria.
        byProduct.sort((a, b) => Math.max(b.revenue, b.adSpend) - Math.max(a.revenue, a.adSpend));
        byProduct.forEach((p, i) => { if (i >= 60) delete p.dias; });
        const pos = n => +Math.max(0, n || 0).toFixed(2);
        adsAtrib = {
          v: 2, porAnuncio, demo: !!demoMode,
          error: metaAdsOk ? null : metaAdsErr,
          directo: +directo.toFixed(2), repartido: 0,
          // Pauta que no es de un producto en particular.
          general: demoMode ? null : { meta: pos((totals.adSpendMeta||0) - directo), google: pos(totals.adSpendGoogle), tiktok: pos(totals.adSpendTiktok), ml: pos(totals.adSpendMl), otros: pos(totals.adSpendExtra) },
          sinAsignar: Object.entries(sinAsignar).sort((a,b)=>b[1]-a[1]).slice(0, 8).map(([c, m]) => ({ campana: c, monto: +m.toFixed(2) })),
          sinVentas: [],
        };
      }

      // ── Clientes nuevos vs recurrentes ──
      // "Recurrente" = compró también en el período anterior (aprox.: la ventana
      // de comparación es el período previo, no todo el historial).
      const allOrdersDe = raw => [...(raw?.orders_detail||[]), ...(raw?.ml_data?.ml_orders_detail||[])];
      const custKey = o => String(o.cust||"").trim().toLowerCase();
      const prevCust = new Set(allOrdersDe(prev.raw).map(custKey).filter(Boolean));
      const ordersByCust = {}; let custSinDato = 0;
      for (const o of allOrdersDe(curr.raw)) { const c = custKey(o); if (!c) { custSinDato++; continue; } ordersByCust[c] = (ordersByCust[c]||0)+1; }
      let custNuevos = 0, custRecurrentes = 0;
      for (const c of Object.keys(ordersByCust)) { if (prevCust.has(c)) custRecurrentes++; else custNuevos++; }
      const custTotal = custNuevos + custRecurrentes;
      const clientes = { nuevos:custNuevos, recurrentes:custRecurrentes, total:custTotal, sinDato:custSinDato,
        repeatRate: custTotal>0 ? custRecurrentes/custTotal : 0,
        repitenEnPeriodo: Object.values(ordersByCust).filter(n=>n>1).length };

      // ── Serie del dólar del período (para el modo USD del dashboard) ──
      const histMapFinal = await dolarAdsHistProm.catch(()=>null);
      // Un solo dólar operativo para todo el dashboard: el modo "Mostrar en dólares"
      // usa la MISMA cotización efectiva de Costos que se usa para el gasto de Ads y
      // los costos USD. Fallback al histórico día por día solo si no hay dólar de
      // Costos configurado.
      const dolarSerie = {};
      if (dolarCostosEf > 0) {
        for (let d = since; d <= until; d = addDays(d, 1)) dolarSerie[d] = dolarCostosEf;
      } else if (histMapFinal && histMapFinal.size) {
        for (let d = since; d <= until; d = addDays(d, 1)) { const v = dolarDeFecha(histMapFinal, d); if (v) dolarSerie[d] = v; }
      }
      const dolarActual = dolarCostosEf > 0 ? dolarCostosEf : ((histMapFinal && dolarDeFecha(histMapFinal, until)) || dolarAdsFallback || 0);

      // ── Calidad del dato / configuración — para que el dashboard diga cuándo
      // el número puede no ser exacto en vez de mostrarlo con pinta de real ──
      const sinCogsNombres = [];
      const _idxCurr = costIndexOf(curr.raw);
      for (const p of (curr.raw?.products||[])) for (const v of (p.variants||[])) {
        const has = _idxCurr[_norm(v.sku)] != null || _idxCurr[_norm(v.id)] != null;
        if ((v.units_sold||0)>0 && !has) sinCogsNombres.push(prodLabel(p, v));
      }
      for (const m of (curr.raw?.ml_data?.ml_products||[])) { if ((m.units||0)>0 && cogsMap["ml:"+m.id]==null) sinCogsNombres.push("ML · "+(m.nombre||m.id)); }
      const rawQ = curr.raw?.quality || {};
      const quality = {
        productosSinCogs: sinCogsNombres.length,
        productosSinCogsNombres: sinCogsNombres.slice(0,6),
        impuestosSinConfig: !(pctImp>0),
        envioSinConfig: envioModoTienda==="fijo" && !(envioProm>0),
        // Solo avisa si hay ventas MP sin cargo REAL matcheado (ni por receipt de
        // Shopify ni por gateway_id de TN) y sin % configurado.
        mpSinConfig: mpPctEstimado && (curr.raw?.orders_detail||[]).some(o=>esMPPay(o.pay) && !mpRefCache[o.id] && !(o.mpPayId && feeByPayId[o.mpPayId]!=null) && !(o.platform==="tiendanube" && (tnFeeCache[o.id]?.f!=null || tnRateFee(o)!=null))),
        tnRatesOk: !!(tnRates && tnRates.providers && tnRates.providers.some(p => p.rates && p.rates.length)),
        tnRatesDias: tnRates && tnRates.providers ? [...new Set(tnRates.providers.flatMap(p => (p.rates||[]).flatMap(r => (r.rates_definition||[]).map(d => d.days_to_withdraw_money))).filter(x => x != null))].sort((a,b)=>a-b) : [],
        tnFees: { conTarifa: (curr.raw?.orders_detail||[]).filter(o=>o.platform==="tiendanube" && tnFeeCache[o.id]?.f==null && tnRateFee(o)!=null).length, conCargo: (curr.raw?.orders_detail||[]).filter(o=>o.platform==="tiendanube" && tnFeeCache[o.id]?.f!=null).length, sinCargo: (curr.raw?.orders_detail||[]).filter(o=>o.platform==="tiendanube" && tnFeeCache[o.id]?.f==null).length, pendientes: (curr.raw?.orders_detail||[]).filter(o=>o.platform==="tiendanube" && !tnFeeCache[o.id]).length, nuevas: tnFeesNuevas, diag: (mlMpAcc !== "__none__" && mpTokenOk) ? null : tnFeesDiag, muestra: tnFeesMuestra },
        mpPctEstimado,
        tnMp: (()=>{ const ords=(curr.raw?.orders_detail||[]).filter(o=>o.platform==="tiendanube" && esMPPay(o.pay)); if(!ords.length) return null;
          const conMp=ords.filter(o=>o.mpPayId && feeByPayId[o.mpPayId]!=null).length; const conTn=ords.filter(o=>tnFeeCache[o.id]?.f!=null).length;
          return { total: ords.length, conMp, conTn, mpToken: mlMpAcc !== "__none__" && !!mpTokenOk }; })(),
        // Cobertura del cargo REAL de Mercado Pago en las ventas de la tienda del
        // período: cuántas cruzaron con su pago, a qué % promedio, cuántas fueron
        // en cuotas con financiación a cargo del vendedor y cuántas usan el % de respaldo.
        mpResumen: (()=>{ const ords=(curr.raw?.orders_detail||[]).filter(o=>esMPPay(o.pay)); if(!ords.length) return null;
          let conReal=0, revReal=0, feeT=0, conInfo=0, cuotasN=0, finN=0, finT=0, sinReal=0;
          for (const o of ords) { const rev=parseFloat(o.revenue)||0; const f=realMpDe(o, feeByRef, feeByPayId);
            if (f!=null) { conReal++; revReal+=rev; feeT+=f; const mi=mpInfoDe(o); if (mi) { conInfo++; if (mi.c>1) cuotasN++; if (mi.fin>0) { finN++; finT+=mi.fin; } } }
            else sinReal++; }
          return { total:ords.length, conReal, sinReal, pctReal: revReal>0 ? +(feeT/revReal*100).toFixed(2) : null, conInfo, cuotasN, finN, finFee:+finT.toFixed(2), pctFallback:+(mpPctCfg*100).toFixed(2), fallbackEstimado: mpPctEstimado, mpToken: mlMpAcc !== "__none__" && !!mpTokenOk }; })(),
        mpConectado: mlMpAcc !== "__none__" && !!(mpCommCurr && (Object.keys(mpCommCurr.feeByPayId||{}).length || Object.keys(mpCommCurr.feeByRef||{}).length)),
        // Shopify: el cargo real de MP SOLO sale de la API de MP (Shopify no lo
        // expone). Sin cuenta de MP conectada → aviso con CTA; con cuenta pero
        // sin match → diagnóstico de qué trae el receipt.
        shMp: (()=>{ const ords=(curr.raw?.orders_detail||[]).filter(o=>o.platform==="shopify" && /mercado[\s_-]*pago/i.test(o.pay||"")); if(!ords.length) return null;
          const conRef=ords.filter(o=>mpRefCache[o.id]).length, conFee=ords.filter(o=>realMpDe(o, feeByRef, feeByPayId)!=null).length;
          return { total: ords.length, conRef, conFee, mpToken: mlMpAcc !== "__none__" && !!mpTokenOk, muestra: shFeesMuestra, sinRef: ords.filter(o=>!mpRefCache[o.id]).length, estados: shMpDiag.estados }; })(),
        dolarAdsHistorico: dolarAdsHistDias>0,
        tnTruncated: !!rawQ.tn_truncated, mlTruncated: !!rawQ.ml_truncated,
        canceladasExcluidas: rawQ.cancelled_excluded||0,
        reembolsosParciales: rawQ.partial_refund_orders||0,
        mlDevueltas: (curr.raw?.ml_data?.ml_orders_detail||[]).filter(o=>o.refunded).length,
      };
      if (demoMode) {
        // Tienda DEMO: cada venta trae su cargo real (saleFee) — sin avisos de
        // "conectá Mercado Pago" ni cargos de Tienda Nube pendientes de leer.
        const nTiendaDemo = (curr.raw?.orders_detail||[]).length;
        Object.assign(quality, { mpSinConfig: false, tnMp: null, shMp: null,
          tnFees: { conTarifa: 0, conCargo: nTiendaDemo, sinCargo: 0, pendientes: 0, nuevas: 0, diag: null, muestra: null } });
      }

      // Desglose de facturación TN: revenue = neto (bruto − descuento) + envío
      // cobrado al cliente — igual que la facturación que reporta el admin de TN.
      // Acá exponemos cada componente para que el total siempre sea auditable.
      const fB = curr.raw?.facturacion || null;
      const envioClienteTot = (curr.raw?.orders_detail||[]).reduce((s,o)=>s+(parseFloat(o.envioCliente)||0),0);
      const facturacionBreakdown = fB ? {
        bruto: fB.bruto, descuento: fB.descuento, neto: fB.neto,
        envioCliente: +envioClienteTot.toFixed(2),
        conEnvio: +(fB.neto + envioClienteTot).toFixed(2),
      } : null;
      // Desglose del Ad Spend de Meta: gasto original por moneda → conversión a
      // ARS (cotización histórica por día) → fee sobre pauta → total del dashboard.
      const adSpendBreakdown = Object.keys(adsBd.porMoneda).length ? {
        porMoneda: Object.fromEntries(Object.entries(adsBd.porMoneda).map(([k,v])=>[k, +v.toFixed(2)])),
        convertido: +adsBd.convertido.toFixed(2),
        cotizTipo: dolarAdsTipo,
        cotizAjuste: +(dolarAdsAjuste*100).toFixed(2),
        cotizOperativo: dolarCostosEf > 0, // true = se usó el dólar único de Costos (no el histórico día por día)
        cotizProm: adsBd.rateDias>0 ? +(adsBd.rateSum/adsBd.rateDias).toFixed(2) : null,
        diasSinCotiz: adsBd.sinCotiz,
        feePct: adsBd.convertido>0 ? +(adsBd.feeMonto/adsBd.convertido*100).toFixed(2) : 0,
        feeMonto: +adsBd.feeMonto.toFixed(2),
        fx: Object.keys(adsBd.fx).length ? adsBd.fx : null, // unidades de cada moneda por 1 USD (cuentas que no están en ARS ni USD)
        total: +(adsBd.convertido + adsBd.feeMonto).toFixed(2), // convertido + fees por cuenta (feeAd global ya no aplica)
        porCuenta: adsBd.porCuenta.filter(c => c.ars > 0.005 || c.orig > 0.005).sort((a, b) => b.ars - a.ars),
      } : null;

      // engineV: versión del motor de métricas. Se sube cuando cambia la DEFINICIÓN
      // de una métrica (v2 = facturación TN incluye envío cobrado al cliente;
      // v3 = corte de día TN en hora argentina; v4 = envío ML real con descuentos; v5 = envío ML en cero para ventas devueltas; v6 = Net Revenue = contribución antes de pauta) para que los caches del
      // cliente (P&L mensual) descarten resultados viejos.
      // Recompra (19/oct/2026): % de la facturación de clientes que ya habían comprado. Lee el índice de
      // primeras compras, le suma las de este cálculo (período actual y anterior) y calcula ambos períodos.
      let recompra = null;
      try {
        const vCurr = recompraVentas(curr.raw), vPrev = recompraVentas(prev.raw);
        if (vCurr.length || vPrev.length) {
          const col = db.collection("users").doc(uid).collection("clientes_idx");
          const snaps = await db.getAll(...RECOMPRA_SHARDS.map(x => col.doc(x)));
          const idx = {}; snaps.forEach(sn => { if (sn.exists) Object.assign(idx, sn.data().m || {}); });
          const nuevas = recompraNuevas([...vPrev, ...vCurr], idx);
          Object.assign(idx, nuevas);
          if (!demoMode && Object.keys(nuevas).length) {
            const porShard = {}; for (const [h, v] of Object.entries(nuevas)) { const sh = "s" + h[0]; (porShard[sh] = porShard[sh] || {})[h] = v; }
            const b = db.batch(); for (const [sh, m] of Object.entries(porShard)) b.set(col.doc(sh), { m }, { merge: true }); await b.commit();
          }
          const desde = userData.clientesIdxDesde || null; // mes más viejo ya cargado por el backfill
          recompra = { ...recompraDe(vCurr, idx), prev: vPrev.length ? recompraDe(vPrev, idx) : null, historialDesde: desde, historialCompleto: !!userData.clientesIdxCompleto };
        }
      } catch (e) { console.warn("[daily_metrics] recompra:", e.message); }
      _ms.detalles = Date.now() - _tEnr;
      console.log(`[daily_metrics] ${uid} ${cacheKey} ms`, JSON.stringify(_ms), enrParcial ? "detalles parciales" : "");
      const responseBody = { engineV: 6, fp, _ms, enrParcial, rows, recompra, prevRows, totals, prevTotals, prevTotalsHora, prevHasta, byDow, byChannel, byChannelDaily, sales, byProduct, byProductAdsModo: adsAtrib?.porAnuncio ? "por_anuncio" : "prorrateo_revenue_diario", adsAtrib, clientes, facturacionBreakdown, adSpendBreakdown,
        cashflow: { ...(mpCommCurr.cashflow||{}), financingFee: mpCommCurr.financingFee||0, retenciones: mpCommCurr.retenciones||0 },
        // Percepciones/retenciones de ML del período: total leído de los pagos, si se
        // descuentan (opt-in) y cuántas órdenes del período tienen el dato.
        mlRetenciones: { total: +(mlRetCurr.retencionesML||0).toFixed(2), on: mlRetOn, conOrden: (curr.raw?.ml_data?.ml_orders_detail||[]).filter(o=>mlRetDeOrden(o)>0).length, ordenes: (curr.raw?.ml_data?.ml_orders_detail||[]).length },
        dolarSerie, dolarActual, quality,
        since, until, prevSince, prevUntil,
        meta: { hasMetaData: Object.keys(metaCurr).length>0, hasStoreData: Object.keys(curr.dailyRevenue).length>0, metaAccountsCount: metaAccounts.length,
          mlAdsFuente: mlAdsAutoCurr!=null ? "auto" : "sin_datos",
          googleAdsFuente: gAdsAutoCurr!=null ? "auto" : "sin_datos",
          // Sin carga manual de respaldo, un 0 silencioso en Mercado Ads sería
          // ganancia inflada: el front avisa igual que con Google Ads.
          mlAdsConectado: demoMode || (userData.stores||[]).some(s=>s.type==="mercadolibre"),
          googleAdsConectado: demoMode || !!userData.googleAds?.refresh_token,
          googleAdsDiag: (userData.googleAds?.refresh_token && gAdsAutoCurr==null) ? gadsDiag : null,
          tiktokAdsConectado: !!userData.tiktokAds?.access_token,
          tiktokAdsFuente: ttAutoCurr!=null ? "auto" : "sin_datos",
          tiktokAdsDiag: (userData.tiktokAds?.access_token && ttAutoCurr==null) ? ttDiag : null,
          stockDegradado: curr.degradado || prev.degradado || null, // ts del snapshot servido cuando TN/ML no respondieron en vivo
          stockDegradadoMotivo: curr.degradadoMotivo || prev.degradadoMotivo || null, // qué falló exactamente (timeout, HTTP, red)
          mlAdsDebug, mlEnvioDebug,
          metaTokenExpired: !!metaErr.expired && !metaErr.ok,
          // El Dashboard necesita distinguir "no gastó" de "no pude leer Meta".
          // metaFallo = NINGUNA cuenta se pudo leer (el gasto quedó en $0).
          // Si alguna sí entró, es metaParcial: solo faltan esas cuentas.
          metaFallo: !!metaErr.fallo && !metaErr.ok,
          metaParcial: (!!metaErr.fallo && metaErr.ok > 0) ? (metaErr.cuentas || []).slice(0, 10) : null,
          metaPermisos: !!metaErr.permisos,
          metaMotivo: metaErr.motivo || null,
          costosConfigurados: { cogs: Object.keys(cogsMap).length, impuestos: pctImp*100, impuestosML: pctImpML*100, mpPct: mpPctCfg*100, plataforma: pctPlat*100, pago: pctPago*100, envioProm, envioModo: envioModoTienda, mlFlex: envioMlFlex, fulfillment: fulfillFee, fijosMensual, costosAdic: costosAdicList.length, feeAd: feeAd*100, dolar: +dolarValorEf.toFixed(2), dolarAdsTipo, dolarAdsHistDias, dolarAdsFallback: +dolarAdsFallback.toFixed(2) } } };
      // Guardar caché + registrar el rango en el warmer (best-effort: si Firestore
      // falla acá, la respuesta en vivo sale igual). Respuesta DEGRADADA (snapshot
      // viejo porque TN/ML no respondieron): NO se cachea — sería congelar datos
      // vencidos como si fueran frescos.
      try {
        if (responseBody.meta?.stockDegradado) throw Object.assign(new Error("skip-cache"), { _skip: true });
        const nowIso = new Date().toISOString();
        // Guard de tamaño (mismo criterio que saveStockCache en api/stock.js):
        // Firestore rechaza docs >1MB y el catch de acá abajo se lo tragaba →
        // los rangos grandes NUNCA quedaban cacheados y cada visita recalculaba
        // en vivo. Si no entra completo, se cachea una versión recortada (sin
        // byChannelDaily, byProduct a 50) que alcanza para pintar KPIs y filas.
        let bodyStr = JSON.stringify(responseBody);
        if (bodyStr.length > 850000) {
          const trimmed = { ...responseBody, byProduct: (responseBody.byProduct || []).slice(0, 50), trimmed: true };
          delete trimmed.byChannelDaily;
          bodyStr = JSON.stringify(trimmed);
        }
        if (bodyStr.length > 850000) {
          console.error(`margenes cache: rango ${cacheKey} no entra en Firestore ni recortado (${bodyStr.length} bytes) — no se cachea`);
        } else {
          await cacheRef.set({ body: bodyStr, cachedAt: nowIso, ts: Date.now() });
        }
        // Un documento por rango, NO un mapa dentro de un único doc global.
        // Antes todas las cuentas escribían en system/margenes_warm: Firestore
        // admite ~1 escritura por segundo por documento y tiene un techo de 1 MB
        // por doc — con cientos de cuentas eso se traba y después revienta.
        await db.collection("system_warm_margenes").doc(warmDocId(uid, cacheKey)).set({
          uid, key: cacheKey,
          days: req.query.date_from ? null : days,
          date_from: req.query.date_from || null, date_to: req.query.date_to || null,
          // lastAccess solo lo actualizan los requests de usuarios reales — el
          // warmer no se retroalimenta a sí mismo para siempre.
          ...(req.query.warm === "1" ? {} : { lastAccess: nowIso }),
          // Con detalles por venta sin terminar, al frente de la cola del cron (que tiene más tiempo y los completa).
          lastWarm: enrParcial ? new Date(0).toISOString() : nowIso,
        }, { merge: true });
      } catch(e) { console.error("margenes cache set error:", e.message); }
      return res.json(responseBody);
    } catch(e) { console.error("Dashboard error:", e); return res.status(500).json({ error: e.message }); }
  }

  // ── Warmer del dashboard Márgenes (cron cada 5 min) ──
  // Recalcula EN VIVO los rangos más desactualizados que algún usuario haya
  // mirado en las últimas 48h y refresca su caché. Antes hacía UNO por corrida:
  // con 300 cuentas eso son 25 horas de vuelta, o sea nunca. Ahora va un lote
  // en paralelo, con rotación por lastWarm (el que hace más tiempo no se
  // recalcula va primero) y respetando el presupuesto de tiempo de la función.
  if (action === 'warm_margenes') {
    const t0 = Date.now();
    const DEADLINE = 55000;
    try {
      const db = initAdmin();
      const hace48h = new Date(Date.now() - 48*3600000).toISOString();
      let activos = [];
      try {
        // orderBy de un solo campo → usa el índice automático, sin índice compuesto.
        const snap = await db.collection("system_warm_margenes").orderBy("lastWarm", "asc").limit(200).get();
        activos = snap.docs.map(d => d.data()).filter(e => e && e.uid && (e.lastAccess||"") >= hace48h);
      } catch(e) { console.error("warm_margenes query error:", e.message); }

      // Compatibilidad: migrar el registro viejo (un único doc con un mapa
      // "entries") a la colección nueva, de a poco y sin bloquear la corrida.
      if (!activos.length) {
        try {
          const legacy = await db.collection("system").doc("margenes_warm").get();
          const entries = Object.values((legacy.data()||{}).entries || {});
          const vivos = entries.filter(e => e && e.uid && (e.lastAccess||"") >= hace48h);
          if (vivos.length) {
            const batch = db.batch();
            for (const e of vivos.slice(0, 400)) {
              batch.set(db.collection("system_warm_margenes").doc(warmDocId(e.uid, e.key)), e, { merge: true });
            }
            await batch.commit();
            activos = vivos;
          }
        } catch(e) { console.error("warm_margenes migracion error:", e.message); }
      }

      if (!activos.length) return res.json({ ok: true, warmed: [], motivo: "sin rangos activos en 48h" });
      activos.sort((a,b) => String(a.lastWarm||"").localeCompare(String(b.lastWarm||"")));

      // Cada recálculo tarda 30-50s, así que van en paralelo. El tope es bajo a
      // propósito: son subrequests reales contra la propia función.
      const LOTE = 4;
      const tanda = activos.slice(0, LOTE);
      const resultados = await Promise.all(tanda.map(async e => {
        if (Date.now() - t0 > DEADLINE) return { key: `${e.uid}|${e.key}`, ok: false, error: "sin tiempo" };
        try {
          const url = new URL(`https://${req.headers.host}/api/orders`);
          url.searchParams.set("action","daily_metrics"); url.searchParams.set("uid", e.uid); url.searchParams.set("warm","1");
          if (e.date_from && e.date_to) { url.searchParams.set("date_from", e.date_from); url.searchParams.set("date_to", e.date_to); }
          else url.searchParams.set("days", String(e.days || 30));
          // Subrequest server→server con el mismo CRON_SECRET: el warmer recalcula
          // la caché de uids ajenos y no tiene (ni debe tener) token de usuario.
          const r = await fetch(url.toString(), {
            headers: { host: req.headers.host, Authorization: `Bearer ${process.env.CRON_SECRET || ''}` },
            signal: AbortSignal.timeout(50000),
          });
          const j = await r.json().catch(() => ({}));
          return { key: `${e.uid}|${e.key}`, ok: r.ok && !j.error, error: j.error || null };
        } catch(err) { return { key: `${e.uid}|${e.key}`, ok: false, error: err.message }; }
      }));
      return res.json({ ok: true, pendientes: activos.length, warmed: resultados, ms: Date.now()-t0 });
    } catch(e) { console.error("warm_margenes error:", e.message); return res.status(500).json({ error: e.message }); }
  }

  // ── fin Rendimiento ──────────────────────────────────────────────────────

  if (!uid) return res.status(401).json({ error: "uid requerido" });

  let platform = 'tiendanube', storeId, accessToken, shop, mlUserId, mlToken;
  let dbRef, demoMain = false;
  let userData = null; // la misma copia a la que ensureShopifyToken le renueva el token
  try {
    dbRef = initAdmin();
    const userSnap = await dbRef.collection("users").doc(uid).get();
    // Tienda DEMO: no hay credenciales reales — se responde desde demo_orders
    // (bloque "Tienda DEMO" más abajo) sin tocar TN / Shopify / ML.
    demoMain = userSnap.exists && esDemo(userSnap.data());
    if (userSnap.exists && !demoMain) {
      userData = userSnap.data() || {};
      const stores = userData.stores || [];
      const tnStore = stores.find(s => s.type === "tiendanube");
      const shStore = stores.find(s => s.type === "shopify");
      const mlStore = stores.find(s => s.type === "mercadolibre" || s.type === "meli");
      if (shStore) await ensureShopifyToken(dbRef, uid, shStore);
      // Shopify tiene prioridad si está conectado
      if (shStore?.accessToken && shStore?.shop) {
        platform = 'shopify';
        shop = shStore.shop;
        accessToken = shStore.accessToken;
      } else if (tnStore?.accessToken && tnStore?.storeId) {
        platform = 'tiendanube';
        storeId = tnStore.storeId;
        accessToken = tnStore.accessToken;
      }
      // ML (en paralelo a la plataforma primaria, para que stats sume todo)
      const mlVentasStats = String(userSnap.data().margenesMlVentas || "");
      if (mlStore && mlVentasStats !== "__none__") {
        try {
          const tok = await getValidMLToken(dbRef, uid, mlVentasStats || null); // cuenta de ventas ML
          if (tok?.accessToken && tok?.userId) { mlUserId = tok.userId; mlToken = tok.accessToken; }
        } catch (_) {}
      }
    }
  } catch(e) {
    console.error("Error fetching user store:", e.message);
    return res.status(500).json({ error: "Error al obtener credenciales" });
  }
  if (!accessToken && !demoMain) return res.status(403).json({ error: "Tienda no conectada" });

  // ── Helpers Shopify ───────────────────────────────────────────────────
  const SH_HEADERS = { 'X-Shopify-Access-Token': accessToken, 'Content-Type': 'application/json' };
  const SH_BASE = platform === 'shopify' ? `https://${shop}/admin/api/2026-07` : null;

  async function fetchShopifyOrders(from, to, extraParams = '') {
    let all = [], url = `${SH_BASE}/orders.json?limit=250&status=any&financial_status=paid&created_at_min=${encodeURIComponent(from)}&created_at_max=${encodeURIComponent(to)}&fields=id,total_price,created_at${extraParams}`;
    while (url) {
      const r = await fetch(url, { headers: SH_HEADERS });
      if (!r.ok) break;
      const d = await r.json();
      const batch = d.orders || [];
      all = all.concat(batch);
      if (batch.length < 250) break;
      const link = r.headers.get('Link') || '';
      const next = link.match(/<([^>]+)>;\s*rel="next"/);
      url = next ? next[1] : null;
    }
    return all;
  }

  const calcStats = (orders, isShopify) => ({
    count: orders.length,
    revenue: orders.reduce((sum, o) => sum + parseFloat(isShopify ? (o.total_price || 0) : (o.total || 0)), 0),
    units: orders.reduce((sum, o) => {
      // Shopify: line_items[].quantity. TN: products[].quantity.
      const items = isShopify ? (o.line_items || []) : (o.products || []);
      return sum + items.reduce((s, it) => s + (parseInt(it.quantity) || 0), 0);
    }, 0),
  });

  // ── ML orders helper ───────────────────────────────────────────
  // Trae todas las órdenes paid (no canceladas) en el rango con paginación.
  async function fetchMLOrdersInRange(from, to) {
    if (!mlUserId || !mlToken) return [];
    const all = [];
    const fromISO = new Date(from).toISOString().replace("Z", "-00:00");
    const toISO = new Date(to).toISOString().replace("Z", "-00:00");
    for (let offset = 0; offset < 2000; offset += 50) {
      try {
        const url = `https://api.mercadolibre.com/orders/search?seller=${mlUserId}&order.status=paid&order.date_created.from=${encodeURIComponent(fromISO)}&order.date_created.to=${encodeURIComponent(toISO)}&limit=50&offset=${offset}&sort=date_desc`;
        const r = await fetch(url, { headers: { Authorization: `Bearer ${mlToken}` } });
        if (!r.ok) break;
        const d = await r.json();
        const batch = d.results || [];
        all.push(...batch);
        if (batch.length < 50) break;
      } catch (_) { break; }
    }
    return all;
  }
  const calcMLStats = (mlOrders) => ({
    count: mlOrders.length,
    revenue: mlOrders.reduce((s, o) => s + (parseFloat(o.total_amount) || 0), 0),
    units: mlOrders.reduce((s, o) => s + ((o.order_items || []).reduce((u, it) => u + (parseInt(it.quantity) || 0), 0)), 0),
  });
  const mergeStats = (a, b) => ({
    count: (a.count || 0) + (b.count || 0),
    revenue: (a.revenue || 0) + (b.revenue || 0),
    units: (a.units || 0) + (b.units || 0),
  });

  try {
    // ── Tienda DEMO ───────────────────────────────────────────────────────
    // Pedidos ficticios (users/{uid}/demo_orders) en el formato crudo de Tienda
    // Nube / Mercado Libre, con la misma forma de respuesta de cada tab/acción.
    // cupon_link sigue por el camino normal (solo escribe en Firestore).
    if (demoMain && action !== 'cupon_link') {
      const lista = n => Array.from({ length: n }, (_, i) => ({ id: i }));
      // STATS (Home KPIs): período actual vs anterior, tienda + ML
      if (tab === 'stats') {
        const { from, to, prevFrom } = req.query;
        if (!from) return res.status(400).json({ error: 'from required' });
        const toDate = to || new Date().toISOString();
        const { ventas } = await leerDemo(dbRef, uid, prevFrom || from, toDate);
        const tFrom = Date.parse(from), tTo = Date.parse(toDate), tPrev = prevFrom ? Date.parse(prevFrom) : null;
        const enCur  = v => { const t = Date.parse(v.fecha); return t >= tFrom && t <= tTo; };
        const enPrev = v => { const t = Date.parse(v.fecha); return tPrev != null && t >= tPrev && t < tFrom; };
        const statsTn = f => calcStats(ventas.filter(v => v.canal !== "ml" && f(v)).map(tnOrderDemo), false);
        const statsMl = f => calcMLStats(ventas.filter(v => v.canal === "ml" && f(v)).map(mlOrderDemo));
        const primaryCurrent = statsTn(enCur), primaryPrev = statsTn(enPrev);
        const mlCurrent = statsMl(enCur), mlPrev = statsMl(enPrev);
        return res.status(200).json({
          current: mergeStats(primaryCurrent, mlCurrent),
          prev: mergeStats(primaryPrev, mlPrev),
          breakdown: { primary: primaryCurrent, ml: mlCurrent },
        });
      }
      // ML_ENVIOS: ventas ML de los últimos N días con el estado del envío
      if (tab === 'ml_envios') {
        const dias = Math.min(parseInt(req.query.days) || 14, 30);
        const { ventas } = await leerDemo(dbRef, uid, new Date(Date.now() - dias * 86400000).toISOString(), new Date().toISOString());
        const SHIP_ML = { empaquetar: ["ready_to_ship", "ready_to_print"], enviar: ["ready_to_ship", "printed"], enviado: ["shipped", null], entregado: ["delivered", null] };
        const orders = ventas.filter(v => v.canal === "ml").map(v => {
          const o = mlOrderDemo(v);
          const [status, substatus] = SHIP_ML[v.estadoEnvio] || SHIP_ML.entregado;
          return {
            id: String(o.id), fecha: o.date_created || "",
            comprador: o.buyer?.nickname || "—",
            items: (o.order_items || []).map(it => ({ titulo: it.item?.title || "", qty: parseInt(it.quantity) || 0 })),
            total: parseFloat(o.total_amount) || 0,
            envio: { status, substatus, lt: "drop_off", tracking: null },
          };
        });
        return res.status(200).json({ orders, mlConectado: true });
      }
      // Cupones (Canjes): las ventas demo con descuento, bajo un código ficticio
      if (action === 'coupons') {
        const { desde, hasta } = req.query;
        const desdeISO = desde ? `${desde}T00:00:00-0300` : null;
        const hastaISO = hasta ? `${hasta}T23:59:59-0300` : null;
        const { ventas } = await leerDemo(dbRef, uid, desde || null, hasta || null);
        const agg = cuponDemoAgg(ventas);
        const coupons = agg.usos ? [{ code: CUPON_DEMO, type: "percentage", value: "10", usosPeriodo: agg.usos, ventasPeriodo: agg.ventas, descuentoPeriodo: agg.descuento }] : [];
        return res.status(200).json({ coupons, totalPedidosAnalizados: ventas.filter(v => v.canal !== "ml").length, couponsListError: null, couponsListados: coupons.length, periodo: { desde: desdeISO, hasta: hastaISO } });
      }
      if (action === 'crear_cupon') {
        const code = String(req.query.code || "").toUpperCase().trim();
        const tipoCup = req.query.tipo === "absolute" ? "absolute" : "percentage";
        const valorCup = parseFloat(req.query.valor);
        if (!/^[A-Z0-9_-]{2,40}$/.test(code)) return res.status(400).json({ error: "Código inválido: solo letras, números y guiones (2 a 40 caracteres, sin espacios)." });
        if (!isFinite(valorCup) || valorCup <= 0 || (tipoCup === "percentage" && valorCup > 100)) return res.status(400).json({ error: "Valor de descuento inválido." });
        return res.json({ ok: true, creado: true, code, id: null, type: tipoCup, value: String(valorCup) }); // demo: no se crea en ninguna tienda
      }
      if (action === 'cancelar_canje') return res.json({ ok: true, demo: true }); // demo: no toca ninguna tienda
      // Envíos: solo el canal tienda (ML despacha con su logística → ml_envios)
      const { ventas } = await leerDemo(dbRef, uid);
      const tienda = ventas.filter(v => v.canal !== "ml"); // ya vienen de la más nueva a la más vieja
      if (tab === 'bulk_lookup') {
        if ((parseInt(req.query.page) || 1) > 1) return res.status(200).json([]);
        return res.status(200).json(tienda.slice(0, 200).map(v => { const o = tnOrderDemo(v); return { id: o.id, number: o.number, contact_name: o.contact_name, products: o.products }; }));
      }
      if (tab === 'total') return res.status(200).json(lista(tienda.length));
      if (tab === 'cobrar') return res.status(200).json([]); // todas las ventas demo están pagas
      if (tab === 'empaquetar' || tab === 'enviar') {
        const sel = tienda.filter(v => v.estadoEnvio === tab).map(tnOrderDemo);
        if (_countOnly) return res.status(200).json(lista(sel.length));
        if (req.query.quick === '1') return res.status(200).json(sel.slice(0, 50));
        return res.status(200).json(sel);
      }
      if (q) {
        const sq = String(q).trim().toLowerCase().replace(/^#/, "");
        const hits = tienda.filter(v => {
          const c = v.cliente || {};
          return String(v.numero || "").includes(sq)
            || `${c.nombre || ""} ${c.apellido || ""}`.toLowerCase().includes(sq)
            || String(c.email || "").toLowerCase().includes(sq);
        });
        return res.status(200).json(hits.slice(0, 30).map(tnOrderDemo));
      }
      // Fallback: últimos pedidos pagados
      return res.status(200).json(tienda.slice(0, 200).map(tnOrderDemo));
    }

    // BULK LOOKUP (TN): trae una página de órdenes recientes para matchear SKUs
    // localmente. TN no soporta búsqueda por número de orden — hay que paginar
    // y filtrar local. El caso Shopify vive más abajo (necesita los helpers
    // shopifyFetchOrders/shopifyToTNFormat, que son const y todavía no existen acá).
    if (tab === 'bulk_lookup' && platform !== 'shopify') {
      const tnHeaders = { 'Authentication': `bearer ${accessToken}`, 'User-Agent': 'GrowithApp (contacto.growith@gmail.com)' };
      const page = parseInt(req.query.page) || 1;
      // Solo los campos que usa el estampado de SKUs (number + products) — el
      // payload completo de 200 órdenes pesaba ~1-2MB y hacía eterno el análisis.
      // Timeout de 40s: si TN está lenta devolvemos [] en vez de colgar la función.
      try {
        const r = await fetch(`https://api.tiendanube.com/v1/${storeId}/orders?per_page=200&page=${page}&fields=id,number,contact_name,products`, { headers: tnHeaders, signal: AbortSignal.timeout(40000) });
        if (!r.ok) return res.status(200).json([]);
        const data = await r.json();
        return res.status(200).json(Array.isArray(data) ? data : []);
      } catch (_) { return res.status(200).json([]); }
    }

    // ML_ENVIOS: pedidos de Mercado Libre para el panel de Envíos (solo
    // lectura — ML despacha con su propia logística; acá se ve el ESTADO).
    if (tab === 'ml_envios') {
      if (!mlUserId || !mlToken) return res.status(200).json({ orders: [], mlConectado: false });
      const dias = Math.min(parseInt(req.query.days) || 14, 30);
      const to = new Date();
      const from = new Date(Date.now() - dias * 86400000);
      const mlOrds = await fetchMLOrdersInRange(from.toISOString(), to.toISOString());
      // Estado real del envío: /shipments/{id} para los primeros 60 (lotes de 20).
      const shipIds = [...new Set(mlOrds.map(o => o.shipping?.id).filter(Boolean))].slice(0, 60);
      const shipInfo = {};
      for (let i = 0; i < shipIds.length; i += 20) {
        await Promise.all(shipIds.slice(i, i + 20).map(async id => {
          try {
            const r = await fetch(`https://api.mercadolibre.com/shipments/${id}`, { headers: { Authorization: `Bearer ${mlToken}` } });
            if (!r.ok) return;
            const j = await r.json();
            shipInfo[id] = { status: j.status || null, substatus: j.substatus || null, lt: j.logistic_type || null, tracking: j.tracking_number || null };
          } catch (_) {}
        }));
      }
      const orders = mlOrds.map(o => ({
        id: String(o.id),
        fecha: o.date_created || "",
        comprador: o.buyer?.nickname || o.buyer?.first_name || "—",
        items: (o.order_items || []).map(it => ({ titulo: it.item?.title || "", sku: it.item?.seller_sku || "", qty: parseInt(it.quantity) || 0 })),
        total: parseFloat(o.total_amount) || 0,
        shipmentId: o.shipping?.id ? String(o.shipping.id) : null,
        envio: o.shipping?.id ? (shipInfo[o.shipping.id] || null) : null,
      }));
      return res.status(200).json({ orders, mlConectado: true });
    }

    // ML_ETIQUETAS: PDF con las etiquetas de los envíos indicados (colecta /
    // envíos ME2 en "listo para despachar"). Para mandarlas al depósito sin
    // pasar por el sitio de ML. Devuelve base64 (≤ 50 envíos por llamada).
    if (tab === 'ml_etiquetas') {
      if (!mlUserId || !mlToken) return res.status(400).json({ error: "Mercado Libre no está conectado." });
      const ids = String(req.query.ids || "").split(",").map(s => s.trim()).filter(s => /^\d{5,20}$/.test(s)).slice(0, 50);
      if (!ids.length) return res.status(400).json({ error: "No hay envíos para imprimir." });
      try {
        const r = await fetch(`https://api.mercadolibre.com/shipment_labels?shipment_ids=${ids.join(",")}&response_type=pdf`, { headers: { Authorization: `Bearer ${mlToken}` }, signal: AbortSignal.timeout(40000) });
        const ct = String(r.headers.get("content-type") || "");
        if (!r.ok) { const j = await r.json().catch(() => ({})); return res.status(502).json({ error: `Mercado Libre no entregó las etiquetas (${r.status}): ${(j.message || j.error || "").toString().slice(0, 200)}` }); }
        if (!/pdf/i.test(ct)) return res.status(502).json({ error: "Mercado Libre devolvió un formato que no es PDF. Probá con menos envíos." });
        const buf = Buffer.from(await r.arrayBuffer());
        return res.status(200).json({ pdf: buf.toString("base64"), ids });
      } catch (e) { return res.status(502).json({ error: "No se pudieron bajar las etiquetas de Mercado Libre: " + e.message }); }
    }

    // STATS: facturado + count período actual vs anterior (para Home KPIs)
    // Compatible con TN, Shopify y ML — SUMA todas las plataformas conectadas.
    if (tab === 'stats') {
      const { from, to, prevFrom } = req.query;
      if (!from) return res.status(400).json({ error: 'from required' });
      const toDate = to || new Date().toISOString();

      // Fetch ML en paralelo a la plataforma primaria
      const mlCurrentP = fetchMLOrdersInRange(from, toDate);
      const mlPrevP = prevFrom ? fetchMLOrdersInRange(prevFrom, from) : Promise.resolve([]);

      let primaryCurrent, primaryPrev;
      if (platform === 'shopify') {
        [primaryCurrent, primaryPrev] = await Promise.all([
          fetchShopifyOrders(from, toDate),
          prevFrom ? fetchShopifyOrders(prevFrom, from) : Promise.resolve([]),
        ]);
        primaryCurrent = calcStats(primaryCurrent, true);
        primaryPrev = calcStats(primaryPrev, true);
      } else {
        const mkParams = (f, t) =>
          `payment_status=paid&created_at_min=${encodeURIComponent(f)}&created_at_max=${encodeURIComponent(t)}`;
        [primaryCurrent, primaryPrev] = await Promise.all([
          fetchAllPages(storeId, accessToken, mkParams(from, toDate)),
          prevFrom ? fetchAllPages(storeId, accessToken, mkParams(prevFrom, from)) : Promise.resolve([]),
        ]);
        primaryCurrent = calcStats(primaryCurrent, false);
        primaryPrev = calcStats(primaryPrev, false);
      }
      const [mlCurOrders, mlPrevOrders] = await Promise.all([mlCurrentP, mlPrevP]);
      const mlCurrent = calcMLStats(mlCurOrders);
      const mlPrev = calcMLStats(mlPrevOrders);
      return res.status(200).json({
        current: mergeStats(primaryCurrent, mlCurrent),
        prev: mergeStats(primaryPrev, mlPrev),
        breakdown: { primary: primaryCurrent, ml: mlCurrent }, // por si la UI quiere desglosar
      });
    }

    // ─── Helper: traduce orden Shopify → formato TN-compatible para que la UI
    // (buildOrdersFromAPI) la procese sin cambios ───
    const shopifyToTNFormat = (o) => {
      const sh = o.shipping_address || o.billing_address || {};
      const fulfillments = o.fulfillments || [];
      const isFulfilled = (o.fulfillment_status || "").toLowerCase() === "fulfilled" || fulfillments.some(f => (f.status || "").toLowerCase() === "success");
      const shStatus = isFulfilled ? "shipped" : (fulfillments.length > 0 ? "ready_to_ship" : "unpacked");
      // Shopify mete calle y número juntos en address1 ("Av. Siempreviva 742");
      // Andreani (XLSX y API) los necesita separados. Número al final o al
      // principio; si no hay, queda todo como calle y número vacío.
      const dir = partirDireccion(sh.address1);
      let calle = dir.calle, numero = dir.numero;
      // Sin altura en address1: si Dirección 2 EMPIEZA con un número ("1234", "N° 1234 3B"), esa es la
      // altura y el resto va al piso. Si no, queda VACÍA (19/oct/2026): antes se ponía "0" y Andreani
      // lo aceptaba como "sin numeración" → etiqueta sin altura. Envíos frena el pedido y pide el número.
      let a2Resto = null;
      if (!numero) {
        const m2 = String(sh.address2 || "").trim().match(/^(?:n[°ºo]\.?|nro\.?|n[uú]mero)?\s*(\d{1,6}[a-zA-Z]?)\b[\s,\-]*(.*)$/i);
        if (m2 && !soloDocumento(sh.address2)) { numero = m2[1]; a2Resto = m2[2].trim(); }
      }
      // Qué tipo de envío es (19/oct/2026). Nuestra tarifa del checkout trae ANDREANI_DOM / ANDREANI_SUC_<id>.
      const sl0 = o.shipping_lines?.[0] || {}; const slTitle = String(sl0.title || ""), slCode = String(sl0.code || "");
      const nuestroCodigo = /^ANDREANI_(SUC_\d+|DOM)$/.test(slCode);
      const sucIdCheckout = (/^ANDREANI_SUC_(\d+)/.exec(slCode) || [])[1] || null;
      const requiereEnvio = (o.line_items || []).some(li => li.requires_shipping !== false);
      // Retiro en el local / sin envío: no tiene dirección de envío (Shopify local pickup) o el método lo
      // dice, o nada del pedido se envía. NO es un envío de Andreani: antes entraba como domicilio a la
      // dirección de FACTURACIÓN. Se marca y no aparece en Por empaquetar / Por enviar.
      const tituloRetiroLocal = /retiro en (el |la |nuestro |nuestra )?(local|tienda|showroom|oficina|f[aá]brica|dep[oó]sito|domicilio del vendedor)|pick ?up|retir[aáo] por (el |la )?(local|tienda)|local pickup/i.test(slTitle) && !/andreani|sucursal|\bhop\b/i.test(slTitle);
      // Con método de envío pero SIN dirección (y sin nombre del comprador): casi siempre es Shopify
      // ocultando los datos protegidos del cliente (app sin permiso o plan sin acceso). NO se esconde
      // como retiro: queda marcado para que Envíos avise y no se haga una etiqueta vacía.
      const tieneMetodo = !!(o.shipping_lines && o.shipping_lines.length);
      const sinDatosCliente = !o.shipping_address && tieneMetodo && !tituloRetiroLocal && requiereEnvio;
      const noEnvio = !nuestroCodigo && !sinDatosCliente && (!o.shipping_address || tituloRetiroLocal || !requiereEnvio);
      // Sucursal / punto de retiro: nuestro código, o un título que lo dice ("retirá", "retiro", sucursal, HOP).
      const esPuntoRetiro = !noEnvio && (!!sucIdCheckout || /sucursal|punto|\bhop\b|retir[aáo]|pickup/i.test(slTitle));
      // Shopify no captura DNI de forma nativa; algunas tiendas lo piden en un
      // campo custom del checkout → llega en note_attributes. Lo buscamos por
      // nombres habituales (DNI/documento/cuit) para no emitir la etiqueta sin
      // documento del destinatario.
      const notas = Array.isArray(o.note_attributes) ? o.note_attributes : [];
      const docAttr = notas.find(a => /dni|documento|cuit|cuil|identific/i.test(String(a?.name || "")));
      // En Argentina muchas tiendas Shopify piden el DNI en el campo "Empresa" (company) del
      // checkout, y algunas en "Dirección 2": si ese campo es SOLO un documento, se usa como DNI
      // y no se manda como piso (15/oct/2026, zensleep: el DNI salía vacío en el Excel).
      const docA2 = soloDocumento(sh.address2);
      const contactDoc = String(docAttr?.value || "").replace(/\D/g, "") || soloDocumento(sh.company) || soloDocumento(o.billing_address?.company) || docA2;
      const piso = [docA2 ? "" : (a2Resto !== null ? a2Resto : String(sh.address2 || "").trim()), dir.extra].filter(Boolean).join(" ").slice(0, 60);
      return {
        id: o.id,
        number: o.order_number || (o.name || "").replace("#", "") || o.id,
        status: o.cancelled_at ? "cancelled" : "open",
        payment_status: (o.financial_status === "paid" || o.financial_status === "authorized") ? "paid" : (o.financial_status === "pending" ? "pending" : o.financial_status || ""),
        payment_authorized: o.financial_status === "authorized" || undefined,
        shipping_status: shStatus,
        contact_name: o.customer ? `${o.customer.first_name || ""} ${o.customer.last_name || ""}`.trim() : (sh.name || ""),
        contact_email: o.email || o.contact_email || o.customer?.email || "",
        // Teléfono del DESTINATARIO primero (19/oct/2026): en un regalo el del comprador no sirve para la entrega.
        contact_phone: sh.phone || o.phone || o.customer?.phone || o.billing_address?.phone || "",
        contact_identification: contactDoc,
        created_at: o.created_at,
        paid_at: o.processed_at,
        shipped_at: fulfillments[0]?.created_at || null,
        owner_note: o.note || "", // nota del pedido en Shopify (marca "DEPO:" → etiqueta)
        total: o.total_price,
        subtotal: o.subtotal_price,
        discount: o.total_discounts || "0",
        shipping_cost_customer: o.total_shipping_price_set?.shop_money?.amount || "0",
        shipping_address: {
          name: sh.first_name || "",
          last_name: sh.last_name || "",
          address: calle,
          number: numero,
          floor: piso,
          locality: sh.city || "",
          city: sh.city || "",
          zipcode: sh.zip || "",
          province: sh.province || "",
        },
        admin_url: shop ? `https://${shop}/admin/orders/${o.id}` : "",
        billing_address: o.billing_address ? { name: `${o.billing_address.first_name || ""} ${o.billing_address.last_name || ""}`.trim(), email: o.email || "", phone: o.billing_address.phone || "" } : null,
        shipping_option: o.shipping_lines?.[0]?.title || "Envío",
        // Punto de retiro en Shopify: no hay objeto estándar como en TN — las
        // apps de envío ponen el punto en el título del método y suelen pisar
        // shipping_address con la dirección del punto. Se arma un pickup
        // sintético para que el matcheo de sucursal Andreani y su verificación
        // contra la tienda trabajen igual que con Tienda Nube.
        no_envio: noEnvio || undefined,
        sin_datos_cliente: sinDatosCliente || undefined,
        no_envio_motivo: noEnvio ? (!requiereEnvio ? "Sin productos para enviar" : "Retiro en el local") : undefined,
        // Con NUESTRA tarifa, Shopify deja en shipping_address la CASA del comprador (no el punto): no se
        // usa como dirección del punto (el matcheo la comparaba contra la plantilla y podía elegir otro
        // punto en silencio); el punto se resuelve por el id. Con otra app/tarifa se mantiene, marcado
        // como "dirección del pedido" para que Envíos no lo dé por bueno sin confirmar.
        shipping_pickup_details: esPuntoRetiro
          ? { name: slTitle, origen: "shopify", dirEsDelPedido: !sucIdCheckout,
              address: sucIdCheckout ? { address: "", number: "", locality: "", city: "", zipcode: "", province: sh.province || "" } : { address: calle, number: numero, locality: sh.city || "", city: sh.city || "", zipcode: sh.zip || "", province: sh.province || "" },
              // Tarifa Growith·Andreani elegida en el checkout: el código trae el
              // id OFICIAL de la sucursal → Envíos emite sin adivinar el punto.
              andreaniSucursalId: (/^ANDREANI_SUC_(\d+)/.exec(String(o.shipping_lines?.[0]?.code || "")) || [])[1] || null }
          : null,
        andreani_sucursal_id: (/^ANDREANI_SUC_(\d+)/.exec(String(o.shipping_lines?.[0]?.code || "")) || [])[1] || null,
        andreani_checkout: /^ANDREANI_(SUC_\d+|DOM)$/.test(String(o.shipping_lines?.[0]?.code || "")),
        shipping_tracking_number: fulfillments[0]?.tracking_number || "",
        payment_details: { method: o.payment_gateway_names?.[0] || "" },
        gateway_name: o.payment_gateway_names?.[0] || "",
        storefront: "shopify",
        fulfillments: fulfillments.map(f => ({ status: (f.status || "").toLowerCase() === "success" ? "PACKED" : "PENDING", shipping: { option: { name: f.tracking_company || "" } } })),
        // Productos a ENVIAR (19/oct/2026): fuera lo que no se envía (requires_shipping false: tarjetas de
        // regalo, protección de envío, propinas), lo sacado del pedido o reembolsado (current_quantity) y, en un
        // pedido ya despachado en parte, lo que ya salió (fulfillable_quantity). El nombre lleva la variante
        // ("Anteojos Rojo - Negro") para que sin SKU no se confunda. Si nada queda, se usan las cantidades
        // originales para no dejar la etiqueta vacía.
        products: (() => {
          const parcial = String(o.fulfillment_status || "").toLowerCase() === "partial";
          const cantDe = li => { const cur = li.current_quantity != null ? Number(li.current_quantity) : Number(li.quantity) || 0; return parcial && li.fulfillable_quantity != null ? Math.min(cur, Number(li.fulfillable_quantity) || 0) : cur; };
          const mapLi = (li, q) => ({ name: li.name || li.title || "", product_name: li.title || li.name || "", variant: li.variant_title || "", quantity: q, price: li.price || "0", unit_price: li.price || "0", sku: li.sku || "" });
          const env = (o.line_items || []).filter(li => li.requires_shipping !== false);
          const lst = env.map(li => mapLi(li, cantDe(li))).filter(p => p.quantity > 0);
          return lst.length ? lst : env.map(li => mapLi(li, Number(li.quantity) || 1));
        })(),
        _platform: "shopify",
      };
    };

    // Helper Shopify: traer orders con paginación
    const SH_ENVIABLE = new Set(["paid", "partially_refunded", "authorized"]);
    const shopifyFetchOrders = async (extraQuery) => {
      const out = [];
      let url = `${SH_BASE}/orders.json?limit=250&status=any&${extraQuery}`;
      let safety = 0;
      while (url && safety < 10) {
        safety++;
        let r = await fetch(url, { headers: SH_HEADERS });
        // Shopify limitó las llamadas: se espera lo que pide y se reintenta (hasta 3 veces). Cualquier otro
        // error se informa: antes se cortaba en silencio y la lista salía incompleta (19/oct/2026).
        for (let k = 0; r.status === 429 && k < 3; k++) { await new Promise(res => setTimeout(res, Math.min(4000, (Number(r.headers.get("retry-after")) || 2) * 1000))); r = await fetch(url, { headers: SH_HEADERS }); }
        if (!r.ok) { const e = new Error(`Shopify respondió ${r.status} al traer los pedidos${out.length ? ` (se habían traído ${out.length})` : ""}. Probá sincronizar de nuevo en un minuto.`); e.status = r.status; throw e; }
        const d = await r.json();
        out.push(...(d.orders || []));
        const link = r.headers.get("Link") || "";
        const next = link.match(/<([^>]+)>;\s*rel="next"/);
        url = next ? next[1] : null;
      }
      return out;
    };

    // BULK LOOKUP (Shopify): una sola "página" con las últimas 250 órdenes en
    // formato TN — alcanza para matchear los SKU de los rótulos recién
    // exportados. page>1 devuelve [] para cortar la paginación del front.
    if (tab === 'bulk_lookup' && platform === 'shopify') {
      const page = parseInt(req.query.page) || 1;
      if (page > 1) return res.status(200).json([]);
      try {
        const r = await fetch(`${SH_BASE}/orders.json?limit=250&status=any`, { headers: SH_HEADERS });
        if (!r.ok) return res.status(200).json([]);
        const d = await r.json();
        return res.status(200).json((d.orders || []).map(shopifyToTNFormat));
      } catch (_) { return res.status(200).json([]); }
    }

    // TOTAL: count de todos los pedidos pagados (TN o Shopify)
    if (tab === 'total') {
      if (platform === 'shopify') {
        const orders = await shopifyFetchOrders("financial_status=paid&fields=id");
        return res.status(200).json(Array.from({length: orders.length}, (_,i) => ({id:i})));
      }
      // Conteo por header X-Total-Count: 1 request en vez de hasta 20 páginas.
      let total = null;
      try { total = await fetchTNCount(storeId, accessToken, "payment_status=paid,partially_paid,partially_refunded"); } catch (_) {}
      if (total === null) {
        total = 0;
        for (let p = 1; p <= 20; p++) {
          const page = await fetchPage(storeId, accessToken, "payment_status=paid,partially_paid,partially_refunded", p, 200);
          total += page.length;
          if (page.length < 200) break;
        }
      }
      return res.status(200).json(Array.from({length: total}, (_,i) => ({id:i})));
    }

    // POR COBRAR: pedidos sin pagar
    if (tab === 'cobrar') {
      if (platform === 'shopify') {
        const orders = await shopifyFetchOrders("financial_status=pending,partially_paid");
        const filtered = orders.filter(o => !o.cancelled_at).map(shopifyToTNFormat);
        if (_countOnly) return res.status(200).json(Array.from({length: filtered.length}, (_,i) => ({id:i})));
        return res.status(200).json(filtered);
      }
      if (_countOnly) {
        let n = null;
        try { n = await fetchTNCount(storeId, accessToken, "payment_status=pending,partially_paid&status=open"); } catch (_) {}
        if (n !== null) return res.status(200).json(Array.from({length: n}, (_,i) => ({id:i})));
      }
      const orders = await fetchAllPages(storeId, accessToken, "payment_status=pending,partially_paid&status=open");
      if (_countOnly) return res.status(200).json(Array.from({length: orders.length}, (_,i) => ({id:i})));
      return res.status(200).json(orders);
    }

    // POR EMPAQUETAR: pagados, pendientes de fulfillment
    if (tab === 'empaquetar') {
      if (platform === 'shopify') {
        // Pagados, con reembolso PARCIAL (p. ej. se devolvió el envío) y autorizados sin capturar: también se
        // despachan (19/oct/2026; antes solo "paid" y esos pedidos no aparecían). `unfulfilled` de Shopify ya
        // incluye los parciales.
        const orders = (await shopifyFetchOrders("financial_status=any&fulfillment_status=unfulfilled")).filter(o => SH_ENVIABLE.has(String(o.financial_status || "").toLowerCase()));
        // Retiro en el local / sin envío y pedidos de PRUEBA de Shopify no son etiquetas para hacer.
        const filtered = orders.filter(o => !o.cancelled_at && !o.test).map(shopifyToTNFormat).filter(o => !o.no_envio);
        if (_countOnly) return res.status(200).json(Array.from({length: filtered.length}, (_,i) => ({id:i})));
        return res.status(200).json(filtered);
      }
      const EMP_PARAMS = "payment_status=paid&shipping_status=unpacked&status=open";
      if (_countOnly) {
        let n = null;
        try { n = await fetchTNCount(storeId, accessToken, EMP_PARAMS); } catch (_) {}
        if (n !== null) return res.status(200).json(Array.from({length: n}, (_,i) => ({id:i})));
      }
      // quick=1: primera página chica (50) para primer paint rápido mientras baja el resto
      if (req.query.quick === '1') {
        const first = await fetchPage(storeId, accessToken, EMP_PARAMS, 1, 50).catch(() => []);
        return res.status(200).json(first);
      }
      const orders = await fetchAllPagesFast(storeId, accessToken, EMP_PARAMS);
      if (_countOnly) return res.status(200).json(Array.from({length: orders.length}, (_,i) => ({id:i})));
      return res.status(200).json(orders);
    }

    // POR ENVIAR: empaquetado, listo a enviar
    if (tab === 'enviar') {
      if (platform === 'shopify') {
        // Shopify no tiene "PACKED" — tomamos partial como ready-to-ship aproximado.
        const orders = (await shopifyFetchOrders("financial_status=any&fulfillment_status=partial")).filter(o => SH_ENVIABLE.has(String(o.financial_status || "").toLowerCase()));
        // Retiro en el local / sin envío y pedidos de PRUEBA de Shopify no son etiquetas para hacer.
        const filtered = orders.filter(o => !o.cancelled_at && !o.test).map(shopifyToTNFormat).filter(o => !o.no_envio);
        if (_countOnly) return res.status(200).json(Array.from({length: filtered.length}, (_,i) => ({id:i})));
        return res.status(200).json(filtered);
      }
      // Vía rápida: filtro nativo shipping_status=unfulfilled de TN = empaquetadas
      // sin enviar (verificado contra esta tienda: unpacked=por empaquetar,
      // unfulfilled=por enviar, fulfilled=enviadas). Trae TODAS las pendientes
      // sin límite de antigüedad en 1-2 requests. Si devuelve vacío o falla,
      // caemos al scan de fulfillments PACKED (más lento pero seguro).
      const PACKED_PARAMS = "payment_status=paid&shipping_status=unfulfilled&status=open";
      const ENV_PARAMS = "payment_status=paid&status=open";
      // Scan fallback: 5 páginas en paralelo (~1 round-trip de TN en vez de 5)
      const scanPacked = async (light) => {
        const params = light ? ENV_PARAMS + "&fields=id,fulfillments" : ENV_PARAMS;
        const pages = await Promise.all(
          [1,2,3,4,5].map(p => fetchPage(storeId, accessToken, params, p).catch(() => []))
        );
        let all = [];
        for (const pg of pages) { all = all.concat(pg); if (pg.length < 200) break; }
        return all.filter(o => o.fulfillments?.some(f => f.status === 'PACKED'));
      };
      if (_countOnly) {
        let n = null;
        try { n = await fetchTNCount(storeId, accessToken, PACKED_PARAMS); } catch (_) {}
        if (n === null || n === 0) n = (await scanPacked(true)).length; // verificar 0 con el scan liviano
        return res.status(200).json(Array.from({length: n}, (_,i) => ({id:i})));
      }
      // quick=1: primera página chica para render progresivo
      if (req.query.quick === '1') {
        let first = [];
        try { first = await fetchPage(storeId, accessToken, PACKED_PARAMS, 1, 50); } catch (_) {}
        if (!first.length) {
          const p1 = await fetchPage(storeId, accessToken, ENV_PARAMS, 1).catch(() => []);
          first = p1.filter(o => o.fulfillments?.some(f => f.status === 'PACKED'));
        }
        return res.status(200).json(first);
      }
      let porEnviar = [];
      try { porEnviar = await fetchAllPagesFast(storeId, accessToken, PACKED_PARAMS); } catch (_) {}
      if (!porEnviar.length) porEnviar = await scanPacked(false);
      return res.status(200).json(porEnviar);
    }

    // ── Link público de cupón: crear (o devolver) el token compartible y
    // sincronizar el % de comisión que ve el dueño del código. Requiere
    // sesión (ya pasó guardUid) — la lectura pública es action=cupon_publico.
    if (action === 'cupon_link') {
      const code = String(req.query.code || "").toUpperCase().trim();
      if (!code) return res.status(400).json({ error: "code requerido" });
      const dbCl = initAdmin();
      const col = dbCl.collection("cupon_links");
      const datos = {
        uid, code,
        comisionPct: Number(req.query.comisionPct) || 0,
        mpComision: Number(req.query.mpComision) || 0,
        influencer: String(req.query.influencer || "").slice(0, 80),
        updatedAt: Date.now(),
      };
      const prev = await col.where("uid", "==", uid).where("code", "==", code).limit(1).get();
      if (!prev.empty) {
        await prev.docs[0].ref.set(datos, { merge: true });
        return res.status(200).json({ ok: true, token: prev.docs[0].id });
      }
      const { randomBytes } = await import("crypto");
      const token = randomBytes(16).toString("hex");
      await col.doc(token).set({ ...datos, createdAt: Date.now() });
      return res.status(200).json({ ok: true, token });
    }

    // ── Cancelar el pedido de un CANJE (12/nov/2026, pedido de Lautaro) ─────
    // El influencer hace el pedido con transferencia (queda con pago pendiente) y nunca se confirma, para
    // que la tienda no cobre comisión. Cuando la etiqueta del canje ya está hecha, Canjes lo cancela solo.
    // Regla dura: SOLO un pedido con pago PENDIENTE y sin cancelar, y sin devolver el stock (la mercadería
    // salió de verdad) ni mandarle mail al comprador.
    if (action === 'cancelar_canje') {
      const numero = String(req.query.numero || "").replace(/^#/, "").trim();
      let id = String(req.query.id || "").trim();
      if (!numero && !id) return res.status(400).json({ error: "Falta el pedido" });
      if (platform === 'shopify') {
        const shStore = (userData?.stores || []).find(s => s.type === "shopify" && s.accessToken && s.shop);
        if (!shStore) return res.status(400).json({ error: "Sin Shopify conectado" });
        const base = `https://${shStore.shop}/admin/api/2026-07`; const H = { "X-Shopify-Access-Token": shStore.accessToken, "Content-Type": "application/json" };
        let o = null;
        if (id) { const r = await fetch(`${base}/orders/${encodeURIComponent(id)}.json`, { headers: H }); o = r.ok ? (await r.json()).order : null; }
        if (!o && numero) { const r = await fetch(`${base}/orders.json?status=any&name=${encodeURIComponent("#" + numero)}`, { headers: H }); o = r.ok ? ((await r.json()).orders || [])[0] : null; }
        if (!o) return res.status(404).json({ error: "No encontré el pedido en Shopify" });
        if (o.cancelled_at) return res.json({ ok: true, yaCancelado: true });
        if (String(o.financial_status || "") !== "pending") return res.status(409).json({ code: "no_pendiente", error: "El pedido no está con pago pendiente: no se cancela solo." });
        const r = await fetch(`${base}/orders/${o.id}/cancel.json`, { method: "POST", headers: H, body: JSON.stringify({ reason: "other", email: false }) });
        if (!r.ok) return res.status(502).json({ error: `Shopify no dejó cancelar el pedido (HTTP ${r.status})` });
        return res.json({ ok: true });
      }
      const H = { 'Authentication': `bearer ${accessToken}`, 'User-Agent': 'GrowithApp (contacto.growith@gmail.com)', 'Content-Type': 'application/json' };
      let o = null;
      if (id) { const r = await fetch(`https://api.tiendanube.com/v1/${storeId}/orders/${encodeURIComponent(id)}`, { headers: H }); o = r.ok ? await r.json() : null; }
      if (!o && numero) { const lista = await fetchPage(storeId, accessToken, `q=${encodeURIComponent(numero)}`, 1, 30); o = (lista || []).find(x => String(x.number) === numero) || null; }
      if (!o || (numero && String(o.number) !== numero)) return res.status(404).json({ error: "No encontré el pedido en Tienda Nube" });
      if (o.status === "cancelled" || o.cancelled_at) return res.json({ ok: true, yaCancelado: true });
      if (String(o.payment_status || "") !== "pending") return res.status(409).json({ code: "no_pendiente", error: "El pedido no está con pago pendiente: no se cancela solo." });
      const r = await fetch(`https://api.tiendanube.com/v1/${storeId}/orders/${o.id}/cancel`, { method: "POST", headers: H, body: JSON.stringify({ reason: "other", email: false, restock: false }) });
      if (!r.ok) { const t = await r.text().catch(() => ""); return res.status(502).json({ error: `Tienda Nube no dejó cancelar el pedido (HTTP ${r.status}) ${t.slice(0, 160)}` }); }
      return res.json({ ok: true });
    }

    // ── Crear un cupón de descuento en Tienda Nube desde Growith ─────────
    // Usado por Canjes: asignar un código a un canje creándolo en la tienda
    // en el mismo paso. Si el código ya existía en TN, no es error: se avisa
    // (yaExistia) y el front lo vincula igual.
    if (action === 'crear_cupon') {
      const code = String(req.query.code || "").toUpperCase().trim();
      const tipoCup = req.query.tipo === "absolute" ? "absolute" : "percentage";
      const valorCup = parseFloat(req.query.valor);
      if (!/^[A-Z0-9_-]{2,40}$/.test(code)) return res.status(400).json({ error: "Código inválido: solo letras, números y guiones (2 a 40 caracteres, sin espacios)." });
      if (!isFinite(valorCup) || valorCup <= 0 || (tipoCup === "percentage" && valorCup > 100)) return res.status(400).json({ error: "Valor de descuento inválido." });
      if (platform === 'shopify') {
        // Shopify: código de descuento básico (GraphQL). Requiere el scope
        // write_discounts (22/9/2026): una tienda conectada antes tiene que
        // reconectar Shopify (y, si usa app propia, sumar el permiso a su app).
        const shStore = (userData?.stores || []).find(s => s.type === "shopify" && s.accessToken && s.shop);
        const scopesSh = Array.isArray(shStore?.scopes) ? shStore.scopes : null;
        const sinPermiso = () => res.status(403).json({ code: "shopify_scope", error: shStore?.central === false
          ? "A tu app de Shopify le falta el permiso para crear descuentos (write_discounts). Sumalo en dev.shopify.com → tu app → Versiones (la lista completa está en Configuración → Conectar Shopify), publicá la versión y reconectá Shopify."
          : "Shopify todavía no le dio a Growith el permiso para crear descuentos. Reconectá Shopify desde Configuración → Integraciones y volvé a probar." });
        if (scopesSh && !scopesSh.includes("write_discounts")) return sinPermiso();
        const valor = tipoCup === "percentage" ? { percentage: +(valorCup / 100).toFixed(4) } : { discountAmount: { amount: String(valorCup), appliesOnEachItem: false } };
        const gq = { query: `mutation($d: DiscountCodeBasicInput!) { discountCodeBasicCreate(basicCodeDiscount: $d) { codeDiscountNode { id } userErrors { field message code } } }`,
          variables: { d: { title: code, code, startsAt: new Date().toISOString(), customerSelection: { all: true }, customerGets: { value: valor, items: { all: true } }, combinesWith: { orderDiscounts: false, productDiscounts: false, shippingDiscounts: true } } } };
        const rG = await fetch(`${SH_BASE}/graphql.json`, { method: "POST", headers: SH_HEADERS, body: JSON.stringify(gq), signal: AbortSignal.timeout(20000) });
        const dG = await rG.json().catch(() => null);
        if (rG.status === 401 || rG.status === 403) return sinPermiso();
        const errs = dG?.data?.discountCodeBasicCreate?.userErrors || [];
        const gErr = (dG?.errors || []).map(e => e.message).join("; ");
        if (/access denied|write_discounts/i.test(gErr)) return sinPermiso();
        if (errs.some(e => /taken|already|in use|unique|exists|ya (está|existe)/i.test(e.message || "") || e.code === "TAKEN")) return res.json({ ok: true, yaExistia: true, code });
        if (!rG.ok || gErr || errs.length) return res.status(502).json({ error: `Shopify no aceptó el cupón: ${(errs.map(e => e.message).join("; ") || gErr || `HTTP ${rG.status}`).slice(0, 300)}` });
        try {
          const cacheCol = initAdmin().collection("users").doc(uid).collection("cache");
          const snapC = await cacheCol.get();
          await Promise.all(snapC.docs.filter(d => d.id.startsWith("coupons")).map(d => d.ref.delete()));
        } catch (_) {}
        return res.json({ ok: true, creado: true, code, id: dG?.data?.discountCodeBasicCreate?.codeDiscountNode?.id || null, type: tipoCup, value: String(valorCup) });
      }
      const tnHeadersCup = { 'Authentication': `bearer ${accessToken}`, 'User-Agent': 'GrowithApp (contacto.growith@gmail.com)', 'Content-Type': 'application/json' };
      const rCup = await fetch(`https://api.tiendanube.com/v1/${storeId}/coupons`, {
        method: "POST",
        headers: tnHeadersCup,
        body: JSON.stringify({ code, type: tipoCup, value: String(valorCup) }),
      });
      const dCup = await rCup.json().catch(() => null);
      if (!rCup.ok) {
        const msg = JSON.stringify(dCup || {}).slice(0, 300);
        // TN rechaza duplicados con 422: no es error para este flujo
        if (rCup.status === 422 && /taken|already|unique|en uso|existe/i.test(msg)) {
          return res.json({ ok: true, yaExistia: true, code });
        }
        if (rCup.status === 401 || rCup.status === 403) {
          return res.status(502).json({ error: "Tienda Nube no dio permiso para crear cupones — reconectá Tienda Nube desde Configuración → Integraciones y probá de nuevo." });
        }
        return res.status(502).json({ error: `Tienda Nube no aceptó el cupón (HTTP ${rCup.status}): ${msg}` });
      }
      // Invalidar las cachés de cupones del usuario para que el nuevo aparezca ya
      try {
        const cacheCol = initAdmin().collection("users").doc(uid).collection("cache");
        const snapC = await cacheCol.get();
        await Promise.all(snapC.docs.filter(d => d.id.startsWith("coupons")).map(d => d.ref.delete()));
      } catch (_) {}
      return res.json({ ok: true, creado: true, code, id: dCup?.id ?? null, type: dCup?.type || tipoCup, value: dCup?.value || String(valorCup) });
    }

    // ── Coupons (antiguo /api/coupons) ───────────────────────────────────
    if (action === 'coupons') {
      const { desde, hasta } = req.query;
      const tzOffset = "-0300";
      const desdeISO = desde ? `${desde}T00:00:00${tzOffset}` : null;
      const hastaISO = hasta ? `${hasta}T23:59:59${tzOffset}` : null;
      // Cache en Firestore por rango (mismo modelo que cupon_publico): un
      // período cerrado no cambia (TTL 24h); uno que incluye hoy, 3 min. El
      // barrido de TN son hasta 65 requests — la pestaña abría lentísima.
      // fresh=1 (botón Analizar) lo saltea.
      const dbCup = initAdmin();
      const hoyCup = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Argentina/Buenos_Aires" }).format(new Date());
      const cupCacheRef = dbCup.collection("users").doc(uid).collection("cache").doc(`coupons_${desde || "x"}_${hasta || "x"}`);
      const cupTtl = (hasta && hasta < hoyCup) ? 24 * 3600000 : 3 * 60000;
      const cupFresh = req.query.fresh === '1' || req.query.fresh === 'true';
      if (!cupFresh) {
        try {
          const hit = await cupCacheRef.get();
          if (hit.exists && Date.now() - (hit.data().ts || 0) < cupTtl) return res.status(200).json(hit.data().resp);
        } catch (_) {}
      }
      // Shopify: los códigos de descuento vienen en discount_codes[] de cada
      // orden — mismo agregado que TN (usos, ventas y descuento por código).
      if (platform === 'shopify') {
        const extra = `${desdeISO ? `&created_at_min=${encodeURIComponent(desdeISO)}` : ""}${hastaISO ? `&created_at_max=${encodeURIComponent(hastaISO)}` : ""}`;
        const shOrders = await shopifyFetchOrders(`financial_status=paid&fields=id,total_price,discount_codes,created_at,cancelled_at${extra}`);
        const map = {};
        for (const o of shOrders) {
          if (o.cancelled_at) continue;
          for (const c of (o.discount_codes || [])) {
            const code = (c.code || "").toUpperCase().trim(); if (!code) continue;
            if (!map[code]) map[code] = { code, type: c.type === "percentage" ? "percentage" : "absolute", value: "0", usosPeriodo: 0, ventasPeriodo: 0, descuentoPeriodo: 0 };
            map[code].usosPeriodo++; map[code].ventasPeriodo += parseFloat(o.total_price || 0); map[code].descuentoPeriodo += parseFloat(c.amount || 0);
          }
        }
        return res.status(200).json({ coupons: Object.values(map).sort((a, b) => b.usosPeriodo - a.usosPeriodo), totalPedidosAnalizados: shOrders.length, periodo: { desde: desdeISO, hasta: hastaISO } });
      }
      if (platform !== 'tiendanube') return res.status(200).json({ coupons: [], totalPedidosAnalizados: 0, periodo: { desde: desdeISO, hasta: hastaISO } });
      const tnHeaders = { 'Authentication': `bearer ${accessToken}`, 'User-Agent': 'GrowithApp (contacto.growith@gmail.com)' };
      // Solo los campos que usa el cálculo (sin fields TN manda la orden completa
      // y un mes entero se pasaba del timeout de la función → 504 al cliente).
      const couponUrl = (p) => {
        let url = `https://api.tiendanube.com/v1/${storeId}/orders?payment_status=paid&per_page=200&page=${p}&fields=id,coupon,total,discount_coupon`;
        if (desdeISO) url += `&created_at_min=${encodeURIComponent(desdeISO)}`;
        if (hastaISO) url += `&created_at_max=${encodeURIComponent(hastaISO)}`;
        return url;
      };
      // Página con reintento ante 429/5xx (TN devuelve 404 cuando la página no existe)
      const couponPage = async (p) => {
        for (let intento = 0; intento < 3; intento++) {
          try {
            const r = await fetch(couponUrl(p), { headers: tnHeaders });
            if (r.status === 404) return [];
            if (r.status === 429 || r.status >= 500) { await new Promise(rs => setTimeout(rs, 500 * (intento + 1))); continue; }
            if (!r.ok) return [];
            const data = await r.json();
            return Array.isArray(data) ? data : [];
          } catch (_) { await new Promise(rs => setTimeout(rs, 500 * (intento + 1))); }
        }
        return [];
      };
      // Con el count de TN (1 request liviano) se sabe cuántas páginas hay y se
      // piden TODAS en una sola ronda paralela — antes eran hasta 5 rondas
      // encadenadas de 5 páginas. Sin count → fallback a las rondas.
      let allOrders = [];
      let totalCup = null;
      try { totalCup = await fetchTNCount(storeId, accessToken, `payment_status=paid${desdeISO ? `&created_at_min=${encodeURIComponent(desdeISO)}` : ""}${hastaISO ? `&created_at_max=${encodeURIComponent(hastaISO)}` : ""}`); } catch (_) {}
      if (totalCup === 0) {
        // sin pedidos pagos en el rango
      } else if (totalCup) {
        const nPag = Math.min(Math.ceil(totalCup / 200), 40);
        const pages = await Promise.all(Array.from({ length: nPag }, (_, i) => couponPage(i + 1)));
        for (const pg of pages) allOrders = allOrders.concat(pg);
      } else {
        for (let start = 1; start <= 25; start += 5) {
          const chunk = await Promise.all([0, 1, 2, 3, 4].map(i => couponPage(start + i)));
          let fin = false;
          for (const pg of chunk) { allOrders = allOrders.concat(pg); if (pg.length < 200) { fin = true; break; } }
          if (fin) break;
        }
      }
      const couponMap = {};
      for (const o of allOrders) {
        const coupons = Array.isArray(o.coupon) ? o.coupon : [];
        for (const c of coupons) {
          const code = (c.code || "").toUpperCase().trim(); if (!code) continue;
          if (!couponMap[code]) couponMap[code] = { code, type: c.type||"percentage", value: c.value||"0", usosPeriodo: 0, ventasPeriodo: 0, descuentoPeriodo: 0 };
          couponMap[code].usosPeriodo++; couponMap[code].ventasPeriodo += parseFloat(o.total||0); couponMap[code].descuentoPeriodo += parseFloat(o.discount_coupon||0);
        }
      }
      // Códigos SIN uso en el período: listado oficial de cupones de TN, para
      // que un código recién creado aparezca en la tabla (con 0 usos) apenas
      // se crea, sin esperar la primera venta. Best-effort: si falla, la tabla
      // sigue mostrando los detectados en pedidos.
      let couponsListError = null, couponsListados = 0;
      // Listado oficial de cupones CACHEADO 1h (cambia rara vez; el barrido
      // eran hasta 40 páginas por cada apertura). crear_cupon lo invalida.
      const listRef = dbCup.collection("users").doc(uid).collection("cache").doc("coupons_list");
      let listaCup = null;
      if (!cupFresh) { try { const h = await listRef.get(); if (h.exists && Date.now() - (h.data().ts || 0) < 3600000) listaCup = h.data().lista || null; } catch (_) {} }
      if (!listaCup) {
        try {
          const cuponPage = async (p) => {
            const r = await fetch(`https://api.tiendanube.com/v1/${storeId}/coupons?per_page=200&page=${p}`, { headers: tnHeaders });
            if (r.status === 404) return [];
            if (!r.ok) throw new Error(`TN respondió ${r.status} al listar cupones${r.status === 401 || r.status === 403 ? " (la app no tiene permiso de cupones — reconectá Tienda Nube)" : ""}`);
            const cs = await r.json();
            if (!Array.isArray(cs)) throw new Error("TN devolvió un formato inesperado al listar cupones");
            return cs;
          };
          // Página 1 + header x-total-count → el resto en UNA ronda paralela
          const r1 = await fetch(`https://api.tiendanube.com/v1/${storeId}/coupons?per_page=200&page=1`, { headers: tnHeaders });
          if (r1.status === 401 || r1.status === 403) throw new Error(`TN respondió ${r1.status} al listar cupones (la app no tiene permiso de cupones — reconectá Tienda Nube)`);
          if (!r1.ok && r1.status !== 404) throw new Error(`TN respondió ${r1.status} al listar cupones`);
          const first = r1.status === 404 ? [] : await r1.json();
          const totalC = parseInt(r1.headers.get("x-total-count"), 10);
          let todasC = Array.isArray(first) ? first : [];
          if (Number.isFinite(totalC) && totalC > 200) {
            const nP = Math.min(Math.ceil(totalC / 200), 40);
            const rest = await Promise.all(Array.from({ length: nP - 1 }, (_, i) => cuponPage(i + 2)));
            for (const cs of rest) todasC = todasC.concat(cs);
          } else if (!Number.isFinite(totalC) && todasC.length === 200) {
            for (let start = 2; start <= 40; start += 5) {
              const chunk = await Promise.all([0, 1, 2, 3, 4].map(i => cuponPage(start + i)));
              let fin = false;
              for (const cs of chunk) { todasC = todasC.concat(cs); if (cs.length < 200) { fin = true; break; } }
              if (fin) break;
            }
          }
          listaCup = todasC.map(c => ({ code: (c.code || "").toUpperCase().trim(), type: c.type || "percentage", value: String(c.value || "0") })).filter(c => c.code);
          try { await listRef.set({ ts: Date.now(), lista: listaCup }); } catch (_) {}
        } catch (e) { couponsListError = e.message || "error de red"; }
      }
      if (listaCup) {
        couponsListados = listaCup.length;
        for (const c of listaCup) {
          if (couponMap[c.code]) continue;
          couponMap[c.code] = { code: c.code, type: c.type, value: c.value, usosPeriodo: 0, ventasPeriodo: 0, descuentoPeriodo: 0, sinUso: true };
        }
      }
      const respCup = { coupons: Object.values(couponMap).sort((a,b) => b.usosPeriodo - a.usosPeriodo || String(a.code).localeCompare(String(b.code))), totalPedidosAnalizados: allOrders.length, couponsListError, couponsListados, periodo: { desde: desdeISO, hasta: hastaISO } };
      try { await cupCacheRef.set({ ts: Date.now(), resp: respCup }); } catch (_) {}
      return res.status(200).json(respCup);
    }
    // ── fin Coupons ───────────────────────────────────────────────────────

    // Búsqueda: TN filtra server-side por número de orden, nombre o email vía "q"
    // (el parámetro "number" existe pero TN lo ignora silenciosamente — verificado).
    if (q) {
      const qTrim = q.trim();
      if (platform === 'shopify') {
        // todos=1 (alta de canje, 20/nov/2026): también los pedidos con pago PENDIENTE (el influencer paga
        // "por transferencia" y nunca se confirma); sin eso solo los enviables.
        const todosQ = req.query.todos === '1';
        const orders = (await shopifyFetchOrders("financial_status=any")).filter(o => todosQ || SH_ENVIABLE.has(String(o.financial_status || "").toLowerCase()));
        const sq = qTrim.toLowerCase();
        const filtered = orders.filter(o => !o.cancelled_at && (
          String(o.order_number||o.name||"").toLowerCase().includes(sq) ||
          (o.customer?.first_name||"").toLowerCase().includes(sq) ||
          (o.customer?.last_name||"").toLowerCase().includes(sq) ||
          `${o.customer?.first_name||""} ${o.customer?.last_name||""}`.toLowerCase().includes(sq) ||
          `${o.shipping_address?.first_name||""} ${o.shipping_address?.last_name||""}`.toLowerCase().includes(sq) ||
          (o.email||"").toLowerCase().includes(sq)
        )).slice(0, 30).map(shopifyToTNFormat);
        return res.status(200).json(filtered);
      }
      const orders = await fetchPage(storeId, accessToken, `q=${encodeURIComponent(qTrim)}`, 1, 30);
      return res.status(200).json(orders);
    }

    // Fallback: últimos pedidos pagados
    if (platform === 'shopify') {
      const orders = (await shopifyFetchOrders("financial_status=any")).filter(o => SH_ENVIABLE.has(String(o.financial_status || "").toLowerCase()));
      const mapped = orders.filter(o => !o.cancelled_at).map(shopifyToTNFormat);
      return res.status(200).json(mapped);
    }
    const orders = await fetchPage(storeId, accessToken, "", 1, 200);
    res.status(200).json(orders);
  } catch(e) {
    res.status(500).json({ error: e.message });
  }
}
