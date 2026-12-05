const os = require("os");
const path = require("path");
const express = require("express");
const fs = require("fs");
let chromium;
try {
  const pwExtra = require("playwright-extra");
  const stealth = require("puppeteer-extra-plugin-stealth");
  pwExtra.chromium.use(stealth());
  chromium = pwExtra.chromium;
} catch {
  ({ chromium } = require("playwright"));
}

const app = express();
app.disable("x-powered-by");
app.use((req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Cache-Control", "no-store");
  next();
});
app.use(express.json({ limit: "16kb" }));
app.use((req, res, next) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, X-Bridge-Secret");
  if (req.method === "OPTIONS") return res.sendStatus(204);
  next();
});

const TARGET =
  "https://compras.miclaro.com.pe/comprasclaro/?num=&idxp=0&rec=0&root=1&canal=1&admin=0&mp=0#/";
const DNIPERU_TARGET = "https://dniperu.com/buscar-dni-nombres-apellidos/";
const DNIPERU_AJAX_URL = "https://dniperu.com/wp-admin/admin-ajax.php";
const BRIDGE_SECRET = (process.env.CELULAR_API_SECRET || "").trim();

function formatLimaVerification(date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "America/Lima",
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).formatToParts(date);
  const get = (t) => parts.find((p) => p.type === t)?.value || "00";
  return `${get("day")}/${get("month")}/${get("year")}, ${get("hour")}:${get("minute")}:${get("second")}`;
}

function cleanVal(v, fb = "N/D") {
  if (v === undefined || v === null) return fb;
  const s = String(v).replace(/\s+/g, " ").trim();
  return !s || ["null", "undefined", "none", "-", "—"].includes(s.toLowerCase()) ? fb : s.slice(0, 180);
}

function parseDniPeruMessage(jsonPayload, dni) {
  if (!jsonPayload || typeof jsonPayload !== "object" || jsonPayload.success === false) return null;
  const d = jsonPayload.data && typeof jsonPayload.data === "object" ? jsonPayload.data : jsonPayload;
  const rawMsg = typeof d.message === "string" ? d.message : "";
  let nc = cleanVal(d.nombre_completo || d.nombreCompleto, "");
  let nm = cleanVal(d.nombres, "");
  let ap = cleanVal(d.apellido_paterno || d.apellidoPaterno, "");
  let am = cleanVal(d.apellido_materno || d.apellidoMaterno, "");

  if (rawMsg) {
    const cleanMsg = rawMsg.replace(/<br\s*\/?>/gi, "\n").replace(/<[^>]+>/g, "");
    for (const line of cleanMsg.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)) {
      const mf = line.match(/^Nombre\s+Completo\s*:\s*(.+)$/i);
      if (mf) nc = mf[1].trim();
      const mn = line.match(/^Nombres?\s*:\s*(.+)$/i);
      if (mn) nm = mn[1].trim();
      const mp = line.match(/^Apellido\s+Paterno\s*:\s*(.+)$/i);
      if (mp) ap = mp[1].trim();
      const mm = line.match(/^Apellido\s+Materno\s*:\s*(.+)$/i);
      if (mm) am = mm[1].trim();
    }
  }
  if (!nc && (nm || ap || am)) nc = [nm, ap, am].filter(Boolean).join(" ").trim();
  if (!nc && !nm) return null;
  return {
    dni,
    nombre_completo: nc.toUpperCase(),
    nombres: nm.toUpperCase(),
    apellido_paterno: ap.toUpperCase(),
    apellido_materno: am.toUpperCase(),
  };
}

async function consultarDniPeruAjaxDirecto(dni) {
  const headers = {
    "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
    Origin: "https://dniperu.com",
    Referer: DNIPERU_TARGET,
    "X-Requested-With": "XMLHttpRequest",
    Accept: "application/json, text/javascript, */*; q=0.01",
    "User-Agent":
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  };

  try {
    const rTok = await fetch(DNIPERU_AJAX_URL, {
      method: "POST",
      headers,
      body: new URLSearchParams({ action: "cc_get_tokens", context: "buscar_nombres" }).toString(),
    });
    if (!rTok.ok) return null;
    const jTok = await rTok.json().catch(() => null);
    const td = jTok?.data || jTok || {};
    if (!td.cc_token || !td.cc_sig) return null;

    const cookie = (rTok.headers.get("set-cookie") || "")
      .split(/,(?=[^;]+=)/)
      .map((c) => c.split(";")[0].trim())
      .filter(Boolean)
      .join("; ");
    const h2 = cookie ? { ...headers, Cookie: cookie } : headers;

    const rLook = await fetch(DNIPERU_AJAX_URL, {
      method: "POST",
      headers: h2,
      body: new URLSearchParams({
        action: "buscar_nombres",
        dni4: dni,
        cc_token: td.cc_token,
        cc_sig: td.cc_sig,
      }).toString(),
    });
    if (!rLook.ok) return null;
    const jLook = await rLook.json().catch(() => null);
    return parseDniPeruMessage(jLook, dni);
  } catch {
    return null;
  }
}

