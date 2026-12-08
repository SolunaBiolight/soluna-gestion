// api/inventory.js
// Módulo Stock / Inventario para Growith.
// Collections: users/{uid}/inventory_items, users/{uid}/inventory_movements
// Campos en user doc: inventory_settings { multiplier, low_days, empty_days, alert_email }

import { initializeApp, cert, getApps } from "firebase-admin/app";
import { getFirestore, FieldValue } from "firebase-admin/firestore";
import { getValidMLToken } from "./integrations.js";
import { guardUid, guardCron } from "./_auth.js";
import { ensureShopifyToken } from "./integrations/_shared.js";
import { esTiendaDemo, inventarioDemo } from "./_demo_ads.js";

// Tope de ids por llamada a GET /items?ids= de Mercado Libre (bajó de 50 a 20 en oct/2026).
const ML_MULTIGET = 20;
// Talle / color de una publicación de ML sin variaciones, desde sus atributos.
function mlVarianteDeAtributos(attrs, title) {
  const get = (id) => (attrs || []).find(a => a.id === id)?.value_name;
  const partes = [get("COLOR"), get("SIZE")].filter(Boolean);
  if (partes.length) return partes.join(" / ");
  const m = String(title || "").match(/\b(XXS|XS|S|M|L|XL|XXL|2XL|3XL|XXXL|\d{2})\s*$/i);
  return m ? m[1].toUpperCase() : null;
}
function agruparFamiliasML(products) {
  const fam = new Map();
  for (const p of products) {
    if (p.platform !== "mercadolibre" || !p._familia || (p.variants || []).length) continue;
    if (!fam.has(p._familia)) fam.set(p._familia, []);
    fam.get(p._familia).push(p);
  }
  for (const [fid, grupo] of fam) {
    if (grupo.length < 2) continue;
    const base = grupo[0];
    const titulos = grupo.map(g => g.title);
    const comun = base._familiaNombre || prefijoComun(titulos).replace(/[\s\-·,]+$/, "") || base.title;
    const variants = grupo.map(g => ({
      id: g.id, product_id: g.id,
      title: g._variante || g.title.slice(comun.length).trim() || g.id,
      sku: g.sku || "", stock: null,
    }));
    const ORDEN = ["XXS","XS","S","M","L","XL","XXL","2XL","3XL","XXXL","4XL"];
    const rank = (t) => { const tal = String(t || "").split("/").pop().trim().toUpperCase(); const i = ORDEN.indexOf(tal); return i < 0 ? (parseInt(tal) || 999) : i; };
    variants.sort((a, b) => rank(a.title) - rank(b.title) || a.title.localeCompare(b.title));
    const idx = products.indexOf(base);
    products.splice(idx, 1, { id: `MLF-${fid}`, platform: "mercadolibre", platform_label: "ML", title: comun, sku: "", image: base.image, price: base.price, variants, familia: true });
    for (const g of grupo.slice(1)) { const i = products.indexOf(g); if (i >= 0) products.splice(i, 1); }
  }
  for (const p of products) { delete p._familia; delete p._variante; delete p._familiaNombre; }
}
function prefijoComun(arr) {
  if (!arr.length) return "";
  let pre = arr[0];
  for (const t of arr.slice(1)) { let i = 0; while (i < pre.length && i < t.length && pre[i] === t[i]) i++; pre = pre.slice(0, i); }
  return pre;
}
// Depósito que absorbe un cambio de stock que no viene con depósito (ventas,
// devoluciones, ajustes rápidos): el que más stock tiene; si no hay mapa, "main".
// stock_by_warehouse TIENE que seguir siempre a stock_total: si quedaba viejo, al
// guardar el item desde Editar el servidor recalculaba el total desde el mapa y el
// stock "volvía" solo (Lumina 11/oct/2026: +44 fantasma al sacar un vínculo).
function depositoPrincipal(sbw) {
  const e = Object.entries(sbw || {}).filter(([k]) => k);
  if (!e.length) return "main";
  e.sort((a, b) => (parseInt(b[1]) || 0) - (parseInt(a[1]) || 0));
  return e[0][0];
}
// Variaciones de una publicación de ML → [{id, title, sku}] para el mapeo por talle.
function mlVariantes(variations) {
  if (!Array.isArray(variations) || !variations.length) return [];
  return variations.map(v => {
    const combo = (v.attribute_combinations || []).map(a => a.value_name).filter(Boolean).join(" / ");
    const skuAttr = (v.attributes || []).find(a => a.id === "SELLER_SKU")?.value_name;
    return { id: String(v.id), title: combo || `Variación ${v.id}`, sku: v.seller_custom_field || skuAttr || "", stock: v.available_quantity ?? null };
  });
}

// Con varias cuentas de ML conectadas, las publicaciones/gestión de ML usan la
// cuenta elegida para VENTAS de ML (margenesMlVentas). Vacío = primera (1 solo ML).
async function mlVentasAcc(db, uid) {
  try { const s = await db.collection("users").doc(uid).get(); return String(s.data()?.margenesMlVentas || "") || null; }
  catch(_) { return null; }
}

