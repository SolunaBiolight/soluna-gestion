// api/integrations.js
// Dispatcher único de integraciones (Shopify, Tienda Nube, Mercado Libre).
// Diseño: api/integrations/README.md
//
// Un solo endpoint por límite de 12 functions del plan Vercel Hobby.
// Routing: ?platform=shopify|tiendanube|mercadolibre & ?action=connect|disconnect|...

import { initializeApp, cert, getApps } from "firebase-admin/app";
import { computeRates as andreaniComputeRates } from "./shopify-rates.js";
import { getFirestore, FieldValue } from "firebase-admin/firestore";
import { guardUid, verifyAuth, guardCron, requireUid } from "./_auth.js";
import { ensureShopifyToken, shopifyTokenFields, refreshAllShopifyTokens } from "./integrations/_shared.js";
import { isPlatformAdmin } from "./andreani.js";
import { signState } from "./tn-callback.js";
import { driveEnv, signDriveState, getValidDriveToken, DRIVE_REDIRECT_URI, DRIVE_SCOPES } from "./google-drive-callback.js";
import { tiktokEnv, signTiktokState, tiktokAdvertisers, TIKTOK_REDIRECT_URI } from "./tiktok-ads-callback.js";
import crypto from "crypto";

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


// ─── Recurrentes (suscripciones, la otra app de Thiago; 27-sept-2026) ───────────
// Vinculación por código firmado: "Vincular" acá manda al dueño a Recurrentes
// (#/config/integraciones?growith_tid=…), allá confirma y vuelve a growithapp.com
// con ?recurrentes_code=…; el front lo manda a `link`, que lo canjea server-to-server
// por una api_key de SOLO LECTURA (public?action=growith-link). Con esa key el motor
// de márgenes (orders.js) lee la comisión REAL de MP de cada cobro de suscripción
// (public?action=growith-charges). Desvincular avisa a Recurrentes (best-effort).
export const RECURRENTES_URL = process.env.RECURRENTES_URL || "https://www.recurrentesapp.com";

async function recurrentesStart(req, res, db) {
  const uid = req.body?.uid || req.query.uid;
  if (!uid) return res.status(400).json({ error: "Falta uid" });
  if (!(await guardUid(req, res, uid))) return;
  const u = (await db.collection("users").doc(uid).get()).data() || {};
  const name = String(u.nombre || u.storeName || u.empresa || u.email || "Growith").slice(0, 80);
  const url = `${RECURRENTES_URL}/#/config/integraciones?growith_tid=${encodeURIComponent(uid)}&growith_name=${encodeURIComponent(name)}`;
  return res.json({ url });
}

async function recurrentesLink(req, res, db) {
  const uid = req.body?.uid || req.query.uid;
  const code = String(req.body?.code || "").trim();
  if (!uid) return res.status(400).json({ error: "Falta uid" });
  if (!code || code.length > 2000) return res.status(400).json({ error: "Falta el código de Recurrentes" });
  if (!(await guardUid(req, res, uid))) return;
  const u = (await db.collection("users").doc(uid).get()).data() || {};
  const store_name = String(u.nombre || u.storeName || u.empresa || u.email || "Growith").slice(0, 80);
  let j;
  try {
    const r = await fetch(`${RECURRENTES_URL}/api/public?action=growith-link`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code, tenant_id: uid, store_name }),
    });
    j = await r.json().catch(() => ({}));
    if (!r.ok || !j.api_key) return res.status(400).json({ error: j.error || `Recurrentes respondió ${r.status}` });
  } catch (e) {
    return res.status(502).json({ error: "No se pudo hablar con Recurrentes: " + e.message });
  }
  const rec = {
    connected: true, api_key: j.api_key,
    merchant_id: j.merchant?.id || null, store_name: j.merchant?.store_name || "", channel: j.merchant?.channel || null,
    shopify_shop: j.merchant?.shopify_shop || null, linkedAt: new Date().toISOString(), disconnectedAt: null,
  };
  await db.collection("users").doc(uid).set({ recurrentes: rec }, { merge: true });
  const { api_key, ...pub } = rec;
  return res.json({ ok: true, recurrentes: pub });
}

async function recurrentesStatus(req, res, db) {
  const uid = req.query.uid;
  if (!uid) return res.status(400).json({ error: "Falta uid" });
  if (!(await guardUid(req, res, uid))) return;
  const r = (await db.collection("users").doc(uid).get()).data()?.recurrentes || null;
  if (!r) return res.json({ connected: false });
  const { api_key, ...pub } = r;
  return res.json({ ...pub, connected: !!(r.connected && api_key) });
}

async function recurrentesDisconnect(req, res, db) {
  const uid = req.body?.uid || req.query.uid;
  if (!uid) return res.status(400).json({ error: "Falta uid" });
  if (!(await guardUid(req, res, uid))) return;
  const ref = db.collection("users").doc(uid);
  const r = (await ref.get()).data()?.recurrentes;
  if (r?.api_key) {
    try { await fetch(`${RECURRENTES_URL}/api/public?action=growith-unlink`, { method: "POST", headers: { Authorization: `Bearer ${r.api_key}` } }); } catch (_) {}
  }
  await ref.set({ recurrentes: { connected: false, api_key: null, merchant_id: r?.merchant_id || null, store_name: r?.store_name || "", disconnectedAt: new Date().toISOString() } }, { merge: true });
  return res.json({ ok: true });
}

// Comisión real de MP de los cobros de Recurrentes del período: { [payment_id]: fee }.
// La usa orders.js para cruzar las órdenes de suscripción por mp_payment_id. Nunca lanza.
export async function recurrentesFeesByPayId(userData, sinceYmd, untilYmd) {
  const key = userData?.recurrentes?.api_key;
  if (!userData?.recurrentes?.connected || !key) return {};
  try {
    const r = await fetch(`${RECURRENTES_URL}/api/public?action=growith-charges&from=${encodeURIComponent(sinceYmd)}&to=${encodeURIComponent(untilYmd)}`, { headers: { Authorization: `Bearer ${key}` } });
    if (!r.ok) return {};
    const j = await r.json().catch(() => ({}));
    const out = {};
    for (const c of (j.charges || [])) if (c.payment_id && c.fee != null && isFinite(parseFloat(c.fee))) out[String(c.payment_id)] = parseFloat(c.fee);
    return out;
  } catch (_) { return {}; }
}

// ─── Shopify: OAuth con la app pública de Growith (1 click) ────────
// Por defecto usa las credenciales de la app pública de Growith (env
// SHOPIFY_APP_ID / SHOPIFY_APP_SECRET): el cliente solo pone su dominio
// .myshopify.com y toca Conectar, igual que Tienda Nube/Mercado Libre.
// Fallback: si el cliente manda SU client_id + client_secret (app propia de
// Shopify Partners), se usan esos — así los ya conectados siguen funcionando.

const SHOPIFY_APP_ID     = process.env.SHOPIFY_APP_ID     || "";
const SHOPIFY_APP_SECRET = process.env.SHOPIFY_APP_SECRET || "";
// read_shipping/write_shipping: CarrierService (tarifas Andreani en el checkout).
// *_fulfillment_orders + write_fulfillments: marcar el pedido como enviado con
// el tracking (Seguimientos). Sin estos, Shopify responde 403 en
// /fulfillment_orders.json y /fulfillments.json y ningún seguimiento sube.
// Las tiendas conectadas antes de agregarlos tienen que RECONECTAR Shopify.
// read_all_orders se QUITÓ el 26/oct/2026: es un permiso protegido que Shopify solo da con aprobación y
// hacía fallar la creación de la app del cliente (dos casos). Sin él la API da los pedidos de los últimos 60 días.
const SHOPIFY_SCOPES = "read_customers,read_orders,write_orders,read_products,read_shipping,write_shipping,read_merchant_managed_fulfillment_orders,write_merchant_managed_fulfillment_orders,read_assigned_fulfillment_orders,write_assigned_fulfillment_orders,read_third_party_fulfillment_orders,write_third_party_fulfillment_orders,read_fulfillments,write_fulfillments,read_discounts,write_discounts,read_inventory";
// Scopes que NO se acusan como faltantes en los banners: solo se exigen al usar
// la función (cupones de Canjes). Así una tienda vieja no ve un aviso por algo
// que quizá nunca use.
// read_inventory (28/9/2026): costo por artículo para "Importar de Shopify" en Márgenes → Costos.
const SHOPIFY_SCOPES_OPCIONALES = ["read_discounts", "write_discounts", "read_inventory"];
const SHOPIFY_SCOPE_FULFILL = "write_merchant_managed_fulfillment_orders";
const SHOPIFY_FULFILL_DESDE = Date.parse("2026-09-15T22:00:00Z"); // deploy de los scopes de fulfillment
const SHOPIFY_APP_URL = "https://www.growithapp.com";
// Shopify NO permite el query param reservado "action" en la redirect URL, así
// que la dejamos sin él. El callback llega con "platform=shopify" + el "code" que
// Shopify appendea; lo detectamos por ahí (ver dispatch en el handler).
const SHOPIFY_REDIRECT_URI = `${SHOPIFY_APP_URL}/api/integrations?platform=shopify`;

// App central de Growith: env SHOPIFY_APP_ID/SECRET o, si no están cargadas en
// Vercel, el doc shopify_apps/_central (se carga desde Admin → Sistema).
async function shopifyCentralApp(db) {
  // La app pública (env de Vercel, la que está en revisión para el App Store) manda.
  // Firestore (Admin → Sistema) solo es respaldo si las env no están.
  if (SHOPIFY_APP_ID && SHOPIFY_APP_SECRET) return { client_id: SHOPIFY_APP_ID, client_secret: SHOPIFY_APP_SECRET, from: "env" };
  try {
    const d = await db.collection("shopify_apps").doc("_central").get();
    if (d.exists && d.data().client_id && d.data().client_secret) return { client_id: d.data().client_id, client_secret: d.data().client_secret, from: "firestore" };
  } catch (_) {}
  return null;
}

// Instalación iniciada desde Shopify (App Store / link de instalación): Shopify
// abre la URL de la app con ?shop=&hmac=&host=&timestamp=. Hay que redirigir al
// OAuth de inmediato (el review lo testea). El estado queda sin uid: el callback
// deja la tienda "pendiente de reclamar" y manda al usuario a Growith a loguearse.
async function shopifyInstallStart(req, res, db) {
  const shop = normalizeShop(req.query.shop || "");
  if (!/^[a-z0-9][a-z0-9-]*\.myshopify\.com$/.test(shop)) return res.status(400).send("Falta el parámetro shop (xxxx.myshopify.com)");
  const ca = await shopifyCentralApp(db);
  if (!ca) return res.status(500).send("La app de Shopify de Growith no está configurada");
  // HMAC de Shopify (si viene): valida que el pedido salga de Shopify y no de cualquiera.
  if (req.query.hmac && !verifyShopifyOauthHmac(req.query, ca.client_secret)) return res.status(401).send("HMAC inválido");
  // Ya vinculada a una cuenta de Growith → si no hay hmac (alguien tipeó la URL), a la app.
  const state = genState();
  try {
    await db.collection("oauth_pending").doc(state).set({ uid: null, shop, client_id: ca.client_id, client_secret: null, central: true, install: true, created_at: new Date().toISOString() });
  } catch (e) { return res.status(500).send("No se pudo iniciar la instalación: " + e.message); }
  const url = `https://${shop}/admin/oauth/authorize?client_id=${encodeURIComponent(ca.client_id)}&scope=${encodeURIComponent(SHOPIFY_SCOPES)}&redirect_uri=${encodeURIComponent(SHOPIFY_REDIRECT_URI)}&state=${state}`;
  return res.redirect(302, url);
}

// Reclamar una tienda instalada desde Shopify: la vincula a la cuenta logueada.
async function shopifyClaim(req, res, db) {
  const { uid, claim } = req.body || {};
  if (!uid || !claim) return res.status(400).json({ error: "Faltan uid o claim" });
  if (!(await guardUid(req, res, uid))) return;
  const ref = db.collection("shopify_pending_installs").doc(String(claim));
  const snap = await ref.get();
  if (!snap.exists) return res.status(404).json({ error: "Esta instalación ya fue reclamada o venció. Volvé a abrir Growith desde tu admin de Shopify." });
  const p = snap.data();
  const userRef = db.collection("users").doc(uid);
  const uSnap = await userRef.get();
  const currentStores = (uSnap.exists ? uSnap.data().stores : null) || [];
  if (currentStores.find(s => s.type === "tiendanube")) return res.status(409).json({ error: "Ya tenés Tienda Nube conectada. Desvinculala primero." });
  const stores = currentStores.filter(s => s.type !== "shopify");
  stores.push({ type: "shopify", shop: p.shop, clientId: p.clientId, central: true, accessToken: p.accessToken, ...(p.refreshToken ? { refreshToken: p.refreshToken, expiresAt: p.expiresAt || null, refreshExpiresAt: p.refreshExpiresAt || null } : {}), storeName: p.storeName || p.shop, storeEmail: p.storeEmail || "", connectedAt: new Date().toISOString(), installedFromShopify: true });
  const extra = uSnap.exists ? {} : { uid, email: p.storeEmail || "", nombre: p.storeName || "", createdAt: new Date(), plan: "free", trialEnd: new Date(Date.now() + 14 * 864e5) };
  await userRef.set({ ...extra, stores }, { merge: true });
  await db.collection("shopify_shops").doc(p.shop).set({ uid, updatedAt: new Date().toISOString() }, { merge: true });
  await ref.delete().catch(() => {});
  return res.json({ ok: true, shop: p.shop, storeName: p.storeName || p.shop });
}

function normalizeShop(shopRaw) {
  let shop = String(shopRaw || "").trim().toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/\/.*$/, "")
    .replace(/\.myshopify\.com$/, "");
  return `${shop}.myshopify.com`;
}

function genState() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 12);
}