async function consultarDniPeruEnContexto(context, dni) {
  if (!/^\d{8}$/.test(String(dni || ""))) return null;

  // 1. Intento directo rápido (2 pasos admin-ajax.php)
  const fast = await consultarDniPeruAjaxDirecto(dni);
  if (fast) return fast;

  // 2. Respaldo en Chromium real si hubiera reto Cloudflare
  const page = await context.newPage();
  let jsonIntercepted = null;
  page.on("response", async (res) => {
    try {
      if (res.ok() && res.url().includes("admin-ajax.php")) {
        const j = await res.json();
        const parsed = parseDniPeruMessage(j, dni);
        if (parsed) jsonIntercepted = parsed;
      }
    } catch {}
  });

  try {
    await page.goto(DNIPERU_TARGET, { waitUntil: "domcontentloaded", timeout: 18000 });
    const input = page
      .locator('input[name="dni4"], input[placeholder*="12345678"], input[name*="dni" i], input[maxlength="8"]')
      .first();
    await input.waitFor({ state: "visible", timeout: 8000 });
    await input.fill(dni);
    await page.locator('button:has-text("Consultar"), input[type="submit"][value*="Consultar" i]').first().click({ force: true });

    await page
      .waitForFunction(
        () => /Datos encontrados/i.test((document.body && document.body.innerText) || ""),
        { timeout: 10000 }
      )
      .catch(() => {});

    return jsonIntercepted;
  } catch {
    return jsonIntercepted || null;
  } finally {
    await page.close().catch(() => {});
  }
}

async function consultarOsiptelModalidadEnContexto(context, dni, telefono, operadorHint = "AMERICA MOVIL") {
  if (!/^\d{8}$/.test(String(dni || ""))) return null;
  const telClean = String(telefono || "").replace(/\D/g, "");
  const page = await context.newPage();
  try {
    let apiRows = [];
    page.on("response", async (r) => {
      if (!r.ok()) return;
      const url = r.url();
      const ct = (r.headers()["content-type"] || "").toLowerCase();
      if (ct.includes("json") && /consulta|linea|grid|buscar|doc|data/i.test(url)) {
        try {
          const j = await r.json();
          const list = Array.isArray(j)
            ? j
            : (Array.isArray(j?.aaData) ? j.aaData : (Array.isArray(j?.data) ? j.data : (Array.isArray(j?.lista) ? j.lista : [])));
          if (list.length > 0) apiRows = list;
        } catch {}
      }
    });

    await page.goto("https://checatuslineas.osiptel.gob.pe/", {
      waitUntil: "domcontentloaded",
      timeout: 22000,
    });

    // Seleccionar Tipo Documento = DNI
    const selDoc = page.locator("select").first();
    if (await selDoc.isVisible({ timeout: 5000 }).catch(() => false)) {
      await selDoc.selectOption({ label: "DNI" }).catch(async () => {
        await selDoc.selectOption("1").catch(() => {});
      });
    }

    // Ingresar N° Documento (DNI)
    const numInput = page
      .locator('#NumeroDocumento, input[name*="Documento"], input[id*="Doc"], input[type="text"]:visible')
      .first();
    await numInput.waitFor({ state: "visible", timeout: 8000 });
    await numInput.fill(String(dni));
    await page.waitForTimeout(300);

    // Clic en Consultar
    const btnConsultar = page
      .locator('button:has-text("Consultar"), input[type="submit"], #btnBuscar, #btnConsultar')
      .first();
    await btnConsultar.click({ force: true });

    // Esperar tabla de resultados o mensaje de sin registros
    await page.waitForFunction(() => {
      const rows = document.querySelectorAll("table tbody tr");
      for (const tr of rows) {
        const txt = (tr.innerText || "").toUpperCase();
        if (/POSTPAGO|PREPAGO|CONTROL|NO SE ENCONTRARON|SIN REGISTROS/.test(txt)) return true;
      }
      return false;
    }, { timeout: 14000 }).catch(() => {});
    await page.waitForTimeout(500);

    // Si hay selector de paginación ("Mostrar 10 registros"), subir a 100 para ver todas las líneas
    try {
      const lenSel = page.locator('select[name*="length"], .dataTables_length select').first();
      if (await lenSel.isVisible({ timeout: 600 }).catch(() => false)) {
        await lenSel.selectOption("100").catch(() => lenSel.selectOption("50").catch(() => {}));
        await page.waitForTimeout(500);
      }
    } catch {}

    // Leer filas visibles de la tabla OSIPTEL (Modalidad | Número Telefónico | Empresa Operadora)
    let filas = await page.evaluate(() => {
      const out = [];
      const trs = document.querySelectorAll("table tbody tr");
      for (const tr of trs) {
        const tds = Array.from(tr.querySelectorAll("td")).map((td) => (td.innerText || "").replace(/\s+/g, " ").trim());
        if (tds.length >= 3) {
          out.push({
            modalidad: tds[0].toUpperCase(),
            numero: tds[1],
            operadora: tds[2].toUpperCase(),
          });
        }
      }
      return out;
    });

    // Fallback si vino solo en JSON (aaData / data)
    if (!filas.length && apiRows.length) {
      filas = apiRows
        .map((row) => {
          if (Array.isArray(row) && row.length >= 3) {
            return {
              modalidad: String(row[0] || "").trim().toUpperCase(),
              numero: String(row[1] || "").trim(),
              operadora: String(row[2] || "").trim().toUpperCase(),
            };
          }
          if (row && typeof row === "object") {
            return {
              modalidad: String(row.Modalidad || row.modalidad || "").trim().toUpperCase(),
              numero: String(row.Numero || row.numero || row.NumeroTelefonico || "").trim(),
              operadora: String(row.Operadora || row.operadora || row.EmpresaOperadora || "").trim().toUpperCase(),
            };
          }
          return null;
        })
        .filter((x) => x && x.modalidad);
    }

    if (!filas.length) return null;

    const hintUpper = String(operadorHint || "").toUpperCase();
    const coincidePrefijo = (masked) => {
      if (!telClean) return false;
      const prefix = String(masked || "").replace(/[^0-9]/g, "");
      if (prefix.length < 4) return false;
      return telClean.startsWith(prefix);
    };

    // 1. Coincidencia exacta por prefijo + operadora (ej. 95777**** + AMERICA MOVIL)
    let match = filas.find(
      (f) => coincidePrefijo(f.numero) && (!hintUpper || f.operadora.includes(hintUpper))
    );
    // 2. Coincidencia por prefijo sin restringir operadora
    if (!match) {
      match = filas.find((f) => coincidePrefijo(f.numero));
    }
    // 3. Si el titular solo tiene 1 línea en esa operadora
    if (!match && hintUpper) {
      const mismasOp = filas.filter((f) => f.operadora.includes(hintUpper));
      if (mismasOp.length === 1) match = mismasOp[0];
    }

    if (match && match.modalidad) {
      console.log(`[OSIPTEL] DNI ${dni} | ${telClean} -> ${match.modalidad} (${match.operadora})`);
      return {
        modalidad: match.modalidad,
        operadora: match.operadora,
        numeroEnmascarado: match.numero,
        fuente: "OSIPTEL",
      };
    }
    return null;
  } catch (err) {
    console.log("[OSIPTEL] No se pudo verificar modalidad:", err.message);
    return null;
  } finally {
    await page.close().catch(() => {});
  }
}

