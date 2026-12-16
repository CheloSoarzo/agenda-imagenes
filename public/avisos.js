// Avisos de turnos (módulo «Tótem y turnos»): sonido + aviso del computador + contador en la pestaña.
//   - Recepción: cuando alguien saca número en el tótem («Nuevo turno C-012 · Pedro M. · hora 10:20»).
//   - Médico: cuando recepción termina con un paciente suyo y pasa a esperarlo («Pedro M. está esperando»).
// Funciona con la agenda abierta en el navegador (aunque esté minimizada). Si el módulo de turnos está apagado,
// no hace nada. Lo ya avisado se guarda en este navegador, para no repetir el aviso en otra pestaña.
(() => {
  if (window.__avisos) return; window.__avisos = true;
  const CADA = 5000;
  // Guardado en el navegador; si no se puede (modo privado estricto), queda solo en esta pestaña
  const mem = {};
  const lsGet = (k, d) => { try { const v = localStorage.getItem(k); if (v != null) return JSON.parse(v); } catch {} return k in mem ? mem[k] : d; };
  const lsSet = (k, v) => { mem[k] = v; try { localStorage.setItem(k, JSON.stringify(v)); } catch {} };
  const tituloBase = document.title;
  let rol = "", audio = null, apagado = false;

  // ---------- sonido (dos tonos cortos, sin archivos) ----------
  const prepararAudio = () => { try { audio = audio || new (window.AudioContext || window.webkitAudioContext)(); if (audio.state === "suspended") audio.resume(); } catch {} };
  addEventListener("pointerdown", prepararAudio, { once: false, passive: true });
  addEventListener("keydown", prepararAudio, { passive: true });
  function sonar() {
    if (lsGet("avisos:silencio", false) || !audio) return;
    try {
      const t0 = audio.currentTime;
      [[880, 0], [1175, 0.18]].forEach(([f, d]) => {
        const o = audio.createOscillator(), g = audio.createGain();
        o.type = "sine"; o.frequency.value = f; o.connect(g); g.connect(audio.destination);
        g.gain.setValueAtTime(0.0001, t0 + d); g.gain.exponentialRampToValueAtTime(0.25, t0 + d + 0.02);
        g.gain.exponentialRampToValueAtTime(0.0001, t0 + d + 0.16); o.start(t0 + d); o.stop(t0 + d + 0.18);
      });
    } catch {}
  }

  // ---------- aviso en pantalla (dentro de la página) ----------
  const css = document.createElement("style");
  css.textContent = `#avisos-pila{position:fixed;right:16px;bottom:16px;z-index:9999;display:flex;flex-direction:column;gap:8px;max-width:340px}
  .aviso-t{background:#0f2b3d;color:#fff;border-radius:10px;padding:12px 14px;box-shadow:0 6px 24px rgba(0,0,0,.25);font:14px/1.35 system-ui,sans-serif;cursor:pointer;animation:avIn .25s ease-out}
  .aviso-t b{display:block;font-size:15px;margin-bottom:2px;padding-right:18px}.aviso-t{position:relative}.aviso-t::after{content:'×';position:absolute;top:8px;right:12px;opacity:.7;font-size:18px}.aviso-t.alerta{background:#8a3b12}
  #avisos-activar{position:fixed;left:50%;transform:translateX(-50%);bottom:16px;z-index:9998;background:#fff;border:1px solid #cfd8e3;border-radius:999px;padding:8px 10px 8px 16px;box-shadow:0 4px 16px rgba(0,0,0,.12);font:14px system-ui,sans-serif;display:flex;gap:10px;align-items:center}
  #avisos-activar button{border:0;border-radius:999px;padding:6px 12px;font:inherit;font-weight:600;cursor:pointer;background:#1f5fa8;color:#fff}
  #avisos-activar button.no{background:transparent;color:#55606e;font-weight:400}
  @keyframes avIn{from{opacity:0;transform:translateY(8px)}to{opacity:1;transform:none}}`;
  document.head.appendChild(css);
  function enPagina(titulo, texto, alerta) {
    let pila = document.getElementById("avisos-pila");
    if (!pila) { pila = document.createElement("div"); pila.id = "avisos-pila"; pila.setAttribute("role", "status"); document.body.appendChild(pila); }
    const d = document.createElement("div"); d.className = "aviso-t" + (alerta ? " alerta" : "");
    const b = document.createElement("b"); b.textContent = titulo; d.append(b, document.createTextNode(texto));
    // Queda hasta que alguien lo toque (si nadie estaba mirando, igual lo ve al volver); máximo 4 en pantalla
    d.title = "Tocar para cerrar"; d.onclick = () => d.remove(); pila.appendChild(d);
    while (pila.children.length > 4) pila.firstChild.remove();
  }
  function avisar(titulo, texto, tag, alerta) {
    enPagina(titulo, texto, alerta); sonar();
    if ("Notification" in window && Notification.permission === "granted" && document.visibilityState !== "visible") {
      try { const n = new Notification(titulo, { body: texto, tag, renotify: false }); n.onclick = () => { focus(); n.close(); }; } catch {}
    }
  }

  // ---------- botón para activar los avisos del computador (el navegador pide permiso con un clic) ----------
  function ofrecerPermiso() {
    if (!("Notification" in window) || Notification.permission !== "default" || lsGet("avisos:no-preguntar", false)) return;
    const d = document.createElement("div"); d.id = "avisos-activar";
    d.innerHTML = '<span>🔔 ¿Activar avisos de turnos en este computador?</span><button type="button">Activar</button><button type="button" class="no">Ahora no</button>';
    const [si, no] = d.querySelectorAll("button");
    si.onclick = async () => { prepararAudio(); try { await Notification.requestPermission(); } catch {} d.remove(); };
    no.onclick = () => { lsSet("avisos:no-preguntar", true); d.remove(); };
    document.body.appendChild(d);
  }

  // ---------- revisar turnos ----------
  const esperaMeson = (t) => t.etapa === "meson" && t.estado === "espera";
  const esperaBox = (t) => t.etapa === "box" && t.estado === "espera";
  async function revisar() {
    if (apagado) return;
    let d;
    try {
      const r = await fetch("/api/turnos", { headers: { Accept: "application/json" } });
      if (r.status === 404 || r.status === 403) { apagado = true; return; }   // módulo de turnos apagado
      if (!r.ok) return;                                                    // sesión vencida u otro error: reintenta
      d = await r.json();
    } catch { return; }
    const lista = d.turnos || [];
    const medico = rol === "medico";
    const pendientes = lista.filter(medico ? esperaBox : esperaMeson);
    document.title = (pendientes.length ? `(${pendientes.length}) ` : "") + tituloBase;
    // Ya avisados hoy en este navegador (compartido entre pestañas). Se borran los días anteriores.
    const k = `avisos:${d.hoy}:${medico ? "box" : "meson"}`;
    let claves = []; try { claves = Object.keys(localStorage); } catch {}
    for (const x of claves) if (/^avisos:\d{4}-/.test(x) && !x.startsWith(`avisos:${d.hoy}:`)) { try { localStorage.removeItem(x); } catch {} }
    const guardados = lsGet(k, null);
    if (guardados === null) { lsSet(k, pendientes.map((t) => t.id)); return; }   // primera vez hoy: no avisa lo que ya estaba
    const vistos = new Set(guardados);
    const nuevos = pendientes.filter((t) => !vistos.has(t.id));
    if (!nuevos.length) return;
    nuevos.forEach((t) => vistos.add(t.id)); lsSet(k, [...vistos]);
    for (const t of nuevos.slice(0, 4)) {
      const quien = t.nombre_corto || (t.paciente ? t.paciente.split(" ")[0] : "");
      const hora = t.cita_hora ? ` · hora ${t.cita_hora}` : "";
      if (medico) avisar(`${quien || "Un paciente"} está esperando`, `Turno ${t.codigo}${hora}`, "box-" + t.id);
      else if (t.sin_cita) avisar(`Nuevo turno ${t.codigo}`, `${quien} marcó su RUT, pero no tiene hora hoy`, "meson-" + t.id, true);
      else if (t.letra === "A") avisar(`Nuevo turno ${t.codigo}`, "Sin hora / otros trámites", "meson-" + t.id);
      else avisar(`Nuevo turno ${t.codigo}`, `${quien}${hora}${t.agenda_txt ? " · " + t.agenda_txt : ""}`, "meson-" + t.id);
    }
    if (nuevos.length > 4) enPagina(`Y ${nuevos.length - 4} más`, "Revisa la lista de turnos.");
  }

  async function iniciar() {
    try { const r = await fetch("/api/me"); if (!r.ok) return; rol = (await r.json()).rol || ""; } catch { return; }
    if (rol === "lectura") return;
    await revisar();
    if (apagado) return;
    ofrecerPermiso();
    setInterval(revisar, CADA);
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", iniciar); else iniciar();
})();
