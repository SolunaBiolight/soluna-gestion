// ─── Motor de reglas de escala de Meta (determinístico, sin IA) ───
// Las reglas son JSON estructurado (ver ESQUEMA) que escribe el asistente de IA del usuario por MCP
// (reglas_crear / reglas_editar). Este motor las corre cada 15 min (:00 :15 :30 :45) sobre todas las
// campañas y conjuntos ACTIVOS de las cuentas publicitarias, con gasto de Meta y ventas reales de
// Impultienda (UTM), y actúa en Meta. Mismos datos → mismo resultado.
//
// Firestore (users/{uid}/…):
//   meta_escala/cfg               {activo, simular}  (llaves globales)
//   meta_escala_reglas/{id}       {regla (JSON validado), texto_original, version, creada_por, creada, actualizada}
//   meta_escala_estado/{nodo}     estado por campaña/conjunto (piso, puesto, subidas/bajadas del día, porRegla)
//   meta_escala_log/{auto}        cada acción (o simulación) con regla, métricas usadas, cálculo y números
//   meta_escala_vueltas/{iso}     cada vuelta de 15 min: ok, saltada (motivo) o con errores
//   meta_escala_resumen/{día}     resumen de las 21:30 (hora Argentina)
// system/meta_escala {uids:{uid:true}}: tiendas con reglas activas (las que recorre el cron).
//
// Lo manual manda: un presupuesto o tope cambiado a mano pasa a ser el nuevo punto de partida y piso; el
// motor nunca activa nada (solo lee ACTIVOS). Si en una vuelta falla cualquier lectura, no toca nada.

import { utcDeLocal, zonaDe, fxPorUsd, aUsd, atribuirUtm, armarTiendas, leerIndiceUtm, construirIndiceUtm, paisDeUtm, tzValida } from "./impultienda.js";

const META_V = "v23.0";
const ART = "America/Argentina/Buenos_Aires";
const CAPS = ["COST_CAP", "LOWEST_COST_WITH_BID_CAP"];