async function consultarPorLineaPlaywright(linea) {
  const browser = await chromium.launch({
    headless: true,
    args: ["--disable-blink-features=AutomationControlled", "--no-sandbox", "--disable-dev-shm-usage"],
  });
  try {
    const context = await browser.newContext({
      userAgent:
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
      viewport: { width: 1280, height: 720 },
      locale: "es-PE",
    });
    const page = await context.newPage();

    let captchaText = null;
    page.on("response", async (res) => {
      if (res.ok() && res.url().includes("obtenerCaptcha")) {
        try {
          const j = await res.json();
          if (j.captcha) captchaText = Buffer.from(j.captcha, "base64").toString("utf8");
        } catch {}
      }
    });

    await page.goto(TARGET, { waitUntil: "domcontentloaded", timeout: 18000 });
    await page.waitForSelector("#inputNumero", { timeout: 5000 });
    await page.fill("#inputNumero", linea);
    await page.locator("#loginCaptchaImage, app-numero-capcha svg").first().click({ timeout: 800 }).catch(() => {});

    for (let i = 0; i < 15 && !captchaText; i++) {
      await page.waitForTimeout(80);
    }
    if (!captchaText) {
      throw new Error("Captcha no recibido");
    }

    await page.fill("#inputCapcha", captchaText);
    const respPromise = page.waitForResponse(
      (r) => r.url().includes("obtenerTipoCliente") && r.ok(),
      { timeout: 15000 }
    );
    await page.locator('button:has-text("Continuar")').click();
    const resp = await respPromise;
    const raw = await resp.json();
    const { ficha, meta } = formatearFicha8Campos(raw, linea);

    let nombres = null;
    let osiptelInfo = null;
    if (ficha.documento && /^\d{8}$/.test(ficha.documento)) {
      const [nomRes, osiRes] = await Promise.all([
        consultarDniPeruEnContexto(context, ficha.documento).catch(() => null),
        consultarOsiptelModalidadEnContexto(context, ficha.documento, linea, "AMERICA MOVIL").catch(() => null),
      ]);
      nombres = nomRes;
      osiptelInfo = osiRes;
    }

    if (osiptelInfo && osiptelInfo.modalidad) {
      ficha.modalidad = osiptelInfo.modalidad;
      meta.modalidad = osiptelInfo.modalidad;
      meta.modalidad_fuente = "OSIPTEL";
    }

    return { ficha, nombres, meta };
  } finally {
    await browser.close();
  }
}

function detectarModalidadClaro(d, planRaw, contrato) {
  const fuentes = [
    d.modalidad,
    d.tipoLinea,
    d.tipoProducto,
    d.plan_forense,
    d.tipoCliente,
    d.tipo_cliente,
    d.tipo,
    planRaw,
  ]
    .filter(Boolean)
    .map((x) => String(x).toUpperCase())
    .join(" ");

  if (/PREPAGO|PRE[\s_-]?PAGO/.test(fuentes)) return "PREPAGO";
  if (/\bCONTROL\b/.test(fuentes)) return "CONTROL";
  if (/POSTPAGO|POST[\s_-]?PAGO|MAXILIM|MAX\s+ILIM/.test(fuentes)) return "POSTPAGO";
  if (contrato && contrato !== "N/D" && /^\d{4,}$/.test(String(contrato).replace(/\D/g, ""))) return "POSTPAGO";
  return "N/D";
}

function formatearFicha8Campos(raw, linea) {
  const d = raw && typeof raw.responseData === "object" && raw.responseData ? raw.responseData : (raw || {});
  const planRaw = cleanVal(d.codigoPlanTarifario || d.plan || d.nombrePlan || d.tipoPlan, "N/D");
  const contrato = cleanVal(d.contractNumber || d.idContrato || d.id_contrato || d.contrato, "N/D");
  const modalidad = detectarModalidadClaro(d, planRaw, contrato);
  return {
    ficha: {
      documento: cleanVal(d.numeroDocumento || d.documento || d.dni, "N/D"),
      telefono: cleanVal(d.msisdn || linea || d.telefono || d.linea, "N/D"),
      correo: cleanVal(d.emailNotificacion || d.correo || d.email, "N/D"),
      cliente_id: cleanVal(d.codCliente || d.idCuenta || d.clienteId || d.cliente_id, "N/D"),
      id_contrato: contrato,
      plan: planRaw !== "N/D" ? planRaw.replace(/_/g, " ") : "N/D",
      modalidad,
      tipo_cliente: cleanVal(d.tipoProducto || d.tipoCliente || d.tipo_cliente || d.tipo, "N/D"),
      verificacion: formatLimaVerification(new Date()),
    },
    meta: {
      plan_raw: planRaw,
      modalidad,
      estado: String(cleanVal(d.estado, "ACTIVO")).toUpperCase(),
    },
  };
}