// HMAC del callback OAuth de Shopify: HMAC-SHA256 (hex) sobre el querystring
// ORDENADO alfabéticamente, sin los params `hmac` y `signature`. Compara en tiempo
// constante contra el `hmac` que manda Shopify. Valida que el redirect es genuino.
function verifyShopifyOauthHmac(query, secret) {
  const { hmac, signature, ...rest } = query || {};
  if (!hmac || !secret) return false;
  const message = Object.keys(rest).sort()
    .map(k => `${k}=${Array.isArray(rest[k]) ? rest[k].join(",") : rest[k]}`)
    .join("&");
  const digest = crypto.createHmac("sha256", secret).update(message).digest("hex");
  try { return crypto.timingSafeEqual(Buffer.from(digest, "utf8"), Buffer.from(String(hmac), "utf8")); }
  catch { return false; }
}

// HMAC de webhook de Shopify: base64 de HMAC-SHA256 sobre el CUERPO CRUDO (bytes),
// comparado contra el header X-Shopify-Hmac-Sha256.
function verifyShopifyWebhookHmac(rawBody, hmacHeader, secret) {
  if (!hmacHeader || !secret) return false;
  const digest = crypto.createHmac("sha256", secret).update(rawBody).digest("base64");
  try { return crypto.timingSafeEqual(Buffer.from(digest, "utf8"), Buffer.from(String(hmacHeader), "utf8")); }
  catch { return false; }
}

// POST { uid, shop, [client_id], [client_secret] }
// Sin client_id/secret → app pública de Growith (1 click). Con ellos → app propia
// del cliente (fallback). Guarda el estado en Firestore (oauth_pending) y devuelve URL.
async function shopifyOauthStart(req, res, db) {
  const body = JSON.parse((await readBody(req)).toString());
  const { uid, shop: shopRaw } = body;
  let { client_id, client_secret } = body;
  if (!uid || !shopRaw) {
    return res.status(400).json({ error: "Faltan uid o shop" });
  }
  // Sin esto, cualquiera podía arrancar un OAuth y dejar credenciales +
  // conexión de Shopify colgando de un uid ajeno.
  if (!(await guardUid(req, res, uid))) return;

  // 1-click: si el cliente no trae SUS credenciales, primero buscamos una app
  // de distribución custom cargada por Growith para ESA tienda (Admin → Sistema →
  // Apps de Shopify); si no hay, la app pública central (env).
  let central = !(client_id && client_secret);
  if (central) {
    try {
      const shopKey = normalizeShop(shopRaw);
      const appSnap = await db.collection("shopify_apps").doc(shopKey).get();
      if (appSnap.exists && appSnap.data().client_id && appSnap.data().client_secret) {
        client_id = appSnap.data().client_id; client_secret = appSnap.data().client_secret; central = false;
      }
    } catch (_) {}
  }
  if (central) {
    const ca = await shopifyCentralApp(db);
    client_id = ca?.client_id || "";
    client_secret = ca?.client_secret || "";
    if (!client_id || !client_secret) {
      return res.status(500).json({ error: "La app de Shopify de Growith todavía no está configurada en el servidor. Avisale al equipo." });
    }
  }

  const shop = normalizeShop(shopRaw);
  if (!/^[a-z0-9][a-z0-9-]*\.myshopify\.com$/.test(shop)) {
    await shLog(db, { uid, shop: String(shopRaw).slice(0, 120), paso: "dominio_invalido", detalle: "Escribió un dominio que no es .myshopify.com" });
    return res.status(400).json({
      error: `Dominio inválido (${shop}). Tenés que poner el subdominio NATIVO de Shopify (xxxx.myshopify.com), no tu dominio personalizado tipo .com o .com.ar. Buscalo en Admin → Configuración → Dominios → el que diga "Predeterminado de Shopify".`
    });
  }

  // Guardar el estado con un state random (TTL 10 min implícito). El secret de la
  // app CENTRAL no se persiste — se lee del env en el callback; solo se guarda el
  // secret cuando es una app propia del cliente.
  const state = genState();
  try {
    await db.collection("oauth_pending").doc(state).set({
      uid: String(uid),
      shop,
      client_id: String(client_id).trim(),
      client_secret: central ? null : String(client_secret).trim(),
      central,
      created_at: new Date().toISOString(),
    });
  } catch (e) {
    return res.status(500).json({ error: "No se pudo guardar el estado OAuth: " + e.message });
  }

  await shLog(db, { uid, shop, paso: "inicio", ok: true, central, detalle: central ? "app de Growith" : (body.client_id ? "app propia del cliente" : "app cargada por Growith para esta tienda") });
  const url = `https://${shop}/admin/oauth/authorize?client_id=${encodeURIComponent(client_id.trim())}&scope=${encodeURIComponent(SHOPIFY_SCOPES)}&redirect_uri=${encodeURIComponent(SHOPIFY_REDIRECT_URI)}&state=${encodeURIComponent(state)}`;
  return res.json({ url, shop });
}

// GET ?action=callback&code=...&shop=...&state=...
// Recupera client_id + client_secret de oauth_pending y intercambia code por token
// Registro de cada intento de conexión con Shopify (16/dic/2026: dos clientes no podían conectar y no
// quedaba rastro del motivo). Colección server-only shopify_oauth_log; Admin → ficha → Shopify lo lista.
async function shLog(db, e) {
  try { await db.collection("shopify_oauth_log").add({ uid: e.uid || null, shop: e.shop || null, paso: e.paso, ok: !!e.ok, central: e.central ?? null, detalle: String(e.detalle || "").slice(0, 400), at: new Date().toISOString() }); } catch (_) {}
}
async function shFallo(db, res, pending, shop, code, url, req) {
  const extra = code === "bad_hmac" ? "La firma no coincide: el Client Secret cargado no es el de esta app" : code === "no_access_token" ? "Shopify no entregó el token (app sin publicar o sin instalar en la tienda)" : "";
  await shLog(db, { uid: pending?.uid, shop, paso: code, central: pending ? !!pending.central : null, detalle: pending?._detalle || extra || (req?.query?.error_description ? String(req.query.error_description) : "") });
  return res.redirect(url);
}

async function shopifyOauthCallback(req, res, db) {
  const { code, shop: shopRaw, state } = req.query;
  if (!code || !shopRaw || !state) {
    return res.redirect(`${SHOPIFY_APP_URL}/?shopify_error=missing_params#/config/integraciones`);
  }
  const shop = normalizeShop(shopRaw);

  // 1) Recuperar credenciales del state
  let pending;
  try {
    const snap = await db.collection("oauth_pending").doc(String(state)).get();
    if (!snap.exists) { await shLog(db, { uid: null, shop, paso: "state_not_found", detalle: "El pedido de conexión venció (más de 10 min) o se usó dos veces" }); return res.redirect(`${SHOPIFY_APP_URL}/?shopify_error=state_not_found#/config/integraciones`); }
    pending = snap.data();
    // Borrar el state usado (one-time use)
    await snap.ref.delete().catch(() => {});
  } catch (e) {
    return res.redirect(`${SHOPIFY_APP_URL}/?shopify_error=state_read_failed#/config/integraciones`);
  }

  // Dominio distinto al que escribió el cliente (27/oct/2026, caso tienda COYA): Shopify asigna dominios
  // .myshopify.com al azar y el cliente suele escribir el nombre de su marca; Shopify lo lleva igual a su
  // tienda real y vuelve con ESE dominio. No se corta: el state ata el pedido a esta cuenta y la firma
  // (HMAC, abajo) prueba que Shopify autorizó esa tienda con la app del cliente. Se conecta la tienda real.
  if (!/^[a-z0-9][a-z0-9-]*\.myshopify\.com$/.test(shop)) {
    return shFallo(db, res, pending, shop, "shop_mismatch", `${SHOPIFY_APP_URL}/?shopify_error=shop_mismatch#/config/integraciones`, req);
  }
  if (pending.shop !== shop) console.warn(`[shopify-callback] el cliente escribió ${pending.shop} y autorizó ${shop}: se conecta ${shop}`);

  const uid = pending.uid;
  const clientId = pending.client_id;
  // App central: el secret vive en el env (no se persistió). App propia: en el state.
  const clientSecret = pending.central ? ((await shopifyCentralApp(db))?.client_secret || "") : pending.client_secret;
  if (!clientSecret) return shFallo(db, res, pending, shop, "no_secret", `${SHOPIFY_APP_URL}/?shopify_error=no_secret#/config/integraciones`, req);

  // Verificar el HMAC del callback OAuth (Shopify lo firma con el secret de la app).
  // Protege contra callbacks falsificados — requisito para apps públicas.
  if (!verifyShopifyOauthHmac(req.query, clientSecret)) {
    return shFallo(db, res, pending, shop, "bad_hmac", `${SHOPIFY_APP_URL}/?shopify_error=bad_hmac#/config/integraciones`, req);
  }

  // 2) Intercambiar code por access_token
  let accessToken;
  try {
    const tokenRes = await fetch(`https://${shop}/admin/oauth/access_token`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Accept": "application/json" },
      // App pública (central): tokens que vencen + refresh_token (obligatorio para apps públicas nuevas).
      body: JSON.stringify({ client_id: clientId, client_secret: clientSecret, code, ...(pending.central ? { expiring: 1 } : {}) }),
    });
    if (!tokenRes.ok) {
      const txt = await tokenRes.text();
      console.error("[shopify-callback] token exchange failed", tokenRes.status, txt.slice(0, 200)); pending._detalle = `HTTP ${tokenRes.status}: ${txt.slice(0, 300)}`;
      return shFallo(db, res, pending, shop, "token_failed", `${SHOPIFY_APP_URL}/?shopify_error=token_failed&status=${tokenRes.status}#/config/integraciones`, req);
    }
    const tokenData = await tokenRes.json();
    accessToken = tokenData.access_token;
    if (!accessToken) return shFallo(db, res, pending, shop, "no_access_token", `${SHOPIFY_APP_URL}/?shopify_error=no_access_token#/config/integraciones`, req);
    var __tokenFields = shopifyTokenFields(tokenData);
    // Permisos que Shopify REALMENTE otorgó. Ojo: en las apps con instalación
    // administrada por Shopify (Dev Dashboard) el parámetro scope de la URL de
    // autorización se IGNORA — se otorgan solo los scopes publicados en la
    // versión activa de la app. Por eso reconectar puede no sumar un permiso
    // nuevo aunque Growith lo pida (caso zensleep, 17/9/2026).
    __tokenFields.scopes = String(tokenData.scope || "").split(",").map(x => x.trim()).filter(Boolean);
    __tokenFields.scopesAt = new Date().toISOString();
    var __faltaFulfill = __tokenFields.scopes.length > 0 && !__tokenFields.scopes.includes(SHOPIFY_SCOPE_FULFILL);
    if (__faltaFulfill) console.error(`[shopify-callback] ${shop}: Shopify NO otorgó ${SHOPIFY_SCOPE_FULFILL} (otorgados: ${__tokenFields.scopes.join(",")}) — falta publicarlo en la app`);
  } catch (e) {
    console.error("[shopify-callback] error:", e.message); pending._detalle = String(e.message || e).slice(0, 300);
    return shFallo(db, res, pending, shop, "server_error", `${SHOPIFY_APP_URL}/?shopify_error=server_error#/config/integraciones`, req);
  }

  // 3) Obtener nombre de la tienda
  let shopName = shop, shopEmail = "";
  const __uidFromState = uid;
  try {
    const infoRes = await fetch(`https://${shop}/admin/api/2026-07/shop.json`, {
      headers: { "X-Shopify-Access-Token": accessToken },
    });
    if (infoRes.ok) {
      const data = await infoRes.json();
      shopName = data.shop?.name || shop;
      shopEmail = data.shop?.email || "";
    }
  } catch (e) { /* ignorar */ }

  // 3b) Instalación iniciada desde Shopify (sin usuario de Growith en el state):
  // si la tienda ya está vinculada a una cuenta, se renueva su token y listo;
  // si no, queda pendiente de reclamar y se manda al usuario a loguearse.
  if (pending.install && !__uidFromState) {
    try {
      const map = await db.collection("shopify_shops").doc(shop).get();
      if (map.exists && map.data().uid) {
        const uRef = db.collection("users").doc(map.data().uid);
        const uSnap = await uRef.get();
        const st = ((uSnap.exists ? uSnap.data().stores : null) || []).map(s => (s.type === "shopify" && s.shop === shop) ? { ...s, ...__tokenFields, clientId, central: true, reconnectedAt: new Date().toISOString() } : s);
        if (!st.some(s => s.type === "shopify" && s.shop === shop)) st.push({ type: "shopify", shop, clientId, central: true, ...__tokenFields, storeName: shopName, storeEmail: shopEmail, connectedAt: new Date().toISOString() });
        await uRef.set({ stores: st }, { merge: true });
        return res.redirect(`${SHOPIFY_APP_URL}/?shopify=ok&shop=${encodeURIComponent(shop)}${__faltaFulfill ? "&shopify_scopes_faltan=1" : ""}`);
      }
      const claim = genState();
      await db.collection("shopify_pending_installs").doc(claim).set({ shop, clientId, ...__tokenFields, storeName: shopName, storeEmail: shopEmail, createdAt: new Date().toISOString() });
      return res.redirect(`${SHOPIFY_APP_URL}/?shopify_claim=${claim}`);
    } catch (e) {
      return shFallo(db, res, pending, shop, "server_error", `${SHOPIFY_APP_URL}/?shopify_error=server_error#/config/integraciones`, req);
    }
  }

  // 4) Guardar en Firestore con mutual exclusion
  try {
    const userRef = db.collection("users").doc(uid);
    const snap = await userRef.get();
    // Si el doc no existe (usuario nuevo), lo creamos con set+merge (no falla con
    // user_not_found ni pisa nada de lo existente).
    const currentStores = (snap.exists ? snap.data().stores : null) || [];
    if (currentStores.find(s => s.type === "tiendanube")) {
      return shFallo(db, res, pending, shop, "tn_already_connected", `${SHOPIFY_APP_URL}/?shopify_error=tn_already_connected#/config/integraciones`, req);
    }

    const stores = currentStores.filter(s => s.type !== "shopify");
    stores.push({
      type: "shopify",
      shop,
      clientId,
      central: !!pending.central, // true = conectada con la app pública de Growith
      ...__tokenFields,
      storeName: shopName,
      storeEmail: shopEmail,
      connectedAt: new Date().toISOString(),
    });
    const extra = snap.exists ? {} : { uid, email: shopEmail || "", nombre: shopName || "", createdAt: new Date(), plan: "free", trialEnd: new Date(Date.now() + 14 * 864e5) };
    await userRef.set({ ...extra, stores }, { merge: true });
    await db.collection("shopify_shops").doc(shop).set({ uid, updatedAt: new Date().toISOString() }, { merge: true }).catch(() => {});
  } catch (e) {
    console.error("[shopify-callback] save error:", e.message); pending._detalle = String(e.message || e).slice(0, 300);
    return shFallo(db, res, pending, shop, "save_failed", `${SHOPIFY_APP_URL}/?shopify_error=save_failed#/config/integraciones`, req);
  }

  await shLog(db, { uid, shop, paso: "conectada", ok: true, central: !!pending.central, detalle: __faltaFulfill ? "conectada sin el permiso de envíos (falta publicarlo en la app)" : "" });
  return res.redirect(`${SHOPIFY_APP_URL}/?shopify_success=1${__faltaFulfill ? "&shopify_scopes_faltan=1" : ""}#/config/integraciones`);
}