// Fetch a la API de Mercado Libre con el token del seller. Devuelve el JSON
// parseado; si la respuesta no es 2xx lanza un Error con el mensaje de ML (para
// que el caller lo devuelva como 502 con detalle). Base URL fija api.mercadolibre.com.
async function mlApi(accessToken, path, { method = "GET", body = null } = {}) {
  const headers = { Authorization: `Bearer ${accessToken}` };
  if (body != null) headers["Content-Type"] = "application/json";
  const r = await fetch(`https://api.mercadolibre.com${path}`, {
    method, headers, ...(body != null ? { body: JSON.stringify(body) } : {}),
  });
  const txt = await r.text();
  let data; try { data = txt ? JSON.parse(txt) : {}; } catch(_) { data = { raw: txt }; }
  if (!r.ok) { const e = new Error(data.message || data.error || `ML HTTP ${r.status}`); e.status = r.status; e.ml = data; throw e; }
  return data;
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

async function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", c => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

const SETTINGS_DEFAULTS = {
  multiplier: 1,
  low_days: 14,       // sincronizado con alert_global — un solo umbral en toda la sección
  empty_days: 5,
  alert_email: false,
  alert_global: 14,   // días de stock bajo el cual un producto está "crítico"
  alert_config: {},   // { [productId]: { threshold, enabled } } — overrides por producto
  lead_times: {},     // { [productId]: días } — demora del proveedor
  hidden_products: {}, // { [productId]: {at:"YYYY-MM-DD", nombre} } — ocultos de Stock hasta que registren una venta nueva
  notif: { email: "", whatsapp: "", enabled: false },
  sync_mode: "off",       // "off" | "simulacion" | "on" — stock cruzado: escribir stock en TN/ML
  sync_ml_separado: false, // true = ML fuera del pool (ni descuenta ventas ML ni escribe en ML)
  // "central" = el stock se carga en Growith y se escribe en todos los canales.
  // "tiendanube" = el stock se carga en Tienda Nube: Growith lo lee de ahí, lo
  // copia a ML y le descuenta a TN las ventas de ML (ver syncVentasCuerpo).
  sync_fuente: "central",
  sync_fuente_desde: null, // ISO: desde cuándo manda TN (las ventas de ML de antes no se le descuentan)
};

async function getSettings(db, uid) {
  const snap = await db.collection("users").doc(uid).get();
  const s = snap.data()?.inventory_settings || {};
  return { ...SETTINGS_DEFAULTS, ...s, notif: { ...SETTINGS_DEFAULTS.notif, ...(s.notif || {}) } };
}

function computeStatus(stock, sales30d, settings) {
  // Oversold: se vendió más de lo que había. No es "quedan pocos días", es una
  // DEUDA de mercadería con compradores que ya pagaron — estado propio y el
  // más urgente de todos.
  if ((stock || 0) < 0) return { days_left: 0, status: "oversold" };
  const salesPerDay = ((sales30d || 0) / 30) * (settings.multiplier || 1);
  if (salesPerDay <= 0) return { days_left: null, status: stock > 0 ? "ok" : "empty" };
  const days_left = Math.floor((stock || 0) / salesPerDay);
  let status = "ok";
  if (days_left <= (settings.empty_days || 5)) status = "empty";
  else if (days_left <= (settings.alert_global || settings.low_days || 14)) status = "low";
  return { days_left, status };
}

async function logMovement(db, uid, mov) {
  // ts normalizado a UTC ISO: cada plataforma manda la fecha con timezone distinto
  // (TN +0000, Shopify -03:00, ML -04:00) y el orderBy("ts") de Firestore compara
  // TEXTO → el historial de movimientos quedaba desordenado. Canonizamos acá,
  // el único punto de entrada.
  const rawTs = mov.ts || new Date().toISOString();
  const tMs = Date.parse(rawTs);
  await db.collection("users").doc(uid).collection("inventory_movements").add({
    ...mov,
    ts: isNaN(tMs) ? String(rawTs) : new Date(tMs).toISOString(),
  });
}

// ── STOCK CRUZADO: escribir el stock central en las plataformas ──────────────
// Modo "simulacion": calcula y loguea qué escribiría, sin tocar nada.
// Modo "on": escribe de verdad. Cada intento queda en users/{uid}/stock_sync_log.
const normSku = s => String(s || "").trim().toUpperCase();

async function syncLog(db, uid, entry) {
  try {
    await db.collection("users").doc(uid).collection("stock_sync_log").add({ ...entry, ts: new Date().toISOString() });
  } catch (_) {}
}

// Variante de Tienda Nube de un item: por variant_id del vínculo, por SKU o la
// única. `cache` (Map pid → variantes) evita leer dos veces el mismo producto en
// una corrida. Devuelve {pid, v, stock (null = TN no controla stock)} o {error}.
async function tnVarianteDe(tn, link, item, cache) {
  const pid = String(link.product_id || "").replace(/^TN-/, "");
  let variants = cache && cache.get(pid);
  if (!variants) {
    const r = await fetch(`https://api.tiendanube.com/v1/${tn.storeId}/products/${pid}/variants`, {
      headers: { "Authentication": `bearer ${tn.accessToken}`, "User-Agent": "GrowithApp" }, signal: AbortSignal.timeout(12000),
    });
    if (!r.ok) return { error: `TN HTTP ${r.status}${r.status === 401 || r.status === 403 ? " — reconectá Tienda Nube" : ""}` };
    variants = await r.json();
    if (!Array.isArray(variants)) return { error: "Tienda Nube no devolvió las variantes" };
    if (cache) cache.set(pid, variants);
  }
  let v = link.variant_id ? variants.find(x => String(x.id) === String(link.variant_id)) : null;
  if (!v) v = variants.find(x => normSku(x.sku) === normSku(item.sku) && normSku(item.sku));
  if (!v && variants.length === 1) v = variants[0];
  if (!v) return { error: `Producto TN con ${variants.length} variantes y ninguna coincide con el SKU "${item.sku || "(vacío)"}"` };
  return { pid, v, stock: v.stock == null ? null : (parseInt(v.stock) || 0) };
}
async function tnEscribirStock(tn, pid, vid, stock) {
  const w = await fetch(`https://api.tiendanube.com/v1/${tn.storeId}/products/${pid}/variants/${vid}`, {
    method: "PUT", headers: { "Authentication": `bearer ${tn.accessToken}`, "User-Agent": "GrowithApp", "Content-Type": "application/json" },
    body: JSON.stringify({ stock }), signal: AbortSignal.timeout(12000),
  });
  if (w.ok) return { ok: true };
  const txt = await w.text().catch(() => "");
  return { ok: false, error: `TN PUT ${w.status}: ${txt.slice(0, 120)}` };
}
// Reparte un total en el mapa por depósito: el principal absorbe la diferencia
// y, si no alcanza, se descuenta de los demás (nunca deja un depósito negativo
// salvo que el total mismo sea negativo).
function sbwConTotal(sbw, total) {
  const m = { ...(sbw || {}) };
  const depP = depositoPrincipal(m);
  let otros = Object.entries(m).filter(([k]) => k !== depP).reduce((a, [, v]) => a + (parseInt(v) || 0), 0);
  let resto = total - otros;
  if (resto < 0) {
    for (const k of Object.keys(m)) {
      if (k === depP || resto >= 0) continue;
      const q = parseInt(m[k]) || 0; const saca = Math.min(q, -resto);
      m[k] = q - saca; resto += saca;
    }
  }
  m[depP] = resto;
  return m;
}

// TN: el stock vive por variante → buscamos la variante cuyo SKU coincide con el
// del item (o la única, si el producto tiene una sola). Nunca adivinamos.
async function pushTN(db, uid, tn, link, item, stock, mode) {
  const pid = link.product_id.replace(/^TN-/, "");
  const base = { item_id: item.id, item_name: item.nombre, link_id: link.product_id, platform: "tiendanube", to_qty: stock, mode };
  const r = await fetch(`https://api.tiendanube.com/v1/${tn.storeId}/products/${pid}/variants`, {
    headers: { "Authentication": `bearer ${tn.accessToken}`, "User-Agent": "GrowithApp" }, signal: AbortSignal.timeout(12000),
  });
  if (!r.ok) { const e = { ...base, ok: false, error: `TN HTTP ${r.status}${r.status===401||r.status===403?" — reconectá Tienda Nube (falta permiso de escritura)":""}` }; await syncLog(db, uid, e); return e; }
  const variants = await r.json();
  if (!Array.isArray(variants) || variants.length === 0) { const e = { ...base, ok: false, error: "Producto TN sin variantes" }; await syncLog(db, uid, e); return e; }
  let v = link.variant_id ? variants.find(x => String(x.id) === String(link.variant_id)) : null;
  if (!v) v = variants.find(x => normSku(x.sku) === normSku(item.sku) && normSku(item.sku));
  if (!v && variants.length === 1) v = variants[0];
  if (!v) { const e = { ...base, ok: false, error: `Producto TN con ${variants.length} variantes y ninguna coincide con el SKU "${item.sku||"(vacío)"}" — no se toca` }; await syncLog(db, uid, e); return e; }
  const from = v.stock == null ? null : parseInt(v.stock);
  if (from === stock) { const e = { ...base, from_qty: from, ok: true, skipped: true }; return e; } // ya está igual, ni log
  if (mode === "simulacion") { const e = { ...base, from_qty: from, ok: true, simulated: true }; await syncLog(db, uid, e); return e; }
  const w = await fetch(`https://api.tiendanube.com/v1/${tn.storeId}/products/${pid}/variants/${v.id}`, {
    method: "PUT", headers: { "Authentication": `bearer ${tn.accessToken}`, "User-Agent": "GrowithApp", "Content-Type": "application/json" },
    body: JSON.stringify({ stock }), signal: AbortSignal.timeout(12000),
  });
  if (!w.ok) { const txt = await w.text().catch(()=>""); const e = { ...base, from_qty: from, ok: false, error: `TN PUT ${w.status}: ${txt.slice(0,120)}${w.status===401||w.status===403?" — reconectá TN (permiso de escritura)":""}` }; await syncLog(db, uid, e); return e; }
  const e = { ...base, from_qty: from, ok: true }; await syncLog(db, uid, e); return e;
}

// ML: sin variaciones → available_quantity directo; con variaciones → la que
// coincide por SKU (seller_custom_field / SELLER_SKU) o la única.
async function pushML(db, uid, link, item, stock, mode) {
  const mlId = link.product_id.replace(/^ML-/, "");
  const base = { item_id: item.id, item_name: item.nombre, link_id: link.product_id, platform: "mercadolibre", to_qty: stock, mode };
  const tokenInfo = await getValidMLToken(db, uid, await mlVentasAcc(db, uid));
  if (!tokenInfo?.accessToken) { const e = { ...base, ok: false, error: "Sin token válido de ML — reconectá Mercado Libre" }; await syncLog(db, uid, e); return e; }
  const r = await fetch(`https://api.mercadolibre.com/items/${mlId}?attributes=id,status,available_quantity,variations`, {
    headers: { Authorization: `Bearer ${tokenInfo.accessToken}` }, signal: AbortSignal.timeout(12000),
  });
  if (!r.ok) { const e = { ...base, ok: false, error: `ML HTTP ${r.status}` }; await syncLog(db, uid, e); return e; }
  const it = await r.json();
  if (it.status && it.status !== "active" && it.status !== "paused") { const e = { ...base, ok: false, error: `Publicación ML en estado "${it.status}" — no se toca` }; await syncLog(db, uid, e); return e; }
  const vars = Array.isArray(it.variations) ? it.variations : [];
  let body, from;
  if (vars.length === 0) {
    from = parseInt(it.available_quantity) || 0;
    body = { available_quantity: stock };
  } else {
    let v = link.variant_id ? vars.find(x => String(x.id) === String(link.variant_id)) : null;
    if (!v) v = vars.find(x => normSku(x.seller_custom_field) === normSku(item.sku) && normSku(item.sku));
    if (!v) v = vars.find(x => (x.attributes||[]).some(a => a.id === "SELLER_SKU" && normSku(a.value_name) === normSku(item.sku)) && normSku(item.sku));
    if (!v && vars.length === 1) v = vars[0];
    if (!v) { const e = { ...base, ok: false, error: `Publicación ML con ${vars.length} variantes y ninguna coincide con el SKU "${item.sku||"(vacío)"}" — no se toca` }; await syncLog(db, uid, e); return e; }
    from = parseInt(v.available_quantity) || 0;
    body = { variations: [{ id: v.id, available_quantity: stock }] };
  }
  if (from === stock) { return { ...base, from_qty: from, ok: true, skipped: true }; }
  if (mode === "simulacion") { const e = { ...base, from_qty: from, ok: true, simulated: true }; await syncLog(db, uid, e); return e; }
  const w = await fetch(`https://api.mercadolibre.com/items/${mlId}`, {
    method: "PUT", headers: { Authorization: `Bearer ${tokenInfo.accessToken}`, "Content-Type": "application/json" },
    body: JSON.stringify(body), signal: AbortSignal.timeout(12000),
  });
  if (!w.ok) { const txt = await w.text().catch(()=>""); const e = { ...base, from_qty: from, ok: false, error: `ML PUT ${w.status}: ${txt.slice(0,120)}${w.status===403?" — habilitá 'Publicación y sincronización' en tu app de ML y reconectá":""}` }; await syncLog(db, uid, e); return e; }
  const e = { ...base, from_qty: from, ok: true }; await syncLog(db, uid, e); return e;
}

// Shopify: variante por SKU (o la única) → inventory_levels/set con la primera
// location activa de la tienda. Requiere write_inventory en el token.
const _shLocCache = {}; // { [shop]: {id, ts} } — la location no cambia entre pushes
async function pushShopify(db, uid, sh, link, item, stock, mode) {
  const pid = link.product_id.replace(/^SH-/, "");
  const base = { item_id: item.id, item_name: item.nombre, link_id: link.product_id, platform: "shopify", to_qty: stock, mode };
  const H = { "X-Shopify-Access-Token": sh.accessToken, "Content-Type": "application/json" };
  const SHB = `https://${sh.shop}/admin/api/2026-07`;
  const r = await fetch(`${SHB}/products/${pid}.json?fields=id,variants`, { headers: H, signal: AbortSignal.timeout(12000) });
  if (!r.ok) { const e = { ...base, ok: false, error: `Shopify HTTP ${r.status}${r.status===401||r.status===403?" — reconectá Shopify (falta permiso)":""}` }; await syncLog(db, uid, e); return e; }
  const variants = (await r.json())?.product?.variants || [];
  if (!variants.length) { const e = { ...base, ok: false, error: "Producto Shopify sin variantes" }; await syncLog(db, uid, e); return e; }
  // Si el vínculo apunta a una variante puntual (mapeo por talle), usamos ESA.
  // Si no, caemos al match por SKU (o la única variante) — comportamiento clásico.
  let v = link.variant_id ? variants.find(x => String(x.id) === String(link.variant_id)) : null;
  if (!v) v = variants.find(x => normSku(x.sku) === normSku(item.sku) && normSku(item.sku));
  if (!v && variants.length === 1) v = variants[0];
  if (!v) { const e = { ...base, ok: false, error: `Producto Shopify con ${variants.length} variantes y ninguna coincide con el SKU "${item.sku||"(vacío)"}" — no se toca` }; await syncLog(db, uid, e); return e; }
  const from = v.inventory_quantity == null ? null : parseInt(v.inventory_quantity);
  if (from === stock) return { ...base, from_qty: from, ok: true, skipped: true };
  if (mode === "simulacion") { const e = { ...base, from_qty: from, ok: true, simulated: true }; await syncLog(db, uid, e); return e; }
  if (!v.inventory_item_id) { const e = { ...base, from_qty: from, ok: false, error: "La variante no tiene inventory_item_id (¿inventario no trackeado en Shopify?)" }; await syncLog(db, uid, e); return e; }
  // Location activa (cache 10 min por tienda: no cambia entre pushes del lote)
  let loc = _shLocCache[sh.shop];
  if (!loc || Date.now() - loc.ts > 10 * 60000) {
    const lr = await fetch(`${SHB}/locations.json`, { headers: H, signal: AbortSignal.timeout(12000) });
    if (!lr.ok) { const e = { ...base, from_qty: from, ok: false, error: `Shopify locations HTTP ${lr.status}` }; await syncLog(db, uid, e); return e; }
    const locs = (await lr.json())?.locations || [];
    const activa = locs.find(l => l.active) || locs[0];
    if (!activa) { const e = { ...base, from_qty: from, ok: false, error: "La tienda Shopify no tiene locations" }; await syncLog(db, uid, e); return e; }
    loc = { id: activa.id, ts: Date.now() };
    _shLocCache[sh.shop] = loc;
  }
  const w = await fetch(`${SHB}/inventory_levels/set.json`, {
    method: "POST", headers: H,
    body: JSON.stringify({ location_id: loc.id, inventory_item_id: v.inventory_item_id, available: stock }),
    signal: AbortSignal.timeout(12000),
  });
  if (!w.ok) { const txt = await w.text().catch(()=>""); const e = { ...base, from_qty: from, ok: false, error: `Shopify POST ${w.status}: ${txt.slice(0,120)}${w.status===401||w.status===403?" — el token no tiene write_inventory: desvinculá y volvé a conectar Shopify autorizando ese permiso":""}` }; await syncLog(db, uid, e); return e; }
  const e = { ...base, from_qty: from, ok: true }; await syncLog(db, uid, e); return e;
}

// Empuja el stock de UN item a todas sus publicaciones vinculadas (según settings).
async function pushItemStock(db, uid, item, stores, settings) {
  const results = [];
  const mode = settings.sync_mode || "off";
  if (mode === "off") return results;
  if ((stores || []).some(s => s && s.demo)) return results; // tienda demo: no se empuja stock a TN/ML
  const stock = Math.max(0, parseInt(item.stock_total) || 0);
  for (const link of (item.product_links || [])) {
    if (link.sync === false) continue; // excluida por el usuario
    try {
      if (link.platform === "tiendanube") {
        const tn = stores.find(s => s.type === "tiendanube");
        if (tn?.accessToken && tn?.storeId) results.push(await pushTN(db, uid, tn, link, item, stock, mode));
      } else if (link.platform === "mercadolibre") {
        if (settings.sync_ml_separado) continue;
        results.push(await pushML(db, uid, link, item, stock, mode));
      } else if (link.platform === "shopify") {
        const sh = stores.find(s => s.type === "shopify");
        if (sh) await ensureShopifyToken(db, uid, sh);
        if (sh?.accessToken && sh?.shop) results.push(await pushShopify(db, uid, sh, link, item, stock, mode));
      }
    } catch (e) {
      const err = { item_id: item.id, item_name: item.nombre, link_id: link.product_id, platform: link.platform, to_qty: stock, mode, ok: false, error: e.message };
      await syncLog(db, uid, err); results.push(err);
    }
  }
  return results;
}

// Un item con "Tienda Nube manda". Devuelve "ok" | "error" | "fallback".
async function tnFuenteItem({ db, uid, tn, tnCache, tnLink, item, mlChange, stockChange, movs, newProcessed, revertidos, revertidosCambio, mode, stores, settings }) {
  const base = { item_id: item.id, item_name: item.nombre, link_id: tnLink.product_id, platform: "tiendanube", mode, fuente: "tiendanube" };
  let lec;
  try { lec = await tnVarianteDe(tn, tnLink, item, tnCache); } catch (e) { lec = { error: e.message }; }
  if (lec.error) { await syncLog(db, uid, { ...base, ok: false, error: `No se pudo leer el stock de Tienda Nube: ${lec.error}. Se reintenta en la próxima vuelta.` }); return "error"; }
  if (lec.stock == null) {
    if (!item.tn_sin_control_log) { await syncLog(db, uid, { ...base, ok: false, error: "En Tienda Nube esta variante no controla stock (stock infinito): Growith sigue usando el stock central para este producto." }); await item.ref.update({ tn_sin_control_log: true }).catch(() => {}); }
    return "fallback";
  }
  let tnStock = lec.stock;
  if (mlChange !== 0) {
    const nuevo = Math.max(0, tnStock + mlChange);
    if (nuevo !== tnStock) {
      if (mode === "on") {
        const w = await tnEscribirStock(tn, lec.pid, lec.v.id, nuevo).catch(e => ({ ok: false, error: e.message }));
        if (!w.ok) { await syncLog(db, uid, { ...base, from_qty: tnStock, to_qty: nuevo, ok: false, error: `${w.error} — no se pudo pasar a Tienda Nube la venta de Mercado Libre; se reintenta en la próxima vuelta` }); return "error"; }
        await syncLog(db, uid, { ...base, from_qty: tnStock, to_qty: nuevo, ok: true, motivo: mlChange < 0 ? "venta en Mercado Libre" : "cancelación en Mercado Libre" });
        tnCache.delete(lec.pid);
      } else {
        await syncLog(db, uid, { ...base, from_qty: tnStock, to_qty: nuevo, ok: true, simulated: true, motivo: mlChange < 0 ? "venta en Mercado Libre" : "cancelación en Mercado Libre" });
      }
      tnStock = nuevo;
    }
  }
  const actual = parseInt(item.stock_total) || 0;
  const esperado = actual + stockChange;
  const residual = tnStock - esperado;
  if (residual !== 0) {
    movs.push({
      item_id: item.id, item_name: item.nombre, change: residual, old_stock: esperado, new_stock: tnStock,
      source: "tiendanube", event: "ajuste en Tienda Nube",
      nota: "Cambio hecho en Tienda Nube (carga, corrección o pedido todavía sin pagar)",
      ts: new Date().toISOString(),
    });
  }
  const cambio = tnStock !== actual || newProcessed.length || revertidosCambio || !item.tn_fuente_at;
  if (cambio) {
    await item.ref.update({
      stock_total: tnStock,
      stock_by_warehouse: sbwConTotal(item.stock_by_warehouse, tnStock),
      ...(newProcessed.length ? { processed_orders: FieldValue.arrayUnion(...newProcessed) } : {}),
      ...(revertidosCambio ? { revertidos } : {}),
      tn_fuente_at: new Date().toISOString(),
      last_sync_at: new Date().toISOString(),
    });
    for (const m of movs) await logMovement(db, uid, m);
    if ((item.processed_orders || []).length + newProcessed.length > 9000) {
      const allProcessed = Array.from(new Set([...(item.processed_orders || []), ...newProcessed])).slice(-8000);
      await item.ref.update({ processed_orders: allProcessed }).catch(() => {});
    }
  }
  // Copiar el número de TN a los otros canales (ML / Shopify). Se hace cuando
  // cambió algo y, si no, una vez por hora para corregir un canal que quedó distinto.
  const ultimoPush = Date.parse(item.tn_push_at || "") || 0;
  if (cambio || Date.now() - ultimoPush > 3600000) {
    const otros = { ...item, stock_total: tnStock, product_links: (item.product_links || []).filter(l => l.platform !== "tiendanube") };
    try { await pushItemStock(db, uid, otros, stores, settings); } catch (_) {}
    await item.ref.update({ tn_push_at: new Date().toISOString() }).catch(() => {});
  }
  return cambio ? "ok" : "sin_cambio";
}

// Descuenta del inventario central las ventas nuevas (TN / Shopify / ML) de
// UNA cuenta. La usan la acción sync_sales (al entrar a Stock) y el cron
// cron_sync_ventas (cada 10 min, para que el stock no dependa de abrir la app).
async function syncVentas(db, uid) {
    // CANDADO por cuenta: el sync lo disparan el cron, la pantalla de Stock, el
    // Dashboard y Movimientos, y dos corridas a la vez leían el mismo stock,
    // descontaban cada una lo suyo y la última pisaba a la otra (Lumina
    // 10/oct/2026: una venta quedó en el historial pero no en el stock). Si hay
    // una corrida en curso (menos de 2 min), esta no hace nada.
    const lockRef = db.collection("users").doc(uid).collection("inventory_meta").doc("sync_lock");
    const lockId = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const tomado = await db.runTransaction(async tx => {
      const s = await tx.get(lockRef);
      const d = s.exists ? (s.data() || {}) : {};
      if (d.at && Date.now() - Date.parse(d.at) < 120000) return false;
      tx.set(lockRef, { at: new Date().toISOString(), id: lockId });
      return true;
    }).catch(() => true);
    if (!tomado) return { ok: true, processed_orders: 0, items_updated: 0, sales_logged: 0, omitidos: [], en_curso: true };
    try {
      return await syncVentasCuerpo(db, uid);
    } finally {
      // Liberar solo si sigue siendo nuestro candado.
      await db.runTransaction(async tx => { const s = await tx.get(lockRef); if ((s.data() || {}).id === lockId) tx.delete(lockRef); }).catch(() => {});
    }
}
async function syncVentasCuerpo(db, uid) {
    const itemsSnap = await db.collection("users").doc(uid).collection("inventory_items").get();
    const items = itemsSnap.docs.map(d => ({ ref: d.ref, ...d.data() }));
    // Un item se descuenta si tiene product_links (vínculo explícito por producto)
    // O un SKU — el SKU es la MISMA llave con la que la UI vincula item↔producto,
    // así una venta descuenta aunque el item nunca haya sido "linkeado" a mano.
    const linkedItems = items.filter(i => (Array.isArray(i.product_links) && i.product_links.length > 0) || String(i.sku || "").trim());
    if (linkedItems.length === 0) return { ok: true, processed_orders: 0, items_updated: 0 };

    const settings = await getSettings(db, uid);
    const userSnap = await db.collection("users").doc(uid).get();
    const stores = userSnap.data()?.stores || [];

    // Acumular órdenes recientes de las plataformas
    const recentOrders = [];
    // Órdenes canceladas / reembolsadas de los últimos 30 días: si ya habían
    // descontado stock, se devuelve (completo o, en Shopify, solo las líneas
    // reembolsadas). {order_id, platform, ts, motivo, full:true | products:[…]}
    const reversas = [];
    const sinceISO = new Date(Date.now() - 30 * 86400000).toISOString();
    const sinceDate = sinceISO.slice(0, 10);
    const lineaTN = (p) => ({ id: `TN-${p.product_id || p.id}`, variant_id: p.variant_id != null ? String(p.variant_id) : null, sku: p.sku || "", quantity: parseInt(p.quantity) || 1 });
    const lineaSH = (li) => ({ id: `SH-${li.product_id}`, variant_id: li.variant_id != null ? String(li.variant_id) : null, sku: li.sku || "", quantity: parseInt(li.quantity) || 1 });

    // TN
    const tn = stores.find(s => s.type === "tiendanube");
    if (tn?.accessToken && tn?.storeId) {
      // 20 páginas × 200 = 4000 órdenes (antes 5 = 1000, insuficiente para
      // una tienda que vende más de mil unidades por mes).
      for (let page = 1; page <= 20; page++) {
        try {
          const r = await fetch(`https://api.tiendanube.com/v1/${tn.storeId}/orders?per_page=200&page=${page}&payment_status=paid&created_at_min=${sinceDate}`, {
            headers: { "Authentication": `bearer ${tn.accessToken}`, "User-Agent": "GrowithApp" },
          });
          if (!r.ok) break;
          const batch = await r.json();
          if (!Array.isArray(batch) || batch.length === 0) break;
          for (const o of batch) {
            if ((o.status || "").toLowerCase() === "cancelled") { reversas.push({ order_id: `TN-ORD-${o.id}`, platform: "tiendanube", ts: o.cancelled_at || o.updated_at, motivo: "cancelacion", full: true }); continue; }
            recentOrders.push({
              order_id: `TN-ORD-${o.id}`,
              platform: "tiendanube",
              ts: o.paid_at || o.created_at,
              products: (o.products || []).map(p => ({ id: `TN-${p.product_id || p.id}`, variant_id: p.variant_id != null ? String(p.variant_id) : null, sku: p.sku || "", quantity: parseInt(p.quantity) || 1 })),
            });
          }
          if (batch.length < 200) break;
        } catch (e) { break; }
      }
      // Canceladas y reembolsadas (el listado de arriba solo trae pagas).
      for (const q of ["status=cancelled", "payment_status=refunded"]) {
        for (let page = 1; page <= 5; page++) {
          try {
            const r = await fetch(`https://api.tiendanube.com/v1/${tn.storeId}/orders?per_page=200&page=${page}&${q}&created_at_min=${sinceDate}`, {
              headers: { "Authentication": `bearer ${tn.accessToken}`, "User-Agent": "GrowithApp" },
            });
            if (!r.ok) break;
            const batch = await r.json();
            if (!Array.isArray(batch) || batch.length === 0) break;
            for (const o of batch) reversas.push({ order_id: `TN-ORD-${o.id}`, platform: "tiendanube", ts: o.cancelled_at || o.updated_at, motivo: q.startsWith("status") ? "cancelacion" : "devolucion", full: true });
            if (batch.length < 200) break;
          } catch (e) { break; }
        }
      }
    }

    // Shopify
    const sh = stores.find(s => s.type === "shopify");
    if (sh) await ensureShopifyToken(db, uid, sh);
    if (sh?.accessToken && sh?.shop) {
      let pageInfoUrl = `https://${sh.shop}/admin/api/2026-07/orders.json?status=any&financial_status=paid&limit=250&order=created_at+desc&created_at_min=${sinceISO}`;
      for (let i = 0; i < 4 && pageInfoUrl; i++) {
        try {
          const r = await fetch(pageInfoUrl, { headers: { "X-Shopify-Access-Token": sh.accessToken } });
          if (!r.ok) break;
          const data = await r.json();
          for (const o of (data.orders || [])) {
            if (o.cancelled_at) { reversas.push({ order_id: `SH-ORD-${o.id}`, platform: "shopify", ts: o.cancelled_at, motivo: "cancelacion", full: true }); continue; }
            if ((o.financial_status || "").toLowerCase() !== "paid") continue;
            recentOrders.push({
              order_id: `SH-ORD-${o.id}`,
              platform: "shopify",
              ts: o.processed_at || o.created_at,
              products: (o.line_items || []).map(li => ({ id: `SH-${li.product_id}`, variant_id: li.variant_id != null ? String(li.variant_id) : null, sku: li.sku || "", quantity: parseInt(li.quantity) || 1 })),
            });
          }
          const linkHeader = r.headers.get("link") || "";
          const nextMatch = linkHeader.match(/<([^>]+)>;\s*rel="next"/);
          pageInfoUrl = nextMatch ? nextMatch[1] : null;
        } catch (e) { break; }
      }
      // Canceladas y reembolsadas (totales o parciales). Un reembolso parcial
      // devuelve solo las líneas reembolsadas (refund_line_items).
      const extras = [
        `status=cancelled&limit=250&order=created_at+desc&created_at_min=${sinceISO}&fields=id,cancelled_at,updated_at`,
        `status=any&financial_status=refunded&limit=250&order=created_at+desc&created_at_min=${sinceISO}&fields=id,cancelled_at,updated_at,refunds`,
        `status=any&financial_status=partially_refunded&limit=250&order=created_at+desc&created_at_min=${sinceISO}&fields=id,cancelled_at,updated_at,line_items,refunds`,
      ];
      for (let k = 0; k < extras.length; k++) {
        try {
          const r = await fetch(`https://${sh.shop}/admin/api/2026-07/orders.json?${extras[k]}`, { headers: { "X-Shopify-Access-Token": sh.accessToken } });
          if (!r.ok) continue;
          const data = await r.json();
          for (const o of (data.orders || [])) {
            const oid = `SH-ORD-${o.id}`;
            if (k < 2 || o.cancelled_at) { if (!reversas.some(x => x.order_id === oid)) reversas.push({ order_id: oid, platform: "shopify", ts: o.cancelled_at || o.updated_at, motivo: k === 0 || o.cancelled_at ? "cancelacion" : "devolucion", full: true }); continue; }
            // parcial: líneas reembolsadas
            const porLinea = {};
            for (const rf of (o.refunds || [])) for (const rli of (rf.refund_line_items || [])) porLinea[rli.line_item_id] = (porLinea[rli.line_item_id] || 0) + (parseInt(rli.quantity) || 0);
            const products = (o.line_items || []).filter(li => porLinea[li.id] > 0).map(li => ({ ...lineaSH(li), quantity: porLinea[li.id] }));
            if (products.length) reversas.push({ order_id: oid, platform: "shopify", ts: o.updated_at, motivo: "devolucion", full: false, products });
          }
        } catch (e) { /* ignorar */ }
      }
    }

    // ML — si el cliente maneja el stock de ML por separado, sus ventas no
    // descuentan del inventario central.
    const ml = stores.find(s => s.type === "mercadolibre");
    if (ml?.userId && !settings.sync_ml_separado) {
      try {
        const tokenInfo = await getValidMLToken(db, uid, await mlVentasAcc(db, uid));
        if (tokenInfo?.accessToken) {
          const untilISO = new Date().toISOString();
          for (let offset = 0; offset < 500; offset += 50) {
            const r = await fetch(`https://api.mercadolibre.com/orders/search?seller=${tokenInfo.userId}&order.status=paid&order.date_created.from=${sinceISO}&order.date_created.to=${untilISO}&limit=50&offset=${offset}&sort=date_desc`, {
              headers: { Authorization: `Bearer ${tokenInfo.accessToken}` },
            });
            if (!r.ok) break;
            const data = await r.json();
            const orders = data.results || [];
            for (const o of orders) {
              if (["cancelled", "invalid"].includes((o.status || "").toLowerCase())) { reversas.push({ order_id: `ML-ORD-${o.id}`, platform: "mercadolibre", ts: o.last_updated || o.date_closed, motivo: "cancelacion", full: true }); continue; }
              recentOrders.push({
                order_id: `ML-ORD-${o.id}`,
                platform: "mercadolibre",
                ts: o.date_closed || o.date_created,
                products: (o.order_items || []).map(it => ({ id: `ML-${it.item?.id}`, variant_id: it.item?.variation_id != null ? String(it.item.variation_id) : null, sku: it.item?.seller_sku || it.item?.seller_custom_field || "", quantity: parseInt(it.quantity) || 1 })),
              });
            }
            if (orders.length < 50) break;
          }
          // Canceladas (el listado de arriba es solo order.status=paid).
          for (let offset = 0; offset < 200; offset += 50) {
            const r = await fetch(`https://api.mercadolibre.com/orders/search?seller=${tokenInfo.userId}&order.status=cancelled&order.date_created.from=${sinceISO}&order.date_created.to=${untilISO}&limit=50&offset=${offset}`, {
              headers: { Authorization: `Bearer ${tokenInfo.accessToken}` },
            });
            if (!r.ok) break;
            const orders = (await r.json()).results || [];
            for (const o of orders) if (!reversas.some(x => x.order_id === `ML-ORD-${o.id}`)) reversas.push({ order_id: `ML-ORD-${o.id}`, platform: "mercadolibre", ts: o.last_updated || o.date_closed || o.date_created, motivo: "cancelacion", full: true });
            if (orders.length < 50) break;
          }
        }
      } catch (e) { /* ignorar */ }
    }

    // Cuántos items tienen vínculo "producto entero" (sin variant_id) al mismo
    // producto. Si es UNO solo, ese item representa el producto completo y toda
    // venta del producto le descuenta, coincida o no el SKU de la línea. Si son
    // varios (un item por talle, todos sin variant_id), no hay forma de saber
    // cuál se vendió y se aplica la regla restrictiva de abajo.
    const compartido = {};
    for (const it of linkedItems) for (const l of (it.product_links || [])) { if (l.product_id && !l.variant_id) compartido[l.product_id] = (compartido[l.product_id] || 0) + 1; }

    // ── TIENDA NUBE MANDA (sync_fuente "tiendanube") ──
    // El stock se carga en Tienda Nube. Por item vinculado a una variante de TN:
    // las ventas (y cancelaciones) de ML se le descuentan (suman) a TN, después
    // se LEE el stock de TN y el inventario central queda igual a ese número, y
    // ese número se escribe en ML. Las ventas de TN ya las descuenta TN sola.
    // La diferencia que no explican las ventas (una carga o corrección hecha en
    // TN, o un pedido todavía sin pagar que TN ya reservó) queda en el historial
    // como "ajuste en Tienda Nube".
    const fuenteTN = settings.sync_fuente === "tiendanube" && (settings.sync_mode || "off") !== "off" && !!(tn?.accessToken && tn?.storeId);
    const desdeTnMs = fuenteTN ? (Date.parse(settings.sync_fuente_desde || "") || 0) : 0;
    const tnCache = new Map();

    // Procesar cada item con links y descontar
    let itemsUpdated = 0;
    let salesLogged = 0;
    const omitidosPorTope = [];
    for (const item of linkedItems) {
      const links = item.product_links || [];
      const itemSku = String(item.sku || "").trim().toUpperCase();
      const processed = new Set(item.processed_orders || []);
      // Baseline: el stock que fijaste a mano ya refleja las ventas de ANTES. Solo
      // las ventas posteriores al baseline descuentan (evita doble conteo).
      const tnLink = fuenteTN ? links.find(l => l.platform === "tiendanube" && l.sync !== false && l.product_id) : null;
      // Con TN mandando, las ventas de antes de activarlo no se tocan (TN ya las tenía).
      const baselineMs = Math.max(item.stock_baseline_at ? (Date.parse(item.stock_baseline_at) || 0) : 0, tnLink ? desdeTnMs : 0);
      let stockChange = 0;
      let mlChange = 0; // parte de stockChange que viene de Mercado Libre
      // Los movimientos se guardan recién cuando el item se actualiza: si la
      // corrida se frena (tope, error de TN) no quedan en el historial y se
      // vuelven a intentar la próxima vez sin duplicarse.
      const movs = [];
      const newProcessed = [];
      const unidadesParaItem = (ord) => {
        let unitsForItem = 0;
        for (const prod of ord.products) {
          let matched = false;
          for (const l of links) {
            if (l.product_id !== prod.id || !l.variant_id) continue;
            if (prod.variant_id != null && String(l.variant_id) === String(prod.variant_id)) {
              unitsForItem += prod.quantity * (parseInt(l.quantity) || 1); matched = true; break;
            }
          }
          if (matched) continue;
          if (itemSku && String(prod.sku || "").trim().toUpperCase() === itemSku) { unitsForItem += prod.quantity; continue; }
          const linkAmplio = links.find(l => l.product_id === prod.id && !l.variant_id);
          if (linkAmplio) {
            const ventaTraeVariante = prod.variant_id != null;
            const itemTieneSku = !!itemSku;
            const lineaTraeSku = !!String(prod.sku || "").trim();
            if (ventaTraeVariante && itemTieneSku && lineaTraeSku && (compartido[prod.id] || 0) > 1) continue;
            unitsForItem += prod.quantity * (parseInt(linkAmplio.quantity) || 1);
          }
        }
        return unitsForItem;
      };

      // ── Devoluciones: una orden que YA descontó y después se canceló o se
      // reembolsó vuelve a sumar lo que descontó (tope: lo descontado menos lo ya
      // devuelto, así un reembolso parcial y después uno total no duplican).
      const revertidos = { ...(item.revertidos || {}) };
      let revertidosCambio = false;
      for (const rv of reversas) {
        if (!processed.has(rv.order_id)) continue;
        let descontado = 0;
        try {
          const ms = await db.collection("users").doc(uid).collection("inventory_movements").where("item_id", "==", item.id).where("event", "==", `venta ${rv.order_id}`).get();
          for (const d of ms.docs) descontado += Math.max(0, -(parseInt(d.data().change) || 0));
        } catch (_) {}
        const yaDevuelto = parseInt(revertidos[rv.order_id]) || 0;
        const tope = Math.max(0, descontado - yaDevuelto);
        if (tope <= 0) continue;
        const pedido = rv.full ? tope : Math.min(tope, unidadesParaItem(rv));
        if (pedido <= 0) continue;
        const oldStock = (item.stock_total || 0) + stockChange;
        stockChange += pedido;
        if (rv.platform === "mercadolibre") mlChange += pedido;
        movs.push({
          item_id: item.id, item_name: item.nombre,
          change: pedido, old_stock: oldStock, new_stock: oldStock + pedido,
          source: rv.platform, event: `${rv.motivo} ${rv.order_id}`,
          ts: rv.ts || new Date().toISOString(),
        });
        revertidos[rv.order_id] = yaDevuelto + pedido; revertidosCambio = true;
        salesLogged++;
      }

      for (const ord of recentOrders) {
        if (processed.has(ord.order_id)) continue;
        // REGLA DURA: el baseline se respeta SIEMPRE. Es la fecha desde la
        // cual el stock que cargaste es la verdad, y toda venta anterior ya
        // está reflejada en ese número.
        //
        // Intenté saltearlo cuando el stock era ≤ 0 para que un producto
        // agotado pasara a negativo. Fue un error grave: al desactivarlo, el
        // sync reprocesó TODO el histórico de 30 días de una (agravado porque
        // la ventana de Shopify había pasado de 1000 a 4000 órdenes) y un
        // item quedó en -198 cuando se habían vendido 7 u 8 unidades.
        // El negativo sale solo de las ventas POSTERIORES al baseline.
        if (baselineMs && ord.ts) { const t = Date.parse(ord.ts); if (isFinite(t) && t <= baselineMs) continue; }
        const unitsForItem = unidadesParaItem(ord);
        if (unitsForItem > 0) {
          const oldStock = (item.stock_total || 0) + stockChange;
          stockChange -= unitsForItem;
          const newStock = oldStock - unitsForItem;
          if (ord.platform === "mercadolibre") mlChange -= unitsForItem;
          movs.push({
            item_id: item.id, item_name: item.nombre,
            change: -unitsForItem,
            // El negativo se guarda TAL CUAL: es la deuda de mercadería con el
            // comprador (oversold). Clamparlo a 0 borraba cuántas unidades se
            // vendieron sin stock y ya no se podía reconstruir.
            old_stock: oldStock, new_stock: newStock,
            source: ord.platform, event: `venta ${ord.order_id}`,
            ts: ord.ts,
          });
          newProcessed.push(ord.order_id);
          salesLogged++;
        }
      }

      // FRENO DE SEGURIDAD. Un sync normal descuenta las ventas nuevas desde
      // la última corrida: decenas de unidades, no cientos. Un salto enorme
      // significa que algo reprocesó histórico (baseline mal aplicado, orden
      // que se cayó de processed_orders, item recién revinculado), y el daño
      // es silencioso: deja un negativo gigante que parece real.
      // Ante la duda NO se escribe y queda avisado en el log.
      const TOPE_SYNC = 150;
      if (stockChange < -TOPE_SYNC) {
        console.warn(`[sync_sales] ${item.nombre||item.id}: descuento de ${Math.abs(stockChange)} u. en una corrida — se omite por seguridad (tope ${TOPE_SYNC}). Puede ser histórico reprocesado.`);
        omitidosPorTope.push({ item_id: item.id, nombre: item.nombre, unidades: Math.abs(stockChange) });
        continue;
      }
      if (tnLink) {
        // Tienda Nube manda: aplicar ML a TN, leer TN y dejar el central igual.
        const r = await tnFuenteItem({ db, uid, tn, tnCache, tnLink, item, mlChange, stockChange, movs, newProcessed, revertidos, revertidosCambio, mode: settings.sync_mode, stores, settings });
        if (r === "fallback") { /* TN no controla stock de esa variante: sigue el camino de siempre */ }
        else { if (r === "ok") itemsUpdated++; continue; }
      }
      if (stockChange !== 0) {
        // Sin clamp: si se vendió más de lo que había, stock_total queda NEGATIVO
        // a propósito. Al reponer, la carga se suma sobre el negativo y descuenta
        // sola lo que ya se debía. Hacia TN/ML/Shopify se sigue empujando 0
        // (pushItemStock clampea): las plataformas no aceptan stock negativo.
        const finalStock = (item.stock_total || 0) + stockChange;
        // Tope alto a propósito: processed_orders es la ÚNICA defensa contra
        // descontar dos veces la misma orden. La ventana de sync son 30 días y
        // una tienda activa supera las 2000 órdenes en ese lapso — con el tope
        // viejo las más antiguas salían de la lista y volvían a descontar.
        // Se guardan solo ids (strings cortos), así que 8000 entra cómodo en
        // el límite de 1 MB por documento de Firestore.
        // Escritura ATÓMICA: increment sobre el stock y arrayUnion sobre las
        // órdenes procesadas, así aunque otra corrida haya tocado el item entre
        // la lectura y acá no se pisa nada (y el candado de arriba evita que
        // dos corridas descuenten la misma orden).
        // Si el mapa por depósito venía desfasado del total (items de antes del
        // arreglo del 11/oct/2026), se repara acá: el depósito principal absorbe
        // la diferencia, así sum(mapa) vuelve a ser igual al total.
        const sbwAct = { ...(item.stock_by_warehouse || {}) };
        const depP = depositoPrincipal(sbwAct);
        const sumaSbw = Object.values(sbwAct).reduce((a, v) => a + (parseInt(v) || 0), 0);
        const desfase = (item.stock_total || 0) - sumaSbw;
        await item.ref.update({
          stock_total: FieldValue.increment(stockChange),
          [`stock_by_warehouse.${depP}`]: FieldValue.increment(stockChange + desfase),
          ...(newProcessed.length ? { processed_orders: FieldValue.arrayUnion(...newProcessed) } : {}),
          ...(revertidosCambio ? { revertidos } : {}),
          last_sync_at: new Date().toISOString(),
        });
        for (const m of movs) await logMovement(db, uid, m);
        // Poda ocasional de processed_orders (tope 8000, la ÚNICA defensa contra
        // descontar dos veces): solo cuando se pasa de largo.
        if ((item.processed_orders || []).length + newProcessed.length > 9000) {
          const allProcessed = Array.from(new Set([...(item.processed_orders || []), ...newProcessed])).slice(-8000);
          await item.ref.update({ processed_orders: allProcessed }).catch(() => {});
        }
        itemsUpdated++;
        // Stock cruzado: propagar el nuevo stock a las plataformas (best-effort)
        try { await pushItemStock(db, uid, { ...item, stock_total: finalStock }, stores, settings); } catch (_) {}
      } else if (newProcessed.length || revertidosCambio) {
        // Ventas y devoluciones que se compensan (cambio neto 0): igual se
        // marcan como procesadas para no volver a anotarlas en cada corrida.
        await item.ref.update({
          ...(newProcessed.length ? { processed_orders: FieldValue.arrayUnion(...newProcessed) } : {}),
          ...(revertidosCambio ? { revertidos } : {}),
          last_sync_at: new Date().toISOString(),
        });
        for (const m of movs) await logMovement(db, uid, m);
      } else if (newProcessed.length === 0 && !item.last_sync_at) {
        // primer sync sin ventas — solo marcamos timestamp
        await item.ref.update({ last_sync_at: new Date().toISOString() });
      }
    }

    return { ok: true, processed_orders: recentOrders.length, items_updated: itemsUpdated, sales_logged: salesLogged, omitidos: omitidosPorTope };
}

export default async function handler(req, res) {
  { const _o=String(req.headers.origin||""); res.setHeader("Access-Control-Allow-Origin", (["https://www.growithapp.com","https://growithapp.com","https://soluna-gestion.vercel.app"].includes(_o)||_o.endsWith("-soluna1.vercel.app")||_o.startsWith("http://localhost"))?_o:"https://www.growithapp.com"); } // allowlist CORS
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, PATCH");
  // El front manda el ID token de Firebase — sin Authorization acá el preflight
  // del browser corta la request antes de que llegue al handler.
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
  if (req.method === "OPTIONS") return res.status(200).end(); // el preflight nunca lleva credenciales

  const { action, uid } = req.query;

  // ── CRON: sincronizar ventas de TODAS las cuentas con inventario (cada 10 min) ──
  // Antes el descuento solo corría cuando alguien abría Stock: una venta de las
  // 19:41 no aparecía hasta que el dueño entraba a la app. Recorre las cuentas
  // con items por tandas con cursor (system_warm/inv_sync) y un presupuesto de
  // tiempo, así ninguna corrida se pasa del maxDuration.
  if (action === "cron_sync_ventas") {
    if (!guardCron(req, res)) return;
    const db = initAdmin();
    const t0 = Date.now(), PRESUPUESTO_MS = 70000;
    const cursorRef = db.collection("system_warm").doc("inv_sync");
    const curSnap = await cursorRef.get().catch(() => null);
    const cur = curSnap && curSnap.exists ? (curSnap.data() || {}) : {};
    // Cuentas con inventario: padres de inventory_items (solo ids, sin datos).
    const grp = await db.collectionGroup("inventory_items").select("id").limit(20000).get();
    const uids = [...new Set(grp.docs.map(d => d.ref.parent.parent?.id).filter(Boolean))].sort();
    if (!uids.length) return res.json({ ok: true, cuentas: 0 });
    let idx = Math.max(0, uids.indexOf(String(cur.ultimo || "")) + 1);
    if (idx >= uids.length) idx = 0;
    const hechos = [], errores = [];
    let ultimo = cur.ultimo || null, vueltas = 0;
    while (vueltas < uids.length && Date.now() - t0 < PRESUPUESTO_MS) {
      const u = uids[idx]; idx = (idx + 1) % uids.length; vueltas++; ultimo = u;
      try {
        if (await esTiendaDemo(db, u)) continue;
        const r = await syncVentas(db, u);
        hechos.push({ uid: u, ventas: r.sales_logged || 0, items: r.items_updated || 0 });
      } catch (e) { errores.push({ uid: u, error: e.message }); }
    }
    await cursorRef.set({ ultimo, at: new Date(), cuentas: uids.length, corrida: hechos.length, errores: errores.length }, { merge: true }).catch(() => {});
    return res.json({ ok: true, cuentas: uids.length, corridas: hechos.length, con_ventas: hechos.filter(h => h.ventas > 0), errores, ms: Date.now() - t0 });
  }

  if (!uid) return res.status(401).json({ error: "Falta uid" });

  // Autorización multi-tenant: el uid solo no prueba nada. Este guard cubre TODAS
  // las acciones del handler — lectura (list_items, stats, settings_get, …) y sobre
  // todo escritura (adjust_stock, save_item, delete_item, sync_push_all,
  // ml_bulk_update, ml_item_update/pictures, …), que además escriben en TN/ML.
  if (!(await guardUid(req, res, uid))) return;

  const db = initAdmin();

  try {
    // ── TIENDA DEMO: Mercado Libre y catálogo de ejemplo, sin llamar a ML ──
    // (api/_demo_ads.js). Inventario central vacío → Stock muestra el stock de
    // la tienda. El body se lee solo si la acción se atiende en la rama demo.
    if (await esTiendaDemo(db, uid)) {
      if (action === "list_items" && req.method === "GET") {
        return res.json({ items: [], kpis: { total: 0, ok: 0, low: 0, empty: 0 }, settings: await getSettings(db, uid) });
      }
      const out = await inventarioDemo(db, uid, action, req, async () => {
        try { return JSON.parse((await readBody(req)).toString() || "{}"); } catch (_) { return {}; }
      });
      if (out) return res.status(out.status || 200).json(out.body);
    }

    // ── LIST ITEMS con KPIs, status y sales_30d calculados desde movements ──
    if (action === "list_items" && req.method === "GET") {
      const snap = await db.collection("users").doc(uid).collection("inventory_items").get();
      const settings = await getSettings(db, uid);

      // Calcular sales_30d agrupando movements de ventas de los últimos 30 días
      const cutoff = new Date(Date.now() - 30 * 86400000).toISOString();
      const movSnap = await db.collection("users").doc(uid).collection("inventory_movements")
        .where("ts", ">=", cutoff).get();
      const sales30dByItem = {};
      for (const m of movSnap.docs) {
        const md = m.data();
        if (md.change < 0 && md.source !== "manual") {
          sales30dByItem[md.item_id] = (sales30dByItem[md.item_id] || 0) + Math.abs(md.change);
        }
      }

      const items = snap.docs.map(d => {
        const data = d.data();
        // El negativo se MUESTRA (oversold = vendido sin stock). Antes se clampeaba
        // a 0 acá y el dato quedaba invisible aunque Firestore lo tuviera.
        const stockClean = parseInt(data.stock_total) || 0;
        const sbwClean = Object.fromEntries(Object.entries(data.stock_by_warehouse || {}).map(([k,v]) => [k, parseInt(v) || 0]));
        const sales_30d = sales30dByItem[d.id] || 0;
        const { days_left, status } = computeStatus(stockClean, sales_30d, settings);
        return { id: d.id, ...data, stock_total: stockClean, stock_by_warehouse: sbwClean, sales_30d, days_left, status };
      });
      // Oversold arriba de todo, después los agotados: son los que necesitan
      // reposición YA (y los oversold además tienen pedidos sin entregar).
      const _sevStock = it => it.status === "oversold" ? 0 : it.status === "empty" ? 1 : 2;
      items.sort((a, b) => _sevStock(a) - _sevStock(b));
      const oversoldItems = items.filter(i => i.status === "oversold");
      const kpis = {
        total: items.length,
        ok: items.filter(i => i.status === "ok").length,
        low: items.filter(i => i.status === "low").length,
        empty: items.filter(i => i.status === "empty").length,
        // Vendido sin stock: cuántos productos y cuántas unidades se deben en
        // total (en positivo, para mostrarlo como "debés N unidades").
        oversold: oversoldItems.length,
        oversold_units: oversoldItems.reduce((n, i) => n + Math.abs(i.stock_total || 0), 0),
      };
      return res.json({ items, kpis, settings });
    }

    // ── LIST PLATFORM PRODUCTS — todas las publicaciones de TN/Shopify/ML conectadas ──
    if (action === "list_platform_products" && req.method === "GET") {
      const mlDiag = []; // ?diag=1 — campos de familia de las primeras publicaciones de ML
      const platform = req.query.platform || "all";
      const userSnap = await db.collection("users").doc(uid).get();
      const stores = userSnap.data()?.stores || [];
      const products = [];
      const errors = []; // mensajes por plataforma para mostrar en UI

      // TN
      if (platform === "all" || platform === "tiendanube") {
        const tn = stores.find(s => s.type === "tiendanube");
        if (tn?.accessToken && tn?.storeId) {
          let tnFailed = false, tnFirstError = null;
          for (let page = 1; page <= 5; page++) {
            try {
              const r = await fetch(`https://api.tiendanube.com/v1/${tn.storeId}/products?per_page=200&page=${page}`, {
                headers: { "Authentication": `bearer ${tn.accessToken}`, "User-Agent": "GrowithApp (contacto.growith@gmail.com)" },
              });
              if (!r.ok) {
                const txt = await r.text().catch(()=>"");
                tnFailed = page === 1;
                tnFirstError = `HTTP ${r.status}: ${txt.slice(0, 150)}`;
                break;
              }
              const batch = await r.json();
              if (!Array.isArray(batch) || batch.length === 0) break;
              for (const p of batch) {
                const titleObj = p.name || {};
                const title = typeof titleObj === "string" ? titleObj : (titleObj.es || titleObj.en || Object.values(titleObj)[0] || "(sin nombre)");
                products.push({
                  id: `TN-${p.id}`,
                  platform: "tiendanube",
                  platform_label: "TN",
                  title,
                  sku: p.variants?.[0]?.sku || "",
                  image: p.images?.[0]?.src || null,
                  price: parseFloat(p.variants?.[0]?.price) || 0,
                  variants: (p.variants || []).map(v => ({
                    id: String(v.id),
                    title: (v.values || []).map(val => typeof val === "string" ? val : (val?.es || val?.en || Object.values(val || {})[0])).filter(Boolean).join(" / ") || "Default",
                    sku: v.sku || "",
                  })),
                });
              }
              if (batch.length < 200) break;
            } catch (e) {
              tnFailed = page === 1;
              tnFirstError = e.message;
              break;
            }
          }
          if (tnFailed) errors.push({ platform: "tiendanube", error: tnFirstError });
        }
      }

      // Shopify
      if (platform === "all" || platform === "shopify") {
        const sh = stores.find(s => s.type === "shopify");
        if (sh) await ensureShopifyToken(db, uid, sh);
        if (sh?.accessToken && sh?.shop) {
          let pageInfoUrl = `https://${sh.shop}/admin/api/2026-07/products.json?limit=250`;
          let shFailed = false, shFirstError = null;
          // 16 páginas × 250 = 4000 órdenes. Con 4 (=1000) una tienda que vende
        // ~1900/mes solo veía las más recientes: las ventas que agotaron un
        // producto quedaban fuera de la ventana y nunca descontaban.
        for (let i = 0; i < 16 && pageInfoUrl; i++) {
            try {
              const r = await fetch(pageInfoUrl, { headers: { "X-Shopify-Access-Token": sh.accessToken } });
              if (!r.ok) {
                const txt = await r.text().catch(()=>"");
                shFailed = i === 0;
                shFirstError = `HTTP ${r.status}: ${txt.slice(0, 200)}`;
                if (r.status === 403 || r.status === 401) {
                  shFirstError = "Falta el scope read_products en el token de Shopify. Desvinculá y volvé a conectar Shopify para autorizar el nuevo permiso.";
                }
                break;
              }
              const data = await r.json();
              for (const p of (data.products || [])) {
                products.push({
                  id: `SH-${p.id}`,
                  platform: "shopify",
                  platform_label: "SH",
                  title: p.title,
                  sku: p.variants?.[0]?.sku || "",
                  image: p.image?.src || null,
                  price: parseFloat(p.variants?.[0]?.price) || 0,
                  variants: (p.variants || []).map(v => ({
                    id: String(v.id),
                    title: [v.option1, v.option2, v.option3].filter(x => x && x !== "Default Title").join(" / ") || "Default",
                    sku: v.sku || "",
                  })),
                });
              }
              const linkHeader = r.headers.get("link") || "";
              const nextMatch = linkHeader.match(/<([^>]+)>;\s*rel="next"/);
              pageInfoUrl = nextMatch ? nextMatch[1] : null;
            } catch (e) {
              shFailed = i === 0;
              shFirstError = e.message;
              break;
            }
          }
          if (shFailed) errors.push({ platform: "shopify", error: shFirstError });
        }
      }

      // ML
      if (platform === "all" || platform === "mercadolibre") {
        const ml = stores.find(s => s.type === "mercadolibre");
        if (ml?.userId) {
          try {
            const tokenInfo = await getValidMLToken(db, uid, await mlVentasAcc(db, uid));
            if (!tokenInfo?.accessToken) {
              errors.push({ platform: "mercadolibre", error: "No se pudo obtener un access_token válido (probá reconectar ML)." });
            } else {
              let mlFailed = false, mlFirstError = null;
              for (let offset = 0; offset < 500; offset += 50) {
                const idsRes = await fetch(`https://api.mercadolibre.com/users/${tokenInfo.userId}/items/search?status=active&limit=50&offset=${offset}`, {
                  headers: { Authorization: `Bearer ${tokenInfo.accessToken}` },
                });
                if (!idsRes.ok) {
                  const txt = await idsRes.text().catch(()=>"");
                  mlFailed = offset === 0;
                  // Detectar error de permisos de la app ML (no del token)
                  if (idsRes.status === 403 && (txt.includes("PolicyAgent") || txt.includes("UNAUTHORIZED"))) {
                    mlFirstError = "Tu app de Mercado Libre no tiene el permiso 'Publicación y sincronización'. Entrá a developers.mercadolibre.com → tu app → editar → Permisos → marcá 'Publicación y sincronización' (Lectura) → Guardar. Después reconectá ML en Config.";
                  } else if (idsRes.status === 401) {
                    mlFirstError = "El token de ML expiró o no es válido. Reconectá Mercado Libre desde Config.";
                  } else {
                    mlFirstError = `HTTP ${idsRes.status}: ${txt.slice(0, 200)}`;
                  }
                  break;
                }
                const idsData = await idsRes.json();
                const ids = idsData.results || [];
                if (ids.length === 0) break;
                // Multiget de ML: tope de 20 ids por llamada (oct/2026: con 50 responde
                // 400 "The parameter 'ids' only allows 20 elements").
                const details = [];
                let detErr = null;
                for (let k = 0; k < ids.length && !detErr; k += ML_MULTIGET) {
                  const detailsRes = await fetch(`https://api.mercadolibre.com/items?ids=${ids.slice(k, k + ML_MULTIGET).join(",")}&attributes=id,title,thumbnail,price,seller_custom_field,variations,user_product_id,family_id,family_name,attributes`, {
                    headers: { Authorization: `Bearer ${tokenInfo.accessToken}` },
                  });
                  if (!detailsRes.ok) { detErr = `HTTP ${detailsRes.status} (details): ${(await detailsRes.text().catch(()=>"")).slice(0, 200)}`; break; }
                  details.push(...(await detailsRes.json()));
                }
                if (detErr) {
                  mlFailed = offset === 0;
                  mlFirstError = detErr;
                  break;
                }
                if (req.query.diag === "1") mlDiag.push(...details.slice(0, 3).map(d => d.body ? { id: d.body.id, user_product_id: d.body.user_product_id ?? null, family_id: d.body.family_id ?? null, family_name: d.body.family_name ?? null, keys: Object.keys(d.body) } : { code: d.code }));
                for (const d of details) {
                  if (d.body) {
                    products.push({
                      id: `ML-${d.body.id}`,
                      platform: "mercadolibre",
                      platform_label: "ML",
                      title: d.body.title,
                      sku: d.body.seller_custom_field || "",
                      image: d.body.thumbnail,
                      price: parseFloat(d.body.price) || 0,
                      // Variaciones de ML (talle, color…) como variantes, igual que
                      // Shopify/TN: el mapeo elige una y pushML/sync_sales ya las
                      // resuelven por variant_id (= id de la variación).
                      variants: mlVariantes(d.body.variations),
                      // user_product_id es único por publicación; el que agrupa las
                      // hermanas (M / L / XL) es family_id.
                      _familia: d.body.family_id ? String(d.body.family_id) : null,
                      _familiaNombre: d.body.family_name || null,
                      _variante: mlVarianteDeAtributos(d.body.attributes, d.body.title),
                    });
                  }
                }
                if (ids.length < 50) break;
              }
              if (mlFailed) errors.push({ platform: "mercadolibre", error: mlFirstError });
            }
          } catch (e) {
            errors.push({ platform: "mercadolibre", error: e.message });
          }
        }
      }

      // ML "familias": una publicación POR talle/color (M, L, XL = tres ids) que
      // ML agrupa bajo un user_product_id. Se muestran como UN producto con
      // variantes, y cada variante apunta a su publicación (product_id propio,
      // sin variant_id): el push y el descuento de ventas trabajan por item.
      agruparFamiliasML(products);

      return res.json({ products, errors, ...(req.query.diag === "1" ? { mlDiag } : {}) });
    }

    // ── SYNC SALES — recorre ordenes recientes, descuenta stock de items vinculados ──
    if (action === "sync_sales" && req.method === "POST") {
      const out = await syncVentas(db, uid);
      // ?diag=1 — las últimas órdenes de Shopify SIN filtrar por pago, con su
      // estado: para entender por qué una venta "no aparece" (pendiente de pago,
      // cancelada, sin producto vinculado…).
      if (req.query.diag === "1") {
        // Conciliación: órdenes de Shopify y ML desde `desde` (ISO; default 24 h),
        // de CUALQUIER estado, con sus unidades y cuánto descontó cada una en el
        // inventario (por el historial de movimientos). Para responder "vendí X y
        // el stock bajó Y" sin adivinar.
        try {
          const desde = req.query.desde ? new Date(req.query.desde).toISOString() : new Date(Date.now() - 86400000).toISOString();
          const n = Math.min(parseInt(req.query.n) || 100, 250);
          const stores = (await db.collection("users").doc(uid).get()).data()?.stores || [];
          const ordenes = [];
          const sh = stores.find(s => s.type === "shopify");
          if (sh) await ensureShopifyToken(db, uid, sh);
          if (sh?.accessToken && sh?.shop) {
            const r = await fetch(`https://${sh.shop}/admin/api/2026-07/orders.json?status=any&limit=${n}&order=created_at+desc&created_at_min=${desde}&fields=id,name,created_at,financial_status,cancelled_at,line_items`, { headers: { "X-Shopify-Access-Token": sh.accessToken } });
            const j = r.ok ? await r.json() : { error: `HTTP ${r.status}` };
            for (const o of (j.orders || [])) ordenes.push({ plataforma: "shopify", order_id: `SH-ORD-${o.id}`, nombre: o.name, fecha: o.created_at, estado: o.financial_status, cancelada: !!o.cancelled_at, unidades: (o.line_items || []).reduce((a, li) => a + (parseInt(li.quantity) || 0), 0), items: (o.line_items || []).map(li => `${li.sku || li.product_id} x${li.quantity}`) });
            if (j.error) out.diag_shopify_error = j.error;
          }
          const ml = stores.find(s => s.type === "mercadolibre");
          if (ml?.userId) {
            try {
              const tokenInfo = await getValidMLToken(db, uid, await mlVentasAcc(db, uid));
              if (tokenInfo?.accessToken) {
                const r = await fetch(`https://api.mercadolibre.com/orders/search?seller=${tokenInfo.userId}&order.date_created.from=${desde}&order.date_created.to=${new Date().toISOString()}&sort=date_desc&limit=50`, { headers: { Authorization: `Bearer ${tokenInfo.accessToken}` } });
                const j = r.ok ? await r.json() : {};
                for (const o of (j.results || [])) ordenes.push({ plataforma: "mercadolibre", order_id: `ML-ORD-${o.id}`, nombre: String(o.id), fecha: o.date_created, estado: o.status, cancelada: o.status === "cancelled", unidades: (o.order_items || []).reduce((a, it) => a + (parseInt(it.quantity) || 0), 0), items: (o.order_items || []).map(it => `${it.item?.id} x${it.quantity}`) });
              }
            } catch (e) { out.diag_ml_error = e.message; }
          }
          // Cuánto descontó cada orden en el inventario (movimientos "venta <id>").
          const movs = await db.collection("users").doc(uid).collection("inventory_movements").where("ts", ">=", desde).get().catch(() => ({ docs: [] }));
          const porOrden = {};
          for (const d of movs.docs) { const m = d.data(); const mm = /^(venta|cancelacion|devolucion) (.+)$/.exec(m.event || ""); if (mm) porOrden[mm[2]] = (porOrden[mm[2]] || 0) + (parseInt(m.change) || 0); }
          for (const o of ordenes) o.descontado_en_stock = -(porOrden[o.order_id] || 0);
          out.diag_desde = desde;
          out.diag_ordenes = ordenes;
          out.diag_resumen = {
            ordenes: ordenes.length,
            unidades_vendidas_pagas: ordenes.filter(o => !o.cancelada && /paid|approved/.test(o.estado || "")).reduce((a, o) => a + o.unidades, 0),
            unidades_pendientes_de_pago: ordenes.filter(o => !o.cancelada && !/paid|approved|refunded|voided|cancel/.test(o.estado || "")).reduce((a, o) => a + o.unidades, 0),
            unidades_canceladas: ordenes.filter(o => o.cancelada).reduce((a, o) => a + o.unidades, 0),
            descontado_en_stock: ordenes.reduce((a, o) => a + (o.descontado_en_stock || 0), 0),
            sin_descontar: ordenes.filter(o => !o.cancelada && /paid|approved/.test(o.estado || "") && !o.descontado_en_stock).map(o => `${o.nombre} (${o.unidades} u.)`),
          };
        } catch (e) { out.diag_error = e.message; }
      }
      return res.json(out);
    }

    // ── RECALC OVERSOLD — recupera los negativos que el clamp viejo borró ────────
    // Hasta 24/sep/2026 el stock se clampeaba a 0: si vendías 10 teniendo 2, el
    // item quedaba en 0 y las 8 unidades adeudadas se perdían. El historial de
    // movimientos SÍ guardó cada venta (con su `change`), así que el faltante se
    // reconstruye sumando lo que se descontó de más.
    //
    // NO se reprocesan las órdenes: `processed_orders` sigue intacto y no se
    // descuenta nada dos veces. Solo se corrige el saldo con lo ya registrado.
    // ── DIAG OVERSOLD — por qué un item en 0 no muestra la deuda ────────────────
    // Devuelve el estado crudo del item y sus movimientos para entender si la
    // deuda se puede reconstruir o si nunca se llegó a registrar.
    if (action === "diag_oversold" && req.method === "GET") {
      const soloItem = String(req.query.item_id || "").trim();
      const itemsCol = db.collection("users").doc(uid).collection("inventory_items");
      const snap = soloItem ? await itemsCol.where("id","==",soloItem).get() : await itemsCol.get();
      const out = [];
      for (const doc of snap.docs) {
        const it = doc.data();
        const movs = await db.collection("users").doc(uid).collection("inventory_movements")
          .where("item_id","==",it.id).get();
        let ventas=0, unidadesVendidas=0, conHuella=0, perdidas=0;
        let minTs=null, maxTs=null;
        for (const d of movs.docs) {
          const m=d.data();
          const ch=parseInt(m.change)||0;
          if (ch<0){ ventas++; unidadesVendidas+=Math.abs(ch); }
          const old=parseInt(m.old_stock), nw=parseInt(m.new_stock);
          if (Number.isFinite(old)&&Number.isFinite(nw) && old+ch<nw){ conHuella++; perdidas+=(nw-(old+ch)); }
          if (m.ts){ if(!minTs||m.ts<minTs) minTs=m.ts; if(!maxTs||m.ts>maxTs) maxTs=m.ts; }
        }
        out.push({
          item_id: it.id, nombre: it.nombre, sku: it.sku,
          stock_total: parseInt(it.stock_total)||0,
          stock_baseline_at: it.stock_baseline_at || null,
          // Si el baseline es posterior a las ventas, el sync las saltea TODAS
          // y la deuda nunca llega a registrarse: ese es el caso que rompe.
          baseline_tapa_ventas: !!(it.stock_baseline_at && maxTs && it.stock_baseline_at >= maxTs),
          movimientos: movs.size, ventas_registradas: ventas, unidades_vendidas: unidadesVendidas,
          movimientos_con_huella: conHuella, unidades_recuperables: perdidas,
          primer_mov: minTs, ultimo_mov: maxTs,
          ordenes_procesadas: (it.processed_orders||[]).length,
        });
      }
      return res.json({ ok:true, items: out });
    }

    // ── RECONSTRUIR STOCK — el stock real desde el último punto de partida ──────
    // "Reprocesar el stock que realmente tengo": toma el ÚLTIMO ajuste manual de
    // cada item (el número que cargaste a mano, que es la verdad física) y le
    // aplica SOLO los movimientos posteriores a ese ajuste. Nada de reprocesar
    // órdenes: se reconstruye desde inventory_movements, que ya tiene una
    // entrada por venta, así que no puede descontar dos veces.
    //
    // Sirve para limpiar lo que dejó el bug del matcheo por variante (un item de
    // un talle se comía las ventas de todos los talles del producto).
    if (action === "reconstruir_stock" && req.method === "POST") {
      const soloItem = String(req.query.item_id || "").trim();
      const aplicar = String(req.query.aplicar || "") === "1"; // sin esto, simula
      const itemsCol = db.collection("users").doc(uid).collection("inventory_items");
      const snap = soloItem ? await itemsCol.where("id", "==", soloItem).get() : await itemsCol.get();

      let movQ = db.collection("users").doc(uid).collection("inventory_movements");
      if (soloItem) movQ = movQ.where("item_id", "==", soloItem);
      const movSnap = await movQ.get();
      const porItem = new Map();
      for (const d of movSnap.docs) {
        const m = d.data();
        if (!m.item_id) continue;
        if (!porItem.has(m.item_id)) porItem.set(m.item_id, []);
        porItem.get(m.item_id).push(m);
      }

      const cambios = [], sinBase = [];
      for (const doc of snap.docs) {
        const it = doc.data();
        const actual = parseInt(it.stock_total) || 0;
        const movs = (porItem.get(it.id) || []).slice()
          .sort((a, b) => String(a.ts || "").localeCompare(String(b.ts || "")));

        // Punto de partida: el último ajuste MANUAL (o de sistema) que fijó el
        // stock. Es lo último que una persona contó de verdad.
        let idxBase = -1;
        for (let i = movs.length - 1; i >= 0; i--) {
          const src = String(movs[i].source || "");
          if (src === "manual" || src === "sistema") { idxBase = i; break; }
        }
        if (idxBase < 0) {
          // Sin ajuste manual no hay verdad física de dónde partir: el stock
          // actual puede venir de la plataforma. Se reporta y no se toca.
          sinBase.push({ item_id: it.id, nombre: it.nombre, stock: actual, movimientos: movs.length });
          continue;
        }
        const base = parseInt(movs[idxBase].new_stock);
        if (!Number.isFinite(base)) { sinBase.push({ item_id: it.id, nombre: it.nombre, stock: actual, movimientos: movs.length }); continue; }

        // Solo los movimientos POSTERIORES al punto de partida.
        let correcto = base, ventas = 0, unidades = 0;
        for (let i = idxBase + 1; i < movs.length; i++) {
          const ch = parseInt(movs[i].change) || 0;
          correcto += ch;
          if (ch < 0) { ventas++; unidades += Math.abs(ch); }
        }
        if (correcto === actual) continue; // ya está bien
        cambios.push({
          item_id: it.id, nombre: it.nombre, de: actual, a: correcto,
          base, desde: movs[idxBase].ts || null, ventasDespues: ventas, unidadesDespues: unidades,
        });
        if (aplicar) {
          await doc.ref.update({ stock_total: correcto, updated_at: new Date().toISOString() });
          await logMovement(db, uid, {
            item_id: it.id, item_name: it.nombre, change: correcto - actual,
            old_stock: actual, new_stock: correcto,
            source: "sistema", event: "reconstruccion de stock",
          });
        }
      }
      return res.json({ ok: true, aplicado: aplicar, items: cambios.length, cambios, sin_base: sinBase });
    }

    if (action === "recalc_oversold" && req.method === "POST") {
      const soloItem = String(req.query.item_id || "").trim();
      const aplicar = String(req.query.aplicar || "") === "1"; // sin esto, simula
      const itemsCol = db.collection("users").doc(uid).collection("inventory_items");
      const snap = soloItem
        ? await itemsCol.where("id", "==", soloItem).get()
        : await itemsCol.get();

      let movQ = db.collection("users").doc(uid).collection("inventory_movements");
      if (soloItem) movQ = movQ.where("item_id", "==", soloItem);
      const movSnap = await movQ.get();

      // Dos formas distintas de perder la deuda, y hay que cubrir las dos:
      //
      // A) HUELLA DEL CLAMP. El código viejo guardaba new_stock = max(0, old+change).
      //    Cuando new_stock > old+change, la diferencia son las unidades comidas.
      //    Pasa cuando el item SÍ se descontó por ventas hasta cruzar el cero.
      //
      // B) VENTAS QUE NUNCA DESCONTARON. Si el stock se fijó a mano (o lo escribió
      //    la plataforma), queda `stock_baseline_at` y sync_sales saltea todas las
      //    ventas anteriores para no contar doble. Si el item quedó en 0 con el
      //    baseline puesto DESPUÉS de las ventas, esas ventas no dejaron ningún
      //    movimiento: no hay huella que leer. Ahí la deuda son las unidades
      //    vendidas después de que el stock llegó a 0.
      const porItem = new Map();
      for (const d of movSnap.docs) {
        const m = d.data();
        if (!m.item_id) continue;
        const e = porItem.get(m.item_id) || { huella: 0, movs: [] };
        const ch = parseInt(m.change) || 0;
        const old = parseInt(m.old_stock), nw = parseInt(m.new_stock);
        if (Number.isFinite(old) && Number.isFinite(nw) && old + ch < nw) e.huella += (nw - (old + ch));
        e.movs.push({ ts: m.ts || "", change: ch, old, nw });
        porItem.set(m.item_id, e);
      }

      const cambios = [], sinDatos = [];
      for (const doc of snap.docs) {
        const it = doc.data();
        const actual = parseInt(it.stock_total) || 0;
        if (actual < 0) continue; // ya está en negativo: nada que recuperar
        const e = porItem.get(it.id) || { huella: 0, movs: [] };

        let deuda = e.huella, via = "huella";
        if (deuda <= 0 && actual === 0 && e.movs.length) {
          // Caso B: reproducir la corrida cronológica desde el primer old_stock
          // conocido y contar lo que se vendió una vez cruzado el cero.
          const movs = e.movs.slice().sort((a, b) => String(a.ts).localeCompare(String(b.ts)));
          let saldo = Number.isFinite(movs[0].old) ? movs[0].old : 0;
          let bajoCero = 0;
          for (const m of movs) {
            const antes = saldo;
            saldo += m.change;
            if (saldo < 0) bajoCero += Math.abs(antes > 0 ? saldo : m.change);
            if (saldo < 0) saldo = 0; // el clamp viejo: el saldo real se quedaba en 0
          }
          if (bajoCero > 0) { deuda = bajoCero; via = "corrida"; }
        }

        if (deuda <= 0) {
          if (actual === 0 && e.movs.length) sinDatos.push({ item_id: it.id, nombre: it.nombre, movimientos: e.movs.length });
          continue;
        }
        const nuevo = actual - deuda;
        cambios.push({ item_id: it.id, nombre: it.nombre, de: actual, a: nuevo, unidades: deuda, via });
        if (aplicar) {
          await doc.ref.update({ stock_total: nuevo, updated_at: new Date().toISOString() });
          await logMovement(db, uid, {
            item_id: it.id, item_name: it.nombre, change: nuevo - actual,
            old_stock: actual, new_stock: nuevo,
            source: "sistema", event: "recalculo de vendido sin stock",
          });
        }
      }
      return res.json({ ok: true, aplicado: aplicar, items: cambios.length,
        unidades: cambios.reduce((n, c) => n + c.unidades, 0), cambios, sin_datos: sinDatos });
    }

    // ── IMPORT CATALOG — crea/vincula items desde el catálogo TN/Shopify/ML por SKU ──
    // Agrupa las publicaciones por SKU: un item de inventario por SKU, vinculado a
    // todas las publicaciones que lo comparten (unificación multicanal). Sin SKU,
    // crea un item por publicación. Nunca pisa el stock de items existentes.
    if (action === "import_catalog" && req.method === "POST") {
      const userSnap = await db.collection("users").doc(uid).get();
      const stores = userSnap.data()?.stores || [];
      const catalog = []; // {link_id, platform, title, sku, image, stock, price}

      // TN — stock = suma de variantes (null = infinito en TN, se toma 0)
      const tn = stores.find(s => s.type === "tiendanube");
      if (tn?.accessToken && tn?.storeId) {
        for (let page = 1; page <= 5; page++) {
          try {
            const r = await fetch(`https://api.tiendanube.com/v1/${tn.storeId}/products?per_page=200&page=${page}`, {
              headers: { "Authentication": `bearer ${tn.accessToken}`, "User-Agent": "GrowithApp" },
            });
            if (!r.ok) break;
            const batch = await r.json();
            if (!Array.isArray(batch) || batch.length === 0) break;
            for (const p of batch) {
              const titleObj = p.name || {};
              const title = typeof titleObj === "string" ? titleObj : (titleObj.es || Object.values(titleObj)[0] || "(sin nombre)");
              const vars = p.variants || [];
              if (vars.length > 1) {
                // Multi-variante → UN item por talle, vinculado a su variante.
                for (const v of vars) {
                  const talle = (v.values || []).map(val => typeof val === "string" ? val : (val?.es || Object.values(val || {})[0])).filter(Boolean).join(" / ") || "Variante";
                  catalog.push({ link_id: `TN-${p.id}::v${v.id}`, product_id: `TN-${p.id}`, variant_id: String(v.id), variant_title: talle,
                    platform: "tiendanube", title: `${title} · ${talle}`, sku: v.sku || "", image: p.images?.[0]?.src || null, stock: v.stock == null ? 0 : (parseInt(v.stock) || 0) });
                }
              } else {
                const stock = vars.reduce((s, v) => s + (v.stock == null ? 0 : (parseInt(v.stock) || 0)), 0);
                catalog.push({ link_id: `TN-${p.id}`, product_id: `TN-${p.id}`, platform: "tiendanube", title, sku: vars?.[0]?.sku || "", image: p.images?.[0]?.src || null, stock });
              }
            }
            if (batch.length < 200) break;
          } catch (e) { break; }
        }
      }
      // Shopify
      const sh = stores.find(s => s.type === "shopify");
      if (sh) await ensureShopifyToken(db, uid, sh);
      if (sh?.accessToken && sh?.shop) {
        let url = `https://${sh.shop}/admin/api/2026-07/products.json?limit=250`;
        for (let i = 0; i < 4 && url; i++) {
          try {
            const r = await fetch(url, { headers: { "X-Shopify-Access-Token": sh.accessToken } });
            if (!r.ok) break;
            const data = await r.json();
            for (const p of (data.products || [])) {
              const vars = p.variants || [];
              if (vars.length > 1) {
                // Multi-variante → UN item por talle, vinculado a su variante (variant_id).
                for (const v of vars) {
                  const talle = [v.option1, v.option2, v.option3].filter(o => o && o !== "Default Title").join(" / ") || v.title || "Variante";
                  catalog.push({ link_id: `SH-${p.id}::v${v.id}`, product_id: `SH-${p.id}`, variant_id: String(v.id), variant_title: talle,
                    platform: "shopify", title: `${p.title} · ${talle}`, sku: v.sku || "", image: p.image?.src || null, stock: parseInt(v.inventory_quantity) || 0 });
                }
              } else {
                const stock = vars.reduce((s, v) => s + (parseInt(v.inventory_quantity) || 0), 0);
                catalog.push({ link_id: `SH-${p.id}`, product_id: `SH-${p.id}`, platform: "shopify", title: p.title, sku: vars?.[0]?.sku || "", image: p.image?.src || null, stock });
              }
            }
            const next = (r.headers.get("link") || "").match(/<([^>]+)>;\s*rel="next"/);
            url = next ? next[1] : null;
          } catch (e) { break; }
        }
      }
      // ML — available_quantity de cada publicación activa
      const ml = stores.find(s => s.type === "mercadolibre");
      if (ml?.userId) {
        try {
          const tokenInfo = await getValidMLToken(db, uid, await mlVentasAcc(db, uid));
          if (tokenInfo?.accessToken) {
            for (let offset = 0; offset < 500; offset += 50) {
              const idsRes = await fetch(`https://api.mercadolibre.com/users/${tokenInfo.userId}/items/search?status=active&limit=50&offset=${offset}`, {
                headers: { Authorization: `Bearer ${tokenInfo.accessToken}` },
              });
              if (!idsRes.ok) break;
              const ids = (await idsRes.json()).results || [];
              if (ids.length === 0) break;
              const dets = [];
              let detOk = true;
              for (let k = 0; k < ids.length; k += ML_MULTIGET) {
                const detRes = await fetch(`https://api.mercadolibre.com/items?ids=${ids.slice(k, k + ML_MULTIGET).join(",")}&attributes=id,title,thumbnail,available_quantity,seller_custom_field`, {
                  headers: { Authorization: `Bearer ${tokenInfo.accessToken}` },
                });
                if (!detRes.ok) { detOk = false; break; }
                dets.push(...(await detRes.json()));
              }
              if (!detOk) break;
              for (const d of dets) {
                if (d.body) catalog.push({ link_id: `ML-${d.body.id}`, product_id: `ML-${d.body.id}`, platform: "mercadolibre", title: d.body.title, sku: d.body.seller_custom_field || "", image: d.body.thumbnail, stock: parseInt(d.body.available_quantity) || 0 });
              }
              if (ids.length < 50) break;
            }
          }
        } catch (e) { /* ML opcional */ }
      }

      if (catalog.length === 0) return res.json({ ok: true, created: 0, linked: 0, unchanged: 0, catalog: 0 });

      // Agrupar por SKU normalizado (sin SKU → grupo propio por publicación)
      const norm = s => String(s || "").trim().toUpperCase();
      const groups = new Map();
      for (const c of catalog) {
        const key = norm(c.sku) || `__nosku__${c.link_id}`;
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(c);
      }

      const itemsSnap = await db.collection("users").doc(uid).collection("inventory_items").get();
      const existing = itemsSnap.docs.map(d => ({ ref: d.ref, id: d.id, ...d.data() }));
      const bySku = new Map(existing.filter(i => norm(i.sku)).map(i => [norm(i.sku), i]));
      const byLink = new Map();
      for (const i of existing) for (const l of (i.product_links || [])) byLink.set(l.link_id || l.product_id, i);
      // Helper: construye un product_link (con variant_id si el catálogo lo trae).
      const mkLink = g => ({ product_id: g.product_id || g.link_id, link_id: g.link_id, variant_id: g.variant_id || null, variant_title: g.variant_title || null, platform: g.platform, title: g.title, image: g.image, quantity: 1 });

      const PLAT_ORDER = { tiendanube: 0, shopify: 1, mercadolibre: 2 };
      let created = 0, linked = 0, unchanged = 0;
      for (const [key, group] of groups) {
        group.sort((a, b) => (PLAT_ORDER[a.platform] ?? 9) - (PLAT_ORDER[b.platform] ?? 9));
        const primary = group[0];
        const item = (!key.startsWith("__nosku__") && bySku.get(key)) || group.map(g => byLink.get(g.link_id)).find(Boolean);
        if (item) {
          // Item existente: solo agregar links faltantes y completar sku/canales. NO tocar stock.
          const links = [...(item.product_links || [])];
          const have = new Set(links.map(l => l.link_id || l.product_id));
          let changed = false;
          for (const g of group) {
            if (!have.has(g.link_id)) { links.push(mkLink(g)); changed = true; }
          }
          const canales = Array.from(new Set([...(item.canales || []), ...group.map(g => g.platform)]));
          const skuFix = !norm(item.sku) && !key.startsWith("__nosku__") ? { sku: primary.sku } : {};
          if (changed || canales.length !== (item.canales || []).length || skuFix.sku) {
            await item.ref.update({ product_links: links, canales, ...skuFix, updated_at: new Date().toISOString() });
            linked++;
          } else unchanged++;
        } else {
          // Item nuevo: stock inicial = stock de la plataforma primaria (TN > SH > ML)
          const itemsCol = db.collection("users").doc(uid).collection("inventory_items");
          const id = itemsCol.doc().id;
          const stock = Math.max(0, primary.stock || 0);
          const data = {
            id, nombre: String(primary.title).slice(0, 200), sku: key.startsWith("__nosku__") ? "" : primary.sku,
            image: primary.image || null, stock_total: stock, stock_by_warehouse: stock ? { main: stock } : {},
            canales: Array.from(new Set(group.map(g => g.platform))),
            product_links: group.map(mkLink),
            processed_orders: [], last_sync_at: null,
            created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
          };
          await itemsCol.doc(id).set(data);
          await logMovement(db, uid, { item_id: id, item_name: data.nombre, change: stock, old_stock: 0, new_stock: stock, source: "manual", event: "importacion_catalogo" });
          created++;
        }
      }
      return res.json({ ok: true, created, linked, unchanged, catalog: catalog.length });
    }

    // ── DEPOSITOS / WAREHOUSES ──────────────────────────────
    // Cada user tiene N depositos. Cada inventory_item tiene
    // stock_by_warehouse: {warehouseId: stock}. stock_total = sum.

    if (action === "warehouses_list" && req.method === "GET") {
      const snap = await db.collection("users").doc(uid).collection("warehouses").get();
      // Excluimos el legacy id="main" (Depósito principal autogenerado) — el cliente
      // sólo debe ver los depósitos que crea. El stock que esté ahí sigue contado en
      // stock_total del item, no se pierde nada; sólo deja de mostrarse como card.
      const warehouses = snap.docs
        .filter(d => d.id !== "main")
        .map(d => ({ id: d.id, ...d.data() }));
      warehouses.sort((a,b) => (a.created_at || "").localeCompare(b.created_at || ""));
      return res.json({ warehouses });
    }

    if (action === "warehouse_save" && req.method === "POST") {
      const body = JSON.parse((await readBody(req)).toString());
      const { id, name, address, is_default } = body || {};
      if (!name?.trim()) return res.status(400).json({ error: "Falta nombre" });
      const col = db.collection("users").doc(uid).collection("warehouses");
      const whId = id || col.doc().id;
      // Si se marca default, desmarcar los otros
      if (is_default) {
        const snap = await col.get();
        const batch = db.batch();
        for (const d of snap.docs) if (d.id !== whId) batch.update(d.ref, { is_default: false });
        await batch.commit();
      }
      const data = {
        name: String(name).trim().slice(0, 80),
        address: String(address || "").slice(0, 200),
        is_default: Boolean(is_default),
        updated_at: new Date().toISOString(),
        ...(id ? {} : { created_at: new Date().toISOString() }),
      };
      await col.doc(whId).set(data, { merge: true });
      return res.json({ ok: true, id: whId, warehouse: { id: whId, ...data } });
    }

    if (action === "warehouse_delete" && req.method === "DELETE") {
      const whId = req.query.warehouse_id;
      if (!whId) return res.status(400).json({ error: "Falta warehouse_id" });
      // Borramos el depósito. El stock que tuviera queda registrado en el item pero
      // sin depósito asignado — el user puede re-asignarlo después si lo necesita.
      // (Nota: el stock_total del item NO cambia; solo desaparece la clave del map.)
      const itemsSnap = await db.collection("users").doc(uid).collection("inventory_items").get();
      const batch = db.batch();
      for (const itemDoc of itemsSnap.docs) {
        const item = itemDoc.data();
        const sbw = item.stock_by_warehouse || {};
        if (sbw[whId] != null) {
          const newSbw = { ...sbw };
          delete newSbw[whId];
          batch.update(itemDoc.ref, { stock_by_warehouse: newSbw });
        }
      }
      batch.delete(db.collection("users").doc(uid).collection("warehouses").doc(whId));
      await batch.commit();
      return res.json({ ok: true });
    }

    // Ajuste de stock por deposito específico
    if (action === "adjust_warehouse_stock" && req.method === "POST") {
      const body = JSON.parse((await readBody(req)).toString());
      const { item_id, warehouse_id, change, new_stock, event } = body || {};
      if (!item_id || !warehouse_id) return res.status(400).json({ error: "Faltan item_id y warehouse_id" });
      const ref = db.collection("users").doc(uid).collection("inventory_items").doc(item_id);
      const snap = await ref.get();
      if (!snap.exists) return res.status(404).json({ error: "Item no encontrado" });
      const current = snap.data();
      const sbw = current.stock_by_warehouse || {};
      const oldWh = sbw[warehouse_id] || 0;
      const newWh = new_stock !== undefined && new_stock !== null
        ? parseInt(new_stock) : oldWh + (parseInt(change) || 0);
      const newSbw = { ...sbw, [warehouse_id]: newWh }; // puede ser negativo (oversold)
      const newTotal = Object.values(newSbw).reduce((s, v) => s + (parseInt(v) || 0), 0);
      await ref.update({ stock_by_warehouse: newSbw, stock_total: newTotal, updated_at: new Date().toISOString() });
      await logMovement(db, uid, {
        item_id, item_name: current.nombre,
        warehouse_id, change: newWh - oldWh,
        old_stock: oldWh, new_stock: newWh,
        source: "manual", event: event || "ajuste_deposito",
      });
      try {
        const settings = await getSettings(db, uid);
        const stores = (await db.collection("users").doc(uid).get()).data()?.stores || [];
        await pushItemStock(db, uid, { ...current, id: item_id, stock_total: newTotal }, stores, settings);
      } catch (_) {}
      return res.json({ ok: true, old_stock: oldWh, new_stock: newWh, new_total: newTotal });
    }

    // ── CREATE/UPDATE ITEM ──────────────────────────────────
    if (action === "save_item" && req.method === "POST") {
      const body = JSON.parse((await readBody(req)).toString());
      if (!body.nombre) return res.status(400).json({ error: "Falta nombre" });

      const itemsCol = db.collection("users").doc(uid).collection("inventory_items");
      const id = body.id || itemsCol.doc().id;
      const existing = body.id ? (await itemsCol.doc(id).get()).data() : null;

      // stock_by_warehouse: {whId: qty}. Si viene en el body, usar; sino,
      // poner todo el stock_total en el deposito default "main".
      // Sin clamp a 0: el dueño puede dejar (o poner) un stock negativo cuando
      // debe mercadería. Si acá se clampeaba, editar cualquier campo del item
      // —hasta el nombre— borraba la deuda sin que nadie lo pidiera.
      // Si el usuario NO editó el stock (pestaña Mapeo, nombre, SKU…), el stock
      // del cuerpo es la copia que cargó el navegador y puede estar vieja: una
      // venta que entró mientras editaba se perdía al guardar. Se conserva el
      // stock que está en la base.
      const stockTocado = body.stock_touched === true || !existing;
      if (!stockTocado) { body.stock_by_warehouse = existing.stock_by_warehouse || {}; body.stock_total = existing.stock_total || 0; }
      const sbw = body.stock_by_warehouse && typeof body.stock_by_warehouse === "object"
        ? Object.fromEntries(Object.entries(body.stock_by_warehouse).map(([k,v]) => [String(k), parseInt(v) || 0]))
        : null;
      // Sin tocar el stock, el total es EL DE LA BASE (no la suma del mapa, que
      // puede venir desfasada de antes del arreglo del 11/oct/2026).
      const stockTotalFromSbw = !stockTocado ? (existing.stock_total || 0) : (sbw ? Object.values(sbw).reduce((s,v)=>s+v,0) : (parseInt(body.stock_total) || 0));
      const finalSbw = sbw || (body.stock_total != null ? { main: parseInt(body.stock_total) || 0 } : (existing?.stock_by_warehouse || {}));
      const data = {
        id,
        nombre: String(body.nombre).slice(0, 200),
        sku: String(body.sku || "").slice(0, 80),
        image: body.image || null,
        stock_total: stockTotalFromSbw,
        stock_by_warehouse: finalSbw,
        canales: Array.isArray(body.canales) ? body.canales : [],
        // product_links: [{ product_id, [variant_id, link_id, variant_title], platform, title, image, quantity }]
        // Si el link apunta a una VARIANTE puntual (mapeo por talle), preservamos
        // variant_id/link_id/variant_title — así el descuento va al talle correcto.
        product_links: Array.isArray(body.product_links) ? body.product_links.map(l => ({
          product_id: String(l.product_id || ""),
          ...(l.variant_id ? {
            variant_id: String(l.variant_id),
            link_id: String(l.link_id || `${l.product_id}::v${l.variant_id}`),
            variant_title: l.variant_title || null,
          } : {}),
          platform: String(l.platform || ""),
          title: String(l.title || ""),
          image: l.image || null,
          quantity: parseInt(l.quantity) || 1,
          ...(l.sync === false ? { sync: false } : {}), // excluida del stock cruzado
        })) : (existing?.product_links || []),
        // Mantenemos el set de orders procesadas para no descontar 2 veces
        processed_orders: existing?.processed_orders || [],
        last_sync_at: existing?.last_sync_at || null,
        // "Baseline": cuando fijás el stock a mano, ESE número es la verdad DESDE
        // AHORA. Solo las ventas POSTERIORES lo descuentan — las anteriores ya están
        // reflejadas en el conteo físico que cargaste. Evita el doble conteo y que
        // el número quede congelado. Se re-estampa cada vez que cambia el stock manual.
        stock_baseline_at: (!existing || (existing.stock_total || 0) !== stockTotalFromSbw)
          ? new Date().toISOString()
          : (existing?.stock_baseline_at || null),
        created_at: existing?.created_at || new Date().toISOString(),
        updated_at: new Date().toISOString(),
      };
      await itemsCol.doc(id).set(data, { merge: true });
      // set+merge hace merge PROFUNDO de mapas: una clave vieja de
      // stock_by_warehouse (ej. "main" del import del catálogo) sobrevivía para
      // siempre aunque el front mandara el mapa limpio, y después se sumaba al
      // total. update() reemplaza el campo entero.
      await itemsCol.doc(id).update({ stock_by_warehouse: finalSbw });

      // Log si cambió el stock manualmente
      if (existing && existing.stock_total !== data.stock_total) {
        await logMovement(db, uid, {
          item_id: id, item_name: data.nombre,
          change: data.stock_total - (existing.stock_total || 0),
          old_stock: existing.stock_total || 0,
          new_stock: data.stock_total,
          source: "manual", event: "ajuste_manual",
        });
      } else if (!existing) {
        await logMovement(db, uid, {
          item_id: id, item_name: data.nombre,
          change: data.stock_total, old_stock: 0, new_stock: data.stock_total,
          source: "manual", event: "creacion",
        });
      }

      // Stock cruzado: si cambió el stock, propagar a las plataformas
      let sync_results = [];
      if (!existing || existing.stock_total !== data.stock_total) {
        try {
          const settings = await getSettings(db, uid);
          const stores = (await db.collection("users").doc(uid).get()).data()?.stores || [];
          sync_results = await pushItemStock(db, uid, data, stores, settings);
        } catch (_) {}
      }

      return res.json({ ok: true, item: data, sync_results });
    }

    // ── ADJUST STOCK (suma/resta change, o setea new_stock) ─
    if (action === "adjust_stock" && req.method === "POST") {
      const body = JSON.parse((await readBody(req)).toString());
      const { item_id, new_stock, change, source, event } = body;
      if (!item_id) return res.status(400).json({ error: "Falta item_id" });

      const ref = db.collection("users").doc(uid).collection("inventory_items").doc(item_id);
      // Transacción: un doble click (o retry) con `change` ya no descuenta dos
      // veces — el read-modify-write viejo era carrera abierta y se propagaba a TN/ML.
      let current, oldStock, newStock;
      try {
        ({ current, oldStock, newStock } = await db.runTransaction(async tx => {
          const snap = await tx.get(ref);
          if (!snap.exists) throw new Error("ITEM_INEXISTENTE");
          const cur = snap.data();
          const old = cur.stock_total || 0;
          const nue = new_stock !== undefined && new_stock !== null
            ? parseInt(new_stock)
            : old + (parseInt(change) || 0);
          const sbw = { ...(cur.stock_by_warehouse || {}) };
          const dep = depositoPrincipal(sbw);
          sbw[dep] = (parseInt(sbw[dep]) || 0) + (nue - old);
          tx.update(ref, { stock_total: nue, stock_by_warehouse: sbw, updated_at: new Date().toISOString() });
          return { current: cur, oldStock: old, newStock: nue };
        }));
      } catch (e) {
        if (e.message === "ITEM_INEXISTENTE") return res.status(404).json({ error: "Item no encontrado" });
        throw e;
      }
      await logMovement(db, uid, {
        item_id, item_name: current.nombre,
        change: newStock - oldStock,
        old_stock: oldStock, new_stock: newStock,
        source: source || "manual",
        event: event || "ajuste",
      });
      let sync_results = [];
      try {
        const settings = await getSettings(db, uid);
        const stores = (await db.collection("users").doc(uid).get()).data()?.stores || [];
        sync_results = await pushItemStock(db, uid, { ...current, id: item_id, stock_total: newStock }, stores, settings);
      } catch (_) {}
      return res.json({ ok: true, old_stock: oldStock, new_stock: newStock, sync_results });
    }

    // ── DELETE ITEM ─────────────────────────────────────────
    if (action === "delete_item" && req.method === "DELETE") {
      const item_id = req.query.item_id;
      if (!item_id) return res.status(400).json({ error: "Falta item_id" });
      await db.collection("users").doc(uid).collection("inventory_items").doc(item_id).delete();
      return res.json({ ok: true });
    }

    // ── LIST MOVEMENTS (historial) ──────────────────────────
    if (action === "list_movements" && req.method === "GET") {
      const limit = Math.min(parseInt(req.query.limit) || 200, 500);
      const snap = await db.collection("users").doc(uid).collection("inventory_movements")
        .orderBy("ts", "desc").limit(limit).get();
      const movements = snap.docs.map(d => ({ id: d.id, ...d.data() }));
      // Re-orden por instante real: los registros viejos quedaron con ts en
      // timezones mezcladas (TN +0000, Shopify -03:00, ML -04:00) y el orderBy
      // de Firestore los compara como texto. Los nuevos ya entran normalizados
      // a UTC (logMovement), pero el historial existente se ordena acá.
      const tsMs = v => { const t = Date.parse(String(v||"")); return isNaN(t) ? 0 : t; };
      movements.sort((a,b) => tsMs(b.ts) - tsMs(a.ts));
      return res.json({ movements });
    }

    // ── SETTINGS GET / SAVE ─────────────────────────────────
    if (action === "settings_get" && req.method === "GET") {
      const settings = await getSettings(db, uid);
      return res.json({ settings });
    }

    if (action === "settings_save" && req.method === "POST") {
      const body = JSON.parse((await readBody(req)).toString());
      // Merge: solo pisa los campos que vienen en el body (el front puede guardar
      // alertas sin conocer multiplier, y viceversa).
      const current = await getSettings(db, uid);
      const settings = { ...current };
      if (body.multiplier !== undefined) settings.multiplier = parseFloat(body.multiplier) || 1;
      if (body.empty_days !== undefined) settings.empty_days = parseInt(body.empty_days) || 5;
      if (body.alert_email !== undefined) settings.alert_email = !!body.alert_email;
      if (body.alert_global !== undefined || body.low_days !== undefined) {
        // Un solo umbral: alert_global y low_days siempre iguales
        const g = parseInt(body.alert_global ?? body.low_days) || 14;
        settings.alert_global = g;
        settings.low_days = g;
      }
      if (body.alert_config && typeof body.alert_config === "object") settings.alert_config = body.alert_config;
      if (body.lead_times && typeof body.lead_times === "object") settings.lead_times = body.lead_times;
      if (body.hidden_products && typeof body.hidden_products === "object") settings.hidden_products = body.hidden_products;
      if (body.notif && typeof body.notif === "object") settings.notif = {
        email: String(body.notif.email || "").slice(0, 120),
        whatsapp: String(body.notif.whatsapp || "").slice(0, 30),
        enabled: !!body.notif.enabled,
      };
      if (body.sync_mode !== undefined) settings.sync_mode = ["off","simulacion","on"].includes(body.sync_mode) ? body.sync_mode : "off";
      if (body.sync_ml_separado !== undefined) settings.sync_ml_separado = !!body.sync_ml_separado;
      if (body.sync_fuente !== undefined) {
        const f = body.sync_fuente === "tiendanube" ? "tiendanube" : "central";
        // Al pasar a "Tienda Nube manda" se marca desde cuándo: las ventas de ML
        // anteriores ya estaban en el número de TN y no se le vuelven a descontar.
        if (f !== settings.sync_fuente) settings.sync_fuente_desde = new Date().toISOString();
        settings.sync_fuente = f;
      }
      await db.collection("users").doc(uid).set({ inventory_settings: settings }, { merge: true });
      return res.json({ ok: true, settings });
    }

    // ── TRANSFER STOCK entre depósitos ──────────────────────
    if (action === "transfer_stock" && req.method === "POST") {
      const body = JSON.parse((await readBody(req)).toString());
      const { item_id, from_id, to_id, qty } = body || {};
      const q = parseInt(qty) || 0;
      if (!item_id || !from_id || !to_id) return res.status(400).json({ error: "Faltan item_id, from_id y to_id" });
      if (from_id === to_id) return res.status(400).json({ error: "Origen y destino son el mismo depósito" });
      if (q <= 0) return res.status(400).json({ error: "La cantidad debe ser mayor a 0" });
      const ref = db.collection("users").doc(uid).collection("inventory_items").doc(item_id);
      const snap = await ref.get();
      if (!snap.exists) return res.status(404).json({ error: "Item no encontrado" });
      const item = snap.data();
      const sbw = { ...(item.stock_by_warehouse || {}) };
      const disponible = parseInt(sbw[from_id]) || 0;
      if (q > disponible) return res.status(400).json({ error: `El depósito de origen tiene solo ${disponible} unidades` });
      sbw[from_id] = disponible - q;
      sbw[to_id] = (parseInt(sbw[to_id]) || 0) + q;
      // stock_total no cambia en una transferencia
      await ref.update({ stock_by_warehouse: sbw, updated_at: new Date().toISOString() });
      await logMovement(db, uid, {
        item_id, item_name: item.nombre,
        change: 0, old_stock: item.stock_total || 0, new_stock: item.stock_total || 0,
        warehouse_from: from_id, warehouse_to: to_id, qty: q,
        source: "manual", event: "transferencia_deposito",
      });
      return res.json({ ok: true, stock_by_warehouse: sbw });
    }

    // ── STOCK CRUZADO: empujar TODO el inventario a las plataformas ──
    if (action === "sync_push_all" && req.method === "POST") {
      const settings = await getSettings(db, uid);
      if ((settings.sync_mode || "off") === "off") return res.status(400).json({ error: "El stock cruzado está apagado. Activá Simulación o Activado en Configuración." });
      const itemsSnap = await db.collection("users").doc(uid).collection("inventory_items").get();
      const items = itemsSnap.docs.map(d => ({ id: d.id, ...d.data() })).filter(i => (i.product_links || []).length > 0);
      const stores = (await db.collection("users").doc(uid).get()).data()?.stores || [];
      const results = [];
      for (const item of items) {
        results.push(...await pushItemStock(db, uid, item, stores, settings));
      }
      const resumen = {
        total: results.length,
        escritos: results.filter(r => r.ok && !r.simulated && !r.skipped).length,
        simulados: results.filter(r => r.simulated).length,
        sin_cambio: results.filter(r => r.skipped).length,
        errores: results.filter(r => !r.ok).length,
      };
      return res.json({ ok: true, mode: settings.sync_mode, resumen, results });
    }

    // ── STOCK CRUZADO: últimos registros del log ──
    if (action === "sync_log_list" && req.method === "GET") {
      const limit = Math.min(parseInt(req.query.limit) || 50, 200);
      const snap = await db.collection("users").doc(uid).collection("stock_sync_log")
        .orderBy("ts", "desc").limit(limit).get();
      return res.json({ log: snap.docs.map(d => ({ id: d.id, ...d.data() })) });
    }

    // ── STATS para gráfico + ranking ────────────────────────
    // Devuelve ventas agrupadas por día (últimos N días) + top vendidos / no vendidos
    if (action === "stats" && req.method === "GET") {
      const days = Math.min(parseInt(req.query.days) || 30, 365);
      const sinceDate = new Date(Date.now() - days * 86400000);

      // Movimientos negativos (ventas) = source distinto a manual
      const snap = await db.collection("users").doc(uid).collection("inventory_movements")
        .orderBy("ts", "desc").limit(2000).get();

      const byDay = {}; // "YYYY-MM-DD" -> count
      const byItem = {}; // item_id -> {nombre, units, count}

      // Día calendario ARGENTINO del movimiento. Antes: m.ts.slice(0,10) sobre
      // strings con timezone mezclada (TN +0000, Shopify -03:00, ML -04:00) y la
      // serie en días UTC → las ventas de la noche caían en el día equivocado y
      // el recuento diario quedaba corrido.
      const diaAR = (v) => { const t = Date.parse(String(v||"")); if (isNaN(t)) return String(v||"").slice(0,10); return new Intl.DateTimeFormat("en-CA",{timeZone:"America/Argentina/Buenos_Aires"}).format(new Date(t)); };

      for (const d of snap.docs) {
        const m = d.data();
        if (!m.ts || new Date(m.ts) < sinceDate) continue;
        const isSale = m.event === "venta" || (m.change < 0 && !/^ajuste/.test(String(m.event || "")));
        if (!isSale) continue;
        const day = diaAR(m.ts);
        const qty = Math.abs(m.change) || 0;
        byDay[day] = (byDay[day] || 0) + qty;
        if (!byItem[m.item_id]) byItem[m.item_id] = { id: m.item_id, nombre: m.item_name || "(sin nombre)", units: 0, count: 0 };
        byItem[m.item_id].units += qty;
        byItem[m.item_id].count += 1;
      }

      // Serie de tiempo: completar días faltantes con 0 (también en días AR)
      const series = [];
      const today = new Date();
      for (let i = days - 1; i >= 0; i--) {
        const d = new Date(today.getTime() - i * 86400000);
        const key = diaAR(d.toISOString());
        series.push({ date: key, units: byDay[key] || 0 });
      }

      const ranking = Object.values(byItem).sort((a, b) => b.units - a.units);
      // Items sin movimiento (cero ventas en el período)
      const itemsSnap = await db.collection("users").doc(uid).collection("inventory_items").get();
      const allItems = itemsSnap.docs.map(d => ({ id: d.id, ...d.data() }));
      const noSale = allItems.filter(i => !byItem[i.id]).map(i => ({ id: i.id, nombre: i.nombre, units: 0 }));

      return res.json({
        days,
        series,
        ranking: ranking.slice(0, 20),
        no_sale: noSale.slice(0, 20),
        total_units: ranking.reduce((s, r) => s + r.units, 0),
      });
    }

    // ── PROJECTION para gráfico de línea de stock futuro ────
    if (action === "stock_projection" && req.method === "GET") {
      const item_id = req.query.item_id;
      if (!item_id) return res.status(400).json({ error: "Falta item_id" });
      const ref = db.collection("users").doc(uid).collection("inventory_items").doc(item_id);
      const snap = await ref.get();
      if (!snap.exists) return res.status(404).json({ error: "Item no encontrado" });
      const item = snap.data();
      const settings = await getSettings(db, uid);

      const days = Math.min(parseInt(req.query.days) || 90, 365);
      const salesPerDay = ((item.sales_30d || 0) / 30) * (settings.multiplier || 1);
      const projection = [];
      for (let i = 0; i <= days; i++) {
        const remaining = Math.max(0, (item.stock_total || 0) - Math.floor(salesPerDay * i));
        projection.push({ day: i, stock: remaining });
        if (remaining === 0) break;
      }
      return res.json({
        item_id, item_name: item.nombre,
        stock_total: item.stock_total,
        sales_per_day: salesPerDay,
        empty_in_days: salesPerDay > 0 ? Math.floor((item.stock_total || 0) / salesPerDay) : null,
        projection,
      });
    }

    // ──────────────────────────────────────────────────────────
    // GESTIÓN DE MERCADO LIBRE — Ediciones bulk
    // ──────────────────────────────────────────────────────────

    // Listar todas las publicaciones del user con los campos editables
    // Diagnóstico de la conexión ML — muestra qué falla en cada paso.
    if (action === "ml_diagnose" && req.method === "GET") {
      const diag = { steps: [], suggestion: null };
      let token;
      try { token = await getValidMLToken(db, uid, await mlVentasAcc(db, uid)); }
      catch (e) {
        diag.steps.push({ name: "token", ok: false, error: e.message });
        diag.suggestion = "Reconectá ML desde Configuración → Integraciones.";
        return res.json(diag);
      }
      if (!token) {
        diag.steps.push({ name: "token", ok: false, error: "No hay token guardado" });
        diag.suggestion = "Conectá ML desde Configuración → Integraciones.";
        return res.json(diag);
      }
      diag.steps.push({ name: "token", ok: true, userId: token.userId });
      // Test 1: /users/me
      try {
        const r = await fetch("https://api.mercadolibre.com/users/me", { headers: { Authorization: `Bearer ${token.accessToken}` } });
        const j = await r.json();
        if (!r.ok) {
          diag.steps.push({ name: "users/me", ok: false, status: r.status, error: j.message || JSON.stringify(j).slice(0,300) });
          diag.suggestion = "El token no es válido. Reconectá ML.";
          return res.json(diag);
        }
        diag.steps.push({ name: "users/me", ok: true, nickname: j.nickname, site_id: j.site_id, user_id: j.id });
      } catch (e) {
        diag.steps.push({ name: "users/me", ok: false, error: e.message });
        return res.json(diag);
      }
      // Test 2: items/search active
      try {
        const r = await fetch(`https://api.mercadolibre.com/users/${token.userId}/items/search?status=active&limit=5`, { headers: { Authorization: `Bearer ${token.accessToken}` } });
        const j = await r.json();
        if (!r.ok) {
          const errMsg = j.message || j.error || JSON.stringify(j).slice(0,300);
          diag.steps.push({ name: "items/search?status=active", ok: false, status: r.status, error: errMsg, raw: j });
          if (r.status === 403 && /PolicyAgent|UNAUTHORIZED/.test(errMsg)) {
            diag.suggestion = "Tu app de ML en developers.mercadolibre.com no tiene permiso 'Publicación y sincronización' (Lectura). Entrá a tu app → editar → Permisos → marcalo → Guardar → reconectá ML.";
          } else if (r.status === 401) {
            diag.suggestion = "Token vencido o inválido. Reconectá ML.";
          } else {
            diag.suggestion = "Revisá el error específico arriba.";
          }
          return res.json(diag);
        }
        diag.steps.push({ name: "items/search?status=active", ok: true, total: j.paging?.total ?? null, results_count: (j.results || []).length, sample_ids: (j.results || []).slice(0,3) });
      } catch (e) {
        diag.steps.push({ name: "items/search?status=active", ok: false, error: e.message });
        return res.json(diag);
      }
      // Test 3: items/search all (sin status)
      try {
        const r = await fetch(`https://api.mercadolibre.com/users/${token.userId}/items/search?limit=5`, { headers: { Authorization: `Bearer ${token.accessToken}` } });
        const j = await r.json();
        diag.steps.push({ name: "items/search (all)", ok: r.ok, total: j.paging?.total ?? null, results_count: (j.results || []).length, error: r.ok ? null : (j.message || JSON.stringify(j).slice(0,200)) });
      } catch (e) {
        diag.steps.push({ name: "items/search (all)", ok: false, error: e.message });
      }
      diag.suggestion = "Diagnóstico OK. Si seguís sin ver publicaciones, contactá soporte con este JSON.";
      return res.json(diag);
    }

    if (action === "ml_items" && req.method === "GET") {
      let token;
      try { token = await getValidMLToken(db, uid, await mlVentasAcc(db, uid)); }
      catch (e) { return res.status(400).json({ error: `Tu cuenta de Mercado Libre necesita reconexión: ${e.message}` }); }
      if (!token) return res.status(400).json({ error: "Tu cuenta de Mercado Libre no está vinculada. Andá a Configuración → Integraciones → Mercado Libre y conectala." });
      const status = req.query.status || "active"; // active | paused | closed | all
      const items = [];
      // Capturamos el primer error real (en vez de fallar en silencio)
      let firstError = null;
      try {
        // 1) paginar IDs — intento con limit=50 normal
        const ids = [];
        let offset = 0;
        let totalFromML = null;
        let httpStatus = null;
        while (offset < 1000) {
          // URL bien formada: si status==="all", no incluimos el filtro.
          const url = status === "all"
            ? `https://api.mercadolibre.com/users/${token.userId}/items/search?limit=50&offset=${offset}`
            : `https://api.mercadolibre.com/users/${token.userId}/items/search?status=${status}&limit=50&offset=${offset}`;
          const r = await fetch(url, { headers: { Authorization: `Bearer ${token.accessToken}` } });
          httpStatus = r.status;
          if (!r.ok) {
            const txt = await r.text().catch(()=>"");
            firstError = `HTTP ${r.status} en items/search: ${txt.slice(0,300)}`;
            break;
          }
          const j = await r.json();
          if (totalFromML == null) totalFromML = j.paging?.total ?? null;
          const batch = j.results || [];
          ids.push(...batch);
          if (batch.length < 50) break;
          offset += 50;
        }
        // Fallback: si normal devolvió 0 sin error HTTP, probar search_type=scan
        // (ML recomienda scan para usuarios con muchos items o cuentas vintage).
        if (ids.length === 0 && !firstError) {
          try {
            const scanUrl = status === "all"
              ? `https://api.mercadolibre.com/users/${token.userId}/items/search?search_type=scan&limit=50`
              : `https://api.mercadolibre.com/users/${token.userId}/items/search?status=${status}&search_type=scan&limit=50`;
            const r = await fetch(scanUrl, { headers: { Authorization: `Bearer ${token.accessToken}` } });
            if (r.ok) {
              const j = await r.json();
              ids.push(...(j.results || []));
              if (totalFromML == null) totalFromML = j.paging?.total ?? null;
            }
          } catch (_) {}
        }
        if (ids.length === 0) {
          // Auto-diagnose para que el frontend tenga toda la info sin segunda llamada
          let diagnosticPayload = { reason: firstError ? "api_error" : "empty", error: firstError, total_from_ml: totalFromML, http_status: httpStatus };
          // Probar /users/me para verificar token
          try {
            const me = await fetch("https://api.mercadolibre.com/users/me", { headers: { Authorization: `Bearer ${token.accessToken}` } });
            const meJ = await me.json();
            if (me.ok) {
              diagnosticPayload.users_me = { nickname: meJ.nickname, user_id: meJ.id, site_id: meJ.site_id, status: meJ.status?.list?.allow ? "active" : "inactive" };
              if (String(meJ.id) !== String(token.userId)) {
                diagnosticPayload.warning = `user_id en token (${token.userId}) ≠ user_id de /users/me (${meJ.id}). Reconectá ML.`;
              }
            } else {
              diagnosticPayload.users_me_error = meJ.message || meJ.error || `HTTP ${me.status}`;
            }
          } catch (_) {}
          if (firstError && /403|PolicyAgent|UNAUTHORIZED/i.test(firstError)) {
            diagnosticPayload.hint = "Tu app de ML en developers.mercadolibre.com NO tiene permiso de lectura de items. Entrá a la app → editar → Permisos → marcá 'Publicación y sincronización' (Lectura) → Guardar → reconectá ML.";
          } else if (firstError && /401/.test(firstError)) {
            diagnosticPayload.hint = "Token expirado o inválido. Reconectá ML.";
          } else if (totalFromML === 0) {
            diagnosticPayload.hint = `ML respondió 0 publicaciones en estado "${status}".`;
          } else {
            diagnosticPayload.hint = "Revisá el diagnóstico arriba.";
          }
          return res.json({ items: [], diagnostic: diagnosticPayload });
        }
        // 2) fetch detalles en multiget (max 20 por call)
        const fields = "id,title,permalink,status,available_quantity,price,currency_id,sale_terms,thumbnail,pictures,sold_quantity,health,listing_type_id";
        for (let i = 0; i < ids.length; i += 20) {
          const chunk = ids.slice(i, i + 20);
          const r = await fetch(`https://api.mercadolibre.com/items?ids=${chunk.join(",")}&attributes=${fields}`, {
            headers: { Authorization: `Bearer ${token.accessToken}` },
          });
          if (!r.ok) continue;
          const arr = await r.json();
          for (const entry of arr) {
            const it = entry.body || entry;
            if (!it?.id) continue;
            const handlingTerm = (it.sale_terms || []).find(t => t.id === "MANUFACTURING_TIME");
            items.push({
              id: it.id,
              title: it.title,
              permalink: it.permalink,
              status: it.status,
              available_quantity: it.available_quantity || 0,
              sold_quantity: it.sold_quantity || 0,
              price: it.price || 0,
              currency: it.currency_id || "ARS",
              thumbnail: it.thumbnail || null,
              pictures_count: (it.pictures || []).length,
              handling_time: handlingTerm?.value_struct?.number || null,
              listing_type: it.listing_type_id || null,
              health: it.health ?? null,
            });
          }
        }
        return res.json({ items });
      } catch (e) {
        return res.status(502).json({ error: `Error consultando ML: ${e.message}` });
      }
    }

    // Update individual de un item (PUT a /items/{id})
    if (action === "ml_item_update" && req.method === "POST") {
      const body = JSON.parse((await readBody(req)).toString());
      const { item_id, changes } = body || {};
      if (!item_id) return res.status(400).json({ error: "Falta item_id" });
      if (!changes || typeof changes !== "object") return res.status(400).json({ error: "Falta changes" });
      let token;
      try { token = await getValidMLToken(db, uid, await mlVentasAcc(db, uid)); } catch (e) { return res.status(400).json({ error: e.message }); }
      if (!token) return res.status(400).json({ error: "Mercado Libre no conectado" });
      try {
        const r = await fetch(`https://api.mercadolibre.com/items/${item_id}`, {
          method: "PUT",
          headers: { Authorization: `Bearer ${token.accessToken}`, "Content-Type": "application/json" },
          body: JSON.stringify(changes),
        });
        const data = await r.json();
        if (!r.ok) return res.status(502).json({ error: data.message || `HTTP ${r.status}`, raw: data });
        return res.json({ ok: true, item_id, applied: changes });
      } catch (e) {
        return res.status(500).json({ error: e.message });
      }
    }

    // BULK update: aplica los mismos changes a N items en paralelo
    // body: { item_ids: [...], changes: {...} }
    // Para handling_time: changes={ handling_time: 5 } se convierte a sale_terms.
    if (action === "ml_bulk_update" && req.method === "POST") {
      const body = JSON.parse((await readBody(req)).toString());
      const { item_ids, changes } = body || {};
      if (!Array.isArray(item_ids) || item_ids.length === 0) return res.status(400).json({ error: "Faltan item_ids" });
      if (!changes || typeof changes !== "object") return res.status(400).json({ error: "Faltan changes" });
      let token;
      try { token = await getValidMLToken(db, uid, await mlVentasAcc(db, uid)); } catch (e) { return res.status(400).json({ error: e.message }); }
      if (!token) return res.status(400).json({ error: "Mercado Libre no conectado" });
      // Traducir handling_time → sale_terms format ML
      const mlChanges = { ...changes };
      if (mlChanges.handling_time != null) {
        const ht = parseInt(mlChanges.handling_time);
        mlChanges.sale_terms = [{
          id: "MANUFACTURING_TIME",
          value_struct: { number: ht, unit: "días" },
        }];
        delete mlChanges.handling_time;
      }
      // % price changes: si pasan { price_pct: -10 } trabajamos por item
      const isPctPrice = typeof changes.price_pct === "number";
      const results = [];
      const POOL = 5;
      let idx = 0;
      const worker = async () => {
        while (idx < item_ids.length) {
          const i = idx++;
          const itemId = item_ids[i];
          try {
            let payload = mlChanges;
            if (isPctPrice) {
              // Necesitamos precio actual para calcular delta
              const r0 = await fetch(`https://api.mercadolibre.com/items/${itemId}?attributes=price`, {
                headers: { Authorization: `Bearer ${token.accessToken}` },
              });
              const j0 = await r0.json();
              const current = j0.price || 0;
              const newPrice = Math.round(current * (1 + changes.price_pct / 100));
              payload = { ...mlChanges, price: newPrice };
              delete payload.price_pct;
            }
            const r = await fetch(`https://api.mercadolibre.com/items/${itemId}`, {
              method: "PUT",
              headers: { Authorization: `Bearer ${token.accessToken}`, "Content-Type": "application/json" },
              body: JSON.stringify(payload),
            });
            const data = await r.json();
            if (!r.ok) results.push({ item_id: itemId, ok: false, error: data.message || `HTTP ${r.status}` });
            else results.push({ item_id: itemId, ok: true });
          } catch (e) {
            results.push({ item_id: itemId, ok: false, error: e.message });
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(POOL, item_ids.length) }, () => worker()));
      const okCount = results.filter(r => r.ok).length;
      return res.json({ ok: true, total: item_ids.length, ok_count: okCount, errors: results.filter(r => !r.ok) });
    }

    // Reemplazar / agregar / quitar imagenes de UN item
    // body: { item_id, picture_urls: [...] }  ← reemplaza el set completo
    if (action === "ml_item_pictures" && req.method === "POST") {
      const body = JSON.parse((await readBody(req)).toString());
      const { item_id, picture_urls } = body || {};
      if (!item_id) return res.status(400).json({ error: "Falta item_id" });
      if (!Array.isArray(picture_urls) || picture_urls.length === 0) return res.status(400).json({ error: "Faltan picture_urls" });
      let token;
      try { token = await getValidMLToken(db, uid, await mlVentasAcc(db, uid)); } catch (e) { return res.status(400).json({ error: e.message }); }
      if (!token) return res.status(400).json({ error: "Mercado Libre no conectado" });
      try {
        const pictures = picture_urls.filter(u => /^https?:\/\//i.test(u)).map(u => ({ source: u }));
        const r = await fetch(`https://api.mercadolibre.com/items/${item_id}`, {
          method: "PUT",
          headers: { Authorization: `Bearer ${token.accessToken}`, "Content-Type": "application/json" },
          body: JSON.stringify({ pictures }),
        });
        const data = await r.json();
        if (!r.ok) return res.status(502).json({ error: data.message || `HTTP ${r.status}`, raw: data });
        return res.json({ ok: true, item_id, pictures_count: pictures.length });
      } catch (e) {
        return res.status(500).json({ error: e.message });
      }
    }

    // ─────────────────────────────────────────────────────────────────────
    // GESTOR MERCADO LIBRE — publicador, preguntas, mensajes, ventas, reputación
    // Todas reusan getValidMLToken (auto-refresh) + la cuenta de ventas elegida.
    // ─────────────────────────────────────────────────────────────────────
    const mlToken = async () => {
      const t = await getValidMLToken(db, uid, await mlVentasAcc(db, uid));
      if (!t) { const e = new Error("Mercado Libre no conectado"); e.status = 400; throw e; }
      return t;
    };
    const mlErr = (res, e) => res.status(e.status === 400 ? 400 : 502).json({ error: e.message, raw: e.ml || null });

    // Info del vendedor: site_id (país), nickname, permalink y REPUTACIÓN completa
    // (color del termómetro, métricas de reclamos/cancelaciones/demoras, ventas).
    if (action === "ml_seller_info" && req.method === "GET") {
      try {
        const t = await mlToken();
        const u = await mlApi(t.accessToken, `/users/${t.userId}`);
        return res.json({
          ok: true, seller_id: t.userId, site_id: u.site_id || "MLA", nickname: u.nickname || "",
          permalink: u.permalink || "", registration_date: u.registration_date || null,
          reputation: u.seller_reputation || null, status: u.status || null,
        });
      } catch (e) { return mlErr(res, e); }
    }

    // Predecir categoría a partir del título (domain discovery). Devuelve las
    // categorías sugeridas para que el cliente elija — así el rubro es dinámico.
    if (action === "ml_predict_category" && req.method === "GET") {
      const q = String(req.query.q || "").trim();
      const site = String(req.query.site || "MLA");
      if (!q) return res.status(400).json({ error: "Falta q (título)" });
      try {
        const t = await mlToken();
        const arr = await mlApi(t.accessToken, `/sites/${site}/domain_discovery/search?limit=8&q=${encodeURIComponent(q)}`);
        return res.json({ ok: true, suggestions: (arr || []).map(d => ({ category_id: d.category_id, category_name: d.category_name, domain_id: d.domain_id, domain_name: d.domain_name })) });
      } catch (e) { return mlErr(res, e); }
    }

    // Explorar categorías: sin cat → raíz del sitio; con cat → hijos + path_from_root.
    if (action === "ml_categories" && req.method === "GET") {
      const site = String(req.query.site || "MLA");
      const cat = String(req.query.cat || "").trim();
      try {
        const t = await mlToken();
        if (!cat) { const roots = await mlApi(t.accessToken, `/sites/${site}/categories`); return res.json({ ok: true, root: true, categories: roots }); }
        const c = await mlApi(t.accessToken, `/categories/${cat}`);
        return res.json({ ok: true, id: c.id, name: c.name, path_from_root: c.path_from_root || [], children: c.children_categories || [], settings: c.settings || null });
      } catch (e) { return mlErr(res, e); }
    }

    // Atributos que exige una categoría (dinámico por categoría). El front arma
    // el formulario: required, tipo (list/number/string), valores permitidos, unidades.
    if (action === "ml_category_attributes" && req.method === "GET") {
      const cat = String(req.query.cat || "").trim();
      if (!cat) return res.status(400).json({ error: "Falta cat" });
      try {
        const t = await mlToken();
        const attrs = await mlApi(t.accessToken, `/categories/${cat}/attributes`);
        return res.json({ ok: true, attributes: attrs });
      } catch (e) { return mlErr(res, e); }
    }

    // Tipos de publicación del sitio (gold_special, gold_pro, free...).
    if (action === "ml_listing_types" && req.method === "GET") {
      const site = String(req.query.site || "MLA");
      try {
        const t = await mlToken();
        const lt = await mlApi(t.accessToken, `/sites/${site}/listing_types`);
        return res.json({ ok: true, listing_types: lt });
      } catch (e) { return mlErr(res, e); }
    }

    // Subir UNA foto desde el dispositivo (base64) al repositorio de imágenes de
    // ML. Devuelve el id de la imagen para usarlo en la publicación como {id}.
    if (action === "ml_upload_picture" && req.method === "POST") {
      const body = JSON.parse((await readBody(req)).toString());
      const dataUrl = String(body?.data_url || "");
      const m = dataUrl.match(/^data:([^;]+);base64,(.+)$/);
      if (!m) return res.status(400).json({ error: "Falta data_url (imagen base64)" });
      try {
        const t = await mlToken();
        const buf = Buffer.from(m[2], "base64");
        const fd = new FormData();
        fd.append("file", new Blob([buf], { type: m[1] }), "photo." + (m[1].split("/")[1] || "jpg"));
        const r = await fetch("https://api.mercadolibre.com/pictures/items/upload", {
          method: "POST", headers: { Authorization: `Bearer ${t.accessToken}` }, body: fd,
        });
        const data = await r.json();
        if (!r.ok) return res.status(502).json({ error: data.message || `HTTP ${r.status}`, raw: data });
        return res.json({ ok: true, id: data.id, url: data.variations?.[0]?.secure_url || data.variations?.[0]?.url || null });
      } catch (e) { return mlErr(res, e); }
    }

    // Crear UNA publicación. El front manda el `item` completo ya armado con la
    // categoría/atributos elegidos (dinámico). La descripción va aparte (recurso
    // /description). Devuelve id + permalink.
    if (action === "ml_create_item" && req.method === "POST") {
      const body = JSON.parse((await readBody(req)).toString());
      const item = body?.item;
      if (!item || typeof item !== "object") return res.status(400).json({ error: "Falta item" });
      try {
        const t = await mlToken();
        const created = await mlApi(t.accessToken, `/items`, { method: "POST", body: item });
        const desc = String(body?.description || "").trim();
        if (desc) { try { await mlApi(t.accessToken, `/items/${created.id}/description`, { method: "POST", body: { plain_text: desc } }); } catch(_) {} }
        return res.json({ ok: true, id: created.id, permalink: created.permalink || null, status: created.status || null });
      } catch (e) { return mlErr(res, e); }
    }

    // Publicación MASIVA (plantilla + duplicar): el front manda un array de items
    // ya resueltos (misma descripción/atributos, distinto título/precio/SKU/fotos).
    // Se crean en pool con reporte por publicación (id/permalink o error).
    if (action === "ml_create_bulk" && req.method === "POST") {
      const body = JSON.parse((await readBody(req)).toString());
      const items = Array.isArray(body?.items) ? body.items : null;
      if (!items || items.length === 0) return res.status(400).json({ error: "Faltan items" });
      if (items.length > 100) return res.status(400).json({ error: "Máximo 100 por tanda" });
      try {
        const t = await mlToken();
        const results = new Array(items.length);
        let idx = 0; const POOL = 3;
        const worker = async () => {
          while (idx < items.length) {
            const i = idx++; const entry = items[i] || {}; const it = entry.item;
            const title = it?.title || `#${i + 1}`;
            try {
              const created = await mlApi(t.accessToken, `/items`, { method: "POST", body: it });
              const desc = String(entry.description || "").trim();
              if (desc) { try { await mlApi(t.accessToken, `/items/${created.id}/description`, { method: "POST", body: { plain_text: desc } }); } catch(_) {} }
              results[i] = { ok: true, title, id: created.id, permalink: created.permalink || null };
            } catch (e) { results[i] = { ok: false, title, error: e.message }; }
          }
        };
        await Promise.all(Array.from({ length: Math.min(POOL, items.length) }, () => worker()));
        return res.json({ ok: true, total: items.length, ok_count: results.filter(r => r.ok).length, results });
      } catch (e) { return mlErr(res, e); }
    }

    // PREGUNTAS pre-venta: listar (por defecto sin responder) + enriquecer con
    // título/thumbnail de la publicación.
    if (action === "ml_questions" && req.method === "GET") {
      const status = String(req.query.status || "UNANSWERED");
      const limit = Math.min(parseInt(req.query.limit) || 50, 50);
      try {
        const t = await mlToken();
        const qs = await mlApi(t.accessToken, `/questions/search?seller_id=${t.userId}&api_version=4&sort=date_desc&status=${status}&limit=${limit}`);
        const questions = qs.questions || [];
        const ids = [...new Set(questions.map(q => q.item_id).filter(Boolean))];
        const titles = {};
        for (let i = 0; i < ids.length; i += 20) {
          const chunk = ids.slice(i, i + 20);
          try {
            const arr = await mlApi(t.accessToken, `/items?ids=${chunk.join(",")}&attributes=id,title,thumbnail,permalink,price`);
            for (const e of arr) if (e.code === 200 && e.body) titles[e.body.id] = { title: e.body.title, thumbnail: e.body.thumbnail, permalink: e.body.permalink, price: e.body.price };
          } catch(_) {}
        }
        return res.json({ ok: true, total: qs.total || questions.length, questions: questions.map(q => ({ id: q.id, text: q.text, status: q.status, date: q.date_created, item_id: q.item_id, from: q.from?.id || null, answer: q.answer?.text || null, answer_date: q.answer?.date_created || null, item: titles[q.item_id] || null })) });
      } catch (e) { return mlErr(res, e); }
    }

    // Responder una pregunta.
    if (action === "ml_answer" && req.method === "POST") {
      const body = JSON.parse((await readBody(req)).toString());
      const question_id = body?.question_id; const text = String(body?.text || "").trim();
      if (!question_id || !text) return res.status(400).json({ error: "Falta question_id o text" });
      try {
        const t = await mlToken();
        await mlApi(t.accessToken, `/answers`, { method: "POST", body: { question_id, text } });
        return res.json({ ok: true, question_id });
      } catch (e) { return mlErr(res, e); }
    }

    // VENTAS / órdenes: lista con número de pack (#2000...), comprador, ítems,
    // estado y estado de envío. Paginada por offset.
    if (action === "ml_orders" && req.method === "GET") {
      const limit = Math.min(parseInt(req.query.limit) || 40, 50);
      const offset = parseInt(req.query.offset) || 0;
      try {
        const t = await mlToken();
        const o = await mlApi(t.accessToken, `/orders/search?seller=${t.userId}&sort=date_desc&limit=${limit}&offset=${offset}`);
        const orders = (o.results || []).map(r => ({
          id: r.id, pack_id: r.pack_id || r.id, date: r.date_created, status: r.status,
          total: r.total_amount, currency: r.currency_id,
          buyer: r.buyer?.nickname || `${r.buyer?.first_name || ""} ${r.buyer?.last_name || ""}`.trim(),
          buyer_id: r.buyer?.id || null,
          items: (r.order_items || []).map(oi => ({ title: oi.item?.title, qty: oi.quantity, unit_price: oi.unit_price, item_id: oi.item?.id, variation: oi.item?.variation_attributes?.map(v => v.value_name).join(" / ") || "" })),
          shipping_id: r.shipping?.id || null,
        }));
        return res.json({ ok: true, total: o.paging?.total || orders.length, offset, orders });
      } catch (e) { return mlErr(res, e); }
    }

    // BANDEJA de mensajes post-venta. ML no tiene un endpoint de "inbox":
    // se toman las últimas ventas (por pack) y se lee el hilo de cada una;
    // se devuelven solo las que tienen mensajes, ordenadas por el último,
    // con el conteo de no leídos (/messages/unread) del vendedor.
    if (action === "ml_inbox" && req.method === "GET") {
      const limit = Math.min(parseInt(req.query.limit) || 50, 50);
      try {
        const t = await mlToken();
        const o = await mlApi(t.accessToken, `/orders/search?seller=${t.userId}&sort=date_desc&limit=${limit}&offset=0`);
        const packs = new Map();
        for (const r of (o.results || [])) { const pid = String(r.pack_id || r.id); if (!packs.has(pid)) packs.set(pid, r); }
        const unread = {};
        try {
          const u = await mlApi(t.accessToken, `/messages/unread?role=seller&tag=post_sale`);
          for (const x of (u.results || [])) { const m = /\/packs\/(\d+)/.exec(x.resource || ""); if (m) unread[m[1]] = x.count || 1; }
        } catch (_) { /* sin conteo de no leídos, no es crítico */ }
        const cola = [...packs.entries()]; const convs = [];
        const worker = async () => {
          while (cola.length) {
            const [pid, r] = cola.shift();
            try {
              const m = await mlApi(t.accessToken, `/messages/packs/${pid}/sellers/${t.userId}?tag=post_sale&mark_as_read=false`);
              const msgs = (m.messages || []).map(x => ({ text: x.text || "", date: x.message_date?.created || x.date_created, mine: String(x.from?.user_id) === String(t.userId) }))
                .sort((a, b) => new Date(a.date) - new Date(b.date));
              if (!msgs.length) continue;
              const last = msgs[msgs.length - 1];
              convs.push({
                pack_id: pid, order_id: r.id, date: r.date_created, status: r.status,
                buyer: r.buyer?.nickname || `${r.buyer?.first_name || ""} ${r.buyer?.last_name || ""}`.trim(), buyer_id: r.buyer?.id || null,
                items: (r.order_items || []).map(oi => ({ title: oi.item?.title, qty: oi.quantity })),
                last_text: last.text, last_date: last.date, last_mine: last.mine, count: msgs.length, unread: unread[pid] || 0,
              });
            } catch (_) { /* pack sin hilo o sin permiso: se omite */ }
          }
        };
        await Promise.all(Array.from({ length: 5 }, worker));
        convs.sort((a, b) => new Date(b.last_date) - new Date(a.last_date));
        return res.json({ ok: true, seller_id: t.userId, scanned: packs.size, conversations: convs });
      } catch (e) { return mlErr(res, e); }
    }

    // MENSAJES post-venta de un pack: hilo completo comprador↔vendedor.
    // mark_read=1 → ML los marca como leídos (se usa al abrir el chat).
    if (action === "ml_messages" && req.method === "GET") {
      const pack = String(req.query.pack_id || "").trim();
      if (!pack) return res.status(400).json({ error: "Falta pack_id" });
      try {
        const t = await mlToken();
        const m = await mlApi(t.accessToken, `/messages/packs/${pack}/sellers/${t.userId}?tag=post_sale&mark_as_read=${req.query.mark_read === "1" ? "true" : "false"}`);
        const msgs = (m.messages || []).map(x => ({ id: x.id, from: x.from?.user_id, to: x.to?.user_id, text: x.text || "", date: x.message_date?.created || x.date_created, mine: String(x.from?.user_id) === String(t.userId) }));
        return res.json({ ok: true, seller_id: t.userId, messages: msgs });
      } catch (e) { return mlErr(res, e); }
    }

    // Enviar un mensaje post-venta al comprador de un pack.
    if (action === "ml_send_message" && req.method === "POST") {
      const body = JSON.parse((await readBody(req)).toString());
      const pack = String(body?.pack_id || "").trim();
      const to = body?.to_user_id; const text = String(body?.text || "").trim();
      if (!pack || !to || !text) return res.status(400).json({ error: "Falta pack_id, to_user_id o text" });
      try {
        const t = await mlToken();
        await mlApi(t.accessToken, `/messages/packs/${pack}/sellers/${t.userId}?tag=post_sale`, {
          method: "POST", body: { from: { user_id: String(t.userId) }, to: { user_id: String(to) }, text },
        });
        return res.json({ ok: true, pack_id: pack });
      } catch (e) { return mlErr(res, e); }
    }

    return res.status(400).json({ error: `Acción no soportada: ${action}` });
  } catch (e) {
    console.error("[inventory]", e.message);
    return res.status(500).json({ error: e.message });
  }
}
