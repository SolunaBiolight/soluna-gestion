// Tests de asignarAnuncio (api/orders.js): node scripts/ads_producto_test.cjs
const fs = require("fs");
const src = fs.readFileSync(__dirname + "/../api/orders.js", "utf8");
const ini = src.indexOf("const nrmTxt = t =>"), fin = src.indexOf("// ── Cotización histórica del dólar");
const asignarAnuncio = new Function(src.slice(ini, fin).replace("export function", "function") + "; return asignarAnuncio;")();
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
console.log(`${ok} bien, ${mal} mal`); process.exit(mal ? 1 : 0);