// ─── CarrierService "Growith · Andreani" (tarifas en el checkout) ───────────
// Shopify llama a /api/shopify-rates?uid=<uid> en cada checkout con destino +
// ítems y mostramos "Andreani a domicilio" + "Andreani Sucursal · X" (una por
// sucursal cercana) con el precio de Growith. Requiere scope write_shipping y
// que la tienda tenga habilitadas las tarifas calculadas por apps (plan).
const SHOPIFY_RATES_URL = `${SHOPIFY_APP_URL}/api/shopify-rates`;
const SH_API = "2024-10";
async function shStoreDe(db, uid) {
  const d = (await db.collection("users").doc(uid).get()).data() || {};
  const sh = (d.stores || []).find(s => s.type === "shopify" && s.accessToken && s.shop);
  if (sh) await ensureShopifyToken(db, uid, sh);
  return { sh, userData: d };
}
async function shApi(sh, path, opts = {}) {
  const r = await fetch(`https://${sh.shop}/admin/api/${SH_API}/${path}`, {
    ...opts,
    headers: { "X-Shopify-Access-Token": sh.accessToken, "Content-Type": "application/json", ...(opts.headers || {}) },
  });
  let j = null; try { j = await r.json(); } catch (_) {}
  return { ok: r.ok, status: r.status, j };
}
function carrierErr(status, j) {
  if (status === 403 || status === 401) return { error: "scope", detail: "Shopify no dio permiso de envíos a Growith. Reconectá Shopify (vuelve a pedir el permiso write_shipping) y probá de nuevo." };
  const msg = j?.errors ? (typeof j.errors === "string" ? j.errors : JSON.stringify(j.errors)) : `HTTP ${status}`;
  if (/carrier.?calculated|not enabled|plan/i.test(msg)) return { error: "plan", detail: "Tu tienda no tiene habilitadas las tarifas calculadas por apps (Carrier-calculated shipping). Shopify las incluye en el plan Advanced o pagando anual; también las activan gratis pidiéndolas al soporte de Shopify. Detalle: " + msg };
  return { error: "shopify", detail: msg };
}
async function carrierFind(sh) {
  const r = await shApi(sh, "carrier_services.json");
  if (!r.ok) return { err: carrierErr(r.status, r.j) };
  const list = r.j?.carrier_services || [];
  return { carrier: list.find(c => String(c.callback_url || "").startsWith(SHOPIFY_RATES_URL)) || null, list };
}
async function shopifyCarrierStatus(req, res, db) {
  const uid = req.query.uid;
  if (!(await guardUid(req, res, uid))) return;
  const { sh, userData } = await shStoreDe(db, uid);
  if (!sh) return res.status(400).json({ error: "Shopify no conectado" });
  let scopes = null;
  try { const r = await shApi(sh, "../oauth/access_scopes.json"); if (r.ok) scopes = (r.j?.access_scopes || []).map(x => x.handle); } catch (_) {}
  const f = await carrierFind(sh);
  // Autotest: cotiza un checkout de prueba (CP del origen del vendedor o 1425)
  // para que la card muestre si Growith va a responder tarifas y, si no, por qué.
  let test = null;
  try {
    const cpTest = String(userData.andreaniOrigen?.codigoPostal || "1425").replace(/\D/g, "") || "1425";
    const out = await andreaniComputeRates(db, uid, { destination: { country: "AR", postal_code: cpTest, city: "" }, items: [{ quantity: 1, grams: 500, price: 2000000, requires_shipping: true }], currency: "ARS" }, { shopHdr: "" });
    test = { cp: cpTest, rates: out.rates.map(r => ({ name: r.service_name, code: r.service_code, precio: Math.round(Number(r.total_price) / 100) })), why: out.why || "" };
  } catch (e) { test = { cp: null, rates: [], why: e.message }; }
  return res.json({
    test,
    shop: sh.shop,
    scopeOk: scopes ? scopes.includes("write_shipping") : (f.err?.error === "scope" ? false : null),
    fulfillOk: scopes ? scopes.includes(SHOPIFY_SCOPE_FULFILL) : null,
    // central=false → app PROPIA del vendedor (tutorial del modal): los permisos
    // salen de la versión publicada de SU app, no de la de Growith.
    central: !!sh.central,
    // Conectada/reconectada DESPUÉS de que Growith empezó a pedir el permiso
    // (15/9/2026 18:51 AR) y Shopify igual no lo otorgó → no es cosa del
    // vendedor: falta publicar el scope en la app de Growith en Shopify.
    reconectadaSinPermiso: !!(scopes && !scopes.includes(SHOPIFY_SCOPE_FULFILL) && Date.parse(sh.scopesAt || sh.reconnectedAt || sh.connectedAt || "") > SHOPIFY_FULFILL_DESDE),
    scopesFaltan: scopes ? SHOPIFY_SCOPES.split(",").filter(x => /^write_/.test(x) && !SHOPIFY_SCOPES_OPCIONALES.includes(x) && !scopes.includes(x)) : null,
    registered: !!f.carrier, carrier: f.carrier ? { id: f.carrier.id, name: f.carrier.name, active: f.carrier.active, callback_url: f.carrier.callback_url } : null,
    otros: (f.list || []).filter(c => !String(c.callback_url || "").startsWith(SHOPIFY_RATES_URL)).map(c => ({ id: c.id, name: c.name, active: c.active })),
    config: userData.andreaniCheckout || null,
    error: f.err || null,
    rates_url: `${SHOPIFY_RATES_URL}?uid=${uid}`,
  });
}
async function shopifyCarrierEnable(req, res, db) {
  const body = JSON.parse((await readBody(req)).toString() || "{}");
  const uid = body.uid || req.query.uid;
  if (!(await guardUid(req, res, uid))) return;
  const { sh, userData } = await shStoreDe(db, uid);
  if (!sh) return res.status(400).json({ error: "Shopify no conectado" });
  const f = await carrierFind(sh);
  if (f.err) return res.status(400).json(f.err);
  const callback_url = `${SHOPIFY_RATES_URL}?uid=${uid}`;
  let carrier = f.carrier;
  if (carrier) {
    const r = await shApi(sh, `carrier_services/${carrier.id}.json`, { method: "PUT", body: JSON.stringify({ carrier_service: { id: carrier.id, name: "Growith · Andreani", callback_url, active: true, service_discovery: true } }) });
    if (!r.ok) return res.status(400).json(carrierErr(r.status, r.j));
    carrier = r.j?.carrier_service || carrier;
  } else {
    const r = await shApi(sh, "carrier_services.json", { method: "POST", body: JSON.stringify({ carrier_service: { name: "Growith · Andreani", callback_url, service_discovery: true, format: "json" } }) });
    if (!r.ok) return res.status(400).json(carrierErr(r.status, r.j));
    carrier = r.j?.carrier_service || null;
  }
  const prev = userData.andreaniCheckout || {};
  const cfg = { ...prev, activo: true, carrierId: carrier?.id || prev.carrierId || null, shop: sh.shop, activadoAt: new Date().toISOString() };
  await db.collection("users").doc(uid).set({ andreaniCheckout: cfg }, { merge: true });
  return res.json({ ok: true, carrier: carrier ? { id: carrier.id, name: carrier.name, active: carrier.active } : null, config: cfg });
}
async function shopifyCarrierDisable(req, res, db) {
  const body = JSON.parse((await readBody(req)).toString() || "{}");
  const uid = body.uid || req.query.uid;
  if (!(await guardUid(req, res, uid))) return;
  const { sh, userData } = await shStoreDe(db, uid);
  if (!sh) return res.status(400).json({ error: "Shopify no conectado" });
  const f = await carrierFind(sh);
  if (f.carrier) { const r = await shApi(sh, `carrier_services/${f.carrier.id}.json`, { method: "DELETE" }); if (!r.ok && r.status !== 404) return res.status(400).json(carrierErr(r.status, r.j)); }
  const cfg = { ...(userData.andreaniCheckout || {}), activo: false, carrierId: null };
  await db.collection("users").doc(uid).set({ andreaniCheckout: cfg }, { merge: true });
  return res.json({ ok: true, config: cfg });
}
// Config de las tarifas del checkout (gratis desde, cuántas sucursales,
// recargo, bulto por defecto). Nunca toca `activo`/`carrierId`.
async function shopifyCarrierConfig(req, res, db) {
  const body = JSON.parse((await readBody(req)).toString() || "{}");
  const uid = body.uid || req.query.uid;
  if (!(await guardUid(req, res, uid))) return;
  const c = body.config || {};
  const num = (v, d, min, max) => { const n = Number(v); return isFinite(n) ? Math.min(max, Math.max(min, n)) : d; };
  const patch = {
    gratisDesde: num(c.gratisDesde, 0, 0, 1e9),
    sucursalesMax: Math.round(num(c.sucursalesMax, 5, 1, 12)),
    recargoPct: num(c.recargoPct, 0, -50, 200),
    recargoFijo: num(c.recargoFijo, 0, -1e6, 1e6),
    domicilio: c.domicilio !== false,
    sucursal: c.sucursal !== false,
    bulto: { kilos: num(c.bulto?.kilos, 1, 0.1, 50), largoCm: Math.round(num(c.bulto?.largoCm, 20, 1, 200)), altoCm: Math.round(num(c.bulto?.altoCm, 10, 1, 200)), anchoCm: Math.round(num(c.bulto?.anchoCm, 15, 1, 200)), valorDeclaradoMax: num(c.bulto?.valorDeclaradoMax, 0, 0, 1e9) },
    updatedAt: new Date().toISOString(),
  };
  const ref = db.collection("users").doc(uid);
  const prev = ((await ref.get()).data() || {}).andreaniCheckout || {};
  const cfg = { ...prev, ...patch };
  await ref.set({ andreaniCheckout: cfg }, { merge: true });
  // Invalida la caché de tarifas de esta tienda (cambió el precio/bulto).
  try { const qs = await db.collection("andreani_config").where("ratesUid", "==", uid).get(); await Promise.all(qs.docs.map(d => d.ref.delete())); } catch (_) {}
  return res.json({ ok: true, config: cfg });
}

async function shopifyDisconnect(req, res, db) {
  const body = JSON.parse((await readBody(req)).toString());
  const { uid } = body;
  if (!uid) return res.status(400).json({ error: "Falta uid" });
  if (!(await guardUid(req, res, uid))) return;

  const userRef = db.collection("users").doc(uid);
  const snap = await userRef.get();
  if (!snap.exists) return res.status(404).json({ error: "Usuario no encontrado" });
  const stores = (snap.data().stores || []).filter(s => s.type !== "shopify");
  await userRef.update({ stores });

  return res.json({ ok: true });
}

// ─── Webhooks OBLIGATORIOS de privacidad (compliance) de Shopify ────────────
// Toda app pública debe implementar los 3 mandatory webhooks. Se enrutan todos a
// esta misma URL y se distinguen por el header X-Shopify-Topic:
//   • customers/data_request  → el merchant pide los datos de un comprador.
//   • customers/redact        → borrar los datos de un comprador.
//   • shop/redact             → 48hs post-desinstalación, borrar TODO de esa tienda.
// HMAC obligatorio con el secret de la app: si no valida → 401 (Shopify lo exige y
// lo testea). Growith NO persiste una base de clientes (los pedidos se leen en vivo
// de la API, no se guardan), así que data_request/redact no tienen PII propia que
// entregar o borrar; shop/redact sí desconecta la tienda y borra su token.
async function shopifyCompliance(req, res, db) {
  const raw = await readBody(req); // Buffer crudo — necesario para el HMAC
  const hmacHeader = req.headers["x-shopify-hmac-sha256"];
  // El webhook puede venir de la app central o de una app por tienda (custom
  // distribution): se prueba contra todos los secrets conocidos.
  const secrets = [SHOPIFY_APP_SECRET].filter(Boolean);
  try { const snap = await db.collection("shopify_apps").get(); snap.docs.forEach(d => { const sec = d.data().client_secret; if (sec) secrets.push(sec); }); } catch (_) {}
  if (!secrets.some(sec => verifyShopifyWebhookHmac(raw, hmacHeader, sec))) {
    return res.status(401).json({ error: "HMAC inválido" });
  }
  const topic = String(req.headers["x-shopify-topic"] || "");
  let payload = {};
  try { payload = JSON.parse(raw.toString() || "{}"); } catch (_) {}
  const shopDomain = String(req.headers["x-shopify-shop-domain"] || payload.shop_domain || "").toLowerCase();

  try {
    if (topic === "shop/redact" && shopDomain) {
      // Desinstalación: desconectar esa tienda de TODO usuario que la tenga y borrar
      // su token. Los snapshots derivados (stock_cache, etc.) son por-uid y quedan
      // inertes/expiran al no haber más acceso a la tienda.
      const usersSnap = await db.collection("users").get();
      for (const d of usersSnap.docs) {
        const st = d.data().stores || [];
        const tiene = st.some(s => s.type === "shopify" && String(s.shop || "").toLowerCase() === shopDomain);
        if (tiene) {
          const keep = st.filter(s => !(s.type === "shopify" && String(s.shop || "").toLowerCase() === shopDomain));
          await d.ref.update({ stores: keep }).catch(() => {});
        }
      }
    }
    // customers/data_request y customers/redact: sin base de clientes propia →
    // nada que entregar/borrar. Se acusa recibo (200) como exige Shopify.
  } catch (e) {
    console.error("[shopify-compliance]", topic, e.message);
    // Igual respondemos 200: el HMAC ya validó; reintentar no cambia el resultado.
  }
  return res.status(200).json({ ok: true, topic });
}

