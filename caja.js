// Caja: totales de un día o período. Lo usan la pantalla de caja (server.js) y el resumen diario por correo
// (scripts/resumen-caja.js), así ambos muestran exactamente los mismos números.
const db = require("./db");

const CAJA_TZ = process.env.CAJA_TZ || "America/Santiago";
const plainAll = (a) => a.map((o) => (o ? { ...o } : o));

// ---------- Varias cajas (opcional) ----------
// Sin cajas definidas, todo es una sola caja del día (como siempre, cierres en la tabla «cierres»).
// Con cajas (ej. «Imágenes» = tc,rx,eco · «Consultas» = m1,m2), cada una se cierra por separado (tabla «cierres_cajas»).
// La caja 0 («General») reúne las agendas que no están en ninguna caja y sigue usando la tabla «cierres».
db.exec(`CREATE TABLE IF NOT EXISTS cajas (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  nombre TEXT NOT NULL,
  agendas TEXT NOT NULL DEFAULT '',          -- agendas separadas por coma (tc,rx,eco,m1…)
  creado TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS cierres_cajas (
  fecha TEXT NOT NULL,
  caja_id INTEGER NOT NULL,
  usuario_id INTEGER REFERENCES usuarios(id) ON DELETE SET NULL,
  creado TEXT NOT NULL DEFAULT (datetime('now')),
  resumen TEXT NOT NULL,
  efectivo_contado INTEGER NOT NULL DEFAULT 0,
  diferencia INTEGER NOT NULL DEFAULT 0,
  observaciones TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (fecha, caja_id)
);`);
const listaAgendas = (t) => String(t || "").split(",").map((x) => x.trim()).filter(Boolean);
function cajas() {
  return plainAll(db.prepare("SELECT id, nombre, agendas FROM cajas ORDER BY nombre").all()).map((c) => ({ ...c, agendas: listaAgendas(c.agendas) }));
}
const asignadas = () => cajas().flatMap((c) => c.agendas);
function cajaDeAgenda(equipo) {
  const c = cajas().find((x) => x.agendas.includes(equipo));
  return c ? c.id : 0;
}
// Filtro de pagos: { caja: id } (0 = General) o { agendas: [...] } (selección libre)
function filtroPagos(opc = {}) {
  if (opc.caja !== undefined && opc.caja !== null && opc.caja !== "") {
    const id = Number(opc.caja) || 0;
    if (id) { const c = cajas().find((x) => x.id === id); return { sql: inSql("IN", c ? c.agendas : []), caja: id }; }
    const a = asignadas();
    return { sql: a.length ? inSql("NOT IN", a) : { where: "", args: [] }, caja: 0 };
  }
  if (Array.isArray(opc.agendas) && opc.agendas.length) return { sql: inSql("IN", opc.agendas), libre: true };
  return { sql: { where: "", args: [] }, caja: cajas().length ? null : 0 };
}
function inSql(op, lista) {
  if (!lista.length) return { where: op === "IN" ? " AND 0" : "", args: [] };
  return { where: ` AND p.equipo ${op} (${lista.map(() => "?").join(",")})`, args: lista };
}