app.get("/api/celular/:telefono", async (req, res) => {
  console.log("[CLARO-CELULAR] Consulta teléfono:", req.params.telefono);
  if (BRIDGE_SECRET && req.headers["x-bridge-secret"] !== BRIDGE_SECRET) {
    return res.status(403).json({ error: "No autorizado" });
  }
  const tel = String(req.params.telefono || "").replace(/\D/g, "");
  if (!/^\d{9}$/.test(tel)) {
    return res.status(400).json({ error: "El celular debe tener exactamente 9 dígitos" });
  }
  try {
    const result = await consultarPorLineaPlaywright(tel);
    return res.json({ ok: true, ...result });
  } catch (err) {
    return res.status(502).json({ error: err.message || "Error consultando Playwright" });
  }
});


const MESES_ES = [
  "Enero", "Febrero", "Marzo", "Abril", "Mayo", "Junio",
  "Julio", "Agosto", "Septiembre", "Octubre", "Noviembre", "Diciembre"
];

function formatearFechaCorta(rawDate) {
  const s = String(rawDate || "").trim();
  const mIso = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (mIso) return `${mIso[3]}/${mIso[2]}/${mIso[1]}`;
  const mLat = s.match(/^(\d{2})-(\d{2})-(\d{4})/);
  if (mLat) return `${mLat[1]}/${mLat[2]}/${mLat[3]}`;
  return s || "NO REGISTRA";
}

function carpetaMesDesdeFecha(rawDate, idxFallback = 0) {
  const s = String(rawDate || "").trim();
  let yyyy = "", mm = "";
  const mIso = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  const mLat = s.match(/^(\d{2})[-/](\d{2})[-/](\d{4})/);
  if (mIso) {
    yyyy = mIso[1];
    mm = mIso[2];
  } else if (mLat) {
    mm = mLat[2];
    yyyy = mLat[3];
  }
  const mNum = parseInt(mm, 10);
  if (yyyy && mNum >= 1 && mNum <= 12) {
    return `${yyyy}-${mm}_${MESES_ES[mNum - 1]}`;
  }
  return `Periodo_${String(idxFallback + 1).padStart(2, "0")}`;
}

function normalizarBitelPayload(dni, raw, nombresObj = null) {
  const obj = raw && typeof raw.object === "object" && raw.object ? raw.object : (raw || {});
  const rawList = Array.isArray(obj.listMonth)
    ? obj.listMonth
    : (Array.isArray(raw?.listMonth) ? raw.listMonth : []);

  const porLinea = new Map();
  for (const m of rawList) {
    const num = cleanVal(m.isdn || m.msisdn || obj.msisdn || obj.isdn, "NO REGISTRA");
    if (!porLinea.has(num)) {
      porLinea.set(num, {
        numero: num,
        serviceType: cleanVal(m.serviceType, "Móvil"),
        email: cleanVal(m.email, ""),
        items: [],
      });
    }
    const montoNum = Number(m.totalPay ?? m.amount ?? m.debt ?? m.monto ?? 0);
    const statusStr = String(m.status ?? "").trim().toUpperCase();
    const pagado = statusStr === "TRUE" || statusStr === "PAID" || statusStr === "PAGADO" || montoNum === 0;
    const dueStr = String(m.dueDate || m.cutOffDate || m.month || m.date || "").trim();
    porLinea.get(num).items.push({
      ciclo: formatearFechaCorta(dueStr),
      dueDateRaw: dueStr,
      monto: Number.isFinite(montoNum) ? Number(montoNum.toFixed(4)) : 0,
      estado: pagado ? "Pagado / Sin Deuda" : "Pendiente / Con Deuda",
      pagado,
    });
  }

  const msisdnPrincipal = cleanVal(obj.msisdn || obj.isdn || raw?.msisdn || raw?.isdn, "");
  const lineas = [];

  for (const [num, info] of porLinea.entries()) {
    const deudaTotal = info.items.reduce((acc, it) => acc + (it.pagado ? 0 : it.monto), 0);
    const tieneDeuda = deudaTotal > 0;
    const mod = info.serviceType && info.serviceType !== "N/D" ? info.serviceType : "Postpago";
    lineas.push({
      numero: num,
      plan: mod,
      modalidad: mod,
      estado: tieneDeuda ? "Postpago Activo (Con deuda)" : "Postpago Activo",
      contrato: cleanVal(obj.contractId || obj.contrato, "NO REGISTRA"),
      deuda: Number(deudaTotal.toFixed(2)),
      comportamiento: tieneDeuda ? "Con saldo pendiente" : "Estable",
      historial: info.items,
    });
  }

  if (msisdnPrincipal && msisdnPrincipal !== "N/D" && !porLinea.has(msisdnPrincipal)) {
    lineas.unshift({
      numero: msisdnPrincipal,
      plan: cleanVal(obj.planName || obj.productName || obj.serviceType, "Postpago"),
      modalidad: cleanVal(obj.serviceType, "Postpago"),
      estado: "Postpago Activo",
      contrato: cleanVal(obj.contractId, "NO REGISTRA"),
      deuda: 0,
      comportamiento: "Estable",
      historial: [],
    });
  }

  const nombreTitular = cleanVal(
    obj.fullname || obj.fullName || obj.custName || obj.name || (nombresObj && nombresObj.nombre_completo),
    "NO REGISTRA"
  );
  const correo = cleanVal(obj.email || (rawList.find((x) => x && x.email)?.email), "NO REGISTRA");

  const planPrincipal = cleanVal(
    obj.planName || obj.productName || obj.plan || (lineas[0] && (lineas[0].plan || lineas[0].modalidad)),
    "Postpago"
  );

  return {
    operador: "Bitel",
    dni,
    nombre: nombreTitular.toUpperCase(),
    plan: planPrincipal,
    fechaCorte: new Date().toISOString().slice(0, 10),
    verificacion: formatLimaVerification(new Date()),
    numeroPrincipal: (msisdnPrincipal && msisdnPrincipal !== "N/D") ? msisdnPrincipal : (lineas[0]?.numero || "NO REGISTRA"),
    correo,
    direccion: cleanVal(obj.address || obj.direccion, "NO REGISTRA"),
    ubigeo: cleanVal(obj.ubigeo, "NO REGISTRA"),
    lineas,
  };
}