// ─── Mercado Libre: OAuth con app propia de Growith (1 click) ────────
const ML_CLIENT_ID     = process.env.ML_CLIENT_ID     || "";
const ML_CLIENT_SECRET = process.env.ML_CLIENT_SECRET || "";
const ML_REDIRECT_URI  = `${SHOPIFY_APP_URL}/api/integrations?platform=mercadolibre&action=callback`;

// POST { uid }  — ya no necesita client_id/secret del usuario
async function mercadolibreOauthStart(req, res, db) {
  const body = JSON.parse((await readBody(req)).toString());
  const { uid } = body;
  if (!uid) return res.status(400).json({ error: "Falta uid" });
  if (!(await guardUid(req, res, uid))) return;
  if (!ML_CLIENT_ID || !ML_CLIENT_SECRET) {
    return res.status(500).json({ error: "ML_CLIENT_ID / ML_CLIENT_SECRET no configurados en el servidor." });
  }

  const state = genState();
  try {
    await db.collection("oauth_pending").doc(state).set({
      uid: String(uid),
      platform: "mercadolibre",
      // "mp": la cuenta se conecta SOLO para leer los cobros de Mercado Pago
      // (Shopify): se guarda como type "mercadopago" y no cuenta como tienda ML.
      proposito: body.proposito === "mp" ? "mp" : "ml",
      client_id:     ML_CLIENT_ID,
      client_secret: ML_CLIENT_SECRET,
      created_at: new Date().toISOString(),
    });
  } catch (e) {
    return res.status(500).json({ error: "No se pudo guardar el estado OAuth: " + e.message });
  }

  // Sin parámetro scope: Mercado Libre otorga los permisos configurados en la app (devcenter).
  // Pedir "write:billing_data" en la URL hace que ML corte con "La aplicación no puede conectarse
  // a tu cuenta · solicita acceso a información que, por seguridad, no podemos compartir" (dic/2026).
  const url = `https://auth.mercadolibre.com.ar/authorization?response_type=code&client_id=${encodeURIComponent(ML_CLIENT_ID)}&redirect_uri=${encodeURIComponent(ML_REDIRECT_URI)}&state=${encodeURIComponent(state)}`;
  return res.json({ url });
}

// GET ?action=callback&code=...&state=...
async function mercadolibreOauthCallback(req, res, db) {
  const { code, state, error: oauthError } = req.query;
  if (oauthError) return res.redirect(`${SHOPIFY_APP_URL}?ml_error=${encodeURIComponent(oauthError)}`);
  if (!code || !state) return res.redirect(`${SHOPIFY_APP_URL}?ml_error=missing_params`);

  let pending;
  try {
    const snap = await db.collection("oauth_pending").doc(String(state)).get();
    if (!snap.exists) return res.redirect(`${SHOPIFY_APP_URL}?ml_error=state_not_found`);
    pending = snap.data();
    await snap.ref.delete().catch(() => {});
  } catch (e) {
    return res.redirect(`${SHOPIFY_APP_URL}?ml_error=state_read_failed`);
  }
  if (pending.platform !== "mercadolibre") {
    return res.redirect(`${SHOPIFY_APP_URL}?ml_error=platform_mismatch`);
  }
  const uid = pending.uid;
  const clientId = pending.client_id;
  const clientSecret = pending.client_secret;
  if (!clientId || !clientSecret) {
    return res.redirect(`${SHOPIFY_APP_URL}?ml_error=missing_credentials`);
  }

  let tokenData;
  try {
    const params = new URLSearchParams({
      grant_type: "authorization_code",
      client_id: clientId,
      client_secret: clientSecret,
      code: String(code),
      redirect_uri: ML_REDIRECT_URI,
    });
    const tokenRes = await fetch("https://api.mercadolibre.com/oauth/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", "Accept": "application/json" },
      body: params.toString(),
    });
    if (!tokenRes.ok) {
      const txt = await tokenRes.text();
      console.error("[ml-callback] token exchange failed", tokenRes.status, txt.slice(0, 300));
      return res.redirect(`${SHOPIFY_APP_URL}?ml_error=token_failed&status=${tokenRes.status}`);
    }
    tokenData = await tokenRes.json();
  } catch (e) {
    console.error("[ml-callback] token error:", e.message);
    return res.redirect(`${SHOPIFY_APP_URL}?ml_error=server_error`);
  }

  const { access_token, refresh_token, expires_in, user_id } = tokenData;
  if (!access_token || !refresh_token) {
    return res.redirect(`${SHOPIFY_APP_URL}?ml_error=no_tokens`);
  }
  const expiresAt = Date.now() + (Number(expires_in || 21600) - 60) * 1000;

  let nickname = String(user_id || ""), email = "";
  try {
    const meRes = await fetch("https://api.mercadolibre.com/users/me", {
      headers: { Authorization: `Bearer ${access_token}` },
    });
    if (meRes.ok) {
      const me = await meRes.json();
      nickname = me.nickname || nickname;
      email = me.email || "";
    }
  } catch (e) { /* ignorar */ }

  try {
    const userRef = db.collection("users").doc(uid);
    const snap = await userRef.get();
    // Si el doc del usuario no existe todavía (usuario nuevo), lo creamos acá con
    // defaults para no fallar con user_not_found. set+merge = crea si falta, sino
    // actualiza (no pisa nada de lo existente).
    const currentStores = (snap.exists ? snap.data().stores : null) || [];
    // Permitimos VARIAS cuentas de ML conectadas: solo reemplazamos si es la MISMA
    // (mismo userId de ML), sino conservamos las otras. Así podés tener el ML de una
    // tienda para ventas y el de otra para leer los pagos de MP.
    const esMp = pending.proposito === "mp";
    // Cuenta de cobro (MP): una sola por cuenta de Growith → reemplaza la anterior.
    const stores = esMp
      // Varias cuentas de Mercado Pago (cambio de cuenta de a poco): solo se reemplaza la MISMA cuenta.
      ? currentStores.filter(s => !(s.type === "mercadopago" && String(s.userId) === String(user_id)))
      : currentStores.filter(s => !(s.type === "mercadolibre" && String(s.userId) === String(user_id)));
    stores.push({
      type: esMp ? "mercadopago" : "mercadolibre",
      userId: user_id,
      clientId,
      clientSecret,
      accessToken: access_token,
      refreshToken: refresh_token,
      expiresAt,
      nickname,
      email,
      connectedAt: new Date().toISOString(),
    });
    const extra = snap.exists ? {} : { uid, email: email || "", nombre: nickname || (email || "").split("@")[0] || "", createdAt: new Date(), plan: "free", trialEnd: new Date(Date.now() + 14 * 864e5) };
    // La cuenta de cobro pasa a ser la que lee los pagos de MP en Márgenes.
    // Conectar una cuenta de ML (ventas) saca el viejo rol "solo Shopify/TN"
    // (margenesMlVentas="__none__", de la tarjeta de roles que ya no existe):
    // vuelve a importar las ventas de ML en Dashboard, Stock y Facturador.
    const limpiarSinVentasMl = !esMp && snap.exists && String(snap.data().margenesMlVentas || "") === "__none__";
    await userRef.set({ ...extra, stores, ...(esMp ? { margenesMlMp: String(user_id) } : {}), ...(limpiarSinVentasMl ? { margenesMlVentas: "" } : {}) }, { merge: true });
    if (esMp) return res.redirect(`${SHOPIFY_APP_URL}?mp_success=1`);
  } catch (e) {
    console.error("[ml-callback] save error:", e.message);
    return res.redirect(`${SHOPIFY_APP_URL}?ml_error=save_failed`);
  }

  return res.redirect(`${SHOPIFY_APP_URL}?ml_success=1`);
}

async function mercadolibreDisconnect(req, res, db) {
  const body = JSON.parse((await readBody(req)).toString());
  const { uid } = body;
  if (!uid) return res.status(400).json({ error: "Falta uid" });
  if (!(await guardUid(req, res, uid))) return;

  const userRef = db.collection("users").doc(uid);
  const snap = await userRef.get();
  if (!snap.exists) return res.status(404).json({ error: "Usuario no encontrado" });
  const esMp = body.proposito === "mp";
  const stores = (snap.data().stores || []).filter(s => s.type !== (esMp ? "mercadopago" : "mercadolibre"));
  const patchDoc = { stores };
  if (esMp) {
    const mpUid = String((snap.data().stores || []).find(s => s.type === "mercadopago")?.userId || "");
    if (mpUid && String(snap.data().margenesMlMp || "") === mpUid) patchDoc.margenesMlMp = "";
  }
  await userRef.update(patchDoc);

  return res.json({ ok: true });
}

// Helper para refrescar token de ML — exportable para api/arca.js u otros consumidores.
// Usa clientId/clientSecret guardados en el store del usuario (vinieron del modal de conexión).
// Devuelve { accessToken, userId } o null si no hay store ML.
// targetUserId (opcional): con varios ML conectados, elige cuál usar (por su
// userId de ML). Sin él, usa el primero (comportamiento anterior, 1 solo ML).
export async function getValidMLToken(db, uid, targetUserId = null) {
  const userRef = db.collection("users").doc(uid);
  const snap = await userRef.get();
  if (!snap.exists) return null;
  const stores = snap.data().stores || [];
  // Cuentas de ML (ventas) primero; la cuenta de cobro (type "mercadopago",
  // conectada solo para leer MP) se usa cuando se la pide por userId.
  const mls = [...stores.filter(s => s.type === "mercadolibre"), ...stores.filter(s => s.type === "mercadopago")];
  const ml = targetUserId
    ? (mls.find(s => String(s.userId) === String(targetUserId)) || mls[0])
    : mls[0];
  if (!ml) return null;

  // Conexión traída de otra tienda: el token vive (y se renueva) en la tienda de origen.
  if (ml.vinculoDe && ml.vinculoDe !== uid && !(ml.expiresAt && Date.now() < ml.expiresAt)) {
    const t = await getValidMLToken(db, ml.vinculoDe, ml.userId);
    if (t?.accessToken && String(t.userId) === String(ml.userId)) {
      const src = ((await db.collection("users").doc(ml.vinculoDe).get()).data()?.stores || []).find(s => s.type === ml.type && String(s.userId) === String(ml.userId));
      if (src) {
        const newStores = stores.map(s => (s.type === ml.type && String(s.userId) === String(ml.userId)) ? { ...s, accessToken: src.accessToken, refreshToken: src.refreshToken, expiresAt: src.expiresAt } : s);
        await userRef.update({ stores: newStores }).catch(() => {});
      }
      return t;
    }
    throw new Error("La conexión vinculada de la otra tienda no responde: reconectala en la tienda de origen.");
  }

  if (ml.expiresAt && Date.now() < ml.expiresAt) {
    return { accessToken: ml.accessToken, userId: ml.userId };
  }

  if (!ml.clientId || !ml.clientSecret) throw new Error("Faltan credenciales ML en el store del usuario");
  return refrescarML(db, uid, ml);
}

