// Tests de asignarAnuncios (api/orders.js): node scripts/ads_producto_test.cjs
const fs = require("fs");
const src = fs.readFileSync(__dirname + "/../api/orders.js", "utf8");
const ini = src.indexOf("const nrmTxt = t =>"), fin = src.indexOf("// ── Cotización histórica del dólar");
const asignarAnuncios = new Function(src.slice(ini, fin).replace("export function", "function") + "; return asignarAnuncios;")();
const asignarAnuncio = (ad, prods) => asignarAnuncios([{ id: "x", ...ad }], prods).x;
const prods = [
  { pid: "1", handle: "anteojos-rojo", nombre: "Anteojos Rojo Blue Light" },
  { pid: "2", handle: "anteojos-naranja", nombre: "Anteojos Naranja Blue Light" },
  { pid: "3", handle: "biohealing-de-soluna", nombre: "Biohealing de Soluna" },
];
let ok = 0, mal = 0;
const t = (n, got, exp) => { if (((got && got.pid) || undefined) === exp) ok++; else { mal++; console.log("FALLA", n, got, "esperado", exp); } };
t("link TN", asignarAnuncio({ urls: ["https://solunabiolight.com/productos/biohealing-de-soluna/?utm_source=fb"] }, prods), "3");
t("link Shopify", asignarAnuncio({ urls: ["https://x.com/products/anteojos-rojo"] }, prods), "1");
t("link home + nombre", asignarAnuncio({ urls: ["https://solunabiolight.com/"], camp: "TESTEO BIOHEALING" }, prods), "3");
t("nombre comun no asigna", asignarAnuncio({ urls: [], camp: "Anteojos - ventas" }, prods), undefined);
t("dos productos en el nombre", asignarAnuncio({ urls: [], camp: "Rojo y Naranja" }, prods), undefined);
t("naranja por nombre", asignarAnuncio({ urls: [], camp: "Naranja retargeting" }, prods), "2");
t("link producto que no existe", asignarAnuncio({ urls: ["https://a.com/productos/otro"], camp: "x" }, prods), undefined);
t("handle con acento en url", asignarAnuncio({ urls: ["https://a.com/productos/biohealing-de-soluna"] }, [{ pid: "9", handle: null, nombre: "Biohealing de Soluna" }]), "9");
// Caso real de Soluna (27/dic/2026): dos productos con pauta y kits sin ninguna.
const sol = [
  { pid: "kit", handle: "kit-dormir-mejor", nombre: "Kit Dormir Mejor Soluna" },
  { pid: "nav", handle: "kit-anteojos-dia-y-noche", nombre: "Kit Anteojos Día y Noche Soluna" },
  { pid: "ant", handle: "anteojos-soluna-blue-light-blocker", nombre: "Anteojos Soluna® Blue Light Blocker" },
  { pid: "gen", handle: "generador-de-frecuencias-soluna", nombre: "Generador de Frecuencias SOLUNA®" },
  { pid: "bio", handle: "biohealing-de-soluna", nombre: "Biohealing de Soluna" },
];
const A = "https://solunabiolight.com/productos/anteojos-soluna-blue-light-blocker/", G = "https://www.solunabiolight.com/productos/generador-de-frecuencias-soluna/";
const r = asignarAnuncios([
  { id: "1", urls: [A], camp: "[NO MOSTRADOS]", set: "s1", ad: "a" },
  { id: "2", urls: [], camp: "[NO MOSTRADOS]", set: "s1", ad: "post de Instagram" },
  { id: "3", urls: [G], camp: "[GENERADOR PROPIOS]", set: "s", ad: "a" },
  { id: "4", urls: [], camp: "[ANTEOJOS SEGUNDA OPORTUNIDAD]", set: "v", ad: "post" },
  { id: "5", urls: [], camp: "[DORMIR]", set: "v", ad: "post" },
  { id: "6", urls: [], camp: "[GANADORES RELANZADOS] SOLUNA", set: "v", ad: "HATECOMPE1" },
  { id: "7", urls: ["https://solunabiolight.com/"], camp: "TESTEO BIOHEALING", set: "v", ad: "a" },
  { id: "8", urls: [A], camp: "MIX", set: "m1", ad: "a" }, { id: "9", urls: [G], camp: "MIX", set: "m2", ad: "a" },
  { id: "10", urls: [], camp: "MIX", set: "m2", ad: "post" }, { id: "11", urls: [], camp: "MIX", set: "m3", ad: "post" },
], sol);
t("post del mismo conjunto", r["2"], "ant"); t("campaña que nombra al anunciado, no al kit", r["4"], "ant");
t("dormir no va al kit", r["5"], undefined); t("generica queda sin producto", r["6"], undefined);
t("biohealing con link a la home", r["7"], "bio"); t("conjunto manda sobre campaña mixta", r["10"], "gen"); t("campaña mixta queda sin producto", r["11"], undefined);
console.log(`${ok} bien, ${mal} mal`); process.exit(mal ? 1 : 0);