function hoyCaja() {
  return new Intl.DateTimeFormat("en-CA", { timeZone: CAJA_TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
}

// ---------- Tarjetas (Klap): comisión y depósito estimado ----------
// Feriados nacionales de Chile (para el día hábil del depósito). Actualizar cada año (igual que en public/index.html).
const FERIADOS = new Set([
  "2026-01-01", "2026-04-03", "2026-04-04", "2026-05-01", "2026-05-21", "2026-06-21", "2026-06-29", "2026-07-16", "2026-08-15",
  "2026-09-18", "2026-09-19", "2026-10-12", "2026-10-31", "2026-11-01", "2026-12-08", "2026-12-25",
  "2027-01-01", "2027-03-26", "2027-03-27", "2027-05-01", "2027-05-21", "2027-06-21", "2027-06-28", "2027-07-16", "2027-08-15",
  "2027-09-17", "2027-09-18", "2027-09-19", "2027-10-11", "2027-10-31", "2027-11-01", "2027-12-08", "2027-12-25"]);
function habilSiguiente(fecha, dias = 1) {
  const d = new Date(fecha + "T12:00:00Z");
  while (dias > 0) {
    d.setUTCDate(d.getUTCDate() + 1);
    const iso = d.toISOString().slice(0, 10), w = d.getUTCDay();
    if (w !== 0 && w !== 6 && !FERIADOS.has(iso)) dias--;
  }
  return d.toISOString().slice(0, 10);
}
// Tasas del contrato con Klap (13/11/2026): débito 0,59 %, crédito 1,33 %, 0,0017 UF por operación, todo + IVA.
// Se cambian en Caja → «Comisiones tarjetas». v:2 = tasas del contrato (reemplaza las referenciales de antes).
const TARJETAS_DEF = { v: 2, proveedor: "Klap", debito: 0.59, credito: 1.33, fijo_uf: 0.0017, iva: true, dias: 1 };

// ---------- Valor de la UF (para el cargo fijo por operación) ----------
const UF_RESPALDO = 41300;                   // si nunca se pudo consultar (aprox. noviembre 2026)
function valorUF() {
  try { const u = JSON.parse(db.prepare("SELECT valor FROM meta WHERE clave = 'uf'").get()?.valor || "null"); if (u && u.valor > 0) return u; } catch { /* */ }
  return { valor: UF_RESPALDO, fecha: "", aproximado: true };
}
async function actualizarUF() {
  try {
    const r = await fetch("https://mindicador.cl/api/uf", { signal: AbortSignal.timeout(15000) });
    const j = await r.json();
    const s = (j.serie || [])[0];
    if (s && s.valor > 1000) {
      const u = { valor: s.valor, fecha: String(s.fecha || "").slice(0, 10) };
      db.prepare("INSERT INTO meta (clave, valor) VALUES ('uf', ?) ON CONFLICT(clave) DO UPDATE SET valor = excluded.valor").run(JSON.stringify(u));
    }
  } catch { /* sin internet: se usa el último valor guardado */ }
}
function iniciarUF() { actualizarUF(); setInterval(actualizarUF, 6 * 3600 * 1000).unref(); }

function configTarjetas() {
  let c = {};
  try { c = JSON.parse(db.prepare("SELECT valor FROM meta WHERE clave = 'tarjetas'").get()?.valor || "{}"); } catch { c = {}; }
  if (c.v !== 2) c = { proveedor: c.proveedor, dias: c.dias };     // tasas antiguas (referenciales): se usan las del contrato
  const cfg = { ...TARJETAS_DEF, ...Object.fromEntries(Object.entries(c).filter(([, v]) => v !== undefined)) };
  const uf = valorUF();
  cfg.uf = uf.valor; cfg.uf_fecha = uf.fecha; cfg.uf_aproximado = !!uf.aproximado;
  cfg.fijo = Math.round(cfg.fijo_uf * uf.valor * 100) / 100;      // en pesos, con la UF del día
  return cfg;
}
function guardarTarjetas(b) {
  const num = (v, max) => { const n = Number(String(v ?? "").replace(",", ".")); if (!isFinite(n) || n < 0 || n > max) throw new Error("Valor no válido"); return n; };
  const c = { v: 2, proveedor: String(b.proveedor || "Klap").slice(0, 40), debito: num(b.debito, 10), credito: num(b.credito, 10),
    fijo_uf: num(b.fijo_uf, 1), iva: !!b.iva, dias: Math.round(num(b.dias ?? 1, 10)) || 1 };
  db.prepare("INSERT INTO meta (clave, valor) VALUES ('tarjetas', ?) ON CONFLICT(clave) DO UPDATE SET valor = excluded.valor").run(JSON.stringify(c));
  return c;
}
// Ventas con tarjeta de los pagos válidos → comisión aproximada y lo que debería depositarse (por día de depósito)
function calcularTarjetas(validos, partes) {
  const cfg = configTarjetas(), IVA = cfg.iva ? 0.19 : 0;
  const tipo = { "Débito": "debito", "Crédito": "credito" };
  const r = { config: cfg, debito: { cantidad: 0, bruto: 0, comision: 0 }, credito: { cantidad: 0, bruto: 0, comision: 0 },
    bruto: 0, comision: 0, iva: 0, neto: 0, depositos: [] };
  const dep = {};
  for (const p of validos) for (const [m, monto] of partes(p)) {
    const t = tipo[m]; if (!t || !(monto > 0)) continue;
    const com = monto * cfg[t] / 100 + cfg.fijo, iva = com * IVA;
    r[t].cantidad++; r[t].bruto += monto; r[t].comision += com;
    r.bruto += monto; r.comision += com; r.iva += iva;
    const f = habilSiguiente(p.fecha, cfg.dias);
    const d = (dep[f] = dep[f] || { fecha: f, ventas: new Set(), bruto: 0, neto: 0 });
    d.ventas.add(p.fecha); d.bruto += monto; d.neto += monto - com - iva;
  }
  r.neto = r.bruto - r.comision - r.iva;
  for (const k of ["bruto", "comision", "iva", "neto"]) r[k] = Math.round(r[k]);
  for (const t of ["debito", "credito"]) { r[t].bruto = Math.round(r[t].bruto); r[t].comision = Math.round(r[t].comision); }
  r.depositos = Object.values(dep).sort((a, b) => a.fecha.localeCompare(b.fecha))
    .map((d) => ({ fecha: d.fecha, ventas: [...d.ventas].sort(), bruto: Math.round(d.bruto), neto: Math.round(d.neto) }));
  return r;
}

// Resumen de caja de un día o de un período (desde–hasta, ambos incluidos)
function resumenCaja(desde, hasta = desde, opc = {}) {
  const f = filtroPagos(opc);
  const pagos = plainAll(db.prepare(`SELECT p.*, u.nombre AS usuario_nombre, ua.nombre AS anulado_por_nombre
    FROM pagos p LEFT JOIN usuarios u ON u.id = p.usuario_id LEFT JOIN usuarios ua ON ua.id = p.anulado_por
    WHERE p.fecha BETWEEN ? AND ?${f.sql.where} ORDER BY p.fecha, p.creado`).all(desde, hasta, ...f.sql.args));
  const pesosTxt = (n) => "$" + Math.round(n || 0).toLocaleString("es-CL");
  for (const p of pagos) p.medio_txt = (p.monto2 > 0 ? `${p.medio} ${pesosTxt(p.copago - p.monto2)} + ${p.medio2} ${pesosTxt(p.monto2)}` : p.medio)
    + (p.cheque ? ` (cheque ${p.cheque})` : "");
  const validos = pagos.filter((p) => !p.anulado);
  const suma = (arr, k) => arr.reduce((t, p) => t + (p[k] || 0), 0);
  // Partes de cada pago por medio (un pago dividido aporta a dos medios)
  const partes = (p) => (p.monto2 > 0 ? [[p.medio, p.copago - p.monto2, true], [p.medio2, p.monto2, false]] : [[p.medio, p.copago, true]]);
  const efectivoDe = (p) => partes(p).filter(([m]) => m === "Efectivo").reduce((t, [, x]) => t + x, 0);
  const porMedio = (lista) => {
    const o = {};
    for (const p of lista) for (const [m, monto, principal] of partes(p)) {
      const g = (o[m] = o[m] || { cantidad: 0, valor: 0, bonificacion: 0, copago: 0, descuento: 0 });
      g.cantidad++; g.copago += monto;
      if (principal) { g.valor += p.valor; g.bonificacion += p.bonificacion; g.descuento += p.descuento || 0; }
    }
    return o;
  };
  const agrupar = (clave, lista) => {
    const o = {};
    for (const p of lista) { const k = p[clave] || "Sin dato"; o[k] = o[k] || { cantidad: 0, valor: 0, bonificacion: 0, copago: 0 };
      o[k].cantidad++; o[k].valor += p.valor; o[k].bonificacion += p.bonificacion; o[k].copago += p.copago; o[k].descuento = (o[k].descuento || 0) + (p.descuento || 0); }
    return o;
  };
  const totales = {
    atenciones: validos.length,
    valor: suma(validos, "valor"),
    bonificacion: suma(validos, "bonificacion"),
    recaudado: suma(validos, "copago"),
    descuentos: suma(validos, "descuento"),
    // Seguros complementarios: parte del copago que pagan las aseguradoras (por cobrar; no es descuento)
    seguros: { cantidad: validos.filter((p) => p.seguro > 0).length, monto: suma(validos, "seguro") },
    por_seguro: Object.fromEntries(Object.entries(validos.filter((p) => p.seguro > 0).reduce((o, p) => {
      const k = p.seguro_nombre || "Sin aseguradora"; (o[k] = o[k] || { cantidad: 0, seguro: 0 }).cantidad++; o[k].seguro += p.seguro; return o; }, {}))),
    con_descuento: validos.filter((p) => p.descuento > 0).length,
    por_descuento: agrupar("descuento_motivo", validos.filter((p) => p.descuento > 0)),
    anulados: pagos.length - validos.length,
    por_medio: porMedio(validos),
    por_prevision: agrupar("prevision", validos),
    por_equipo: agrupar("equipo", validos),
    efectivo_esperado: validos.reduce((t, p) => t + efectivoDe(p), 0),
    tarjetas: calcularTarjetas(validos, partes),
    contraste: { cantidad: validos.filter((p) => p.contraste > 0).length, monto: suma(validos, "contraste") },
    // Bonos comprados por el paciente directo en Fonasa: no hay copago en caja, todo el valor es bonificación
    bonos_externos: { cantidad: validos.filter((p) => p.bono_externo).length, monto: suma(validos.filter((p) => p.bono_externo), "bonificacion") },
  };
  // Cierres: los de la caja elegida (General = tabla «cierres»). Todo junto con varias cajas o selección libre: sin cierre propio
  const cierres = f.caja === null || f.libre ? [] : f.caja
    ? plainAll(db.prepare(`SELECT c.*, u.nombre AS usuario_nombre FROM cierres_cajas c LEFT JOIN usuarios u ON u.id = c.usuario_id
      WHERE c.caja_id = ? AND c.fecha BETWEEN ? AND ? ORDER BY c.fecha`).all(f.caja, desde, hasta)).map((c) => ({ ...c, resumen: JSON.parse(c.resumen) }))
    : plainAll(db.prepare(`SELECT c.*, u.nombre AS usuario_nombre FROM cierres c LEFT JOIN usuarios u ON u.id = c.usuario_id
    WHERE c.fecha BETWEEN ? AND ? ORDER BY c.fecha`).all(desde, hasta)).map((c) => ({ ...c, resumen: JSON.parse(c.resumen) }));
  // Detalle por día (para períodos de varios días)
  const dias = {};
  for (const p of validos) {
    const d = (dias[p.fecha] = dias[p.fecha] || { fecha: p.fecha, atenciones: 0, valor: 0, bonificacion: 0, descuentos: 0, recaudado: 0, efectivo_esperado: 0 });
    d.atenciones++; d.valor += p.valor; d.bonificacion += p.bonificacion; d.descuentos += p.descuento || 0; d.recaudado += p.copago;
    d.efectivo_esperado += efectivoDe(p);
  }
  for (const c of cierres) dias[c.fecha] = dias[c.fecha] || { fecha: c.fecha, atenciones: 0, valor: 0, bonificacion: 0, descuentos: 0, recaudado: 0, efectivo_esperado: 0 };
  const por_dia = Object.values(dias).sort((a, b) => a.fecha.localeCompare(b.fecha)).map((d) => {
    const c = cierres.find((x) => x.fecha === d.fecha);
    return { ...d, cerrada: !!c, efectivo_contado: c ? c.efectivo_contado : null, diferencia: c ? c.diferencia : null, cerrada_por: c ? c.usuario_nombre : null };
  });
  totales.diferencias = cierres.reduce((t, c) => t + c.diferencia, 0);
  const cierre = desde === hasta ? cierres[0] || null : null;
  return { fecha: desde, desde, hasta, un_dia: desde === hasta, hoy: hoyCaja(), pagos, totales, cierre, cierres, por_dia,
    caja: f.caja === undefined ? null : f.caja, libre: !!f.libre, agendas: Array.isArray(opc.agendas) ? opc.agendas : [] };
}
// ¿Está cerrada la caja de ese día para esa agenda? (sin agenda: la caja General)
function cajaCerradaDe(fecha, equipo) {
  const id = equipo ? cajaDeAgenda(equipo) : 0;
  return id ? !!db.prepare("SELECT 1 FROM cierres_cajas WHERE fecha = ? AND caja_id = ?").get(fecha, id)
    : !!db.prepare("SELECT 1 FROM cierres WHERE fecha = ?").get(fecha);
}

module.exports = { resumenCaja, hoyCaja, CAJA_TZ, configTarjetas, guardarTarjetas, habilSiguiente, iniciarUF,
  cajas, cajaDeAgenda, cajaCerradaDe, listaAgendas };