// Renovación del token de Mercado Libre / Mercado Pago SIN carreras.
// El refresh_token de ML es de UN SOLO USO: si dos procesos (crons, Dashboard, Facturador, piloto)
// renovaban a la vez, el segundo mandaba un refresh ya gastado → invalid_grant y la cuenta quedaba
// "desconectada" aunque el primero sí había renovado. Ahora: un candado por cuenta (transacción),
// el que llega segundo espera y usa el token nuevo, y ante un error se relee el doc por si otro
// proceso ya renovó. La escritura re-lee stores dentro de la transacción (no pisa otras tiendas).
async function refrescarML(db, uid, ml) {
  const userRef = db.collection("users").doc(uid);
  const lockRef = db.collection("ml_refresh_lock").doc(`${uid}_${ml.type}_${ml.userId}`);
  const mismo = (s) => s.type === ml.type && String(s.userId) === String(ml.userId);
  const vigente = async () => {
    const st = ((await userRef.get()).data()?.stores || []).find(mismo);
    return st && st.expiresAt && Date.now() < st.expiresAt ? { accessToken: st.accessToken, userId: st.userId } : null;
  };
  for (let intento = 0; intento < 8; intento++) {
    const tomado = await db.runTransaction(async (tx) => {
      const l = await tx.get(lockRef);
      if (l.exists && Date.now() - (l.data().at || 0) < 25000) return false;
      tx.set(lockRef, { at: Date.now() });
      return true;
    }).catch(() => false);
    if (!tomado) { await new Promise(r => setTimeout(r, 1500)); const v = await vigente(); if (v) return v; continue; }
    try {
      // Con el candado tomado, otro proceso pudo haber renovado justo antes.
      const ya = await vigente(); if (ya) return ya;
      const cur = ((await userRef.get()).data()?.stores || []).find(mismo) || ml;
      const params = new URLSearchParams({ grant_type: "refresh_token", client_id: cur.clientId, client_secret: cur.clientSecret, refresh_token: cur.refreshToken });
      const r = await fetch("https://api.mercadolibre.com/oauth/token", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded", "Accept": "application/json" }, body: params.toString() });
      if (!r.ok) {
        const txt = await r.text();
        const v = await vigente(); if (v) return v;
        await userRef.set({ mlRefreshError: { cuenta: String(ml.userId), tipo: ml.type, status: r.status, msg: txt.slice(0, 200), at: new Date().toISOString() } }, { merge: true }).catch(() => {});
        throw new Error(`ML refresh failed (${r.status}): ${txt.slice(0, 200)}`);
      }
      const t = await r.json();
      const out = await db.runTransaction(async (tx) => {
        const snap = await tx.get(userRef);
        const stores = snap.data()?.stores || [];
        let ns = null;
        const newStores = stores.map(s => mismo(s) ? (ns = { ...s, accessToken: t.access_token, refreshToken: t.refresh_token || s.refreshToken, expiresAt: Date.now() + (Number(t.expires_in || 21600) - 60) * 1000, userId: t.user_id || s.userId, refreshedAt: new Date().toISOString() }) : s);
        tx.update(userRef, { stores: newStores, mlRefreshError: FieldValue.delete() });
        return ns;
      });
      return { accessToken: out?.accessToken || t.access_token, userId: out?.userId || ml.userId };
    } finally { await lockRef.delete().catch(() => {}); }
  }
  const v = await vigente(); if (v) return v;
  throw new Error("No se pudo renovar el token de Mercado Libre (otro proceso lo está renovando). Probá de nuevo en un minuto.");
}

// ─── Handler principal ──────────────────────────────────────────

const PLATFORMS = ["shopify", "tiendanube", "mercadolibre", "googledrive", "tiktokads", "recurrentes"];

// ── Sondeo: ¿el token de ML sirve para leer pagos de Mercado Pago? ──
// Diagnóstico para decidir cómo calcular la comisión real de MP en ventas
// que NO son de ML (Shopify/TN vía MP Checkout). Devuelve una muestra.
async function mpProbe(req, res, db) {
  const { uid, from, to } = req.query;
  if (!uid) return res.status(400).json({ error: "Falta uid" });
  // Devuelve pagos de MP y tokens de checkout de Shopify del tenant: exige binding.
  if (!(await guardUid(req, res, uid))) return;
  let tok;
  try { tok = await getValidMLToken(db, uid); } catch (e) { return res.json({ ok:false, step:"token", error:e.message }); }
  if (!tok?.accessToken) return res.json({ ok:false, step:"token", error:"Sin token ML/MP — conectá Mercado Libre" });
  const since = from || new Date(Date.now()-14*86400000).toISOString();
  const until = to || new Date().toISOString();
  const url = `https://api.mercadopago.com/v1/payments/search?sort=date_created&criteria=desc&range=date_created&begin_date=${encodeURIComponent(since)}&end_date=${encodeURIComponent(until)}&limit=30`;
  let r, body;
  try { r = await fetch(url, { headers: { Authorization: `Bearer ${tok.accessToken}` } }); } catch (e) { return res.json({ ok:false, step:"fetch", error:e.message }); }
  try { body = await r.json(); } catch (_) { body = { raw: await r.text() }; }
  if (r.status !== 200) return res.json({ ok:false, step:"mp_api", status:r.status, body });
  const sample = (body.results||[]).map(p => ({
    id: p.id, operation_type: p.operation_type, status: p.status,
    amount: p.transaction_amount,
    fee: (p.fee_details||[]).reduce((s,f)=>s+(f.amount||0),0),
    fee_types: (p.fee_details||[]).map(f=>f.type),
    external_reference: p.external_reference, order_id: p.order?.id,
    pay_method: p.payment_method_id, marketplace: p.marketplace,
    date: p.date_created,
  }));

  // Además: traer unas órdenes de Shopify con sus transacciones, para ver qué
  // campo linkea cada orden con su pago de MP (id de pago / external_reference).
  let shopifyOrders = [];
  try {
    const userSnap = await db.collection("users").doc(uid).get();
    const sh = (userSnap.data()?.stores||[]).find(s => s.type === "shopify");
    if (sh) await ensureShopifyToken(db, uid, sh);
    if (sh?.shop && sh?.accessToken) {
      const oRes = await fetch(`https://${sh.shop}/admin/api/2026-07/orders.json?limit=5&status=any&fields=id,name,order_number,checkout_token,cart_token,note_attributes,payment_gateway_names,total_price,created_at`, { headers: { "X-Shopify-Access-Token": sh.accessToken } });
      const oj = await oRes.json();
      for (const o of (oj.orders||[]).slice(0,5)) {
        let txs = [];
        try {
          const tRes = await fetch(`https://${sh.shop}/admin/api/2026-07/orders/${o.id}/transactions.json`, { headers: { "X-Shopify-Access-Token": sh.accessToken } });
          const tj = await tRes.json();
          txs = (tj.transactions||[]).map(t => ({ gateway:t.gateway, authorization:t.authorization, receipt_id:t.receipt?.id||t.receipt?.payment_id, amount:t.amount, kind:t.kind, status:t.status }));
        } catch(_) {}
        shopifyOrders.push({ id:o.id, name:o.name, order_number:o.order_number, checkout_token:o.checkout_token, gateways:o.payment_gateway_names, note_attributes:o.note_attributes, total:o.total_price, transactions:txs });
      }
    }
  } catch (e) { shopifyOrders = [{ error: e.message }]; }

  return res.json({ ok:true, status:r.status, total: body.paging?.total, count: sample.length, sample, shopifyOrders });
}

// Sondeo de Mercado Ads (publicidad de ML) para descubrir la estructura de la
// API y el gasto: Product Ads (PADS), Brand Ads (BADS), Display, Mercado Shops.
async function mlAdsProbe(req, res, db) {
  const { uid, from, to } = req.query;
  if (!uid) return res.status(400).json({ error: "Falta uid" });
  if (!(await guardUid(req, res, uid))) return;
  let tok;
  try { tok = await getValidMLToken(db, uid); } catch (e) { return res.json({ ok:false, step:"token", error:e.message }); }
  if (!tok?.accessToken) return res.json({ ok:false, step:"token", error:"Sin token ML — conectá Mercado Libre" });
  const headers = { Authorization: `Bearer ${tok.accessToken}`, "Api-Version": "1" };
  const date_to = to || new Date().toISOString().slice(0,10);
  const date_from = from || new Date(Date.now()-30*86400000).toISOString().slice(0,10);
  const out = { ok:true, userId: tok.userId, date_from, date_to, steps: {} };

  // 1) Advertisers por producto publicitario
  for (const product of ["PADS","BADS","DISPLAY","MSHOPS"]) {
    try {
      const r = await fetch(`https://api.mercadolibre.com/advertising/advertisers?product_id=${product}`, { headers });
      let body; try { body = await r.json(); } catch(_) { body = { raw: await r.text() }; }
      out.steps[`advertisers_${product}`] = { status: r.status, body };
    } catch(e) { out.steps[`advertisers_${product}`] = { error: e.message }; }
  }

  // 2) Si hay advertiser de Product Ads, traer campañas con métricas (cost = gasto)
  const padsAdv = out.steps.advertisers_PADS?.body?.advertisers?.[0]?.advertiser_id;
  if (padsAdv) {
    out.padsAdvertiserId = padsAdv;
    for (const path of [
      `https://api.mercadolibre.com/advertising/product_ads/campaigns?advertiser_id=${padsAdv}&date_from=${date_from}&date_to=${date_to}&metrics=clicks,prints,cost,acos&limit=20`,
      `https://api.mercadolibre.com/advertising/advertisers/${padsAdv}/product_ads/campaigns?date_from=${date_from}&date_to=${date_to}&limit=20`,
    ]) {
      try {
        const r = await fetch(path, { headers });
        let body; try { body = await r.json(); } catch(_) { body = { raw: await r.text() }; }
        out.steps[`campaigns_try_${Object.keys(out.steps).length}`] = { url: path, status: r.status, body };
        if (r.status === 200) break;
      } catch(e) { out.steps[`campaigns_err`] = { error: e.message }; }
    }
  }
  return res.json(out);
}

// Sondeo de envíos de ML: trae las últimas órdenes con el logistic_type y el
// costo real del shipment, para saber qué marcar como Flex y cuánto de envío.
async function mlShipProbe(req, res, db) {
  const { uid } = req.query;
  if (!uid) return res.status(400).json({ error: "Falta uid" });
  // Devuelve dirección y teléfono del comprador (PII): exige binding con el uid.
  if (!(await guardUid(req, res, uid))) return;
  let tok;
  try { tok = await getValidMLToken(db, uid); } catch (e) { return res.json({ ok:false, step:"token", error:e.message }); }
  if (!tok?.accessToken) return res.json({ ok:false, error:"Sin token ML — conectá Mercado Libre" });
  const H = { Authorization: `Bearer ${tok.accessToken}` };
  let orders = [];
  try {
    const r = await fetch(`https://api.mercadolibre.com/orders/search?seller=${tok.userId}&sort=date_desc&limit=8`, { headers: H });
    const j = await r.json();
    orders = j.results || [];
  } catch (e) { return res.json({ ok:false, step:"orders", error:e.message }); }
  const out = [];
  let fullSample = null;
  for (const o of orders.slice(0, 6)) {
    const shipId = o.shipping?.id;
    let ship = null;
    if (shipId) {
      // Sin x-format-new: formato clásico que sí trae logistic_type/costos.
      try {
        const r = await fetch(`https://api.mercadolibre.com/shipments/${shipId}`, { headers: H });
        let j; try { j = await r.json(); } catch(_) { j = { raw: await r.text() }; }
        ship = {
          status: r.status, keys: Object.keys(j||{}),
          logistic_type: j.logistic_type, mode: j.mode, ship_status: j.status,
          base_cost: j.base_cost, declared_cost: j.declared_value,
          shipping_option: j.shipping_option, costs: j.costs, logistic: j.logistic,
        };
        if (!fullSample) fullSample = j; // primer shipment completo para inspeccionar
      } catch (e) { ship = { error: e.message }; }
    }
    out.push({
      order_id: o.id, shipId, tags: o.tags, ship,
      // Importes para entender el revenue real (con descuentos/cupones).
      total_amount: o.total_amount, paid_amount: o.paid_amount, coupon: o.coupon,
      items: (o.order_items||[]).map(it => ({
        title: it.item?.title, quantity: it.quantity,
        unit_price: it.unit_price, full_unit_price: it.full_unit_price,
        sale_fee: it.sale_fee,
      })),
      // Pagos: para ver el monto REAL que pagó el cliente (post precio-por-cantidad).
      payments: (o.payments||[]).map(p => ({
        status: p.status, transaction_amount: p.transaction_amount,
        total_paid_amount: p.total_paid_amount, shipping_cost: p.shipping_cost,
        coupon_amount: p.coupon_amount, taxes_amount: p.taxes_amount,
      })),
    });
  }
  return res.json({ ok:true, userId: tok.userId, count: out.length, orders: out, fullSample });
}

// ─── Reclamos + contracargos MP/ML → tablero de Reclamos ────────────────────
// Trae automáticamente al tablero (colección `reclamos`): contracargos de MP,
// disputas/mediaciones de MP y reclamos de Mercado Libre. Reusa el token de ML
// (que también autentica contra la API de MP para el mismo vendedor). Cada
// fuente es INDEPENDIENTE: si una falla por scope/permisos, se saltea y se
// reporta, sin romper las demás. Idempotente: doc-id determinístico por origen
// → nunca duplica, y en re-sync NO pisa lo que el usuario editó a mano (estado,
// notas, resolución); solo refresca el estado del origen.
async function reclamosSync(req, res, db) {
  const uid = req.query.uid || req.body?.uid;
  const debug = req.query.debug === "1";
  if (!uid) return res.status(400).json({ error: "Falta uid" });
  if (!(await guardUid(req, res, uid))) return;

  let tok;
  try { tok = await getValidMLToken(db, uid); }
  catch (e) { return res.json({ ok: false, step: "token", error: e.message }); }
  if (!tok?.accessToken) return res.json({ ok: false, step: "token", error: "Sin token ML/MP — conectá Mercado Libre" });

  const auth = { Authorization: `Bearer ${tok.accessToken}` };
  const since = new Date(Date.now() - 90 * 86400000);
  const sinceISO = since.toISOString();
  const untilISO = new Date().toISOString();
  const now = new Date().toISOString();
  const report = { mp_contracargos: 0, mp_mediaciones: 0, ml_reclamos: 0, creados: 0, actualizados: 0, errores: {} };
  const samples = {};
  const toUpsert = [];

  // Escanea pagos MP por status (charged_back / in_mediation) y los mapea a reclamos.
  async function mpPayments(status, tipo, fuente) {
    const url = `https://api.mercadopago.com/v1/payments/search?status=${status}&sort=date_created&criteria=desc&range=date_created&begin_date=${encodeURIComponent(sinceISO)}&end_date=${encodeURIComponent(untilISO)}&limit=50`;
    const r = await fetch(url, { headers: auth });
    if (r.status !== 200) { report.errores[fuente] = `MP HTTP ${r.status}`; return; }
    const body = await r.json();
    const results = body.results || [];
    if (debug) samples[fuente] = results.slice(0, 3);
    for (const p of results) {
      const amount = p.transaction_amount || 0;
      const nombre = [p.payer?.first_name, p.payer?.last_name].filter(Boolean).join(" ") || p.payer?.email || "";
      toUpsert.push({
        docId: `${uid}_mp_${p.id}`,
        origen: "mp", fuente, origenStatus: p.status_detail || p.status,
        origenUrl: `https://www.mercadopago.com.ar/activities/detail/${p.id}`,
        reclamo: {
          orderNum: String(p.order?.id || p.external_reference || p.id),
          tipo, motivo: tipo === "Contracargo" ? "Contracargo de Mercado Pago" : "Disputa / mediación de Mercado Pago",
          descripcion: `Pago MP ${p.id} · ${p.status_detail || p.status} · $${Number(amount).toLocaleString("es-AR")}`,
          clienteNombre: nombre, clienteEmail: p.payer?.email || "", clienteTotal: String(amount),
        },
      });
      if (tipo === "Contracargo") report.mp_contracargos++; else report.mp_mediaciones++;
    }
  }

  // Contracargos y mediaciones de MP (proven: /payments/search ya funciona con este token).
  try { await mpPayments("charged_back", "Contracargo", "mp_contracargo"); }
  catch (e) { report.errores.mp_contracargo = e.message; }
  try { await mpPayments("in_mediation", "Reclamo", "mp_mediacion"); }
  catch (e) { report.errores.mp_mediacion = e.message; }

  // Reclamos de Mercado Libre (post-purchase claims). Probamos v1 y v2; si el
  // token no tiene scope de post-venta, degrada y se reporta.
  try {
    let claims = [], ok = false;
    for (const ver of ["v1", "v2"]) {
      const r = await fetch(`https://api.mercadolibre.com/post-purchase/${ver}/claims/search?limit=50&sort=date_created,desc`, { headers: auth });
      if (r.status === 200) {
        const body = await r.json();
        claims = body.data || body.results || [];
        if (debug) samples.ml_reclamos = { version: ver, sample: claims.slice(0, 3) };
        ok = true; break;
      } else if (r.status !== 404) {
        report.errores.ml_reclamos = `ML HTTP ${r.status}`;
      }
    }
    if (!ok && !report.errores.ml_reclamos) report.errores.ml_reclamos = "endpoint no disponible (404)";
    for (const c of claims) {
      const oid = c.resource_id || c.order_id || (c.resource === "order" ? c.resource_id : "") || "";
      const razon = c.reason_id || c.reason?.name || c.type || "Reclamo";
      toUpsert.push({
        docId: `${uid}_ml_${c.id}`,
        origen: "ml", fuente: "ml_reclamo", origenStatus: c.status || c.stage || "",
        origenUrl: oid ? `https://www.mercadolibre.com.ar/ventas/${oid}/detalle` : "",
        reclamo: {
          orderNum: String(oid || c.id),
          tipo: "Reclamo", motivo: `Reclamo Mercado Libre — ${razon}`,
          descripcion: `Claim ML ${c.id} · ${c.type || "reclamo"} · etapa ${c.stage || "-"} · ${c.status || "-"}`,
          clienteNombre: "", clienteEmail: "", clienteTotal: "",
        },
      });
      report.ml_reclamos++;
    }
  } catch (e) { report.errores.ml_reclamos = e.message; }

  // Upsert idempotente. Nuevo → tarjeta completa en "Nuevo". Existente → solo
  // refresca el estado del origen, sin tocar lo editado a mano.
  for (const it of toUpsert) {
    try {
      const ref = db.collection("reclamos").doc(it.docId);
      const snap = await ref.get();
      if (!snap.exists) {
        await ref.set({
          ...it.reclamo,
          estado: "Nuevo", resolucion: "", notas: "", notasInternas: "",
          trackingCambio: "", trackingDevolucion: "",
          productosRecibe: [], productosEnvia: [],
          estadoRecepcion: "", estadoReembolso: "", clienteProductos: [], clienteTelefono: "",
          ownerId: uid, origen: it.origen, fuente: it.fuente, extId: it.docId,
          origenUrl: it.origenUrl, origenStatus: it.origenStatus,
          historial: [{ accion: `Importado de ${it.origen.toUpperCase()}`, fecha: now }],
          createdAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp(),
          resolvedAt: null, lastSyncedAt: now,
        });
        report.creados++;
      } else {
        await ref.set({ origenStatus: it.origenStatus, origenUrl: it.origenUrl, lastSyncedAt: now, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
        report.actualizados++;
      }
    } catch (e) { report.errores[it.docId] = e.message; }
  }

  return res.json({ ok: true, report, ...(debug ? { samples } : {}) });
}

// ─── Google Drive (OAuth por redirección, sin popup) ─────────────────────────
// El popup de GIS devolvía popup_closed sin entregar el token. Acá el usuario va
// a Google en la misma pestaña y vuelve por /api/google-drive-callback. Scope
// drive.file (no restringido, sin cartel). El Picker del front usa el token de
// `token` para mostrar TODO el Drive; lo que el usuario elige queda accesible.
function gdriveSetupError() {
  return {
    error: "Falta configurar Google Drive en el servidor.",
    setup: true,
    steps: [
      "Vercel → Settings → Environment Variables → agregar GOOGLE_DRIVE_CLIENT_SECRET (secreto del cliente OAuth web del proyecto Growith-Gestion, cuenta contacto.growith@gmail.com).",
      `Google Cloud → Google Auth Platform → Clientes → cliente web → URIs de redirección autorizados → agregar ${DRIVE_REDIRECT_URI}`,
      "Redeploy en Vercel y volver a tocar Conectar.",
    ],
  };
}

async function gdriveOauthStart(req, res, db) {
  const uid = req.body?.uid || req.query.uid;
  if (!uid) return res.status(400).json({ error: "Falta uid" });
  if (!(await guardUid(req, res, uid))) return;
  const { clientId, clientSecret } = driveEnv();
  if (!clientId || !clientSecret) return res.status(400).json(gdriveSetupError());
  const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  url.searchParams.set("client_id", clientId);
  url.searchParams.set("redirect_uri", DRIVE_REDIRECT_URI);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", DRIVE_SCOPES);
  url.searchParams.set("access_type", "offline");   // → refresh_token
  url.searchParams.set("prompt", "consent");        // fuerza refresh_token aunque ya haya consentido
  url.searchParams.set("include_granted_scopes", "true");
  url.searchParams.set("state", `${uid}.${signDriveState(uid)}`);
  return res.json({ url: url.toString() });
}

async function gdriveStatus(req, res, db) {
  const uid = req.query.uid;
  if (!uid) return res.status(400).json({ error: "Falta uid" });
  if (!(await guardUid(req, res, uid))) return;
  const g = (await db.collection("users").doc(uid).get()).data()?.googleDrive || null;
  const { clientId, clientSecret } = driveEnv();
  return res.json({ connected: !!g?.refresh_token, email: g?.email || null, configured: !!(clientId && clientSecret), redirect_uri: DRIVE_REDIRECT_URI });
}

// Access token corto para el Google Picker del navegador (drive.file).
async function gdriveToken(req, res, db) {
  const uid = req.query.uid;
  if (!uid) return res.status(400).json({ error: "Falta uid" });
  if (!(await guardUid(req, res, uid))) return;
  try {
    const t = await getValidDriveToken(db, uid);
    if (!t) return res.status(400).json({ error: "Google Drive no está conectado", not_connected: true });
    // Conexión hecha sin tildar el permiso de Drive en la pantalla de Google: el
    // Picker con ese token da 403. Mejor avisar qué hacer que abrir un error de Google.
    if (t.scope && !String(t.scope).includes("drive.file")) {
      return res.status(400).json({ error: "Tu conexión de Google Drive no tiene el permiso de Drive. Andá a Configuración → Integraciones → Google Drive, tocá Desvincular y Conectar, y en la pantalla de Google tildá la casilla de Google Drive.", sin_permiso: true });
    }
    return res.json({ access_token: t.accessToken, email: t.email });
  } catch (e) { return res.status(502).json({ error: e.message }); }
}

// Canjes: crea la carpeta de un influencer DENTRO de la carpeta madre que el
// dueño eligió con el Picker (con drive.file la app solo ve lo que el usuario
// le abrió: por eso la carpeta madre se elige una vez con el Picker y desde ahí
// las hijas son de la app). La comparte "cualquiera con el link puede subir" y,
// si hay mail del influencer, también con él (sin mail de aviso de Google).
async function gdriveFolderCreate(req, res, db) {
  const uid = req.body?.uid || req.query.uid;
  if (!uid) return res.status(400).json({ error: "Falta uid" });
  if (!(await guardUid(req, res, uid, "canjes"))) return;
  const nombre = String(req.body?.nombre || "").replace(/[\\/:*?"<>|]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 120);
  const parentId = String(req.body?.parentId || "").trim();
  const email = String(req.body?.email || "").trim().toLowerCase();
  if (!nombre) return res.status(400).json({ error: "Falta el nombre de la carpeta." });
  if (!/^[A-Za-z0-9_-]{10,120}$/.test(parentId)) return res.status(400).json({ error: "Elegí primero la carpeta madre de Drive (Canjes → Influencers)." });
  try {
    const t = await getValidDriveToken(db, uid);
    if (!t) return res.status(400).json({ error: "Google Drive no está conectado: Configuración → Integraciones → Google Drive.", not_connected: true });
    const H = { Authorization: `Bearer ${t.accessToken}`, "Content-Type": "application/json" };
    // ¿Ya existe una carpeta con ese nombre adentro de la madre? Se reutiliza.
    const q = encodeURIComponent(`'${parentId}' in parents and mimeType='application/vnd.google-apps.folder' and name='${nombre.replace(/'/g, "\\'")}' and trashed=false`);
    const ex = await fetch(`https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id,name,webViewLink)&supportsAllDrives=true&includeItemsFromAllDrives=true`, { headers: H, signal: AbortSignal.timeout(15000) });
    const exJ = await ex.json().catch(() => ({}));
    let folder = exJ.files?.[0] || null;
    if (!folder) {
      const r = await fetch("https://www.googleapis.com/drive/v3/files?fields=id,name,webViewLink&supportsAllDrives=true", { method: "POST", headers: H, body: JSON.stringify({ name: nombre, mimeType: "application/vnd.google-apps.folder", parents: [parentId] }), signal: AbortSignal.timeout(15000) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) {
        if (r.status === 404 || r.status === 403) return res.status(400).json({ error: "Drive no deja crear adentro de esa carpeta madre. Volvé a elegirla con el botón \"Carpeta madre\" en Canjes → Influencers.", reelegir: true });
        return res.status(502).json({ error: `Drive no creó la carpeta (HTTP ${r.status}): ${String(j.error?.message || "").slice(0, 200)}` });
      }
      folder = j;
    }
    const perms = [{ role: "writer", type: "anyone" }];
    if (/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) perms.push({ role: "writer", type: "user", emailAddress: email });
    const avisos = [];
    for (const p of perms) {
      const pr = await fetch(`https://www.googleapis.com/drive/v3/files/${folder.id}/permissions?supportsAllDrives=true&sendNotificationEmail=false`, { method: "POST", headers: H, body: JSON.stringify(p), signal: AbortSignal.timeout(15000) });
      if (!pr.ok) { const pj = await pr.json().catch(() => ({})); avisos.push(`${p.type === "anyone" ? "link" : email}: ${String(pj.error?.message || pr.status).slice(0, 120)}`); }
    }
    const link = folder.webViewLink || `https://drive.google.com/drive/folders/${folder.id}`;
    return res.json({ ok: true, id: folder.id, link, nombre: folder.name || nombre, avisos });
  } catch (e) { return res.status(502).json({ error: "Drive no respondió: " + e.message }); }
}

// Carpeta madre SIN Picker: la app crea "Influencers (Growith)" en la raíz del
// Drive del dueño (con drive.file, lo que la app crea es suyo) y la devuelve.
// El dueño puede moverla adentro de su carpeta de siempre desde Drive: mover
// no cambia el id ni el acceso. Si ya existe (por nombre, sin papelera), se reutiliza.
async function gdriveParentCreate(req, res, db) {
  const uid = req.body?.uid || req.query.uid;
  if (!uid) return res.status(400).json({ error: "Falta uid" });
  if (!(await guardUid(req, res, uid, "canjes"))) return;
  const NOMBRE = "Influencers (Growith)";
  try {
    const t = await getValidDriveToken(db, uid);
    if (!t) return res.status(400).json({ error: "Google Drive no está conectado: Configuración → Integraciones → Google Drive.", not_connected: true });
    const H = { Authorization: `Bearer ${t.accessToken}`, "Content-Type": "application/json" };
    const q = encodeURIComponent(`mimeType='application/vnd.google-apps.folder' and name='${NOMBRE}' and trashed=false`);
    const ex = await fetch(`https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id,name,webViewLink)`, { headers: H, signal: AbortSignal.timeout(15000) });
    const exJ = await ex.json().catch(() => ({}));
    let folder = exJ.files?.[0] || null;
    if (!folder) {
      const r = await fetch("https://www.googleapis.com/drive/v3/files?fields=id,name,webViewLink", { method: "POST", headers: H, body: JSON.stringify({ name: NOMBRE, mimeType: "application/vnd.google-apps.folder" }), signal: AbortSignal.timeout(15000) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) return res.status(502).json({ error: `Drive no creó la carpeta (HTTP ${r.status}): ${String(j.error?.message || "").slice(0, 200)}` });
      folder = j;
    }
    await db.collection("users").doc(uid).set({ canjesDriveParent: { id: folder.id, name: folder.name || NOMBRE } }, { merge: true });
    return res.json({ ok: true, id: folder.id, name: folder.name || NOMBRE, link: folder.webViewLink || `https://drive.google.com/drive/folders/${folder.id}` });
  } catch (e) { return res.status(502).json({ error: "Drive no respondió: " + e.message }); }
}

async function gdriveDisconnect(req, res, db) {
  const uid = req.body?.uid || req.query.uid;
  if (!uid) return res.status(400).json({ error: "Falta uid" });
  if (!(await guardUid(req, res, uid))) return;
  const ref = db.collection("users").doc(uid);
  const g = (await ref.get()).data()?.googleDrive;
  // Revocar en Google (best-effort) y borrar local.
  if (g?.refresh_token) { try { await fetch(`https://oauth2.googleapis.com/revoke?token=${encodeURIComponent(g.refresh_token)}`, { method: "POST" }); } catch (_) {} }
  await ref.set({ googleDrive: { connected: false, email: null, refresh_token: null, access_token: null, expires_at: null, disconnectedAt: new Date().toISOString() } }, { merge: true });
  return res.json({ ok: true });
}

// ─── TikTok Ads (OAuth por redirección, Marketing API v1.3) ──────────────────
// Mismo patrón que Google Drive: el usuario va a TikTok en la misma pestaña y
// vuelve por /api/tiktok-ads-callback. Sin env TIKTOK_APP_ID/SECRET la app
// muestra "PRONTO" (status.configured=false) y se prende sola al cargarlos.
function tiktokSetupError() {
  return {
    error: "Falta configurar TikTok Ads en el servidor.",
    setup: true,
    steps: [
      "Crear una app en TikTok for Business Developers (business-api.tiktok.com) con los permisos Ad Account Management, Reporting, Ads Management, Creative Management y Pixel (los tres últimos son para Publicar en TikTok).",
      `En la app, 'Advertiser redirect URL' = ${TIKTOK_REDIRECT_URI}`,
      "Vercel → Environment Variables → TIKTOK_APP_ID y TIKTOK_APP_SECRET → Redeploy.",
    ],
  };
}

async function tiktokOauthStart(req, res, db) {
  const uid = req.body?.uid || req.query.uid;
  if (!uid) return res.status(400).json({ error: "Falta uid" });
  if (!(await guardUid(req, res, uid))) return;
  const { appId, secret } = tiktokEnv();
  if (!appId || !secret) return res.status(400).json(tiktokSetupError());
  const url = new URL("https://business-api.tiktok.com/portal/auth");
  url.searchParams.set("app_id", appId);
  url.searchParams.set("state", `${uid}.${signTiktokState(uid)}`);
  url.searchParams.set("redirect_uri", TIKTOK_REDIRECT_URI);
  return res.json({ url: url.toString() });
}

async function tiktokStatus(req, res, db) {
  const uid = req.query.uid;
  if (!uid) return res.status(400).json({ error: "Falta uid" });
  if (!(await guardUid(req, res, uid))) return;
  const t = (await db.collection("users").doc(uid).get()).data()?.tiktokAds || null;
  const { appId, secret } = tiktokEnv();
  return res.json({ connected: !!t?.access_token, advertisers: t?.advertisers || [], advertiser_id: t?.advertiser_id || null, configured: !!(appId && secret), redirect_uri: TIKTOK_REDIRECT_URI });
}

// Elegir la cuenta publicitaria activa (si el usuario tiene varias).
async function tiktokSetAdvertiser(req, res, db) {
  const uid = req.body?.uid || req.query.uid;
  const advertiserId = String(req.body?.advertiser_id || "");
  if (!uid) return res.status(400).json({ error: "Falta uid" });
  if (!(await guardUid(req, res, uid))) return;
  const ref = db.collection("users").doc(uid);
  const t = (await ref.get()).data()?.tiktokAds;
  if (!t?.access_token) return res.status(400).json({ error: "TikTok Ads no está conectado" });
  if (!(t.advertisers || []).some(a => a.id === advertiserId)) return res.status(400).json({ error: "Esa cuenta publicitaria no está en tu lista" });
  await ref.set({ tiktokAds: { ...t, advertiser_id: advertiserId } }, { merge: true });
  return res.json({ ok: true, advertiser_id: advertiserId });
}

async function tiktokDisconnect(req, res, db) {
  const uid = req.body?.uid || req.query.uid;
  if (!uid) return res.status(400).json({ error: "Falta uid" });
  if (!(await guardUid(req, res, uid))) return;
  const ref = db.collection("users").doc(uid);
  const t = (await ref.get()).data()?.tiktokAds;
  // Revocar en TikTok (best-effort) y borrar local.
  if (t?.access_token) {
    const { appId, secret } = tiktokEnv();
    try { await fetch("https://business-api.tiktok.com/open_api/v1.3/oauth2/revoke_token/", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ app_id: appId, secret, access_token: t.access_token }) }); } catch (_) {}
  }
  await ref.set({ tiktokAds: { connected: false, access_token: null, advertisers: [], advertiser_id: null, disconnectedAt: new Date().toISOString() } }, { merge: true });
  return res.json({ ok: true });
}

// ─── Conversación de un reclamo (leer hilo + responder al comprador) ─────────
// Las tarjetas del tablero guardan su origen en el doc-id: `{uid}_ml_{claimId}`
// (reclamo ML → el id ES el claim) o `{uid}_mp_{paymentId}` (contracargo/disputa
// MP → hay que resolver el claim asociado al pago). Estas funciones reusan el
// token de ML (que autentica contra MP y contra la API de post-venta de ML).

// Resuelve el claim de post-venta para una tarjeta. Devuelve { claimId, ... } +
// las URLs intentadas (para diagnóstico). Para MP: pago → order → claim.
async function resolveClaim(auth, origen, rawId) {
  const tried = [];
  if (origen === "ml") return { claimId: String(rawId), tried };
  // MP: el rawId es un payment_id. Traemos el pago para sacar el order de ML.
  let payStatus = null, orderId = null;
  try {
    const pr = await fetch(`https://api.mercadopago.com/v1/payments/${rawId}`, { headers: auth });
    tried.push(`GET /v1/payments/${rawId} → ${pr.status}`);
    if (pr.ok) { const pay = await pr.json(); payStatus = pay.status; orderId = pay.order?.id || null; }
  } catch (e) { tried.push(`payments error: ${e.message}`); }
  const candidates = [];
  if (orderId) candidates.push(`https://api.mercadolibre.com/post-purchase/v1/claims/search?resource=order&resource_id=${orderId}`);
  candidates.push(`https://api.mercadolibre.com/post-purchase/v1/claims/search?payment_id=${rawId}`);
  for (const url of candidates) {
    try {
      const r = await fetch(url, { headers: auth });
      tried.push(`GET ${url.replace("https://api.mercadolibre.com","")} → ${r.status}`);
      if (r.ok) { const b = await r.json(); const c = (b.data || b.results || [])[0]; if (c?.id) return { claimId: String(c.id), orderId, payStatus, tried }; }
    } catch (e) { tried.push(`claims search error: ${e.message}`); }
  }
  return { claimId: null, orderId, payStatus, tried };
}

// Normaliza el token + docId comunes a leer y responder.
async function reclamoCtx(req, res, db) {
  const uid = req.query.uid || req.body?.uid;
  const docId = req.query.docId || req.body?.docId;
  if (!uid) { res.status(400).json({ error: "Falta uid" }); return null; }
  if (!(await guardUid(req, res, uid))) return null;
  if (!docId) { res.status(400).json({ error: "Falta docId" }); return null; }
  // docId = `${uid}_${origen}_${id}` — el uid puede tener "_", así que parseamos por el prefijo conocido.
  const rest = docId.startsWith(uid + "_") ? docId.slice(uid.length + 1) : docId;
  const origen = rest.startsWith("ml_") ? "ml" : rest.startsWith("mp_") ? "mp" : null;
  const rawId = origen ? rest.slice(3) : null;
  if (!origen || !rawId) { res.status(400).json({ error: "docId no es un reclamo MP/ML" }); return null; }
  let tok;
  try { tok = await getValidMLToken(db, uid); } catch (e) { res.json({ ok: false, step: "token", error: e.message }); return null; }
  if (!tok?.accessToken) { res.json({ ok: false, step: "token", error: "Sin token ML/MP — conectá Mercado Libre" }); return null; }
  return { uid, docId, origen, rawId, auth: { Authorization: `Bearer ${tok.accessToken}` } };
}

// GET: lee el hilo de mensajes del reclamo (comprador ↔ vendedor).
async function reclamoThread(req, res, db) {
  const ctx = await reclamoCtx(req, res, db);
  if (!ctx) return;
  const debug = req.query.debug === "1";
  const resolved = await resolveClaim(ctx.auth, ctx.origen, ctx.rawId);
  if (!resolved.claimId) {
    return res.json({ ok: true, claimId: null, messages: [], note: "No se encontró un reclamo/claim asociado por API — respondelo desde el panel de Mercado Pago/Libre.", ...(debug ? { tried: resolved.tried } : {}) });
  }
  const raw = {};
  let claimInfo = {}, messages = [];
  try {
    const cr = await fetch(`https://api.mercadolibre.com/post-purchase/v1/claims/${resolved.claimId}`, { headers: ctx.auth });
    if (cr.ok) { const c = await cr.json(); claimInfo = { stage: c.stage, status: c.status, type: c.type }; if (debug) raw.claim = c; }
  } catch (e) { raw.claimErr = e.message; }
  try {
    const mr = await fetch(`https://api.mercadolibre.com/post-purchase/v1/claims/${resolved.claimId}/messages`, { headers: ctx.auth });
    raw.messagesStatus = mr.status;
    if (mr.ok) {
      const body = await mr.json();
      const arr = Array.isArray(body) ? body : (body.data || body.results || body.messages || []);
      messages = arr.map(m => ({
        from: m.sender_role || m.from?.role || m.role || "",
        text: m.message || m.text || (m.receiver && m.message) || "",
        date: m.date_created || m.date || m.last_updated || "",
      })).filter(m => m.text);
      if (debug) raw.messagesRaw = arr.slice(0, 5);
    }
  } catch (e) { raw.messagesErr = e.message; }
  return res.json({ ok: true, claimId: resolved.claimId, ...claimInfo, messages, ...(debug ? { tried: resolved.tried, raw } : {}) });
}

// POST: responde (manda un mensaje al comprador dentro del reclamo).
async function reclamoReply(req, res, db) {
  const ctx = await reclamoCtx(req, res, db);
  if (!ctx) return;
  const message = (req.body?.message || "").toString().trim();
  if (!message) return res.status(400).json({ error: "Mensaje vacío" });
  const resolved = await resolveClaim(ctx.auth, ctx.origen, ctx.rawId);
  if (!resolved.claimId) return res.json({ ok: false, error: "No se encontró el claim para responder por API — usá el panel de MP/ML.", tried: resolved.tried });
  // Probamos los dos formatos conocidos del endpoint de envío de mensaje.
  const attempts = [
    { url: `https://api.mercadolibre.com/post-purchase/v1/claims/${resolved.claimId}/actions/send-message`, body: { receiver_role: "complainant", message } },
    { url: `https://api.mercadolibre.com/post-purchase/v1/claims/${resolved.claimId}/messages`, body: { receiver_role: "complainant", message } },
  ];
  const tried = [];
  for (const a of attempts) {
    try {
      const r = await fetch(a.url, { method: "POST", headers: { ...ctx.auth, "Content-Type": "application/json" }, body: JSON.stringify(a.body) });
      const txt = await r.text();
      tried.push(`POST ${a.url.replace("https://api.mercadolibre.com","")} → ${r.status}`);
      if (r.ok) return res.json({ ok: true, claimId: resolved.claimId });
      // 400/409 con detalle: devolvemos el motivo (ej. no es tu turno de responder).
      if (r.status !== 404) return res.json({ ok: false, status: r.status, error: txt.slice(0, 300), tried });
    } catch (e) { tried.push(`error: ${e.message}`); }
  }
  return res.json({ ok: false, error: "No se pudo enviar el mensaje por API (endpoint no disponible).", tried });
}

export default async function handler(req, res) {
  { const _o=String(req.headers.origin||""); res.setHeader("Access-Control-Allow-Origin", (["https://www.growithapp.com","https://growithapp.com","https://soluna-gestion.vercel.app"].includes(_o)||_o.endsWith("-soluna1.vercel.app")||_o.startsWith("http://localhost"))?_o:"https://www.growithapp.com"); } // allowlist CORS
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
  if (req.method === "OPTIONS") return res.status(200).end(); // preflight sin auth

  const { platform, action } = req.query;

  // ── Traer una conexión de OTRA tienda del mismo perfil (como "Traer CUIT" del Facturador) ──
  // Solo el dueño del perfil. Mercado Libre / Mercado Pago quedan VINCULADOS a la tienda de origen
  // (vinculoDe): el refresh token de ML es de un solo uso, copiarlo haría que una de las dos tiendas
  // pierda la conexión en la próxima renovación. Meta y Stripe se copian (tokens largos / clave fija).
  if (action === "conexiones_otras_tiendas" || action === "conexion_traer") {
    const db = initAdmin();
    const uid = String(req.query.uid || "");
    const yo = await requireUid(req, uid);
    if (yo && yo.ok === false) return res.status(yo.code || 403).json({ error: yo.error });
    const perfil = yo.user?.uid;
    if (!perfil) return res.status(401).json({ error: "Sesión inválida" });
    const esDueno = (d, id) => id === perfil ? !(d.ownerUid && d.ownerUid !== perfil) : d.ownerUid === perfil;
    const [selfS, propias] = await Promise.all([db.collection("users").doc(perfil).get(), db.collection("users").where("ownerUid", "==", perfil).get()]);
    const tiendas = [...(selfS.exists ? [selfS] : []), ...propias.docs.filter(d => d.id !== perfil)]
      .filter(d => d.id !== uid && esDueno(d.data() || {}, d.id) && d.data()?.deleted !== true && d.data()?.tiendaEliminada !== true);
    const nombreT = (d) => d.data().nombreTienda || d.data().nombre || d.data().email || "Tienda";
    const conexionesDe = async (t) => {
      const d = t.data() || {}; const out = [];
      for (const st of d.stores || []) {
        if (st.type === "mercadopago" || st.type === "mercadolibre") out.push({ tipo: st.type, id: String(st.userId || ""), nombre: st.nickname || st.storeName || st.email || String(st.userId || "") });
      }
      const ma = await db.collection("users").doc(t.id).collection("meta_accounts").get().catch(() => ({ docs: [] }));
      for (const m of ma.docs) { const x = m.data() || {}; if (x.access_token && !x.token_invalid) out.push({ tipo: "meta", id: m.id, nombre: `${x.user_name || "Meta"}${x.ad_account_name ? " · " + x.ad_account_name : ""}` }); }
      const ic = await db.collection("users").doc(t.id).collection("impultienda_cfg").doc("main").get().catch(() => null);
      if (ic?.exists && ic.data()?.stripeEnc) out.push({ tipo: "stripe", id: "principal", nombre: `Stripe${(ic.data().stripeExtra || []).length ? ` (+${ic.data().stripeExtra.length} cuentas)` : ""}` });
      return out;
    };
    if (action === "conexiones_otras_tiendas") {
      const out = [];
      for (const t of tiendas) for (const c of await conexionesDe(t)) out.push({ ...c, tienda_uid: t.id, tienda: nombreT(t) });
      return res.json({ conexiones: out });
    }
    if (req.method !== "POST") return res.status(405).json({ error: "POST" });
    let b = req.body || {}; if (typeof b === "string") { try { b = JSON.parse(b); } catch (_) { b = {}; } }
    const desde = tiendas.find(t => t.id === String(b.tienda_uid || ""));
    if (!desde) return res.status(403).json({ error: "Esa tienda no es tuya (solo el dueño del perfil puede traer conexiones de otra tienda)." });
    const tipo = String(b.tipo || ""), id = String(b.id || "");
    const dstRef = db.collection("users").doc(uid);
    const dst = (await dstRef.get()).data() || {};
    if (tipo === "mercadopago" || tipo === "mercadolibre") {
      const src = (desde.data().stores || []).find(x => x.type === tipo && String(x.userId) === id);
      if (!src) return res.status(404).json({ error: "Esa conexión ya no está en la otra tienda." });
      const stores = dst.stores || [];
      if (tipo === "mercadolibre" && stores.some(x => x.type === "impultienda")) return res.status(409).json({ error: "Esta tienda es de productos digitales (Impultienda): Mercado Libre va en una tienda aparte." });
      if (stores.some(x => x.type === tipo && String(x.userId) === id)) return res.status(409).json({ error: "Esa cuenta ya está conectada en esta tienda." });
      const copia = { ...src, vinculoDe: desde.id, traidoAt: new Date().toISOString() };
      const extra = tipo === "mercadopago" ? { margenesMlMp: id } : {};
      await dstRef.set({ stores: [...stores, copia], ...extra }, { merge: true });
      return res.json({ ok: true });
    }
    if (tipo === "meta") {
      const s = await db.collection("users").doc(desde.id).collection("meta_accounts").doc(id).get();
      if (!s.exists) return res.status(404).json({ error: "Esa cuenta de Meta ya no está en la otra tienda." });
      await dstRef.collection("meta_accounts").doc(id).set({ ...s.data(), traido_de: { tienda_uid: desde.id, at: new Date().toISOString() } }, { merge: true });
      if (!dst.meta_active_account) await dstRef.set({ meta_active_account: id }, { merge: true });
      return res.json({ ok: true });
    }
    if (tipo === "stripe") {
      const s = await db.collection("users").doc(desde.id).collection("impultienda_cfg").doc("main").get();
      const x = s.data() || {};
      if (!x.stripeEnc) return res.status(404).json({ error: "La otra tienda ya no tiene Stripe." });
      await dstRef.collection("impultienda_cfg").doc("main").set({ stripeEnc: x.stripeEnc, stripeExtra: x.stripeExtra || [] }, { merge: true });
      const sc = desde.data().stripeCobros;
      await dstRef.set({ stripeCobros: sc || { conectado: true, at: new Date().toISOString(), modo: "live" } }, { merge: true });
      return res.json({ ok: true });
    }
    return res.status(400).json({ error: "Tipo de conexión no soportado" });
  }

  if (!platform || !PLATFORMS.includes(platform)) {
    return res.status(400).json({
      error: "platform requerido. Valores: " + PLATFORMS.join(", "),
      design: "Ver api/integrations/README.md",
    });
  }

  const db = initAdmin();

  try {
    if (platform === "shopify") {
      if (action === "oauth_start" && req.method === "POST") return shopifyOauthStart(req, res, db);
      if (action === "install" && req.method === "GET") return shopifyInstallStart(req, res, db);
      // Cron (cada 30 min): renueva los tokens de Shopify que vencen (apps públicas).
      if (action === "cron_refresh_tokens") {
        if (!guardCron(req, res)) return;
        const out = await refreshAllShopifyTokens(db);
        return res.json({ ok: true, ...out });
      }
      if (action === "claim" && req.method === "POST") return shopifyClaim(req, res, db);
      // El callback llega SIN action (Shopify lo prohíbe) pero CON code. Lo
      // detectamos por el code así no depende del param reservado "action".
      if (req.method === "GET" && (action === "callback" || req.query.code)) return shopifyOauthCallback(req, res, db);
      if (action === "disconnect" && req.method === "POST") return shopifyDisconnect(req, res, db);
      // Webhooks obligatorios de privacidad (customers/data_request, customers/redact,
      // shop/redact) — todos a esta URL, distinguidos por el header X-Shopify-Topic.
      if (action === "compliance" && req.method === "POST") return shopifyCompliance(req, res, db);
      // ¿Hay app central configurada? (el modal de Config decide si pide solo el dominio)
      if (action === "app_status" && req.method === "GET") {
        const shop = req.query.shop ? normalizeShop(req.query.shop) : "";
        let porTienda = false;
        if (shop) { try { const d = await db.collection("shopify_apps").doc(shop).get(); porTienda = d.exists && !!d.data().client_id; } catch (_) {} }
        const ca = await shopifyCentralApp(db);
        return res.json({ central: !!ca, central_from: ca?.from || null, por_tienda: porTienda, redirect_uri: SHOPIFY_REDIRECT_URI, compliance_url: `${SHOPIFY_APP_URL}/api/integrations?platform=shopify&action=compliance`, scopes: SHOPIFY_SCOPES });
      }
      // Admin: permisos REALES (en vivo) de la tienda Shopify de un cliente.
      if (action === "admin_scopes" && req.method === "GET") {
        const au = await verifyAuth(req);
        if (!au?.uid || !(await isPlatformAdmin(db, au.uid))) return res.status(403).json({ error: "Solo admin" });
        const tUid = String(req.query.target || "").trim();
        if (!tUid) return res.status(400).json({ error: "Falta target" });
        const { sh } = await shStoreDe(db, tUid);
        if (!sh) return res.json({ conectado: false });
        let scopes = null, status = null;
        try { const r = await shApi(sh, "../oauth/access_scopes.json"); status = r.status ?? null; if (r.ok) scopes = (r.j?.access_scopes || []).map(x => x.handle); } catch (_) {}
        const pedidos = SHOPIFY_SCOPES.split(",");
        return res.json({ conectado: true, shop: sh.shop, central: !!sh.central, connectedAt: sh.connectedAt || null, reconnectedAt: sh.reconnectedAt || null, scopesAt: sh.scopesAt || null,
          status, otorgados: scopes, faltan: scopes ? pedidos.filter(x => /^write_/.test(x) && !scopes.includes(x)) : null,
          fulfillOk: scopes ? scopes.includes(SHOPIFY_SCOPE_FULFILL) : null, refreshError: sh.refreshError || null });
      }
      // Admin (26/oct/2026, caso tienda COYA): qué dejó guardado Shopify en una cuenta y cómo limpiarlo para
      // conectar de cero. diag = solo lectura; reset = saca las tiendas Shopify del doc del usuario, los
      // vínculos shopify_shops que apuntan a esa cuenta y los intentos de OAuth a medias (oauth_pending).
      // No toca nada en Shopify (la app del cliente sigue instalada en su tienda).
      if ((action === "admin_shopify_diag" && req.method === "GET") || (action === "admin_shopify_reset" && req.method === "POST")) {
        const au = await verifyAuth(req);
        if (!au?.uid || !(await isPlatformAdmin(db, au.uid))) return res.status(403).json({ error: "Solo admin" });
        const tUid = String(req.query.target || req.body?.target || "").trim();
        if (!tUid) return res.status(400).json({ error: "Falta target" });
        const uRef = db.collection("users").doc(tUid); const uSnap = await uRef.get();
        if (!uSnap.exists) return res.status(404).json({ error: "No existe esa cuenta" });
        const ud = uSnap.data() || {};
        const stores = Array.isArray(ud.stores) ? ud.stores : [];
        const shStores = stores.filter(st => st.type === "shopify");
        const logSnap = await db.collection("shopify_oauth_log").where("uid", "==", tUid).limit(60).get().catch(() => ({ docs: [] }));
        const intentos = logSnap.docs.map(d => d.data()).sort((a, b) => String(b.at).localeCompare(String(a.at))).slice(0, 25);
        const [shopsSnap, pendSnap] = await Promise.all([
          db.collection("shopify_shops").where("uid", "==", tUid).limit(50).get().catch(() => ({ docs: [] })),
          db.collection("oauth_pending").where("uid", "==", tUid).limit(50).get().catch(() => ({ docs: [] })),
        ]);
        // Para cada tienda Shopify guardada: ¿a qué cuenta apunta su vínculo? (otra cuenta = la tienda quedó atada a otro usuario)
        const otrosVinculos = [];
        for (const st of shStores) { if (!st.shop) continue; try { const v = await db.collection("shopify_shops").doc(String(st.shop)).get(); if (v.exists && v.data().uid && v.data().uid !== tUid) otrosVinculos.push({ shop: st.shop, uid: v.data().uid }); } catch (_) {} }
        const info = {
          email: ud.email || "", tiendaNube: stores.some(st => st.type === "tiendanube"),
          shopify: shStores.map(st => ({ shop: st.shop || "", central: !!st.central, connectedAt: st.connectedAt || null, reconnectedAt: st.reconnectedAt || null, conToken: !!st.accessToken, scopes: Array.isArray(st.scopes) ? st.scopes.length : null, refreshError: st.refreshError || null })),
          vinculos: shopsSnap.docs.map(d => d.id), pendientes: pendSnap.docs.map(d => ({ shop: d.data().shop || "", central: !!d.data().central, created_at: d.data().created_at || null })), otrosVinculos, intentos,
        };
        if (action === "admin_shopify_diag") return res.json({ ok: true, ...info });
        const b = db.batch();
        b.set(uRef, { stores: stores.filter(st => st.type !== "shopify") }, { merge: true });
        shopsSnap.docs.forEach(d => b.delete(d.ref));
        pendSnap.docs.forEach(d => b.delete(d.ref));
        await b.commit();
        await db.collection("admin_log").add({ adminUid: au.uid, action: "shopify_reset", targetUid: tUid, targetEmail: ud.email || null, detalle: `Tiendas: ${info.shopify.map(x => x.shop).join(", ") || "ninguna"} · vínculos ${info.vinculos.length} · pendientes ${info.pendientes.length}`, at: new Date() }).catch(() => {});
        return res.json({ ok: true, borrado: { tiendas: info.shopify.length, vinculos: info.vinculos.length, pendientes: info.pendientes.length }, antes: info });
      }
      // Admin: apps de Shopify por tienda (distribución custom). Solo admins de plataforma.
      if (["apps_list", "app_set", "app_delete"].includes(action)) {
        const au = await verifyAuth(req);
        if (!au?.uid || !(await isPlatformAdmin(db, au.uid))) return res.status(403).json({ error: "Solo admin" });
        if (action === "apps_list" && req.method === "GET") {
          const snap = await db.collection("shopify_apps").get();
          return res.json({ apps: snap.docs.map(d => ({ shop: d.id, client_id: d.data().client_id || "", has_secret: !!d.data().client_secret, nota: d.data().nota || "", updatedAt: d.data().updatedAt || null })) });
        }
        const body = req.body || {};
        // "_central" = la app pública de Growith (equivale a las env SHOPIFY_APP_ID/SECRET).
        const esCentral = String(body.shop || "").trim() === "_central";
        const shop = esCentral ? "_central" : normalizeShop(body.shop || "");
        if (!esCentral && !/^[a-z0-9][a-z0-9-]*\.myshopify\.com$/.test(shop)) return res.status(400).json({ error: "Dominio inválido (xxxx.myshopify.com)" });
        if (action === "app_delete" && req.method === "POST") { await db.collection("shopify_apps").doc(shop).delete(); return res.json({ ok: true }); }
        if (action === "app_set" && req.method === "POST") {
          const client_id = String(body.client_id || "").trim(), client_secret = String(body.client_secret || "").trim();
          if (!client_id) return res.status(400).json({ error: "Falta el Client ID" });
          const prev = await db.collection("shopify_apps").doc(shop).get();
          const data = { client_id, nota: String(body.nota || "").slice(0, 120), updatedAt: new Date().toISOString(), by: au.uid };
          if (client_secret) data.client_secret = client_secret; else if (!prev.exists || !prev.data().client_secret) return res.status(400).json({ error: "Falta el Client Secret" });
          await db.collection("shopify_apps").doc(shop).set(data, { merge: true });
          return res.json({ ok: true, shop });
        }
      }
      // Tarifas Andreani en el checkout (CarrierService)
      if (action === "carrier_status" && req.method === "GET") return shopifyCarrierStatus(req, res, db);
      if (action === "carrier_enable" && req.method === "POST") return shopifyCarrierEnable(req, res, db);
      if (action === "carrier_disable" && req.method === "POST") return shopifyCarrierDisable(req, res, db);
      if (action === "carrier_config" && req.method === "POST") return shopifyCarrierConfig(req, res, db);
    }

    if (platform === "tiendanube") {
      // Devuelve el `state` FIRMADO para el OAuth de TN. El frontend no puede
      // firmarlo (el secreto es del servidor), así que lo pide acá ya
      // autenticado: sin esto, el state era el uid en claro y cualquiera podía
      // completar el flujo con la cuenta de otro (CSRF de vinculación).
      if (action === "oauth_start" && req.method === "POST") {
        const uid = req.body?.uid || req.query.uid;
        if (!(await guardUid(req, res, uid))) return;
        return res.json({ state: `${uid}.${signState(uid)}` });
      }
    }

    if (platform === "tiktokads") {
      if (action === "oauth_start" && req.method === "POST") return tiktokOauthStart(req, res, db);
      if (action === "status" && req.method === "GET") return tiktokStatus(req, res, db);
      if (action === "set_advertiser" && req.method === "POST") return tiktokSetAdvertiser(req, res, db);
      if (action === "disconnect" && req.method === "POST") return tiktokDisconnect(req, res, db);
    }

    if (platform === "googledrive") {
      if (action === "oauth_start" && req.method === "POST") return gdriveOauthStart(req, res, db);
      if (action === "status" && req.method === "GET") return gdriveStatus(req, res, db);
      if (action === "token" && req.method === "GET") return gdriveToken(req, res, db);
      if (action === "folder_create" && req.method === "POST") return gdriveFolderCreate(req, res, db);
      if (action === "parent_create" && req.method === "POST") return gdriveParentCreate(req, res, db);
      if (action === "disconnect" && req.method === "POST") return gdriveDisconnect(req, res, db);
    }

    if (platform === "recurrentes") {
      if (action === "oauth_start" && req.method === "POST") return recurrentesStart(req, res, db);
      if (action === "link" && req.method === "POST") return recurrentesLink(req, res, db);
      if (action === "status" && req.method === "GET") return recurrentesStatus(req, res, db);
      if (action === "disconnect" && req.method === "POST") return recurrentesDisconnect(req, res, db);
    }

    if (platform === "mercadolibre") {
      if (action === "oauth_start" && req.method === "POST") return mercadolibreOauthStart(req, res, db);
      if (action === "callback" && req.method === "GET") return mercadolibreOauthCallback(req, res, db);
      if (action === "disconnect" && req.method === "POST") return mercadolibreDisconnect(req, res, db);
      if (action === "mp_probe" && req.method === "GET") return mpProbe(req, res, db);
      if (action === "reclamos_sync" && (req.method === "POST" || req.method === "GET")) return reclamosSync(req, res, db);
      if (action === "reclamo_thread" && req.method === "GET") return reclamoThread(req, res, db);
      if (action === "reclamo_reply" && req.method === "POST") return reclamoReply(req, res, db);
      if (action === "mlads_probe" && req.method === "GET") return mlAdsProbe(req, res, db);
      if (action === "mlship_probe" && req.method === "GET") return mlShipProbe(req, res, db);
    }

    return res.status(501).json({
      error: `Acción no implementada: platform=${platform} action=${action}`,
      design: "Ver api/integrations/README.md",
    });
  } catch (e) {
    console.error("[integrations]", e.message);
    return res.status(500).json({ error: e.message });
  }
}