function buscarBase64PdfEnObjeto(obj, depth = 0) {
  if (!obj || depth > 6) return null;
  if (typeof obj === "string") {
    const clean = obj.replace(/^data:application\/pdf;base64,/i, "").replace(/\s+/g, "");
    if (clean.startsWith("JVBERi0") && clean.length > 200) {
      return clean;
    }
    return null;
  }
  if (Array.isArray(obj)) {
    for (const item of obj) {
      const found = buscarBase64PdfEnObjeto(item, depth + 1);
      if (found) return found;
    }
    return null;
  }
  if (typeof obj === "object") {
    for (const val of Object.values(obj)) {
      const found = buscarBase64PdfEnObjeto(val, depth + 1);
      if (found) return found;
    }
  }
  return null;
}

function buscarUrlPdfEnObjeto(obj, depth = 0) {
  if (!obj || depth > 6) return null;
  if (typeof obj === "string") {
    const s = obj.trim();
    if (/^https?:\/\/.+/i.test(s) && (/\.pdf(\?|$)/i.test(s) || /download|invoice|recibo|bill|file|pdf|doc/i.test(s))) {
      return s;
    }
    return null;
  }
  if (Array.isArray(obj)) {
    for (const item of obj) {
      const found = buscarUrlPdfEnObjeto(item, depth + 1);
      if (found) return found;
    }
    return null;
  }
  if (typeof obj === "object") {
    for (const [k, val] of Object.entries(obj)) {
      if (typeof val === "string" && /^https?:\/\//i.test(val.trim()) && /url|link|file|pdf|download|path|doc/i.test(k)) {
        return val.trim();
      }
      const found = buscarUrlPdfEnObjeto(val, depth + 1);
      if (found) return found;
    }
  }
  return null;
}

function esPdfBuffer(buf) {
  if (!buf || buf.length < 100) return false;
  return buf[0] === 0x25 && buf[1] === 0x50 && buf[2] === 0x44 && buf[3] === 0x46; // %PDF
}

