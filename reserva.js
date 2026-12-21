// Reserva en línea (módulo «Reserva en línea»): página pública /reservar para enlazar desde la web del centro.
//
// El paciente elige qué reservar (consulta con un médico, Rayos X o Scanner), el día y una hora libre, escribe sus
// datos y la hora queda RESERVADA AL TIRO en la agenda (estado «Agendado», con la nota «🌐 Reserva en línea»).
// Recibe un código y un enlace para anular. Reglas:
//   - Se muestran 30 días; se puede reservar y anular hasta 2 horas antes.
//   - Médicos: solo los marcados «en línea» que tienen horario de atención; respeta sus bloqueos y su duración.
//   - Rayos X y Scanner: horario semanal y duración propios de la reserva en línea (Administrador → Reserva en línea),
//     y solo los exámenes que el administrador elige.
//   - Sin feriados. Contra abusos: RUT válido, máximo 3 reservas futuras por RUT, máximo 6 reservas por hora por IP,
//     y un campo trampa para robots.
const crypto = require("crypto");

module.exports = function reserva(db, h) {
  const { ahoraCaja, hoyCaja, fallo, plain, txt, leerCuerpo, ipDe, integ, clin, CENTRO, LOGO, crearCitaWeb, cancelarCitaWeb } = h;
  const DIAS_VISTA = 30, MIN_ANTES = 120, MAX_POR_RUT = 3, MAX_POR_IP_HORA = 6;
  const EQUIPOS_WEB = { rx: "Rayos X", tc: "Scanner (TC)" };
  const reF = /^\d{4}-\d{2}-\d{2}$/, reHH = /^([01]\d|2[0-3]):[0-5]\d$/;
  const min = (hh) => Number(hh.slice(0, 2)) * 60 + Number(hh.slice(3, 5));
  const hhmm = (m) => String(Math.floor(m / 60)).padStart(2, "0") + ":" + String(m % 60).padStart(2, "0");
  const diaSemana = (f) => { const d = new Date(f + "T12:00:00Z").getUTCDay(); return d === 0 ? 7 : d; };
  const sumarDias = (f, n) => { const d = new Date(f + "T12:00:00Z"); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
  // Feriados nacionales de Chile (los mismos de la agenda). Actualizar cada año.
  const FERIADOS = new Set([
    "2026-01-01", "2026-04-03", "2026-04-04", "2026-05-01", "2026-05-21", "2026-06-21", "2026-06-29", "2026-07-16", "2026-08-15",
    "2026-09-18", "2026-09-19", "2026-10-12", "2026-10-31", "2026-11-01", "2026-12-08", "2026-12-25",
    "2027-01-01", "2027-03-26", "2027-03-27", "2027-05-01", "2027-05-21", "2027-06-21", "2027-06-28", "2027-07-16", "2027-08-15",
    "2027-09-17", "2027-09-18", "2027-09-19", "2027-10-11", "2027-10-31", "2027-11-01", "2027-12-08", "2027-12-25"]);

  db.exec(`CREATE TABLE IF NOT EXISTS reservas_web (
    cita_id INTEGER PRIMARY KEY REFERENCES citas(id) ON DELETE CASCADE,
    token_hash TEXT NOT NULL UNIQUE,   -- el enlace para anular lleva el token; aquí solo se guarda su huella
    codigo TEXT NOT NULL,              -- código corto que ve el paciente (ej. W-4K7P)
    ip TEXT NOT NULL DEFAULT '',
    creado TEXT NOT NULL,
    anulado TEXT NOT NULL DEFAULT ''
  );`);

  // ---------- configuración (Administrador → Reserva en línea) ----------
  const CFG_BASE = {
    activa: false,
    aviso: "",        // texto que ve el paciente arriba (ej. «Traiga su orden médica y su cédula»)
    agendas: {
      rx: { on: false, duracion: 15, bloques: [1, 2, 3, 4, 5].map((dia) => ({ dia, desde: "08:30", hasta: "17:30" })), examenes: [],
        prep: "Traiga su orden médica y su cédula de identidad." },
      tc: { on: false, duracion: 30, bloques: [1, 2, 3, 4, 5].map((dia) => ({ dia, desde: "08:30", hasta: "17:30" })), examenes: [],
        prep: "Traiga su orden médica y su cédula. Si su examen es con contraste, venga con 4 horas de ayuno y su examen de creatinina reciente." },
    },
  };
  function config() {
    let c = {};
    try { c = JSON.parse(db.prepare("SELECT valor FROM meta WHERE clave = 'reserva_config'").get()?.valor || "{}"); } catch {}
    const out = { ...CFG_BASE, ...c, agendas: { ...CFG_BASE.agendas } };
    for (const [k, v] of Object.entries(c.agendas || {})) out.agendas[k] = { ...(CFG_BASE.agendas[k] || {}), ...v };
    return out;
  }
  function guardarConfig(b) {
    const c = config();
    if (b.activa !== undefined) c.activa = b.activa === true;
    if (b.aviso !== undefined) c.aviso = txt(b.aviso, 400);
    for (const [k, v] of Object.entries(b.agendas || {})) {
      if (!(EQUIPOS_WEB[k] || /^m\d+$/.test(k))) continue;
      const a = { ...(c.agendas[k] || {}) };
      if (v.on !== undefined) a.on = v.on === true;
      if (EQUIPOS_WEB[k]) {
        if (v.duracion !== undefined) {
          a.duracion = Math.round(Number(v.duracion));
          if (!(a.duracion >= 5 && a.duracion <= 120)) fallo(400, `La duración de ${EQUIPOS_WEB[k]} debe estar entre 5 y 120 minutos.`);
        }
        if (v.bloques !== undefined) {
          a.bloques = (Array.isArray(v.bloques) ? v.bloques : []).slice(0, 30)
            .map((x) => ({ dia: Math.round(Number(x.dia)), desde: txt(x.desde, 5), hasta: txt(x.hasta, 5) }));
          for (const x of a.bloques)
            if (!(x.dia >= 1 && x.dia <= 7) || !reHH.test(x.desde) || !reHH.test(x.hasta) || min(x.hasta) <= min(x.desde))
              fallo(400, `Revisa el horario de ${EQUIPOS_WEB[k]}: cada bloque necesita día, hora de inicio y una hora de término posterior.`);
        }
        if (v.examenes !== undefined) {
          const validos = new Set(db.prepare("SELECT codigo FROM aranceles WHERE equipo = ? AND activo = 1").all(k).map((r) => r.codigo));
          a.examenes = (Array.isArray(v.examenes) ? v.examenes : []).map((x) => txt(x, 20)).filter((x) => validos.has(x)).slice(0, 80);
        }
        if (v.prep !== undefined) a.prep = txt(v.prep, 600);
      }
      c.agendas[k] = a;
    }
    db.prepare("INSERT INTO meta (clave, valor) VALUES ('reserva_config', ?) ON CONFLICT(clave) DO UPDATE SET valor = excluded.valor").run(JSON.stringify(c));
    return c;
  }

  // ---------- qué se puede reservar ----------
  const tieneProf = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='profesionales'").get();
  const medicos = () => (tieneProf && clin.activo ? db.prepare(`SELECT p.* FROM profesionales p WHERE p.activo = 1 AND COALESCE(p.eliminado,0) = 0
      AND EXISTS (SELECT 1 FROM horarios h WHERE h.profesional_id = p.id) ORDER BY p.nombre`).all().map(plain) : []);
  const precio = (total, bonif, part) => ({ fonasa: total ? Math.max(0, total - bonif) : null, particular: part || total || null });
  function opciones(cfg = config(), conTodo = false) {
    const out = [];
    for (const p of medicos()) {
      const k = "m" + p.id, a = cfg.agendas[k] || {};
      if (!conTodo && !a.on) continue;
      out.push({ id: k, tipo: "consulta", nombre: `${p.titulo || ""} ${p.nombre}`.trim(), especialidad: p.especialidad || "",
        duracion: Number(p.duracion) || 20, on: !!a.on, precio: precio(Number(p.fonasa_total) || 0, Number(p.fonasa_bonif) || 0, Number(p.particular) || 0) });
    }
    for (const [k, nombre] of Object.entries(EQUIPOS_WEB)) {
      const a = cfg.agendas[k];
      if (!conTodo && !(a.on && a.examenes.length && a.bloques.length)) continue;
      const ar = db.prepare("SELECT * FROM aranceles WHERE equipo = ? AND activo = 1 ORDER BY nombre").all(k).map(plain);
      const elegidos = conTodo ? ar : ar.filter((x) => a.examenes.includes(x.codigo));
      out.push({ id: k, tipo: "examen", nombre, duracion: a.duracion, on: !!a.on, prep: a.prep || "",
        examenes: elegidos.map((x) => ({ codigo: x.codigo, nombre: x.nombre, elegido: a.examenes.includes(x.codigo),
          precio: precio(x.fonasa_total, x.fonasa_bonif, x.particular) })),
        ...(conTodo ? { bloques: a.bloques } : {}) });
    }
    return out;
  }

  // ---------- horas libres ----------
  function bloquesDe(agenda, fecha, cfg) {
    const dia = diaSemana(fecha);
    if (EQUIPOS_WEB[agenda]) return { bloques: cfg.agendas[agenda].bloques.filter((b) => b.dia === dia), dur: cfg.agendas[agenda].duracion, cortes: [] };
    const pid = Number(agenda.slice(1));
    const p = db.prepare("SELECT duracion FROM profesionales WHERE id = ?").get(pid);
    const bloques = db.prepare("SELECT dia, desde, hasta FROM horarios WHERE profesional_id = ? AND dia = ?").all(pid, dia).map(plain);
    const cortes = db.prepare("SELECT hora_desde, hora_hasta FROM bloqueos WHERE profesional_id = ? AND desde_fecha <= ? AND hasta_fecha >= ?")
      .all(pid, fecha, fecha).map((b) => (b.hora_desde ? [min(b.hora_desde), min(b.hora_hasta)] : [0, 24 * 60]));
    return { bloques, dur: Number(p?.duracion) || 20, cortes };
  }
  function horasLibres(agenda, fecha, cfg = config()) {
    const hoy = hoyCaja();
    if (!reF.test(fecha) || fecha < hoy || fecha > sumarDias(hoy, DIAS_VISTA) || FERIADOS.has(fecha)) return [];
    const { bloques, dur, cortes } = bloquesDe(agenda, fecha, cfg);
    if (!bloques.length) return [];
    const ocupado = [...cortes, ...db.prepare("SELECT hora, duracion FROM citas WHERE equipo = ? AND fecha = ? AND estado NOT IN ('cancelado','ausente')")
      .all(agenda, fecha).map((c) => [min(c.hora), min(c.hora) + (Number(c.duracion) || 15)])];
    const ahora = ahoraCaja(), limite = fecha === hoy ? min(ahora.slice(11, 16)) + MIN_ANTES : -1;
    const libres = [];
    for (const b of bloques)
      for (let t = min(b.desde); t + dur <= min(b.hasta); t += dur)
        if (t >= limite && !ocupado.some(([a, z]) => t < z && t + dur > a)) libres.push(hhmm(t));
    return [...new Set(libres)].sort();
  }
  function opcion(agenda, cfg) {
    const o = opciones(cfg).find((x) => x.id === agenda);
    if (!o) fallo(404, "Esa agenda no está disponible para reservar en línea.");
    return o;
  }

  // ---------- contra abusos ----------
  const porIp = new Map();
  // Cuenta solo las reservas hechas (no los intentos fallidos)
  const recientes = (ip) => (porIp.get(ip) || []).filter((x) => Date.now() - x < 3600e3);
  function frenoIp(ip) {
    if (recientes(ip).length >= MAX_POR_IP_HORA) fallo(429, "Se hicieron muchas reservas desde esta conexión. Intente más tarde o llame al centro.");
  }
  function contarIp(ip) {
    if (porIp.size > 5000) porIp.clear();
    porIp.set(ip, [...recientes(ip), Date.now()]);
  }
  const SQL_RUT = "UPPER(REPLACE(REPLACE(REPLACE(c.rut,'.',''),'-',''),' ',''))";
  const huella = (t) => crypto.createHash("sha256").update("reserva:" + t).digest("hex");
  const rutFmt = (r) => r.slice(0, -1).replace(/\B(?=(\d{3})+(?!\d))/g, ".") + "-" + r.slice(-1);
  const resumen = (c, r) => {
    const o = opciones(config(), true).find((x) => x.id === c.equipo);
    return { codigo: r.codigo, fecha: c.fecha, hora: c.hora, agenda: o ? o.nombre : "", especialidad: o?.especialidad || "",
      examen: c.examen || "", paciente: c.paciente, prep: o?.prep || "", estado: c.estado, anulada: !!r.anulado || c.estado === "cancelado",
      puede_anular: !r.anulado && c.estado !== "cancelado" && ["agendado", "confirmado"].includes(c.estado) && minutosHasta(c.fecha, c.hora) >= MIN_ANTES };
  };
  function minutosHasta(fecha, hora) {
    const a = ahoraCaja();
    const ms = Date.parse(`${fecha}T${hora}:00Z`) - Date.parse(`${a.slice(0, 10)}T${a.slice(11, 16)}:00Z`);
    return Math.floor(ms / 60000);
  }
  const reservaDeToken = (t) => {
    const tok = String(t || "").trim();
    if (!/^[\w-]{20,60}$/.test(tok)) fallo(404, "No encontramos esa reserva. Revise el enlace.");
    const r = db.prepare("SELECT * FROM reservas_web WHERE token_hash = ?").get(huella(tok));
    if (!r) fallo(404, "No encontramos esa reserva. Revise el enlace.");
    const c = db.prepare("SELECT * FROM citas WHERE id = ?").get(r.cita_id);
    if (!c) fallo(404, "Esa reserva ya no existe. Llame al centro si tiene dudas.");
    return [plain(r), plain(c)];
  };
  const exigirActiva = () => { const c = config(); if (!c.activa) fallo(404, "La reserva en línea no está disponible en este momento."); return c; };

  const rutas = [
    // ----- público (sin usuario) -----
    ["GET", /^\/api\/reserva\/info$/, "libre", async () => {
      const cfg = config();
      return [200, { activa: cfg.activa, centro: CENTRO, logo: LOGO, aviso: cfg.aviso, dias_vista: DIAS_VISTA, minutos_antes: MIN_ANTES,
        opciones: cfg.activa ? opciones(cfg) : [] }];
    }],
    ["GET", /^\/api\/reserva\/dias$/, "libre", async (req, u, url) => {
      const cfg = exigirActiva(), ag = String(url.searchParams.get("agenda") || "");
      opcion(ag, cfg);
      const hoy = hoyCaja(), dias = [];
      for (let i = 0; i <= DIAS_VISTA; i++) { const f = sumarDias(hoy, i), n = horasLibres(ag, f, cfg).length; if (n) dias.push({ fecha: f, libres: n }); }
      return [200, dias];
    }],
    ["GET", /^\/api\/reserva\/horas$/, "libre", async (req, u, url) => {
      const cfg = exigirActiva(), ag = String(url.searchParams.get("agenda") || "");
      opcion(ag, cfg);
      return [200, horasLibres(ag, String(url.searchParams.get("fecha") || ""), cfg)];
    }],
    ["POST", /^\/api\/reserva$/, "libre", async (req) => {
      const cfg = exigirActiva();
      const b = await leerCuerpo(req);
      if (txt(b.sitio, 100)) fallo(400, "No se pudo reservar.");          // campo trampa: las personas no lo ven
      const ag = txt(b.agenda, 6), o = opcion(ag, cfg);
      const fecha = txt(b.fecha, 10), hora = txt(b.hora, 5);
      const nombre = txt(b.nombre, 120).replace(/\s+/g, " ").trim(), rut = integ.normRut(txt(b.rut, 20));
      const telefono = txt(b.telefono, 30).replace(/[^\d+ ]/g, "").trim(), email = txt(b.email, 120).toLowerCase();
      const prevision = ["Fonasa", "Isapre", "Particular"].includes(b.prevision) ? b.prevision : "";
      if (nombre.split(" ").length < 2) fallo(400, "Escriba su nombre y apellido.");
      if (rut.length < 7 || !integ.rutValido(rut)) fallo(400, "El RUT no es válido. Revíselo.");
      if (telefono.replace(/\D/g, "").length < 8) fallo(400, "Escriba un teléfono de contacto.");
      if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) fallo(400, "El correo no es válido.");
      if (!prevision) fallo(400, "Elija su previsión.");
      let examenes = [];
      if (o.tipo === "examen") {
        const ex = o.examenes.find((x) => x.codigo === txt(b.examen, 20));
        if (!ex) fallo(400, "Elija el examen.");
        if (b.orden !== true) fallo(400, "Para reservar un examen necesita una orden médica.");
        examenes = [{ codigo: ex.codigo, nombre: ex.nombre }];
      } else {
        const p = db.prepare("SELECT consulta_codigo FROM profesionales WHERE id = ?").get(Number(ag.slice(1)));
        const ar = clin.arancelDe ? clin.arancelDe(ag) : [];
        const consulta = ar.find((x) => x.tipo === "consulta") || (p?.consulta_codigo ? { codigo: p.consulta_codigo } : null);
        if (consulta) examenes = [{ codigo: consulta.codigo, nombre: consulta.nombre || "" }];
      }
      // Máximo de reservas futuras por RUT (todas las agendas)
      const futuras = db.prepare(`SELECT COUNT(*) n FROM citas c JOIN reservas_web r ON r.cita_id = c.id
        WHERE ${SQL_RUT} = ? AND c.fecha >= ? AND c.estado IN ('agendado','confirmado')`).get(rut, hoyCaja()).n;
      if (futuras >= MAX_POR_RUT) fallo(409, `Ya tiene ${futuras} horas reservadas en línea. Para más horas, llame al centro.`);
      frenoIp(ipDe(req));
      // La hora tiene que seguir libre (otra persona pudo tomarla recién)
      if (!horasLibres(ag, fecha, cfg).includes(hora)) fallo(409, "Esa hora ya no está disponible. Elija otra, por favor.");
      const token = crypto.randomBytes(24).toString("base64url");
      const codigo = "W-" + crypto.randomBytes(3).toString("hex").toUpperCase().slice(0, 5);
      const id = crearCitaWeb(req, {
        fecha, hora, duracion: o.tipo === "consulta" ? o.duracion : cfg.agendas[ag].duracion, equipo: ag, paciente: nombre.toUpperCase(),
        rut: rutFmt(rut), telefono, email, prevision, estado: "agendado", examenes,
        medico: o.tipo === "consulta" ? o.nombre : "",
        notas: `🌐 Reserva en línea ${codigo} (${ahoraCaja().slice(0, 16)})` + (o.tipo === "examen" ? " · dice tener orden médica" : ""),
      });
      db.prepare("INSERT INTO reservas_web (cita_id, token_hash, codigo, ip, creado) VALUES (?,?,?,?,?)").run(id, huella(token), codigo, String(ipDe(req) || ""), ahoraCaja());
      contarIp(ipDe(req));
      const c = plain(db.prepare("SELECT * FROM citas WHERE id = ?").get(id));
      return [201, { token, ...resumen(c, { codigo, anulado: "" }) }];
    }],
    ["GET", /^\/api\/reserva\/mia$/, "libre", async (req, u, url) => {
      const [r, c] = reservaDeToken(url.searchParams.get("t"));
      return [200, { ...resumen(c, r), centro: CENTRO, logo: LOGO }];
    }],
    ["POST", /^\/api\/reserva\/anular$/, "libre", async (req) => {
      const b = await leerCuerpo(req);
      const [r, c] = reservaDeToken(b.t);
      const x = resumen(c, r);
      if (x.anulada) return [200, x];
      if (!x.puede_anular) fallo(409, "Ya no se puede anular en línea (faltan menos de 2 horas o el paciente ya llegó). Llame al centro.");
      cancelarCitaWeb(req, c.id, `Anulada por el paciente en línea (${r.codigo})`);
      db.prepare("UPDATE reservas_web SET anulado = ? WHERE cita_id = ?").run(ahoraCaja(), c.id);
      return [200, resumen(plain(db.prepare("SELECT * FROM citas WHERE id = ?").get(c.id)), { ...r, anulado: "si" })];
    }],

    // ----- configuración (administrador) -----
    ["GET", /^\/api\/reserva\/config$/, "admin", async () => {
      const cfg = config();
      return [200, { activa: cfg.activa, aviso: cfg.aviso, opciones: opciones(cfg, true), sin_horario: tieneProf && clin.activo
        ? db.prepare(`SELECT titulo, nombre FROM profesionales p WHERE activo = 1 AND COALESCE(eliminado,0) = 0
            AND NOT EXISTS (SELECT 1 FROM horarios h WHERE h.profesional_id = p.id) ORDER BY nombre`).all().map((p) => `${p.titulo || ""} ${p.nombre}`.trim()) : [] }];
    }],
    ["PUT", /^\/api\/reserva\/config$/, "admin", async (req) => {
      guardarConfig(await leerCuerpo(req));
      const cfg = config();
      return [200, { activa: cfg.activa, aviso: cfg.aviso, opciones: opciones(cfg, true) }];
    }],
  ];
  return { rutas, horasLibres, config };
};