// Zona horaria por país (código de 2 letras de la tienda o del nombre de la campaña).
export const PAIS_TZ = {
  AR: "America/Argentina/Buenos_Aires", UY: "America/Montevideo", CL: "America/Santiago", PE: "America/Lima", CO: "America/Bogota", MX: "America/Mexico_City",
  BR: "America/Sao_Paulo", PY: "America/Asuncion", BO: "America/La_Paz", EC: "America/Guayaquil", VE: "America/Caracas", US: "America/New_York", CA: "America/Toronto",
  ES: "Europe/Madrid", PT: "Europe/Lisbon", IT: "Europe/Rome", FR: "Europe/Paris", DE: "Europe/Berlin", AT: "Europe/Vienna", CH: "Europe/Zurich", BE: "Europe/Brussels",
  NL: "Europe/Amsterdam", UK: "Europe/London", GB: "Europe/London", IE: "Europe/Dublin", PL: "Europe/Warsaw", CZ: "Europe/Prague", SK: "Europe/Bratislava", HU: "Europe/Budapest",
  RO: "Europe/Bucharest", MD: "Europe/Chisinau", BG: "Europe/Sofia", GR: "Europe/Athens", TR: "Europe/Istanbul", HR: "Europe/Zagreb", SI: "Europe/Ljubljana", RS: "Europe/Belgrade",
  SE: "Europe/Stockholm", NO: "Europe/Oslo", DK: "Europe/Copenhagen", FI: "Europe/Helsinki", LT: "Europe/Vilnius", LV: "Europe/Riga", EE: "Europe/Tallinn", UA: "Europe/Kyiv",
  ZA: "Africa/Johannesburg", NG: "Africa/Lagos", KE: "Africa/Nairobi", EG: "Africa/Cairo", MA: "Africa/Casablanca", AE: "Asia/Dubai", SA: "Asia/Riyadh", IL: "Asia/Jerusalem",
  IN: "Asia/Kolkata", PH: "Asia/Manila", ID: "Asia/Jakarta", MY: "Asia/Kuala_Lumpur", SG: "Asia/Singapore", TH: "Asia/Bangkok", VN: "Asia/Ho_Chi_Minh", JP: "Asia/Tokyo", AU: "Australia/Sydney", NZ: "Pacific/Auckland",
};
export const hoyEn = (tz, ms = Date.now()) => new Intl.DateTimeFormat("en-CA", { timeZone: tz }).format(new Date(ms));
const sumaDias = (ymd, n) => new Date(Date.parse(ymd + "T00:00:00Z") + n * 86400000).toISOString().slice(0, 10);
const minutosLocal = (ms, tz) => { const p = new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", hour: "2-digit", minute: "2-digit" }).formatToParts(new Date(ms)); const g = k => parseInt(p.find(x => x.type === k).value, 10); return g("hour") * 60 + g("minute"); };
const hhmm = (m) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
const aMin = (s, def) => { const m = /^(\d{1,2}):(\d{2})$/.exec(String(s || "").trim()); return m ? Math.min(1440, parseInt(m[1]) * 60 + parseInt(m[2])) : def; };
const num = (v, def) => { const n = Number(v); return isFinite(n) ? n : def; };
const r2 = (v) => Math.round((Number(v) || 0) * 100) / 100;
const sinTilde = (s) => String(s || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().trim();
const comodin = (p) => new RegExp("^" + p.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*") + "$", "i");
const nrm = (x) => String(x || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
const primeraPalabra = (x) => nrm(x).split(" ")[0] || "";
const esIdMeta = (v) => /^\d{10,}$/.test(String(v || "").trim());
// Pagos iniciados (initiate_checkout del píxel): se toma UNA fuente para no contar doble.
const IC_TIPOS = ["omni_initiated_checkout", "offsite_conversion.fb_pixel_initiate_checkout", "initiate_checkout"];
const pagosIni = (acts) => { for (const t of IC_TIPOS) { const a = (acts || []).find(x => x.action_type === t); if (a) return parseFloat(a.value) || 0; } return 0; };
const host = (u) => String(u || "").toLowerCase().replace(/^[a-z]+:\/\//, "").replace(/[/?#].*$/, "").replace(/:\d+$/, "").replace(/^www\./, "");

// ── Esquema de una regla (JSON estructurado, sin IA) ──
// Una regla = alcance (a qué objetos) + horario + condiciones (métricas en ventanas de tiempo) + acción + límites.
// El motor es determinístico: con los mismos datos da el mismo resultado.
export const ESQUEMA = {
  metricas: ["gasto", "ventas", "revenue", "roas", "cpa", "cpa_ref", "gasto_en_cpa", "presupuesto", "puja", "edad_horas", "subidas_hoy", "bajadas_hoy", "bajadas_total", "acciones_hoy", "acciones_total", "adsets_nuevos_hoy", "hora_local",
    "pagos_iniciados", "costo_por_pago_iniciado", "clics_unicos", "cpc_unico", "ctr_link", "cpm"],
  metricas_meta: {
    pagos_iniciados: "initiate_checkout del píxel de Meta (una sola fuente: omni → píxel → genérico)",
    costo_por_pago_iniciado: "gasto / pagos_iniciados (USD)",
    clics_unicos: "clics únicos en el enlace (unique_inline_link_clicks). Solo en ventanas por día (ultimos_dias:N, vida): Meta no los da por hora; en ventanas por hora la condición da falsa. En ultimos_dias:N es la suma diaria (aproximada); en 'vida' es el número exacto de Meta",
    cpc_unico: "gasto / clics_unicos (USD; mismas ventanas que clics_unicos)",
    ctr_link: "clics en el enlace / impresiones × 100 (%)",
    cpm: "gasto / impresiones × 1000 (USD)",
  },
  ventanas: ["hoy_local", "ultimas_h:N", "ultimas_min:N", "desde_ultima_vuelta", "desde_ultima_accion", "ultimos_dias:N", "vida"],
  ventana_vida: "desde que se creó el objeto (campaña, conjunto o anuncio). Gasto y métricas de Meta: total de Meta (date_preset maximum). Ventas: las de Impultienda hasta 60 días atrás.",
  ops: [">=", ">", "<=", "<", "==", "!="],
  acciones: ["presupuesto_pct", "presupuesto_monto", "puja_pct", "puja_monto", "pausar"],
  niveles: ["campana_cbo", "adset_abo", "adset_puja", "campana", "adset", "anuncio"],
  nivel_anuncio: "Anuncios ACTIVOS (dentro de campañas y conjuntos activos). Única acción: pausar. Ventas por anuncio = utm_content con el id del anuncio ({{ad.id}}) o su nombre (completo, o la primera palabra si es única dentro de la campaña).",
  limites_extra: { no_ultimo_activo: "true: nunca pausa el último anuncio activo de un conjunto; solo deja un aviso en el registro", min_edad_horas: "también para anuncios (horas desde que se creó)" },
  valores_especiales: ["cpa", "front_ticket"],
  multiplicar_por: ["adsets_nuevos_hoy"],
  estrategias: ["LOWEST_COST", "BID_CAP", "COST_CAP", "MIN_ROAS"],
  ejemplo: {
    nombre: "Subida por ROAS", prioridad: 10, activa: true,
    alcance: { cuentas: ["DIG1"], tipo: ["CBO"], excluir_nombre_contiene: ["[MANUAL]"] },
    horario: { zona: "pais_tienda", desde: "06:00", hasta: "21:00", excluir_ventanas_arg: [["03:00", "04:30"]] },
    condiciones: { y: [{ metrica: "roas", ventana: "desde_ultima_accion", op: ">=", valor: 1.9 }, { metrica: "ventas", ventana: "desde_ultima_accion", op: ">=", valor: 2 }] },
    accion: { tipo: "presupuesto_pct", valor: 15, nivel: "campana_cbo" },
    limites: { espera_min_misma_accion: 120, piso: "presupuesto_inicial", max_por_dia: 6, min_edad_horas: 24 },
  },
};
// Plantillas sugeridas (desactivadas): cada cliente define X / Y y las activa.
export const PLANTILLAS = [
  { nombre: "Poda sin pagos iniciados", prioridad: 5, activa: false, alcance: {}, horario: { zona: "pais_tienda", desde: "00:00", hasta: "24:00" },
    condiciones: { y: [{ metrica: "gasto", ventana: "vida", op: ">=", valor: 15 }, { metrica: "pagos_iniciados", ventana: "vida", op: "==", valor: 0 }] },
    accion: { tipo: "pausar", nivel: "anuncio" }, limites: { min_edad_horas: 24, no_ultimo_activo: true, una_vez_por_objeto: true }, _nota: "X = gasto de vida (15 USD de ejemplo): cambialo antes de activarla" },
  { nombre: "Poda sin ventas", prioridad: 6, activa: false, alcance: {}, horario: { zona: "pais_tienda", desde: "00:00", hasta: "24:00" },
    condiciones: { y: [{ metrica: "gasto", ventana: "vida", op: ">=", valor: 40 }, { metrica: "ventas", ventana: "vida", op: "==", valor: 0 }] },
    accion: { tipo: "pausar", nivel: "anuncio" }, limites: { min_edad_horas: 24, no_ultimo_activo: true, una_vez_por_objeto: true }, _nota: "Y = gasto de vida (40 USD de ejemplo): cambialo antes de activarla" },
];
// Reglas base que carga la pantalla con un clic (orden = prioridad: cortar → bajar → subir). Todo en USD.
export const REGLAS_BASE = [
  { nombre: "Cortar: gasta y no vende", prioridad: 10, activa: true, alcance: { tipo: ["CBO"] }, horario: { zona: "pais_tienda", desde: "00:00", hasta: "24:00" },
    condiciones: { y: [{ metrica: "gasto", ventana: "hoy_local", op: ">=", valor: 40 }, { metrica: "ventas", ventana: "hoy_local", op: "==", valor: 0 }] },
    accion: { tipo: "pausar", nivel: "campana" }, limites: { min_edad_horas: 24, una_vez_por_objeto: true } },
  { nombre: "Bajar: ROAS flojo", prioridad: 20, activa: true, alcance: { tipo: ["CBO"] }, horario: { zona: "pais_tienda", desde: "06:00", hasta: "22:00" },
    condiciones: { y: [{ metrica: "roas", ventana: "ultimos_dias:3", op: "<", valor: 1.3 }, { metrica: "ventas", ventana: "ultimos_dias:3", op: ">=", valor: 3 }] },
    accion: { tipo: "presupuesto_pct", valor: -20, nivel: "campana_cbo" }, limites: { max_por_dia: 1, espera_min_misma_accion: 1440, min_edad_horas: 48, piso: null } },
  { nombre: "Subir: ROAS bueno", prioridad: 30, activa: true, alcance: { tipo: ["CBO"] }, horario: { zona: "pais_tienda", desde: "06:00", hasta: "22:00" },
    condiciones: { y: [{ metrica: "roas", ventana: "ultimos_dias:3", op: ">=", valor: 2 }, { metrica: "ventas", ventana: "ultimos_dias:3", op: ">=", valor: 5 }] },
    accion: { tipo: "presupuesto_pct", valor: 20, nivel: "campana_cbo" }, limites: { max_por_dia: 1, espera_min_misma_accion: 1440, min_edad_horas: 48, tope_pct_dia: 20 } },
];
const ESTRAT = { LOWEST_COST: ["LOWEST_COST_WITHOUT_CAP"], BID_CAP: ["LOWEST_COST_WITH_BID_CAP"], COST_CAP: ["COST_CAP"], MIN_ROAS: ["LOWEST_COST_WITH_MIN_ROAS"] };
const esHora = (s) => /^\d{1,2}:\d{2}$/.test(String(s || "")) && aMin(s, null) != null;
const listaStr = (v, campo, err, max = 50) => { if (v == null) return []; if (!Array.isArray(v)) { err.push(`${campo}: tiene que ser una lista`); return []; } return v.map(x => String(x ?? "").trim()).filter(Boolean).slice(0, max); };

// Valida y normaliza. Devuelve {ok, errores, regla}. Con errores, la regla NO se guarda.
export function validarRegla(x) {
  const err = [];
  if (!x || typeof x !== "object" || Array.isArray(x)) return { ok: false, errores: ["la regla tiene que ser un objeto JSON"], regla: null };
  const r = {};
  r.nombre = String(x.nombre || "").trim().slice(0, 80); if (!r.nombre) err.push("nombre: obligatorio");
  r.prioridad = Number.isInteger(x.prioridad) ? x.prioridad : x.prioridad == null ? 100 : (err.push("prioridad: tiene que ser un entero"), 100);
  r.activa = x.activa !== false;
  // Alcance
  const a = x.alcance == null ? {} : x.alcance;
  if (typeof a !== "object" || Array.isArray(a)) err.push("alcance: tiene que ser un objeto");
  r.alcance = {
    cuentas: listaStr(a.cuentas, "alcance.cuentas", err), excluir_cuentas: listaStr(a.excluir_cuentas, "alcance.excluir_cuentas", err),
    paises_tienda: listaStr(a.paises_tienda, "alcance.paises_tienda", err).map(s => s.toUpperCase()),
    tipo: listaStr(a.tipo, "alcance.tipo", err).map(s => s.toUpperCase()), estrategia_puja: listaStr(a.estrategia_puja, "alcance.estrategia_puja", err).map(s => s.toUpperCase()),
    campanas: listaStr(a.campanas, "alcance.campanas", err), nombre_contiene: listaStr(a.nombre_contiene, "alcance.nombre_contiene", err),
    excluir_nombre_contiene: a.excluir_nombre_contiene === undefined ? ["[MANUAL]"] : listaStr(a.excluir_nombre_contiene, "alcance.excluir_nombre_contiene", err),
    pixeles: listaStr(a.pixeles, "alcance.pixeles", err), fanpages: listaStr(a.fanpages, "alcance.fanpages", err), dominios: listaStr(a.dominios, "alcance.dominios", err), links: listaStr(a.links, "alcance.links", err),
  };
  for (const t of r.alcance.tipo) if (!["CBO", "ABO"].includes(t)) err.push(`alcance.tipo: "${t}" no es CBO ni ABO`);
  for (const t of r.alcance.estrategia_puja) if (!ESTRAT[t]) err.push(`alcance.estrategia_puja: "${t}" no es una de ${Object.keys(ESTRAT).join(", ")}`);
  for (const p of r.alcance.paises_tienda) if (!/^[A-Z]{2}$/.test(p)) err.push(`alcance.paises_tienda: "${p}" no es un código ISO de 2 letras`);
  // Horario
  const h = x.horario == null ? {} : x.horario;
  if (typeof h !== "object" || Array.isArray(h)) err.push("horario: tiene que ser un objeto");
  r.horario = { zona: h.zona == null ? "pais_tienda" : String(h.zona), desde: h.desde == null ? "00:00" : String(h.desde), hasta: h.hasta == null ? "24:00" : String(h.hasta), excluir_ventanas_arg: [] };
  if (!["pais_tienda", "cuenta"].includes(r.horario.zona) && !tzValida(r.horario.zona)) err.push(`horario.zona: "${r.horario.zona}" no es pais_tienda, cuenta ni una zona IANA válida`);
  if (!esHora(r.horario.desde)) err.push(`horario.desde: "${r.horario.desde}" no es HH:MM`);
  if (!esHora(r.horario.hasta)) err.push(`horario.hasta: "${r.horario.hasta}" no es HH:MM`);
  if (h.excluir_ventanas_arg != null) {
    if (!Array.isArray(h.excluir_ventanas_arg)) err.push("horario.excluir_ventanas_arg: tiene que ser una lista de [desde, hasta]");
    else for (const v of h.excluir_ventanas_arg) { if (!Array.isArray(v) || v.length !== 2 || !esHora(v[0]) || !esHora(v[1])) err.push(`horario.excluir_ventanas_arg: ${JSON.stringify(v)} no es ["HH:MM","HH:MM"]`); else r.horario.excluir_ventanas_arg.push([String(v[0]), String(v[1])]); }
  }
  // Condiciones
  const hoja = (c, ruta) => {
    const o = {};
    o.metrica = String(c.metrica || ""); if (!ESQUEMA.metricas.includes(o.metrica)) err.push(`${ruta}.metrica: "${o.metrica}" no es una de ${ESQUEMA.metricas.join(", ")}`);
    o.ventana = c.ventana == null ? "hoy_local" : String(c.ventana);
    if (!/^(hoy_local|vida|desde_ultima_vuelta|desde_ultima_accion|ultimas_h:\d+|ultimas_min:\d+|ultimos_dias:\d+)$/.test(o.ventana)) err.push(`${ruta}.ventana: "${o.ventana}" no es una de ${ESQUEMA.ventanas.join(", ")}`);
    o.op = String(c.op || ""); if (!ESQUEMA.ops.includes(o.op)) err.push(`${ruta}.op: "${o.op}" no es uno de ${ESQUEMA.ops.join(" ")}`);
    if (o.metrica === "hora_local" && esHora(c.valor)) o.valor = aMin(c.valor, 0);
    else { o.valor = Number(c.valor); if (!isFinite(o.valor)) err.push(`${ruta}.valor: "${c.valor}" no es un número`); }
    return o;
  };
  const arbol = (c, ruta, prof = 0) => {
    if (!c || typeof c !== "object" || Array.isArray(c)) { err.push(`${ruta}: tiene que ser {y:[…]}, {o:[…]}, {no:…} o {metrica, ventana, op, valor}`); return null; }
    if (prof > 6) { err.push(`${ruta}: demasiado anidado`); return null; }
    for (const k of ["y", "o"]) if (c[k] !== undefined) { if (!Array.isArray(c[k]) || !c[k].length) { err.push(`${ruta}.${k}: tiene que ser una lista con al menos una condición`); return null; } return { [k]: c[k].map((s, i) => arbol(s, `${ruta}.${k}[${i}]`, prof + 1)).filter(Boolean) }; }
    if (c.no !== undefined) return { no: arbol(c.no, `${ruta}.no`, prof + 1) };
    return hoja(c, ruta);
  };
  r.condiciones = x.condiciones == null ? null : arbol(x.condiciones, "condiciones");
  // Acción
  const ac = x.accion;
  if (!ac || typeof ac !== "object") { err.push("accion: obligatoria {tipo, valor, nivel}"); r.accion = { tipo: "", nivel: "" }; }
  else {
    r.accion = { tipo: String(ac.tipo || ""), nivel: String(ac.nivel || ""), valor: ac.valor, multiplicar_por: ac.multiplicar_por == null ? null : String(ac.multiplicar_por) };
    if (!ESQUEMA.acciones.includes(r.accion.tipo)) err.push(`accion.tipo: "${r.accion.tipo}" no es uno de ${ESQUEMA.acciones.join(", ")}`);
    if (!ESQUEMA.niveles.includes(r.accion.nivel)) err.push(`accion.nivel: "${r.accion.nivel}" no es uno de ${ESQUEMA.niveles.join(", ")}`);
    if (r.accion.tipo !== "pausar") {
      if (ESQUEMA.valores_especiales.includes(r.accion.valor)) { if (!r.accion.tipo.endsWith("_monto")) err.push(`accion.valor: "${r.accion.valor}" solo vale con presupuesto_monto o puja_monto`); }
      else { r.accion.valor = Number(ac.valor); if (!isFinite(r.accion.valor) || r.accion.valor === 0) err.push(`accion.valor: "${ac.valor}" no es un número distinto de 0 (ni "cpa" / "front_ticket")`); }
      if (r.accion.tipo.endsWith("_pct") && Math.abs(Number(r.accion.valor)) > 100) err.push("accion.valor: un porcentaje va entre -100 y 100");
    }
    if (r.accion.multiplicar_por && !ESQUEMA.multiplicar_por.includes(r.accion.multiplicar_por)) err.push(`accion.multiplicar_por: "${r.accion.multiplicar_por}" no es uno de ${ESQUEMA.multiplicar_por.join(", ")}`);
    if (r.accion.tipo.startsWith("presupuesto") && !["campana_cbo", "adset_abo"].includes(r.accion.nivel)) err.push("accion.nivel: una acción de presupuesto va en campana_cbo o adset_abo");
    if (r.accion.tipo.startsWith("puja") && r.accion.nivel !== "adset_puja") err.push("accion.nivel: una acción de puja va en adset_puja");
    if (r.accion.nivel === "anuncio" && r.accion.tipo !== "pausar") err.push("accion.nivel: a nivel anuncio la única acción es pausar");
  }
  // Límites
  const l = x.limites == null ? {} : x.limites;
  if (typeof l !== "object" || Array.isArray(l)) err.push("limites: tiene que ser un objeto");
  const ent = (v, campo, def) => { if (v == null) return def; const n = Number(v); if (!isFinite(n) || n < 0) { err.push(`limites.${campo}: "${v}" no es un número ≥ 0`); return def; } return n; };
  r.limites = {
    espera_min_misma_accion: ent(l.espera_min_misma_accion, "espera_min_misma_accion", 0), max_por_dia: ent(l.max_por_dia, "max_por_dia", 0),
    una_vez_por_objeto: !!l.una_vez_por_objeto, no_ultimo_activo: !!l.no_ultimo_activo, min_edad_horas: ent(l.min_edad_horas, "min_edad_horas", 24), tope_pct_dia: ent(l.tope_pct_dia, "tope_pct_dia", 0),
    piso: l.piso === undefined ? "presupuesto_inicial" : l.piso === null ? null : l.piso === "presupuesto_inicial" ? l.piso : (isFinite(Number(l.piso)) ? Number(l.piso) : (err.push(`limites.piso: "${l.piso}" no es "presupuesto_inicial", un monto en USD ni null`), "presupuesto_inicial")),
    congelar_si: l.congelar_si == null ? null : hoja(l.congelar_si, "limites.congelar_si"),
  };
  return { ok: !err.length, errores: err, regla: err.length ? null : r };
}

// Texto legible de una regla (lo que muestra la pantalla y el MCP).
const VENT_TXT = (v) => v === "vida" ? "de vida" : v === "hoy_local" ? "hoy (hora local)" : v === "desde_ultima_vuelta" ? "últimos 15 min" : v === "desde_ultima_accion" ? "desde la última acción de esta regla" : v.startsWith("ultimas_h:") ? `últimas ${v.slice(10)} h` : v.startsWith("ultimas_min:") ? `últimos ${v.slice(12)} min` : v.startsWith("ultimos_dias:") ? `últimos ${v.slice(13)} días` : v;
const NIVEL_TXT = { campana_cbo: "campaña CBO", adset_abo: "conjunto ABO", adset_puja: "conjunto con bid/cost cap", campana: "campaña", adset: "conjunto", anuncio: "anuncio" };
const condTxt = (c) => !c ? "siempre" : c.y ? c.y.map(s => s.o ? `(${condTxt(s)})` : condTxt(s)).join(" Y ") : c.o ? c.o.map(s => s.y ? `(${condTxt(s)})` : condTxt(s)).join(" O ") : c.no ? `NO (${condTxt(c.no)})` : `${c.metrica} (${VENT_TXT(c.ventana)}) ${c.op} ${c.metrica === "hora_local" ? hhmm(c.valor) : c.valor}`;
export function textoRegla(r) {
  const a = r.alcance || {}, al = [];
  if (a.cuentas?.length) al.push(`cuentas ${a.cuentas.join(", ")}`); if (a.excluir_cuentas?.length) al.push(`nunca en ${a.excluir_cuentas.join(", ")}`);
  if (a.paises_tienda?.length) al.push(`país de la tienda ${a.paises_tienda.join(", ")}`); if (a.tipo?.length) al.push(a.tipo.join(" o ")); if (a.estrategia_puja?.length) al.push(`puja ${a.estrategia_puja.join(" o ")}`);
  if (a.campanas?.length) al.push(`campañas ${a.campanas.join(", ")}`); if (a.nombre_contiene?.length) al.push(`nombre contiene ${a.nombre_contiene.join(" o ")}`); if (a.excluir_nombre_contiene?.length) al.push(`sin ${a.excluir_nombre_contiene.join(" ni ")} en el nombre`);
  if (a.pixeles?.length) al.push(`píxel ${a.pixeles.join(", ")}`); if (a.fanpages?.length) al.push(`fanpage ${a.fanpages.join(", ")}`); if (a.dominios?.length) al.push(`dominio ${a.dominios.join(", ")}`); if (a.links?.length) al.push(`link ${a.links.join(", ")}`);
  const h = r.horario || {}, zona = h.zona === "pais_tienda" ? "hora del país de la tienda" : h.zona === "cuenta" ? "hora de la cuenta publicitaria" : h.zona;
  const hor = `${h.desde || "00:00"}–${h.hasta || "24:00"} (${zona})${h.excluir_ventanas_arg?.length ? `, salvo ${h.excluir_ventanas_arg.map(v => `${v[0]}–${v[1]} hora Argentina`).join(" y ")}` : ""}`;
  const ac = r.accion || {}, v = ac.valor;
  const vt = v === "cpa" ? "1 CPA de referencia" : v === "front_ticket" ? "el ticket del producto principal" : typeof v === "number" ? `${v > 0 ? "+" : ""}${v}${ac.tipo.endsWith("_pct") ? " %" : " USD"}` : "";
  const acc = ac.tipo === "pausar" ? "pausar" : `${ac.tipo.startsWith("puja") ? "tope de puja" : "presupuesto"} ${vt}${ac.multiplicar_por ? ` por cada ${ac.multiplicar_por.replace(/_/g, " ")}` : ""}`;
  const l = r.limites || {}, lim = [];
  if (l.espera_min_misma_accion) lim.push(`esperar ${l.espera_min_misma_accion} min entre acciones`); if (l.max_por_dia) lim.push(`máximo ${l.max_por_dia} por día`); if (l.una_vez_por_objeto) lim.push("una sola vez por objeto"); if (l.no_ultimo_activo) lim.push("nunca el último anuncio activo del conjunto");
  if (ac.tipo?.startsWith("presupuesto")) lim.push(l.piso === "presupuesto_inicial" ? "nunca debajo del presupuesto inicial (o del último puesto a mano)" : l.piso == null ? "sin piso" : `piso ${l.piso} USD`);
  if (l.tope_pct_dia) lim.push(`tope +${l.tope_pct_dia} % sobre el piso`); if (l.min_edad_horas) lim.push(`solo con ≥ ${l.min_edad_horas} h desde que arrancó`); if (l.congelar_si) lim.push(`se congela el resto del día si ${condTxt(l.congelar_si)}`);
  return `[prioridad ${r.prioridad}] ${r.nombre}${r.activa === false ? " (PAUSADA)" : ""} · Aplica en: ${al.length ? al.join("; ") : "todas las campañas"} · Nivel: ${NIVEL_TXT[ac.nivel] || ac.nivel} · Horario: ${hor} · SI ${condTxt(r.condiciones)} → ${acc}${lim.length ? ` · Límites: ${lim.join("; ")}` : ""}`;
}
export const LOGICA_MOTOR = [
  "Corre en Growith cada 15 min exactos (:00 :15 :30 :45). Es código determinístico, sin IA: mismos datos → mismo resultado.",
  "Primero lee TODO: cuentas publicitarias, campañas y conjuntos ACTIVOS, gasto por hora (2 días) y por día (8 días) de Meta, anuncios (fanpage, link, creativo) si alguna regla los usa, y las ventas reales de Impultienda (8 días) cruzadas por UTM. Si Meta corta una cuenta por límite de llamadas, se reintenta con espera y, si sigue, SOLO esa cuenta queda afuera de la vuelta (las demás se optimizan igual). Cualquier otro error de lectura o token, o fallar las ventas, frena la vuelta entera.",
  "Objetos: cada campaña (CBO si tiene presupuesto propio) y cada conjunto (ABO si tiene presupuesto propio; 'con puja' si tiene bid cap o cost cap). Las métricas de una campaña suman sus conjuntos.",
  "Zona horaria 'pais_tienda': la del país de la tienda donde vende la campaña (la tienda a la que lleva su link, por las ventas reales); antes de la primera venta, el código de país del nombre; si no, la zona de la cuenta. 'hoy_local' empieza a las 00:00 de esa zona.",
  "Cambios manuales: si el presupuesto (o el tope de puja) difiere del último que puso Growith, el nuevo valor pasa a ser el punto de partida y el piso. Lo pausado a mano no se reactiva (solo se leen objetos activos).",
  "Para cada objeto se prueban las reglas por prioridad (menor primero). Una regla aplica si: el objeto está en su alcance y nivel; no tiene un texto excluido en el nombre; tiene la edad mínima; es su horario (y no una ventana excluida); no está congelada ni agotada (una vez por objeto, máximo por día, espera entre acciones); y sus condiciones dan verdadero. Una métrica sin datos (p. ej. ROAS sin gasto) hace falsa la condición.",
  "La primera regla que aplica ejecuta su acción y ese objeto no recibe otra en la misma vuelta. Presupuesto: nunca debajo del piso ni arriba del tope diario; si el límite deja el valor igual, no hay acción. 'cpa' = CPA de referencia de la campaña (5 días con 3+ ventas; si no, el promedio de todas); 'front_ticket' = mediana del ticket del producto principal.",
  "Aplica en Meta (o solo registra, en simulación) y guarda cada acción con la regla, las métricas usadas, el cálculo, antes/después, hora local y zona.",
  "Nivel anuncio: se leen los anuncios ACTIVOS (sus campañas y conjuntos también lo están). Única acción: pausar. min_edad_horas cuenta desde que se creó el anuncio y excluir_nombre_contiene mira el nombre del anuncio, del conjunto y de la campaña. Con limites.no_ultimo_activo no se pausa el último anuncio activo de un conjunto: queda un aviso en el registro.",
  "Ventas por anuncio: utm_content con el id del anuncio ({{ad.id}}), o el nombre del anuncio completo, o su primera palabra (solo si identifica a UN anuncio de esa campaña). Cada acción a nivel anuncio guarda en sus datos cómo se cruzaron sus ventas (ventas_cruce) y la vuelta guarda el resumen del cruce (cruce_anuncios).",
  "Métricas de Meta en todos los niveles: pagos_iniciados (initiate_checkout del píxel), costo_por_pago_iniciado, clics_unicos y cpc_unico (solo en ventanas por día y 'vida'), ctr_link y cpm. Ventana 'vida' = desde que se creó el objeto (Meta: total de por vida; ventas: hasta 60 días).",
  "Orden dentro de cada campaña: primero sus anuncios, después sus conjuntos y al final la campaña. Si en una vuelta se pausa un anuncio, ese conjunto y su campaña NO reciben subidas de presupuesto ni de puja en esa misma vuelta (queda registrado como bloqueo).",
  "Choque de reglas: si una regla de menor prioridad también aplicaría al mismo objeto con una acción contraria (subir vs bajar, o pausar vs cambiar presupuesto), no se ejecuta: queda en el registro como 'bloqueada por conflicto' con la regla que ganó. reglas_simular muestra esos choques antes de crear la regla.",
  "Nunca se reactiva nada: el motor solo pausa, y lo pausado a mano tampoco se toca (solo se leen objetos activos).",
];

// Límite de llamadas de Meta (códigos 4/17/32/613/80000-80014) o timeout: reintenta con espera
// en vez de perder la vuelta entera (cada vuelta perdida son 15 min sin podar anuncios).
const esLimite = (e) => { const c = Number(e?.code); return [1, 2, 4, 17, 32, 341, 613].includes(c) || (c >= 80000 && c <= 80014) || /demasiadas llamadas|too many calls|request limit|rate limit|aborted|timeout|temporarily|unexpected error|please retry/i.test(String(e?.message || e)); };
const dormir = (ms) => new Promise(r => setTimeout(r, ms));
// Uso de Meta por cuenta (header x-business-use-case-usage): si una cuenta pasa el 85 % o Meta
// ya la frenó (80000-80014 / "too many calls"), NO se reintenta: la cuenta queda en pausa de lectura
// hasta que Meta diga (estimated_time_to_regain_access) y las demás siguen. Reintentar solo empeora el bloqueo.
const FRENO = new Map(); // act_id -> ts hasta el que no se le pide nada
const actDe = (url) => (String(url).match(/\/(act_\d+)\//) || [])[1] || null;
const esBloqueoCuenta = (e) => { const c = Number(e?.code), s = Number(e?.error_subcode); return (c >= 80000 && c <= 80014) || c === 17 || c === 613 || s === 2446079 || /demasiadas llamadas|too many calls/i.test(String(e?.message || e)); };
function leerUso(r, act) {
  try {
    const h = JSON.parse(r.headers.get("x-business-use-case-usage") || "{}");
    let max = 0, mins = 0;
    for (const l of Object.values(h)) for (const x of l || []) { max = Math.max(max, x.call_count || 0, x.total_cputime || 0, x.total_time || 0); mins = Math.max(mins, x.estimated_time_to_regain_access || 0); }
    if (act && (mins > 0 || max >= 85)) FRENO.set(act, Date.now() + Math.max(mins, max >= 95 ? 15 : 5) * 60000);
  } catch (_) {}
}
export function frenoMeta() { const o = {}; for (const [k, v] of FRENO) if (v > Date.now()) o[k] = new Date(v).toISOString(); return o; }
export function cargarFreno(o) { for (const [k, v] of Object.entries(o || {})) { const t = Date.parse(v); if (t > Date.now()) FRENO.set(k, Math.max(FRENO.get(k) || 0, t)); } }
async function metaFetchJ(url) {
  const act = actDe(url);
  const frenada = () => { const err = new Error(`Meta frenó la lectura de ${act} por exceso de llamadas: se retoma ${new Date(FRENO.get(act)).toISOString().slice(11, 16)} UTC`); err.limite = true; return err; };
  if (act && (FRENO.get(act) || 0) > Date.now()) throw frenada();
  let ultimo;
  for (let i = 0; i < 3; i++) {
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(25000) });
      leerUso(r, act);
      const j = await r.json().catch(() => ({}));
      if (!j.error) return j;
      ultimo = j.error;
      if (esBloqueoCuenta(j.error)) { if (act) { leerUso(r, act); if (!((FRENO.get(act) || 0) > Date.now())) FRENO.set(act, Date.now() + 10 * 60000); } break; }
      if (!esLimite(j.error)) break;
    } catch (e) { ultimo = e; if (!esLimite(e)) break; }
    if (i < 2) await dormir([2000, 5000][i] * (1 + Math.random() * 0.5));
  }
  const err = new Error(ultimo?.error_user_msg || ultimo?.message || "error de Meta"); err.limite = esLimite(ultimo); throw err;
}
async function metaGet(path, params, tok) {
  const u = new URL(`https://graph.facebook.com/${META_V}/${path}`);
  for (const [k, v] of Object.entries(params || {})) u.searchParams.set(k, v);
  u.searchParams.set("access_token", tok);
  return metaFetchJ(u.toString());
}
async function metaTodo(path, params, tok, max = 20) {
  let j = await metaGet(path, params, tok); const out = [...(j.data || [])];
  for (let i = 0; j.paging?.next && i < max; i++) {
    j = await metaFetchJ(j.paging.next);
    out.push(...(j.data || []));
  }
  return out;
}
async function metaPost(id, body, tok) {
  let ultimo;
  for (let i = 0; i < 3; i++) {
    try {
      const r = await fetch(`https://graph.facebook.com/${META_V}/${id}`, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ ...body, access_token: tok }).toString(), signal: AbortSignal.timeout(25000) });
      const j = await r.json().catch(() => ({}));
      if (!j.error) return j;
      ultimo = j.error; if (!esLimite(j.error)) break;
    } catch (e) { ultimo = e; if (!esLimite(e)) break; }
    if (i < 2) await dormir([3000, 8000][i]);
  }
  throw new Error(ultimo?.error_user_msg || ultimo?.message || "error de Meta");
}
async function tieneEdicion(db, uid, a) {
  const p = a.permiso_edicion;
  if (p && Date.now() - (p.ts || 0) < 6 * 3600000) return !!p.ok;
  let ok = false;
  try { ok = (await metaGet("me/permissions", {}, a.access_token)).data?.some(x => x.permission === "ads_management" && x.status === "granted") || false; } catch (_) { return !!p?.ok; }
  db.collection("users").doc(uid).collection("meta_accounts").doc(String(a.id)).set({ permiso_edicion: { ok, ts: Date.now() } }, { merge: true }).catch(() => {});
  return ok;
}

// Cuentas publicitarias a recorrer (las elegidas en Growith, o la de cada conexión) con un
// token que las ve y, para escribir, uno con ads_management que también las vea.
async function cuentasDe(db, uid, elegidas) {
  const snap = await db.collection("users").doc(uid).collection("meta_accounts").get();
  const vistos = new Set();
  const tokens = snap.docs.map(d => ({ id: d.id, ...d.data() })).filter(a => a.access_token && !a.demo && !vistos.has(a.access_token) && vistos.add(a.access_token));
  const cuentas = {}; const errores = [];
  for (const t of tokens) {
    const edita = await tieneEdicion(db, uid, t);
    let lista = [];
    try { lista = (await metaTodo("me/adaccounts", { fields: "account_id,name,currency,timezone_name", limit: "200" }, t.access_token, 3)).map(c => ({ id: "act_" + c.account_id, nombre: c.name, moneda: c.currency, tz: c.timezone_name })); }
    catch (e) { errores.push(`${t.user_name || t.id}: ${e.message}`); continue; }
    for (const c of lista) {
      if (elegidas.length ? !elegidas.includes(c.id) : c.id !== t.ad_account_id) continue;
      const x = cuentas[c.id] || (cuentas[c.id] = { ...c, tokLee: t.access_token, tokEdita: null });
      if (edita && !x.tokEdita) x.tokEdita = t.access_token;
    }
  }
  return { cuentas: Object.values(cuentas), errores };
}

// ── Ventas reales de los últimos días, una por una (para cualquier ventana) ──
async function ventasRecientes(db, uid, cfg, dias) {
  const desdeMs = Date.now() - dias * 86400000;
  let idx = await leerIndiceUtm(db, uid);
  if (!idx || Date.now() - (idx.ts0 || idx.ts || 0) > 3 * 3600000) { idx = await construirIndiceUtm(db, uid, Math.max(60, idx?.dias || 0)); await db.collection("users").doc(uid).collection("impultienda_cfg").doc("utm_idx").set({ ts0: idx.ts }, { merge: true }).catch(() => {}); }
  else if (Date.now() - (idx.ts || 0) > 5 * 60000) idx = await construirIndiceUtm(db, uid, 2, idx);
  const snap = await db.collection("users").doc(uid).collection("impultienda_orders").where("actualizado", ">=", new Date(desdeMs - 2 * 86400000).toISOString()).get();
  const todas = snap.docs.map(d => d.data());
  const delWebhook = new Set(todas.filter(o => !o.importado && o.orden != null).map(o => String(o.orden)));
  const ordenes = todas.filter(o => !o.importado || !delWebhook.has(String(o.orden)));
  const tiendas = armarTiendas(cfg, ordenes);
  const fx = await fxPorUsd();
  const atr = {};
  for (const o of ordenes) if (!o.post_compra) atr[o.order_id] = atribuirUtm(o.utm, idx);
  const ventas = [];
  let ultima = null;
  for (const o of ordenes) {
    const t = Date.parse(o.ev_approved || "");
    if (!isFinite(t) || t < desdeMs) continue;
    if (!ultima || t > ultima) ultima = t;
    const x = o.post_compra ? (atr[o.orden_original] || atribuirUtm(o.utm, idx)) : atr[o.order_id];
    const it = o.post_compra ? null : ((o.items || []).find(i => !/bump|upsell|downsell/i.test(String(i.tipo || ""))) || (o.items || [])[0]);
    const ucont = (() => { for (const [k, v] of Object.entries(o.utm || {})) if (String(k).toLowerCase() === "utm_content" && v) return String(v).trim(); return null; })();
    ventas.push({ t, usd: aUsd(Number(o.total) || 0, o.moneda, fx) ?? 0, n: o.post_compra ? 0 : 1, c: x?.c || null, s: x?.s || null, a: x?.a || null, uc: ucont, tienda: o.store_id || null, pais: paisDeUtm(o.utm) || null,
      tk: it ? aUsd((Number(it.precio) || 0) * (Number(it.cant) || 1), o.moneda, fx) : null });
  }
  return { ventas, tiendas, ultima, fx };
}

export async function esDigital(db, uid) {
  const u = (await db.collection("users").doc(uid).get()).data() || {};
  return (u.stores || []).some(s => s?.type === "impultienda");
}

// ── El motor ──


// ── Reglas guardadas ──
export async function leerReglas(db, uid) {
  const snap = await db.collection("users").doc(uid).collection("meta_escala_reglas").get();
  return snap.docs.map(d => ({ id: d.id, ...(d.data().regla || {}), texto_original: d.data().texto_original || null, version: d.data().version || 1, creada_por: d.data().creada_por || null, creada: d.data().creada || null, actualizada: d.data().actualizada || null }))
    .filter(r => r.nombre && r.accion).sort((a, b) => a.prioridad - b.prioridad || a.nombre.localeCompare(b.nombre));
}
// Índice del cron: la tienda corre si está activa y tiene al menos una regla activa.
export async function actualizarIndice(db, uid) {
  const cfg = (await db.collection("users").doc(uid).collection("meta_escala").doc("cfg").get()).data() || {};
  const reglas = await leerReglas(db, uid);
  const corre = cfg.activo !== false && reglas.some(r => r.activa !== false);
  await db.collection("system").doc("meta_escala").set({ uids: { [uid]: corre } }, { merge: true });
  return corre;
}

// ── El motor ──
// prueba: simula y no guarda nada (ni estado, ni registro, ni vuelta): devuelve lo que haría y por qué.
// reglasOverride: evaluar solo estas reglas (reglas_simular).
// Tiendas donde Growith (motor de reglas, reglas viejas y Claude por MCP) NO toca Meta: solo lee.
// Pedido de Thiago (28-dic): la de Rocío la maneja ella; nada automático ahí.
export const META_SOLO_LECTURA = new Set(["t_mvmq3ywrzw3ykh"]);
export async function metaSoloLectura(db, uid) {
  if (META_SOLO_LECTURA.has(uid)) return true;
  try { return !!(await db.collection("users").doc(uid).get()).data()?.metaSoloLectura; } catch (_) { return false; }
}
export async function correrReglas(db, uid, { ahora = Date.now(), forzar = false, prueba = false, reglasOverride = null } = {}) {
  const uRef = db.collection("users").doc(uid);
  const cfgDoc = (await uRef.collection("meta_escala").doc("cfg").get()).data() || {};
  const vueltaId = new Date(ahora).toISOString().slice(0, 16);
  const vRef = uRef.collection("meta_escala_vueltas").doc(vueltaId);
  const simular = prueba || !!cfgDoc.simular;
  const vuelta = { ts: new Date(ahora).toISOString(), simular, evaluadas: 0, cambios: 0, errores: [], saltada: null };
  cargarFreno(cfgDoc.freno_meta);
  const cerrar = async () => { vuelta.evaluadas = (vuelta.campanas || []).length; const fr = frenoMeta(); if (Object.keys(fr).length) vuelta.freno_meta = fr; if (!prueba) { await vRef.set(vuelta).catch(() => {}); await uRef.collection("meta_escala").doc("cfg").set({ freno_meta: fr }, { merge: true }).catch(() => {}); } return vuelta; };
  if (cfgDoc.activo === false && !forzar) { vuelta.saltada = "reglas apagadas"; return vuelta; }
  if (await metaSoloLectura(db, uid)) { vuelta.saltada = "tienda en solo lectura: Growith no toca Meta acá"; return vuelta; }
  const reglas = (reglasOverride || await leerReglas(db, uid)).filter(r => r.activa !== false);
  if (!reglas.length) { vuelta.saltada = "sin reglas activas"; return cerrar(); }
  // Solo tiendas de productos digitales: sin Impultienda no hay ventas reales y bajaría todo.
  if (!(await esDigital(db, uid))) { vuelta.saltada = "la tienda no es de productos digitales (Impultienda)"; return cerrar(); }
  const impCfg = (await uRef.collection("impultienda_cfg").doc("main").get()).data() || {};
  const { cuentas, errores } = await cuentasDe(db, uid, impCfg.metaCuentas || []);
  vuelta.errores.push(...errores);
  if (!cuentas.length) vuelta.errores.push("No hay cuentas publicitarias de Meta para recorrer.");
  const sinEdicion = cuentas.filter(c => !c.tokEdita).map(c => c.nombre);
  if (sinEdicion.length && !simular) vuelta.errores.push(`Sin token con ads_management para: ${sinEdicion.join(", ")}`);

  // 1) Leer TODO antes de decidir nada.
  const hojas = (c, out = []) => { if (!c) return out; if (c.y || c.o) (c.y || c.o).forEach(x => hojas(x, out)); else if (c.no) hojas(c.no, out); else out.push(c); return out; };
  const conds = reglas.flatMap(r => [...hojas(r.condiciones), ...(r.limites.congelar_si ? [r.limites.congelar_si] : [])]);
  const usaVida = conds.some(c => c.ventana === "vida");
  const conAds = reglas.some(r => r.accion.nivel === "anuncio");
  let V;
  try { V = await ventasRecientes(db, uid, impCfg, usaVida ? 60 : 8); } catch (e) { vuelta.errores.push(`Ventas de Impultienda: ${e.message}`); }
  const datos = [];
  const usaAnuncios = (r) => r.alcance.fanpages.length || r.alcance.dominios.length || r.alcance.links.length;
  const conAnuncios = reglas.some(usaAnuncios);
  // Cada cuenta se lee por separado: si Meta corta UNA (límite de llamadas), esa cuenta queda afuera
  // de esta vuelta pero las demás sí se optimizan. Antes una sola cuenta trabada frenaba todo.
  const salteadas = [];
  await Promise.all(cuentas.map(async c => {
    const tzC = c.tz || "America/Los_Angeles", hoyC = hoyEn(tzC, ahora);
    const activo = JSON.stringify([{ field: "effective_status", operator: "IN", value: ["ACTIVE"] }]);
    try {
      // Por hora Meta no da clics únicos: ahí van solo gasto, pagos iniciados, clics de enlace e impresiones.
      const FH = "spend,actions,inline_link_clicks,impressions", FD = FH + ",unique_inline_link_clicks";
      const rangoH = JSON.stringify({ since: sumaDias(hoyC, -1), until: hoyC }), rangoD = JSON.stringify({ since: sumaDias(hoyC, -7), until: hoyC });
      const [camps, sets, horas, dias, vida, adsAct, adH, adD, adV] = await Promise.all([
        metaTodo(`${c.id}/campaigns`, { fields: "id,name,effective_status,daily_budget,lifetime_budget,bid_strategy,start_time,created_time", filtering: activo, limit: "200" }, c.tokLee, 10),
        metaTodo(`${c.id}/adsets`, { fields: "id,name,campaign_id,effective_status,daily_budget,lifetime_budget,bid_strategy,bid_amount,start_time,created_time,promoted_object", filtering: activo, limit: "300" }, c.tokLee, 10),
        metaTodo(`${c.id}/insights`, { level: "adset", fields: "adset_id,campaign_id," + FH, time_increment: "1", breakdowns: "hourly_stats_aggregated_by_advertiser_time_zone", time_range: rangoH, limit: "500" }, c.tokLee, 40),
        metaTodo(`${c.id}/insights`, { level: "adset", fields: "adset_id,campaign_id," + FD, time_increment: "1", time_range: rangoD, limit: "500" }, c.tokLee, 25),
        usaVida ? metaTodo(`${c.id}/insights`, { level: "adset", fields: "adset_id,campaign_id," + FD, date_preset: "maximum", filtering: JSON.stringify([{ field: "adset.effective_status", operator: "IN", value: ["ACTIVE"] }]), limit: "500" }, c.tokLee, 10) : [],
        conAds ? metaTodo(`${c.id}/ads`, { fields: "id,name,adset_id,campaign_id,effective_status,created_time", filtering: activo, limit: "500" }, c.tokLee, 20) : [],
        conAds ? metaTodo(`${c.id}/insights`, { level: "ad", fields: "ad_id,adset_id,campaign_id," + FH, time_increment: "1", breakdowns: "hourly_stats_aggregated_by_advertiser_time_zone", time_range: rangoH, filtering: JSON.stringify([{ field: "ad.effective_status", operator: "IN", value: ["ACTIVE"] }]), limit: "500" }, c.tokLee, 60) : [],
        conAds ? metaTodo(`${c.id}/insights`, { level: "ad", fields: "ad_id,adset_id,campaign_id," + FD, time_increment: "1", time_range: rangoD, filtering: JSON.stringify([{ field: "ad.effective_status", operator: "IN", value: ["ACTIVE"] }]), limit: "500" }, c.tokLee, 40) : [],
        conAds && usaVida ? metaTodo(`${c.id}/insights`, { level: "ad", fields: "ad_id,adset_id,campaign_id," + FD, date_preset: "maximum", filtering: JSON.stringify([{ field: "ad.effective_status", operator: "IN", value: ["ACTIVE"] }]), limit: "500" }, c.tokLee, 20) : [],
      ]);
      // Anuncios (fanpage, link, video/imagen) solo si alguna regla los usa. Incluye los pausados,
      // para saber qué creativos ya corrieron en cada campaña.
      const ads = [];
      if (conAnuncios && camps.length) for (let i = 0; i < camps.length; i += 50) {
        ads.push(...await metaTodo(`${c.id}/ads`, { fields: "id,adset_id,campaign_id,effective_status,creative{id,actor_id,object_story_spec,asset_feed_spec,effective_object_story_id,object_url,link_url}",
          filtering: JSON.stringify([{ field: "campaign.id", operator: "IN", value: camps.slice(i, i + 50).map(x => x.id) }]), limit: "200" }, c.tokLee, 15));
      }
      datos.push({ c, tzC, hoyC, camps, sets, horas, dias, vida, ads, adsAct, adH, adD, adV });
    } catch (e) { if (e.limite) salteadas.push(`${c.nombre}: ${e.message}`); else vuelta.errores.push(`${c.nombre}: ${e.message}`); }
  }));
  if (salteadas.length) vuelta.cuentas_salteadas = salteadas;
  if (salteadas.length && !datos.length) vuelta.errores.push(...salteadas);
  if (vuelta.errores.length || !V) { vuelta.saltada = "errores de lectura: esta vuelta no tocó nada"; return cerrar(); }

  // 2) Gasto (USD) por conjunto: horas [inicio, usd] de hoy/ayer + días; lo que Meta aún no
  // repartió por hora va a la media hora más reciente.
  // Cada entrada: [inicio, usd, extras {ic pagos iniciados, cl clics enlace, ucl clics únicos (null por hora), im impresiones}].
  const gH = {}, gD = {}, aH = {}, aD = {}, VIDA = {}, campDeSet = {};
  const extras = (x, conUnicos) => ({ ic: pagosIni(x.actions), cl: parseFloat(x.inline_link_clicks) || 0, ucl: conUnicos ? (parseFloat(x.unique_inline_link_clicks) || 0) : null, im: parseFloat(x.impressions) || 0 });
  const restar = (a, b) => ({ ic: Math.max(0, a.ic - b.ic), cl: Math.max(0, a.cl - b.cl), ucl: null, im: Math.max(0, a.im - b.im) });
  const sumar = (a, b) => ({ ic: a.ic + b.ic, cl: a.cl + b.cl, ucl: null, im: a.im + b.im });
  const cargar = (filasH, filasD, filasV, key, H, D, d, fxk) => {
    const hoyPor = {};
    for (const x of filasH) {
      const hh = parseInt(String(x.hourly_stats_aggregated_by_advertiser_time_zone || "").slice(0, 2), 10);
      if (!isFinite(hh)) continue;
      const u = fxk(x.spend), ex = extras(x, false), id = x[key]; if (key === "adset_id") campDeSet[id] = x.campaign_id;
      (H[id] = H[id] || []).push([utcDeLocal(x.date_start, hh, d.tzC), u, ex]);
      if (x.date_start === d.hoyC) { const h = hoyPor[id] || (hoyPor[id] = { u: 0, ex: { ic: 0, cl: 0, ucl: null, im: 0 } }); h.u += u; h.ex = sumar(h.ex, ex); }
    }
    for (const x of filasD) {
      const u = fxk(x.spend), ex = extras(x, true), id = x[key]; if (key === "adset_id") campDeSet[id] = x.campaign_id;
      (D[id] = D[id] || []).push([utcDeLocal(x.date_start, 0, d.tzC), u, ex]);
      // Lo que Meta todavía no repartió por hora va a la media hora más reciente.
      if (x.date_start === d.hoyC) { const h = hoyPor[id] || { u: 0, ex: { ic: 0, cl: 0, ucl: null, im: 0 } }; const falta = u - h.u, fe = restar(ex, h.ex); if (falta > 0.01 || fe.ic || fe.cl || fe.im) (H[id] = H[id] || []).push([ahora - 30 * 60000, Math.max(0, falta), fe]); }
    }
    for (const x of filasV) VIDA[x[key]] = { g: fxk(x.spend), ...extras(x, true) };
  };
  for (const d of datos) {
    const fxk = (v) => aUsd(parseFloat(v) || 0, d.c.moneda, V.fx) ?? 0;
    cargar(d.horas, d.dias, d.vida, "adset_id", gH, gD, d, fxk);
    cargar(d.adH, d.adD, d.adV, "ad_id", aH, aD, d, fxk);
  }
  // Ventas por anuncio: id del anuncio en utm_content (o el cruce de atribuirUtm por nombre único) y, si no,
  // el nombre completo o la primera palabra del utm_content contra los anuncios activos de esa campaña (único).
  const adsPorCamp = {};
  for (const d of datos) for (const ad of d.adsAct) (adsPorCamp[ad.campaign_id] = adsPorCamp[ad.campaign_id] || []).push(ad);
  const cruce = { ventas_con_campana: 0, id: 0, nombre: 0, primera_palabra: 0, sin_anuncio: 0 };
  if (conAds) for (const v of V.ventas) {
    if (!v.n || !v.c) continue;
    cruce.ventas_con_campana++;
    if (v.a) { v.am = v.uc && v.uc === v.a ? "id" : esIdMeta(v.uc) ? "id" : "nombre"; cruce[v.am]++; continue; }
    const lista = adsPorCamp[v.c] || [], u = nrm(v.uc);
    let hit = null, m = null;
    if (u) { const h1 = lista.filter(a => nrm(a.name) === u); if (h1.length === 1) { hit = h1[0]; m = "nombre"; } }
    if (!hit && u) { const p1 = primeraPalabra(v.uc), h2 = p1 ? lista.filter(a => primeraPalabra(a.name) === p1) : []; if (h2.length === 1) { hit = h2[0]; m = "primera_palabra"; } }
    if (hit) { v.a = hit.id; v.am = m; cruce[m]++; } else cruce.sin_anuncio++;
  }
  if (conAds) vuelta.cruce_anuncios = cruce;
  const setsDeCamp = {};
  for (const d of datos) for (const s of d.sets) (setsDeCamp[s.campaign_id] = setsDeCamp[s.campaign_id] || []).push(s.id);
  for (const [s, c] of Object.entries(campDeSet)) { const l = setsDeCamp[c] || (setsDeCamp[c] = []); if (!l.includes(s)) l.push(s); }
  // Métricas de un nodo en una ventana [desde, ahora]. Gasto por hora: entra la hora que termina después de `desde`.
  // Ventana 'vida': gasto y métricas de Meta = total de por vida (VIDA); ventas desde `desde` (= creación del objeto).
  const met = (nivel, id, desde, porDia = false, vida = false) => {
    const ids = nivel === "c" ? (setsDeCamp[id] || []) : [id];
    const H = nivel === "a" ? aH : gH, D = nivel === "a" ? aD : gD;
    let gasto = 0; const ex = { ic: 0, cl: 0, ucl: porDia || vida ? 0 : null, im: 0 }; let faltaVida = false;
    for (const s of ids) {
      if (vida) { const x = VIDA[s]; if (!x) { faltaVida = true; continue; } gasto += x.g; ex.ic += x.ic; ex.cl += x.cl; ex.ucl += x.ucl; ex.im += x.im; continue; }
      for (const [t, u, e] of (porDia ? D[s] : H[s]) || []) if (t + (porDia ? 86400000 : 3600000) > desde && t <= ahora) { gasto += u; ex.ic += e.ic; ex.cl += e.cl; ex.im += e.im; if (ex.ucl != null) ex.ucl = e.ucl == null ? null : ex.ucl + e.ucl; }
    }
    let n = 0, rev = 0; const porCruce = {};
    for (const v of V.ventas) if (v[nivel] === id && v.t >= desde && v.t <= ahora) { n += v.n; rev += v.usd; if (nivel === "a" && v.n) porCruce[v.am || "id"] = (porCruce[v.am || "id"] || 0) + v.n; }
    // Un anuncio/conjunto nuevo puede no tener fila de vida todavía: sin gasto de Meta = 0.
    if (vida && faltaVida && nivel !== "c" && !gasto) Object.assign(ex, { ic: 0, cl: 0, ucl: 0, im: 0 });
    return { gasto: r2(gasto), ventas: n, rev: r2(rev), roas: gasto > 0 ? r2(rev / gasto) : null, ...ex, porCruce };
  };
  // Anuncios por conjunto: fanpages, links, dominios y medios (video/imagen/post) para el alcance y los adsets nuevos.
  const AD = {}, mediosDeCamp = {};
  const infoDe = (id) => AD[id] || (AD[id] = { fanpage: new Set(), link: new Set(), dominio: new Set(), medios: new Set() });
  for (const d of datos) for (const ad of d.ads) {
    const cr = ad.creative || {}, o = cr.object_story_spec || {}, af = cr.asset_feed_spec || {}, x = infoDe(ad.adset_id);
    const pg = cr.actor_id || o.page_id; if (pg) x.fanpage.add(String(pg));
    const links = [o.link_data?.link, o.link_data?.call_to_action?.value?.link, o.video_data?.call_to_action?.value?.link, o.template_data?.link, cr.link_url, cr.object_url, ...(af.link_urls || []).map(l => l?.website_url)].filter(Boolean);
    for (const l of links) { x.link.add(String(l)); const hh = host(l); if (hh) x.dominio.add(hh); }
    const med = [o.video_data?.video_id && `v:${o.video_data.video_id}`, o.link_data?.image_hash && `i:${o.link_data.image_hash}`, o.photo_data?.image_hash && `i:${o.photo_data.image_hash}`,
      ...(o.link_data?.child_attachments || []).flatMap(c => [c.video_id && `v:${c.video_id}`, c.image_hash && `i:${c.image_hash}`]),
      ...(af.videos || []).map(v => v?.video_id && `v:${v.video_id}`), ...(af.images || []).map(v => v?.hash && `i:${v.hash}`)].filter(Boolean);
    if (!med.length && cr.effective_object_story_id) med.push(`p:${cr.effective_object_story_id}`);
    const mc = mediosDeCamp[ad.campaign_id] || (mediosDeCamp[ad.campaign_id] = {});
    for (const m of med) { x.medios.add(m); (mc[m] = mc[m] || new Set()).add(ad.adset_id); }
  }
  const nombrePagina = {};
  if (reglas.some(r => r.alcance.fanpages.length)) {
    const ids = [...new Set(Object.values(AD).flatMap(x => [...x.fanpage]))], tok = datos[0]?.c.tokLee;
    for (let i = 0; tok && i < ids.length; i += 50) { try { const j = await metaGet("", { ids: ids.slice(i, i + 50).join(","), fields: "name" }, tok); for (const [k, v] of Object.entries(j)) if (v?.name) nombrePagina[k] = v.name; } catch (_) {} }
  }
  // Ticket del producto principal (por si una campaña no tiene ventas): mediana de los últimos días.
  const tks = V.ventas.map(v => v.tk).filter(v => v > 0).sort((a, b) => a - b);
  const ticketPrincipal = tks.length ? tks[Math.floor(tks.length / 2)] : null;
  // CPA de referencia.
  let gTot = 0, nTot = 0;
  for (const l of Object.values(gD)) for (const [, u] of l) gTot += u;
  for (const v of V.ventas) if (v.c) nTot += v.n;
  const cpaGlobal = nTot ? gTot / nTot : null;
  const cpaDe = (campId) => { const m = met("c", campId, ahora - 5 * 86400000, true); return m.ventas >= 3 ? m.gasto / m.ventas : cpaGlobal; };
  // País (zona) de cada campaña: la tienda donde más vende, o el código del nombre.
  const tiendaTop = {};
  for (const v of V.ventas) if (v.c && v.tienda) { const m = tiendaTop[v.c] || (tiendaTop[v.c] = {}); m[v.tienda] = (m[v.tienda] || 0) + 1; }
  const zonaCamp = (camp, tzC) => {
    const top = Object.entries(tiendaTop[camp.id] || {}).sort((a, b) => b[1] - a[1])[0];
    const p = top && String(V.tiendas[top[0]]?.pais || "").toUpperCase().split(/[^A-Z]+/)[0];
    if (p && PAIS_TZ[p]) return { tz: PAIS_TZ[p], pais: p };
    const cod = String(camp.name || "").toUpperCase().split(/[^A-Z]+/).find(w => w.length === 2 && PAIS_TZ[w]);
    return cod ? { tz: PAIS_TZ[cod], pais: cod } : { tz: tzC, pais: null };
  };


  // 3) Estado y decisiones (determinístico).
  const estSnap = await uRef.collection("meta_escala_estado").get();
  const EST = Object.fromEntries(estSnap.docs.map(d => [d.id, d.data()]));
  const sucios = new Set();
  const acciones = [], evaluaciones = [];
  const nuevo = (id) => EST[id] || (EST[id] = {});
  const ordenadas = reglas.filter(r => r.activa !== false).sort((a, b) => a.prioridad - b.prioridad || a.nombre.localeCompare(b.nombre));
  const enVentana = (m, desde, hasta) => desde <= hasta ? (m >= desde && m < hasta) : (m >= desde || m < hasta);
  const comp = (a, op, b) => a == null || b == null ? false : op === ">=" ? a >= b : op === ">" ? a > b : op === "<=" ? a <= b : op === "<" ? a < b : op === "==" ? Math.abs(a - b) < 1e-9 : Math.abs(a - b) >= 1e-9;
  const estrategiaDe = (n) => Object.keys(ESTRAT).find(k => ESTRAT[k].includes(n?.bid_strategy)) || null;
  // Anticontradicción: conjuntos y campañas con un anuncio pausado en esta vuelta no reciben subidas.
  const pausaEnSet = new Set(), pausaEnCamp = new Set();
  const activosPorSet = {};
  for (const d of datos) for (const ad of d.adsAct) activosPorSet[ad.adset_id] = (activosPorSet[ad.adset_id] || 0) + 1;
  const conflictos = [];
  const sentido = (a) => a.accion === "pausar" ? "pausar" : a.despues > a.antes ? "subir" : "bajar";

  for (const d of datos) {
    const setsPorId = Object.fromEntries(d.sets.map(s => [s.id, s]));
    const kUsd = String(d.c.moneda || "USD").toUpperCase() === "USD" ? 1 : Number(V.fx?.[String(d.c.moneda).toUpperCase()]) || null;
    for (const camp of d.camps) {
      const { tz: tzTienda, pais } = zonaCamp(camp, d.tzC);
      const esCBO = parseInt(camp.daily_budget) > 0;
      const todosSets = (setsDeCamp[camp.id] || []).map(id => setsPorId[id]).filter(Boolean);
      const infoSets = (lista) => { const f = new Set(), lk = new Set(), dm = new Set(), px = new Set(); for (const s of lista) { if (s.promoted_object?.pixel_id) px.add(String(s.promoted_object.pixel_id)); const x = AD[s.id]; if (!x) continue; for (const v of x.fanpage) { f.add(v); if (nombrePagina[v]) f.add(nombrePagina[v]); } for (const v of x.link) lk.add(v); for (const v of x.dominio) dm.add(v); } return { fanpage: [...f], link: [...lk], dominio: [...dm], pixel: [...px] }; };
      if (!(vuelta.campanas = vuelta.campanas || []).some(x => x.id === camp.id) && vuelta.campanas.length < 150) vuelta.campanas.push({ id: camp.id, nombre: camp.name, cuenta: d.c.nombre });
      // Objetos, en este orden: anuncios activos, conjuntos y la campaña (así una pausa de anuncio frena las subidas de arriba).
      const objetos = [];
      if (conAds) for (const ad of (adsPorCamp[camp.id] || [])) { const s = setsPorId[ad.adset_id]; if (s) objetos.push({ nodo: ad, tipo: "ad", set: s, sets: [s], budget: null, cap: null }); }
      for (const s of todosSets) objetos.push({ nodo: s, tipo: "adset", sets: [s], budget: !esCBO && parseInt(s.daily_budget) > 0 ? parseInt(s.daily_budget) : null, cap: CAPS.includes(s.bid_strategy) && parseInt(s.bid_amount) > 0 ? parseInt(s.bid_amount) : null });
      objetos.push({ nodo: camp, tipo: "campaign", sets: todosSets, budget: esCBO ? parseInt(camp.daily_budget) : null, cap: null });
      for (const o of objetos) {
        const n = o.nodo, st = nuevo(n.id), fecha = hoyEn(tzTienda, ahora), iniDia = utcDeLocal(fecha, 0, tzTienda);
        const nivelesObj = o.tipo === "ad" ? ["anuncio"] : o.tipo === "campaign" ? ["campana", ...(esCBO ? ["campana_cbo"] : [])] : ["adset", ...(o.budget ? ["adset_abo"] : []), ...(o.cap ? ["adset_puja"] : [])];
        if (st.fecha !== fecha) { Object.assign(st, { fecha, subidas: 0, bajadas: 0 }); sucios.add(n.id); }
        // Punto de partida y piso; un cambio a mano los reemplaza.
        if (o.budget != null) {
          if (st.piso == null) { st.piso = o.budget; st.puesto = o.budget; sucios.add(n.id); }
          if (st.puesto != null && Math.abs(o.budget - st.puesto) > 1) { acciones.push({ cuenta: d.c.nombre, cuenta_id: d.c.id, campana: camp.name, campana_id: camp.id, tz: tzTienda, hora_local: hhmm(minutosLocal(ahora, tzTienda)), nivel: o.tipo, id: n.id, nombre: n.name, accion: "manual", antes: st.puesto, despues: o.budget, regla: "Cambio manual de presupuesto: pasa a ser el nuevo punto de partida y piso", datos: {}, soloRegistro: true, enMoneda: true }); st.piso = o.budget; st.puesto = o.budget; sucios.add(n.id); }
        }
        if (o.cap != null) {
          if (st.pujaPuesta == null) { st.pujaPuesta = o.cap; sucios.add(n.id); }
          else if (Math.abs(o.cap - st.pujaPuesta) > 1) { acciones.push({ cuenta: d.c.nombre, cuenta_id: d.c.id, campana: camp.name, campana_id: camp.id, tz: tzTienda, hora_local: hhmm(minutosLocal(ahora, tzTienda)), nivel: o.tipo, id: n.id, nombre: n.name, accion: "manual", antes: st.pujaPuesta, despues: o.cap, regla: "Cambio manual del tope de puja: pasa a ser el nuevo punto de partida", datos: {}, soloRegistro: true, enMoneda: true }); st.pujaPuesta = o.cap; sucios.add(n.id); }
        }
        const creado = Math.max(Date.parse(n.start_time || "") || 0, Date.parse(n.created_time || "") || 0);
        const edadH = (ahora - creado) / 3600000;
        const codNivel = o.tipo === "campaign" ? "c" : o.tipo === "ad" ? "a" : "s";
        const cpaRef = cpaDe(camp.id);
        const info = infoSets(o.sets);
        const nombres = [n.name, o.tipo === "ad" ? o.set.name : null, camp.name].filter(Boolean).map(s => String(s || "").toUpperCase());
        const porRegla = (rid) => (st.porRegla = st.porRegla || {})[rid] || (st.porRegla[rid] = {});
        // Conjuntos que arrancaron hoy (hora local) y ya pasaron su inicio, todavía no contados por una regla.
        const nuevosHoy = (rid) => o.tipo !== "campaign" ? 0 : o.sets.filter(s => { const ini = Date.parse(s.start_time || s.created_time || ""); return isFinite(ini) && ini <= ahora && hoyEn(tzTienda, ini) === fecha && !(porRegla(rid).contados || {})[s.id]; }).length;
        const metrica = (m, ventana, r) => {
          const pr = porRegla(r.id);
          let desde = iniDia, porDia = false;
          if (ventana === "desde_ultima_vuelta") desde = ahora - 15 * 60000;
          else if (ventana === "desde_ultima_accion") desde = pr.ult || iniDia;
          else if (ventana.startsWith("ultimas_h:")) desde = ahora - parseInt(ventana.slice(10)) * 3600000;
          else if (ventana.startsWith("ultimas_min:")) desde = ahora - parseInt(ventana.slice(12)) * 60000;
          else if (ventana.startsWith("ultimos_dias:")) { desde = ahora - parseInt(ventana.slice(13)) * 86400000; porDia = true; }
          const vida = ventana === "vida"; if (vida) desde = creado || 0;
          const b = met(codNivel, n.id, desde, porDia, vida);
          switch (m) {
            case "gasto": return b.gasto; case "ventas": return b.ventas; case "revenue": return b.rev; case "roas": return b.roas;
            case "cpa": return b.ventas ? r2(b.gasto / b.ventas) : null; case "cpa_ref": return cpaRef != null ? r2(cpaRef) : null; case "gasto_en_cpa": return cpaRef ? r2(b.gasto / cpaRef) : null;
            case "presupuesto": return o.budget != null && kUsd ? r2(o.budget / 100 / kUsd) : null; case "puja": return o.cap != null && kUsd ? r2(o.cap / 100 / kUsd) : null;
            case "edad_horas": return r2(edadH); case "subidas_hoy": return st.subidas || 0; case "bajadas_hoy": return st.bajadas || 0; case "bajadas_total": return st.bajadasTotal || 0;
            case "acciones_hoy": return pr.hoy?.fecha === fecha ? pr.hoy.n || 0 : 0; case "acciones_total": return pr.total || 0;
            case "adsets_nuevos_hoy": return nuevosHoy(r.id); case "hora_local": return minutosLocal(ahora, tzTienda);
            case "pagos_iniciados": return b.ic; case "costo_por_pago_iniciado": return b.ic ? r2(b.gasto / b.ic) : null;
            case "clics_unicos": return b.ucl; case "cpc_unico": return b.ucl ? r2(b.gasto / b.ucl) : null;
            case "ctr_link": return b.im ? r2(b.cl / b.im * 100) : null; case "cpm": return b.im ? r2(b.gasto / b.im * 1000) : null;
            default: return null;
          }
        };
        const evalCond = (c, r, entradas) => {
          if (!c) return true;
          if (c.y) return c.y.every(s => evalCond(s, r, entradas));
          if (c.o) return c.o.some(s => evalCond(s, r, entradas));
          if (c.no) return !evalCond(c.no, r, entradas);
          const actual = metrica(c.metrica, c.ventana, r), ok = comp(actual, c.op, c.valor);
          entradas.push({ metrica: c.metrica, ventana: c.ventana, valor_actual: actual, op: c.op, valor: c.valor, cumple: ok });
          return ok;
        };
        const objTxt = `${o.tipo === "campaign" ? "Campaña" : o.tipo === "ad" ? "Anuncio" : "Conjunto"} ${n.name}`;
        // Devuelve la acción que haría la regla (o null). soloVer: para detectar choques, sin efectos ni registro.
        const probar = (r, soloVer) => {
          const a = r.alcance, ev = { regla_id: r.id, regla: r.nombre, objeto: objTxt, id: n.id, cuenta: d.c.nombre };
          const salta = (motivo) => { if (!soloVer && evaluaciones.length < 400) evaluaciones.push({ ...ev, aplica: false, motivo }); return null; };
          // Alcance y nivel.
          if (!nivelesObj.includes(r.accion.nivel)) return salta(`nivel ${r.accion.nivel}: no es este objeto`);
          const cuentaOk = (lista) => lista.some(x => [d.c.id, d.c.id.replace(/^act_/, ""), d.c.nombre].some(v => sinTilde(v) === sinTilde(x)));
          if (a.cuentas.length && !cuentaOk(a.cuentas)) return salta("fuera de alcance: cuenta");
          if (a.excluir_cuentas.length && cuentaOk(a.excluir_cuentas)) return salta("fuera de alcance: cuenta excluida");
          if (a.paises_tienda.length && !a.paises_tienda.includes(pais)) return salta(`fuera de alcance: país de la tienda (${pais || "desconocido"})`);
          if (a.tipo.length && !a.tipo.includes(esCBO ? "CBO" : "ABO")) return salta(`fuera de alcance: es ${esCBO ? "CBO" : "ABO"}`);
          if (a.estrategia_puja.length && !a.estrategia_puja.includes(estrategiaDe(o.tipo === "campaign" ? camp : n) || estrategiaDe(camp))) return salta("fuera de alcance: estrategia de puja");
          if (a.campanas.length && !a.campanas.some(x => x === camp.id || sinTilde(x) === sinTilde(camp.name))) return salta("fuera de alcance: campaña");
          if (a.nombre_contiene.length && !a.nombre_contiene.some(x => nombres.some(nm => nm.includes(x.toUpperCase())))) return salta("fuera de alcance: nombre");
          if (a.excluir_nombre_contiene.length && a.excluir_nombre_contiene.some(x => nombres.some(nm => nm.includes(x.toUpperCase())))) return salta("excluida por el nombre");
          if (a.pixeles.length && !a.pixeles.some(x => info.pixel.includes(x))) return salta("fuera de alcance: píxel");
          if (a.fanpages.length && !a.fanpages.some(x => info.fanpage.some(v => sinTilde(v) === sinTilde(x)))) return salta("fuera de alcance: fanpage");
          if (a.dominios.length && !a.dominios.some(x => { const re = comodin(x.toLowerCase().replace(/^www\./, "")); return info.dominio.some(v => re.test(v) || (x.startsWith("*.") && v === x.slice(2))); })) return salta("fuera de alcance: dominio");
          if (a.links.length && !a.links.some(x => { const re = comodin(x); return info.link.some(v => re.test(v)); })) return salta("fuera de alcance: link");
          // Edad, horario y ventanas excluidas.
          if (r.limites.min_edad_horas && edadH < r.limites.min_edad_horas) return salta(`arrancó hace ${r2(edadH)} h (< ${r.limites.min_edad_horas})`);
          const tzR = r.horario.zona === "pais_tienda" ? tzTienda : r.horario.zona === "cuenta" ? d.tzC : r.horario.zona;
          const mLoc = minutosLocal(ahora, tzR);
          if (!enVentana(mLoc, aMin(r.horario.desde, 0), aMin(r.horario.hasta, 1440))) return salta(`fuera de horario (${hhmm(mLoc)} en ${tzR})`);
          const mArt = minutosLocal(ahora, ART);
          if (r.horario.excluir_ventanas_arg.some(([x, y]) => enVentana(mArt, aMin(x, 0), aMin(y, 0)))) return salta(`ventana excluida (${hhmm(mArt)} hora Argentina)`);
          // Límites de repetición.
          const pr = porRegla(r.id);
          if (r.limites.una_vez_por_objeto && pr.hecho) return salta("ya se aplicó una vez a este objeto");
          if (pr.congelado === fecha) return salta("congelada por hoy");
          if (r.limites.congelar_si) { const e = []; if (evalCond(r.limites.congelar_si, r, e)) { if (!soloVer) { pr.congelado = fecha; sucios.add(n.id); } return salta(`se congela por hoy: ${e.map(x => `${x.metrica} ${x.valor_actual}`).join(", ")}`); } }
          if (r.limites.espera_min_misma_accion && pr.ult && ahora - pr.ult < r.limites.espera_min_misma_accion * 60000 - 90000) return salta(`esperando ${r.limites.espera_min_misma_accion} min desde la última acción`);
          if (r.limites.max_por_dia && pr.hoy?.fecha === fecha && (pr.hoy.n || 0) >= r.limites.max_por_dia) return salta(`ya hizo ${pr.hoy.n} hoy (máximo ${r.limites.max_por_dia})`);
          // Condiciones.
          const entradas = [];
          if (!evalCond(r.condiciones, r, entradas)) { if (!soloVer && evaluaciones.length < 400) evaluaciones.push({ ...ev, aplica: false, motivo: "condiciones no cumplidas", entradas }); return null; }
          // Acción.
          const ac = r.accion; let act = null, calculo = "";
          const base = { cuenta: d.c.nombre, cuenta_id: d.c.id, campana: camp.name, campana_id: camp.id, tz: tzTienda, hora_local: hhmm(mLoc), tok: d.c.tokEdita, nivel: o.tipo, id: n.id, nombre: n.name, regla_id: r.id, regla: r.nombre, datos: { entradas, ...(o.tipo === "ad" ? { conjunto: o.set.name, conjunto_id: o.set.id, ventas_cruce: met("a", n.id, creado || 0, false, false).porCruce } : {}), cpa_ref: cpaRef != null ? r2(cpaRef) : null, presupuesto: o.budget != null && kUsd ? r2(o.budget / 100 / kUsd) : null, piso: st.piso != null && kUsd ? r2(st.piso / 100 / kUsd) : null, puja: o.cap != null && kUsd ? r2(o.cap / 100 / kUsd) : null } };
          if (ac.tipo === "pausar") { act = { ...base, accion: "pausar", antes: "ACTIVE", despues: "PAUSED" }; calculo = "pausar"; }
          else {
            if (!kUsd) return salta("sin cotización de la moneda de la cuenta");
            const esPuja = ac.tipo.startsWith("puja"), actual = esPuja ? o.cap : o.budget;
            let monto = ac.valor === "cpa" ? cpaRef : ac.valor === "front_ticket" ? ticketPrincipal : Number(ac.valor);
            if (monto == null || !isFinite(monto)) return salta(`no hay ${ac.valor === "cpa" ? "CPA de referencia" : "ticket del producto principal"}`);
            let mult = 1; if (ac.multiplicar_por === "adsets_nuevos_hoy") { mult = nuevosHoy(r.id); if (!mult) return salta("sin conjuntos nuevos hoy"); }
            let nv = ac.tipo.endsWith("_pct") ? Math.round(actual * (1 + monto / 100)) : actual + Math.round(monto * mult * kUsd * 100);
            calculo = ac.tipo.endsWith("_pct") ? `${r2(actual / 100)} ${monto > 0 ? "+" : "−"} ${Math.abs(monto)} % = ${r2(nv / 100)}` : `${r2(actual / 100)} ${monto > 0 ? "+" : "−"} ${r2(Math.abs(monto) * kUsd)}${mult !== 1 ? ` × ${mult}` : ""} = ${r2(nv / 100)}`;
            if (!esPuja) {
              const piso = r.limites.piso === "presupuesto_inicial" ? st.piso : typeof r.limites.piso === "number" ? Math.round(r.limites.piso * kUsd * 100) : null;
              if (piso != null && nv < piso) { calculo += ` → piso ${r2(piso / 100)}`; nv = piso; }
              if (r.limites.tope_pct_dia && st.piso != null) { const tope = Math.round(st.piso * (1 + r.limites.tope_pct_dia / 100)); if (nv > tope) { calculo += ` → tope ${r2(tope / 100)}`; nv = tope; } }
            }
            nv = Math.max(1, nv);
            if (nv === actual) { if (!soloVer && evaluaciones.length < 400) evaluaciones.push({ ...ev, aplica: false, motivo: `sin cambio por el límite (${calculo})`, entradas }); return null; }
            act = { ...base, accion: esPuja ? "puja" : "presupuesto", campo: esPuja ? "bid_amount" : "daily_budget", antes: actual, despues: nv, enMoneda: true };
          }
          act.calculo = calculo;
          act.post = () => {
            const pr2 = porRegla(r.id); pr2.ult = ahora; pr2.total = (pr2.total || 0) + 1; pr2.hoy = pr2.hoy?.fecha === fecha ? { fecha, n: pr2.hoy.n + 1 } : { fecha, n: 1 }; if (r.limites.una_vez_por_objeto) pr2.hecho = true;
            if (ac.multiplicar_por === "adsets_nuevos_hoy") { pr2.contados = pr2.contados || {}; for (const s of o.sets) { const ini = Date.parse(s.start_time || s.created_time || ""); if (isFinite(ini) && ini <= ahora && hoyEn(tzTienda, ini) === fecha) pr2.contados[s.id] = true; } }
            if (act.accion === "presupuesto") { st.puesto = act.despues; if (act.despues > act.antes) st.subidas = (st.subidas || 0) + 1; else { st.bajadas = (st.bajadas || 0) + 1; st.bajadasTotal = (st.bajadasTotal || 0) + 1; } }
            if (act.accion === "puja") st.pujaPuesta = act.despues;
            sucios.add(n.id);
          };
          act.prioridad = r.prioridad; act.ev = { ...ev, entradas, calculo };
          return act;
        };
        let gana = null;
        for (const r of ordenadas) {
          if (!gana) {
            const act = probar(r, false);
            if (!act) continue;
            const ev = act.ev; delete act.ev;
            // Subidas frenadas: en esta vuelta se pausó un anuncio de este conjunto o campaña.
            const bloq = act.accion !== "pausar" && sentido(act) === "subir" && (pausaEnSet.has(n.id) || pausaEnCamp.has(n.id) || (o.tipo === "adset" && pausaEnCamp.has(camp.id)));
            if (bloq) {
              const motivo = "bloqueada: en esta vuelta se pausó un anuncio de este conjunto/campaña (no se sube en la misma vuelta)";
              if (evaluaciones.length < 400) evaluaciones.push({ ...ev, aplica: false, motivo, entradas: ev.entradas });
              conflictos.push({ tipo: "anuncio_pausado", objeto: objTxt, id: n.id, regla: r.nombre, regla_id: r.id, motivo });
              acciones.push({ ...act, accion: "bloqueada_por_pausa_de_anuncio", regla: `${r.nombre} (no se subió: se pausó un anuncio de este conjunto/campaña en esta vuelta)`, soloRegistro: true, enMoneda: false, antes: null, despues: null });
              continue;
            }
            // El último anuncio activo del conjunto no se pausa: solo aviso.
            if (o.tipo === "ad" && r.limites.no_ultimo_activo && (activosPorSet[o.set.id] || 0) <= 1) {
              const motivo = "es el último anuncio activo del conjunto: no se pausa (no_ultimo_activo), queda el aviso";
              if (evaluaciones.length < 400) evaluaciones.push({ ...ev, aplica: false, motivo, entradas: ev.entradas });
              const pa = porRegla(r.id); if (pa.aviso === fecha) continue; // un aviso por día y anuncio
              pa.aviso = fecha; sucios.add(n.id);
              acciones.push({ ...act, accion: "aviso", regla: `${r.nombre}: ${motivo}`, soloRegistro: true, antes: null, despues: null });
              continue;
            }
            if (evaluaciones.length < 400) evaluaciones.push({ ...ev, aplica: true });
            if (o.tipo === "ad") { activosPorSet[o.set.id] = (activosPorSet[o.set.id] || 0) - 1; pausaEnSet.add(o.set.id); pausaEnCamp.add(camp.id); }
            acciones.push(act); gana = act;
            continue;
          }
          // Ya actuó una regla sobre este objeto: si otra de menor prioridad haría lo contrario, queda bloqueada por conflicto.
          const otra = probar(r, true);
          if (!otra || sentido(otra) === sentido(gana)) continue;
          const motivo = `bloqueada por conflicto con "${gana.regla}" (prioridad ${gana.prioridad}, ${sentido(gana)}): esta regla quería ${sentido(otra)}`;
          if (evaluaciones.length < 400) evaluaciones.push({ regla_id: r.id, regla: r.nombre, objeto: objTxt, id: n.id, cuenta: d.c.nombre, aplica: false, motivo });
          const yaAvisado = (st.conf = st.conf || {})[r.id] === fecha; st.conf[r.id] = fecha; sucios.add(n.id);
          conflictos.push({ tipo: "choque_de_reglas", objeto: objTxt, id: n.id, gana: gana.regla, gana_regla_id: gana.regla_id, gana_prioridad: gana.prioridad, gana_accion: sentido(gana), bloqueada: r.nombre, bloqueada_regla_id: r.id, bloqueada_prioridad: r.prioridad, bloqueada_accion: sentido(otra) });
          if (!yaAvisado || prueba) acciones.push({ ...otra, ev: undefined, accion: "bloqueada_por_conflicto", regla: `${r.nombre} (bloqueada por conflicto con "${gana.regla}")`, soloRegistro: true, enMoneda: false, antes: null, despues: null });
        }
      }
    }
  }

  // 4) Aplicar (o simular) y registrar.
  const logRef = uRef.collection("meta_escala_log");
  for (const a of acciones) {
    let ok = true, error = null;
    if (!a.soloRegistro && !simular) {
      try {
        if (!a.tok) throw new Error("sin token con ads_management para esta cuenta");
        await metaPost(a.id, a.accion === "pausar" ? { status: "PAUSED" } : { [a.campo]: String(a.despues) }, a.tok);
      } catch (e) { ok = false; error = e.message; }
    }
    if (ok && !a.soloRegistro) { a.post?.(); if (simular && EST[a.id]) { if (a.accion === "presupuesto") EST[a.id].puesto = a.antes; if (a.accion === "puja") EST[a.id].pujaPuesta = a.antes; } }
    if (!a.soloRegistro && ok) vuelta.cambios++;
    if (error) vuelta.errores.push(`${a.nombre}: ${error}`);
    const enMoneda = a.enMoneda ? { antes: a.antes / 100, despues: a.despues / 100 } : { antes: a.antes ?? null, despues: a.despues ?? null };
    const fila = { ts: new Date(ahora).toISOString(), vuelta: vueltaId, cuenta: a.cuenta, cuenta_id: a.cuenta_id, campana: a.campana, campana_id: a.campana_id, nivel: a.nivel, id: a.id, nombre: a.nombre,
      accion: a.accion, ...enMoneda, pct: a.enMoneda && a.antes ? r2((a.despues - a.antes) / a.antes * 100) : null, regla_id: a.regla_id || null, regla: a.regla, calculo: a.calculo || null, datos: a.datos || {}, hora_local: a.hora_local, zona: a.tz,
      simulado: simular && !a.soloRegistro, ok, error };
    if (prueba) (vuelta.acciones = vuelta.acciones || []).push(fila); else await logRef.add(fila).catch(() => {});
  }
  if (conflictos.length) vuelta.conflictos = conflictos.slice(0, 200);
  if (prueba) vuelta.evaluaciones = evaluaciones;
  else await Promise.all([...sucios].map(id => uRef.collection("meta_escala_estado").doc(id).set(EST[id], { merge: true }).catch(() => {})));
  vuelta.ultima_venta = V.ultima ? new Date(V.ultima).toISOString() : null;
  return cerrar();
}

export async function resumenDiario(db, uid, fecha) {
  const desde = new Date(utcDeLocal(fecha, 0, ART)).toISOString(), hasta = new Date(utcDeLocal(sumaDias(fecha, 1), 0, ART)).toISOString();
  const uRef = db.collection("users").doc(uid);
  const [log, vueltas] = await Promise.all([
    uRef.collection("meta_escala_log").where("ts", ">=", desde).where("ts", "<", hasta).get(),
    uRef.collection("meta_escala_vueltas").where("ts", ">=", desde).where("ts", "<", hasta).get(),
  ]);
  const L = log.docs.map(d => d.data());
  const cont = (f) => L.filter(f).length;
  const vs = vueltas.docs.map(d => d.data());
  const res = {
    fecha, generado: new Date().toISOString(),
    vueltas: vs.length, vueltas_saltadas: vs.filter(v => v.saltada).length, vueltas_con_error: vs.filter(v => v.errores?.length).length,
    subidas: cont(x => x.accion === "presupuesto" && x.pct > 0 && x.ok), bajadas: cont(x => x.accion === "presupuesto" && x.pct < 0 && x.ok),
    cambios_de_puja: cont(x => x.accion === "puja" && x.ok), pausas: cont(x => x.accion === "pausar" && x.ok), cambios_manuales: cont(x => x.accion === "manual"), fallidos: cont(x => !x.ok),
    simulado: L.some(x => x.simulado),
    por_campana: Object.values(L.filter(x => x.accion !== "manual").reduce((m, x) => { const k = x.campana_id; const g = m[k] || (m[k] = { campana: x.campana, cuenta: x.cuenta, cambios: [] }); g.cambios.push(`${x.ts.slice(11, 16)} UTC · ${x.accion}${x.pct != null ? ` ${x.pct > 0 ? "+" : ""}${x.pct} %` : ""} · ${x.regla}`); return m; }, {})),
  };
  await uRef.collection("meta_escala_resumen").doc(fecha).set(res);
  return res;
}

// ── Cron: todas las tiendas con reglas activas ──
export async function cronReglas(db, { deadline = Date.now() + 270000 } = {}) {
  const idx = (await db.collection("system").doc("meta_escala").get()).data()?.uids || {};
  const uids = Object.keys(idx).filter(u => idx[u]);
  const ahora = Math.floor(Date.now() / 60000) * 60000;
  const out = [];
  for (let i = 0; i < uids.length && Date.now() < deadline; i += 4) {
    out.push(...await Promise.all(uids.slice(i, i + 4).map(async uid => {
      try { const v = await correrReglas(db, uid, { ahora }); return { uid, cambios: v.cambios, saltada: v.saltada, errores: v.errores.length }; }
      catch (e) { await db.collection("users").doc(uid).collection("meta_escala_vueltas").doc(new Date(ahora).toISOString().slice(0, 16)).set({ ts: new Date(ahora).toISOString(), errores: [e.message], saltada: "la vuelta falló: no tocó nada" }).catch(() => {}); return { uid, error: e.message }; }
    })));
  }
  // 21:30 hora Argentina: resumen del día.
  const mArt = minutosLocal(ahora, ART);
  if (mArt >= 1290 && mArt < 1305) for (const uid of uids) await resumenDiario(db, uid, hoyEn(ART, ahora)).catch(() => {});
  return { tiendas: uids.length, resultados: out };
}

export { correrReglas as correrEscala, cronReglas as cronEscala };