async function consultarBitelPorDniPlaywright(dni, incluirRecibos = false) {
  // Siempre cauteloso y oculto (headless: true)
  const isHeadless = process.env.BITEL_HEADLESS !== "false";
  const browser = await chromium.launch({
    headless: isHeadless,
    args: [
      "--disable-blink-features=AutomationControlled",
      "--no-sandbox",
      "--disable-dev-shm-usage",
      "--disable-web-security",
    ],
  });
  try {
    const context = await browser.newContext({
      userAgent:
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
      viewport: { width: 1366, height: 900 },
      locale: "es-PE",
      timezoneId: "America/Lima",
      acceptDownloads: true,
    });

    // Hooks silenciosos en el navegador para capturar Blobs, a.click(), window.open() y data URLs
    await context.addInitScript(() => {
      window.__capturedPdfB64 = [];
      window.__capturedPdfUrls = [];

      const origCreateObjUrl = URL.createObjectURL.bind(URL);
      URL.createObjectURL = function (blob) {
        const resUrl = origCreateObjUrl(blob);
        try {
          if (blob && blob instanceof Blob && blob.size > 150) {
            const reader = new FileReader();
            reader.onloadend = () => {
              const res = String(reader.result || "");
              const idx = res.indexOf("base64,");
              if (idx !== -1) {
                const b64 = res.slice(idx + 7);
                if (b64.startsWith("JVBERi0")) {
                  window.__capturedPdfB64.push(b64);
                }
              }
            };
            reader.readAsDataURL(blob);
          }
        } catch {}
        return resUrl;
      };

      const origOpen = window.open.bind(window);
      window.open = function (url, ...rest) {
        try {
          if (typeof url === "string" && url.trim()) {
            window.__capturedPdfUrls.push(url.trim());
          }
        } catch {}
        return origOpen(url, ...rest);
      };

      const origAnchorClick = HTMLAnchorElement.prototype.click;
      HTMLAnchorElement.prototype.click = function (...args) {
        try {
          const href = this.getAttribute("href") || this.href || "";
          if (href) {
            if (href.startsWith("data:application/pdf;base64,")) {
              window.__capturedPdfB64.push(href.slice("data:application/pdf;base64,".length));
            } else if (/^https?:\/\//i.test(href) || href.startsWith("blob:")) {
              window.__capturedPdfUrls.push(href);
            }
          }
        } catch {}
        return origAnchorClick.apply(this, args);
      };
    });

    const page = await context.newPage();

    let debt = null;
    let capturandoRecibo = false;
    let ultimoPdfBuffer = null;
    let ultimaUrlPdfDetectada = null;

    page.on("response", async (r) => {
      const url = r.url();
      const ct = (r.headers()["content-type"] || "").toLowerCase();

      // 1. Mientras capturamos recibos, revisar cualquier respuesta binaria/PDF sin depender solo del Content-Type
      if (capturandoRecibo && r.ok() && !/\.(js|css|png|jpg|jpeg|svg|woff2?|ico)(\?|$)/i.test(url)) {
        try {
          if (ct.includes("pdf") || ct.includes("octet-stream") || ct.includes("binary") || /\.pdf(\?|$)/i.test(url)) {
            const buf = await r.body();
            if (esPdfBuffer(buf)) {
              ultimoPdfBuffer = buf;
              return;
            }
          } else if (ct.includes("json") || ct.includes("text/plain") || ct === "") {
            const buf = await r.body();
            if (esPdfBuffer(buf)) {
              ultimoPdfBuffer = buf;
              return;
            }
            const txt = buf.toString("utf8");
            if (txt.includes("JVBERi0")) {
              let b64 = null;
              try {
                b64 = buscarBase64PdfEnObjeto(JSON.parse(txt));
              } catch {
                const m = txt.match(/JVBERi0[A-Za-z0-9+/=_-]+/);
                if (m && m[0].length > 200) b64 = m[0].replace(/-/g, "+").replace(/_/g, "/");
              }
              if (b64) {
                const pdfB = Buffer.from(b64, "base64");
                if (esPdfBuffer(pdfB)) {
                  ultimoPdfBuffer = pdfB;
                  return;
                }
              }
            }
            // Buscar si el JSON devuelve una URL de descarga directa del PDF
            try {
              const parsed = JSON.parse(txt);
              const foundUrl = buscarUrlPdfEnObjeto(parsed);
              if (foundUrl) {
                ultimaUrlPdfDetectada = foundUrl;
              }
            } catch {}
          }
        } catch {}
      }

      // 2. Captura del JSON principal de deuda/líneas de Bitel
      if (r.ok() && /getInvoiceDebt|InvoiceDebt|Invoice|debt|consulta|msisdn/i.test(url)) {
        try {
          const j = await r.json();
          if (j && typeof j === "object" && Object.keys(j).length > 2) {
            if (j.object || j.isdn || j.msisdn || j.listMonth || j.data || j.result || !debt) {
              debt = j;
            }
          }
        } catch {}
      }
    });

    await page.goto("https://recarga.bitel.com.pe/#/pago/checkout/ftth", {
      waitUntil: "domcontentloaded",
      timeout: 90000,
    });

    const docInput = page.locator('input[type="text"]:visible').first();
    await docInput.waitFor({ state: "visible", timeout: 25000 });
    await page.waitForTimeout(700);
    await docInput.fill(dni);
    await page.waitForTimeout(500);

    const btn = page
      .locator('button:has-text("CONTINUAR"), button:has-text("Continuar"), button[title="CONTINUAR"]')
      .first();
    await btn.scrollIntoViewIfNeeded().catch(() => {});
    await btn.click({ force: true });

    for (let i = 0; i < 40 && !debt; i++) {
      await page.waitForTimeout(500);
    }
    await page.waitForTimeout(2000);

    const recibos = [];
    let recibosEncontrados = false;
    let recibosMensaje = "";

    if (incluirRecibos) {
      const verBtn = page.getByText(/Ver recibos anteriores/i).first();
      const visibleVer = await verBtn.isVisible({ timeout: 8000 }).catch(() => false);

      if (!visibleVer) {
        recibosMensaje = "No se encontró reporte de deudas / recibos anteriores en la página, pero se generó el resto del reporte.";
      } else {
        console.log("[BITEL] Abriendo 'Ver recibos anteriores' para DNI:", dni);
        await verBtn.scrollIntoViewIfNeeded().catch(() => {});
        await verBtn.click({ force: true });

        let dlBtns = page.locator('button:has(img[alt="download"])');
        if (await dlBtns.count() === 0) dlBtns = page.getByText(/Descargar recibo/i);
        await dlBtns.first().waitFor({ state: "visible", timeout: 12000 }).catch(() => {});
        await page.waitForTimeout(1200);

        const count = await dlBtns.count();
        const rawMonths = Array.isArray(debt?.object?.listMonth) ? debt.object.listMonth : [];
        console.log(`[BITEL] Recibos encontrados en pantalla: ${count}`);

        if (count === 0) {
          recibosMensaje = "No se encontró reporte de deudas / recibos descargables, pero se generó el resto del reporte.";
        } else {
          capturandoRecibo = true;

          for (let i = 0; i < count; i++) {
            const btnItem = dlBtns.nth(i);
            const metaMes = rawMonths[i] || {};
            let fechaRaw = metaMes.dueDate || metaMes.cutOffDate || "";
            let lineaNum = String(metaMes.isdn || debt?.object?.msisdn || dni).replace(/\D/g, "");

            try {
              const rowText = await btnItem.evaluate((el) => {
                let p = el;
                for (let k = 0; k < 5 && p.parentElement; k++) {
                  p = p.parentElement;
                  if (/\d{2}-\d{2}-\d{4}/.test(p.innerText || "")) return p.innerText;
                }
                return "";
              });
              const mFecha = rowText.match(/(\d{2}-\d{2}-\d{4})/);
              if (mFecha) fechaRaw = mFecha[1];
              const mTel = rowText.match(/\b(9\d{8})\b/);
              if (mTel) lineaNum = mTel[1];
            } catch {}

            const mesCarpeta = carpetaMesDesdeFecha(fechaRaw, i);
            const fechaTag = formatearFechaCorta(fechaRaw).replace(/\//g, "-") || `recibo_${i + 1}`;

            ultimoPdfBuffer = null;
            ultimaUrlPdfDetectada = null;
            await page.evaluate(() => {
              window.__capturedPdfB64 = [];
              window.__capturedPdfUrls = [];
            }).catch(() => {});

            let downloadBuf = null;
            let popupPage = null;

            const onDownload = async (dl) => {
              try {
                const tmpPath = await dl.path();
                if (tmpPath && fs.existsSync(tmpPath)) {
                  const b = fs.readFileSync(tmpPath);
                  if (b && b.length > 100) downloadBuf = b;
                }
              } catch {}
            };
            const onPopup = (p) => { popupPage = p; };

            page.on("download", onDownload);
            context.on("page", onPopup);

            try {
              await btnItem.scrollIntoViewIfNeeded().catch(() => {});

              await btnItem.click({ force: true });

              let pdfBuf = null;
              let intentoSecundario = false;

              for (let w = 0; w < 40; w++) {
                // Si tras 1.6s no hay señal, hacer clic directo en btnItem con Playwright
                if (w === 8 && !intentoSecundario && !downloadBuf && !ultimoPdfBuffer && !ultimaUrlPdfDetectada && !popupPage) {
                  intentoSecundario = true;
                  await btnItem.click({ force: true }).catch(() => {});
                }

                if (downloadBuf) {
                  pdfBuf = downloadBuf;
                  break;
                }
                if (ultimoPdfBuffer) {
                  pdfBuf = ultimoPdfBuffer;
                  break;
                }

                // Revisar URLs capturadas por JSON o por window.open / a.click
                if (ultimaUrlPdfDetectada) {
                  const u = ultimaUrlPdfDetectada;
                  ultimaUrlPdfDetectada = null;
                  const rPdf = await context.request.get(u).catch(() => null);
                  if (rPdf && rPdf.ok()) {
                    const b = await rPdf.body();
                    if (esPdfBuffer(b)) {
                      pdfBuf = b;
                      break;
                    }
                  }
                }

                const hooked = await page.evaluate(() => ({
                  b64: (window.__capturedPdfB64 && window.__capturedPdfB64.length) ? window.__capturedPdfB64.shift() : null,
                  url: (window.__capturedPdfUrls && window.__capturedPdfUrls.length) ? window.__capturedPdfUrls.shift() : null,
                })).catch(() => ({ b64: null, url: null }));

                if (hooked.b64) {
                  const b = Buffer.from(hooked.b64, "base64");
                  if (esPdfBuffer(b)) {
                    pdfBuf = b;
                    break;
                  }
                }
                if (hooked.url) {
                  if (hooked.url.startsWith("http")) {
                    const rPdf = await context.request.get(hooked.url).catch(() => null);
                    if (rPdf && rPdf.ok()) {
                      const b = await rPdf.body();
                      if (esPdfBuffer(b)) {
                        pdfBuf = b;
                        break;
                      }
                    }
                  } else if (hooked.url.startsWith("blob:")) {
                    const blobB64 = await page.evaluate(async (u) => {
                      const r = await fetch(u);
                      const bl = await r.blob();
                      return await new Promise((res) => {
                        const fr = new FileReader();
                        fr.onloadend = () => res(String(fr.result || "").split("base64,")[1] || "");
                        fr.readAsDataURL(bl);
                      });
                    }, hooked.url).catch(() => "");
                    if (blobB64 && blobB64.length > 200) {
                      const b = Buffer.from(blobB64, "base64");
                      if (esPdfBuffer(b)) {
                        pdfBuf = b;
                        break;
                      }
                    }
                  }
                }

                if (popupPage) {
                  try {
                    await popupPage.waitForLoadState("domcontentloaded", { timeout: 5000 }).catch(() => {});
                    const popUrl = popupPage.url();
                    if (popUrl && popUrl.startsWith("http")) {
                      const apiResp = await context.request.get(popUrl).catch(() => null);
                      if (apiResp && apiResp.ok()) {
                        const b = await apiResp.body();
                        if (b && b.length > 100) pdfBuf = b;
                      }
                    } else if (popUrl && popUrl.startsWith("blob:")) {
                      const popB64 = await popupPage.evaluate(async (u) => {
                        const r = await fetch(u);
                        const bl = await r.blob();
                        return await new Promise((res) => {
                          const fr = new FileReader();
                          fr.onloadend = () => res(String(fr.result || "").split("base64,")[1] || "");
                          fr.readAsDataURL(bl);
                        });
                      }, popUrl).catch(() => "");
                      if (popB64 && popB64.length > 200) pdfBuf = Buffer.from(popB64, "base64");
                    }
                  } catch {}
                  await popupPage.close().catch(() => {});
                  popupPage = null;
                  if (pdfBuf) break;
                }

                await page.waitForTimeout(200);
              }

              if (pdfBuf && pdfBuf.length > 100) {
                recibos.push({
                  mesCarpeta,
                  archivo: `recibo_${lineaNum}_${fechaTag}.pdf`,
                  fecha: formatearFechaCorta(fechaRaw),
                  linea: lineaNum,
                  base64: pdfBuf.toString("base64"),
                });
                console.log(`[BITEL] Recibo #${i + 1}/${count} capturado OK (${mesCarpeta}, ${pdfBuf.length} bytes)`);
              } else {
                console.log(`[BITEL] Recibo #${i + 1}/${count} sin PDF devuelto`);
              }
            } catch (e) {
              console.log(`[BITEL] Error en recibo #${i + 1}:`, e.message);
            } finally {
              page.off("download", onDownload);
              context.off("page", onPopup);
              if (popupPage) await popupPage.close().catch(() => {});
            }

            await page.waitForTimeout(250);
          }

          capturandoRecibo = false;
          recibosEncontrados = recibos.length > 0;
          if (!recibosEncontrados) {
            recibosMensaje = "Se detectaron recibos en pantalla, pero Bitel no devolvió el archivo PDF descargable; se incluyó la Imagen y el Reporte PDF.";
          }
        }
      }
    }

    let nombres = null;
    try {
      nombres = await consultarDniPeruEnContexto(context, dni);
    } catch {}

    const titular = normalizarBitelPayload(dni, debt, nombres);
    return {
      ok: true,
      encontrado: Boolean(debt && (titular.lineas.length || titular.nombre !== "NO REGISTRA")),
      titular,
      recibos,
      recibosEncontrados,
      recibosMensaje,
    };
  } finally {
    await browser.close();
  }
}


app.get("/api/osiptel/:dni", async (req, res) => {
  if (BRIDGE_SECRET && req.headers["x-bridge-secret"] !== BRIDGE_SECRET) return res.status(403).json({ ok: false, error: "Forbidden" });
  const dni = String(req.params.dni || "").replace(/\D/g, "");
  if (!/^\d{8}$/.test(dni)) {
    return res.status(400).json({ ok: false, error: "DNI inválido (8 dígitos)." });
  }
  const browser = await chromium.launch({
    headless: true,
    args: ["--disable-blink-features=AutomationControlled", "--no-sandbox", "--disable-dev-shm-usage"],
  });
  try {
    const context = await browser.newContext({
      userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
      viewport: { width: 1280, height: 800 },
      locale: "es-PE",
    });
    const page = await context.newPage();
    await page.goto("https://checatuslineas.osiptel.gob.pe/", { waitUntil: "domcontentloaded", timeout: 22000 });
    const selDoc = page.locator("select").first();
    if (await selDoc.isVisible({ timeout: 5000 }).catch(() => false)) {
      await selDoc.selectOption({ label: "DNI" }).catch(async () => { await selDoc.selectOption("1").catch(() => {}); });
    }
    const numInput = page.locator('#NumeroDocumento, input[name*="Documento"], input[id*="Doc"], input[type="text"]:visible').first();
    await numInput.waitFor({ state: "visible", timeout: 8000 });
    await numInput.fill(dni);
    await page.waitForTimeout(250);
    await page.locator('button:has-text("Consultar"), input[type="submit"], #btnBuscar, #btnConsultar').first().click({ force: true });
    await page.waitForFunction(() => {
      const rows = document.querySelectorAll("table tbody tr");
      for (const tr of rows) {
        if (/POSTPAGO|PREPAGO|CONTROL|NO SE ENCONTRARON|SIN REGISTROS/i.test(tr.innerText || "")) return true;
      }
      return false;
    }, { timeout: 14000 }).catch(() => {});
    await page.waitForTimeout(400);
    try {
      const lenSel = page.locator('select[name*="length"], .dataTables_length select').first();
      if (await lenSel.isVisible({ timeout: 500 }).catch(() => false)) {
        await lenSel.selectOption("100").catch(() => {});
        await page.waitForTimeout(400);
      }
    } catch {}
    const lineas = await page.evaluate(() => {
      const out = [];
      for (const tr of document.querySelectorAll("table tbody tr")) {
        const tds = Array.from(tr.querySelectorAll("td")).map((td) => (td.innerText || "").replace(/\s+/g, " ").trim());
        if (tds.length >= 3) {
          out.push({ modalidad: tds[0].toUpperCase(), numero: tds[1], operadora: tds[2].toUpperCase() });
        }
      }
      return out;
    });
    console.log(`[OSIPTEL-DNI] ${dni} -> ${lineas.length} línea(s)`);
    return res.json({ ok: true, dni, lineas });
  } catch (err) {
    return res.status(502).json({ ok: false, error: err.message });
  } finally {
    await browser.close();
  }
});

app.get("/api/bitel/:dni", async (req, res) => {
  console.log("[BITEL] Consulta DNI:", req.params.dni, "recibos:", req.query.recibos || "0");
  if (BRIDGE_SECRET && req.headers["x-bridge-secret"] !== BRIDGE_SECRET) {
    return res.status(403).json({ error: "No autorizado" });
  }
  const dni = String(req.params.dni || "").replace(/\D/g, "");
  if (!/^\d{8}$/.test(dni)) {
    return res.status(400).json({ error: "El DNI debe tener exactamente 8 dígitos" });
  }
  const incluirRecibos = String(req.query.recibos || "") === "1";
  try {
    const result = await consultarBitelPorDniPlaywright(dni, incluirRecibos);
    return res.json(result);
  } catch (err) {
    return res.status(502).json({ error: err.message || "Error procesando extracción de datos" });
  }
});

app.post("/api/bitel", async (req, res) => {
  if (BRIDGE_SECRET && req.headers["x-bridge-secret"] !== BRIDGE_SECRET) {
    return res.status(403).json({ error: "No autorizado" });
  }
  const dni = String((req.body && req.body.dni) || "").replace(/\D/g, "");
  if (!/^\d{8}$/.test(dni)) {
    return res.status(400).json({ error: "El DNI debe tener exactamente 8 dígitos" });
  }
  const incluirRecibos = Boolean(req.body && req.body.recibos);
  try {
    const result = await consultarBitelPorDniPlaywright(dni, incluirRecibos);
    return res.json(result);
  } catch (err) {
    return res.status(502).json({ error: err.message || "Error procesando extracción de datos" });
  }
});

const PORT = process.env.PORT || 3001;
app.listen(PORT, () => console.log(`Puente Playwright Claro + Bitel en http://127.0.0.1:${PORT}`));
