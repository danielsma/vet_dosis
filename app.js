/* =====================================================================
   VetDosis Offline — app.js
   JavaScript vanilla, sin dependencias. Organizado en módulos:
     1. Utilidades (formato, números, texto)
     2. Lector CSV + normalización del catálogo (18 columnas)
     3. Motor clínico (dosis, redondeo práctico) y motor de cobro (CLP)
     4. Persistencia (IndexedDB + respaldo localStorage)
     5. Interfaz: Calculadora, Boleta, Catálogo, diálogos
     6. PWA: Service Worker, instalación, estado de conexión
   ===================================================================== */
'use strict';

const APP_VERSION = '1.0.0';

/* =====================================================================
   1. UTILIDADES
   ===================================================================== */

/** Redondeo decimal seguro (evita 0.1 + 0.2 = 0.30000000000000004). */
function round(n, d = 2) {
  const f = Math.pow(10, d);
  return Math.round((n + Number.EPSILON) * f) / f;
}

/** Ajusta un valor al múltiplo más cercano de `step`. */
function snap(v, step) {
  return round(Math.round(round(v / step, 6)) * step, 4);
}

/** Número con decimales fijos y punto decimal (ej. 0.35). */
function fmtFixed(n, d = 2) {
  if (n == null || !isFinite(n)) return '—';
  return round(n, d).toFixed(d);
}

/** Número “inteligente”: hasta 3 decimales, sin ceros sobrantes. */
function fmtSmart(n, maxD) {
  if (n == null || !isFinite(n)) return '—';
  const a = Math.abs(n);
  const d = maxD != null ? maxD : (a >= 100 ? 1 : a >= 10 ? 2 : 3);
  return String(round(n, d));
}

/** Pesos chilenos sin decimales con punto de miles: $12.345 */
function clp(n) {
  const v = Math.round(Number(n) || 0);
  const s = Math.abs(v).toString().replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  return (v < 0 ? '-$' : '$') + s;
}

/** Escapa texto para insertarlo en HTML de forma segura. */
function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/** Minúsculas y sin tildes, para búsquedas y comparación de encabezados. */
function norm(s) {
  return String(s == null ? '' : s).normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();
}

/** Número decimal desde texto: acepta punto o coma decimal. Vacío → null. */
function parseNum(str) {
  if (str == null) return null;
  let s = String(str).trim().replace(/\s/g, '');
  if (s === '') return null;
  if (s.includes(',') && s.includes('.')) s = s.replace(/\./g, '').replace(',', '.'); // 1.234,5
  else s = s.replace(',', '.');
  const n = Number(s);
  return isFinite(n) ? n : null;
}

/** Precio entero CLP: acepta "3300", "3.300", "$3.300", "3300,0". */
function parsePrice(str) {
  if (str == null) return null;
  let s = String(str).trim().replace(/[$\s]/g, '');
  if (s === '') return null;
  if (/^\d{1,3}(\.\d{3})+$/.test(s)) s = s.replace(/\./g, '');
  const n = parseNum(s);
  return n == null ? null : Math.round(n);
}

function pad2(n) { return String(n).padStart(2, '0'); }
function fmtDateTime(d) {
  const x = d instanceof Date ? d : new Date(d);
  if (isNaN(x)) return '—';
  return `${pad2(x.getDate())}-${pad2(x.getMonth() + 1)}-${x.getFullYear()} ${pad2(x.getHours())}:${pad2(x.getMinutes())}`;
}
function uid() { return Date.now().toString(36) + Math.random().toString(36).slice(2, 7); }
function plural(n, s, p) { return Math.abs(n - 1) < 1e-9 ? s : p; }

/* =====================================================================
   2. CSV → CATÁLOGO
   ===================================================================== */

const CSV_COLUMNS = [
  'id', 'nombre', 'categoria', 'tipo_item', 'unidad_admin', 'tipo_concentracion_origen',
  'concentracion_texto', 'concentracion_normalizada_mg', 'gotas_por_ml',
  'dosis_min_perro_mg_kg', 'dosis_max_perro_mg_kg', 'dosis_min_gato_mg_kg', 'dosis_max_gato_mg_kg',
  'permite_fraccionar', 'unidad_cobro', 'precio_venta', 'stock_actual', 'volumen_envase_ml'
];
const CATEGORIES = ['medicamento', 'vacuna', 'antiparasitario', 'servicio'];
const ADMIN_UNITS = ['ml', 'gotas', 'mg', 'tableta'];
const COBROS = ['por_ml', 'por_frasco', 'por_unidad'];

/** Decodifica bytes: UTF-8 (con/sin BOM); si no es UTF-8 válido, Windows-1252 (Excel antiguo). */
function decodeBytes(buffer) {
  let text;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(buffer); }
  catch (e) { text = new TextDecoder('windows-1252').decode(buffer); }
  return text.replace(/^﻿/, '');
}

/** Parser CSV con soporte de comillas ("a;b", "dijo ""hola""") y saltos CRLF/LF. */
function parseCSV(text, delim) {
  const rows = [];
  let row = [], field = '', inQ = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQ) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; } else inQ = false;
      } else field += c;
    } else if (c === '"' && field.trim() === '') { inQ = true; field = ''; }
    else if (c === delim) { row.push(field); field = ''; }
    else if (c === '\n') { row.push(field); rows.push(row); row = []; field = ''; }
    else if (c !== '\r') field += c;
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  return rows.filter((r) => r.some((f) => f.trim() !== ''));
}

function normUnit(u) {
  const s = norm(u).replace(/\s+/g, '_');
  if (['ml', 'mililitro', 'mililitros'].includes(s)) return 'ml';
  if (['gota', 'gotas'].includes(s)) return 'gotas';
  if (['tableta', 'tabletas', 'comprimido', 'comprimidos', 'tab'].includes(s)) return 'tableta';
  if (s === 'mg') return 'mg';
  if (['dosis_fija', 'dosisfija', 'unidad', 'pipeta'].includes(s)) return 'dosis_fija';
  return s;
}

/**
 * Convierte el texto CSV en un catálogo normalizado.
 * Devuelve { items, warnings, counts }. Lanza Error si el archivo no es válido.
 */
function buildCatalog(text) {
  text = String(text || '').replace(/^﻿/, '');
  const firstLine = text.split(/\r?\n/, 1)[0] || '';
  const delim = firstLine.includes(';') ? ';' : (firstLine.includes('\t') ? '\t' : ',');
  const rows = parseCSV(text, delim);
  if (rows.length < 2) throw new Error('El archivo no contiene filas de datos.');

  const header = rows[0].map((h) => norm(h).replace(/\s+/g, '_').replace(/[^a-z0-9_]/g, ''));
  const idx = {};
  CSV_COLUMNS.forEach((c) => { idx[c] = header.indexOf(c); });
  const missing = CSV_COLUMNS.filter((c) => idx[c] < 0);
  if (missing.length) {
    throw new Error(`Faltan columnas en el CSV: ${missing.join(', ')}. Revisa que el separador sea punto y coma (;).`);
  }

  const warnings = [];
  const byId = new Map();

  for (let r = 1; r < rows.length; r++) {
    const row = rows[r];
    const line = r + 1;
    const get = (c) => (row[idx[c]] == null ? '' : String(row[idx[c]]).trim());

    const id = parseNum(get('id'));
    const nombre = get('nombre');
    if (id == null || !nombre) { warnings.push(`Fila ${line}: sin id o nombre, se omitió.`); continue; }

    let categoria = norm(get('categoria'));
    if (!CATEGORIES.includes(categoria)) {
      warnings.push(`Fila ${line} (${nombre}): categoría “${get('categoria')}” desconocida, se trató como medicamento.`);
      categoria = 'medicamento';
    }
    let tipo = norm(get('tipo_item'));
    if (tipo !== 'clinico' && tipo !== 'servicio') tipo = categoria === 'servicio' ? 'servicio' : 'clinico';

    const tipoConc = norm(get('tipo_concentracion_origen')).replace(/\s+/g, '_');
    let unidad = normUnit(get('unidad_admin'));
    if (tipo === 'clinico' && !ADMIN_UNITS.includes(unidad) && unidad !== 'dosis_fija') {
      if (unidad) warnings.push(`Fila ${line} (${nombre}): unidad_admin “${get('unidad_admin')}” no reconocida, se trató como dosis fija.`);
      unidad = 'dosis_fija';
    }
    if (tipo === 'servicio') unidad = '';

    let cobro = norm(get('unidad_cobro'));
    if (!COBROS.includes(cobro)) {
      if (tipo === 'clinico') warnings.push(`Fila ${line} (${nombre}): unidad_cobro “${get('unidad_cobro')}” no válida, se usó por_unidad.`);
      cobro = 'por_unidad';
    }

    let precio = parsePrice(get('precio_venta'));
    if (precio == null) { warnings.push(`Fila ${line} (${nombre}): precio vacío o inválido, se usó $0.`); precio = 0; }

    let gpm = parseNum(get('gotas_por_ml'));
    if (unidad === 'gotas' && !(gpm > 0)) gpm = 20;

    const fr = get('permite_fraccionar');
    const conc = parseNum(get('concentracion_normalizada_mg'));
    const vol = parseNum(get('volumen_envase_ml'));

    const item = {
      id,
      nombre,
      categoria,
      tipo,
      unidad,
      tipoConc,
      concTexto: get('concentracion_texto'),
      conc: conc > 0 ? conc : null,
      gpm: gpm > 0 ? gpm : null,
      dmin_perro: parseNum(get('dosis_min_perro_mg_kg')),
      dmax_perro: parseNum(get('dosis_max_perro_mg_kg')),
      dmin_gato: parseNum(get('dosis_min_gato_mg_kg')),
      dmax_gato: parseNum(get('dosis_max_gato_mg_kg')),
      fraccionar: fr === '1' ? true : fr === '0' ? false : null,
      cobro,
      precio,
      stock: parseNum(get('stock_actual')),
      vol: vol > 0 ? vol : null
    };

    if (tipo === 'clinico' && ['ml', 'gotas', 'tableta'].includes(unidad) && !item.conc) {
      warnings.push(`Fila ${line} (${nombre}): falta concentracion_normalizada_mg; no se podrá calcular volumen.`);
    }
    if (cobro === 'por_frasco' && !item.vol) {
      warnings.push(`Fila ${line} (${nombre}): por_frasco sin volumen_envase_ml; se cobrará 1 envase por aplicación.`);
    }
    if (byId.has(id)) warnings.push(`Fila ${line}: id ${id} duplicado, se conserva la última aparición (${nombre}).`);
    byId.set(id, item);
  }

  const items = Array.from(byId.values()).sort((a, b) => a.nombre.localeCompare(b.nombre, 'es', { sensitivity: 'base' }));
  if (!items.length) throw new Error('No se encontró ningún ítem válido en el archivo.');

  const counts = { medicamento: 0, vacuna: 0, antiparasitario: 0, servicio: 0 };
  items.forEach((it) => { counts[it.categoria] = (counts[it.categoria] || 0) + 1; });
  return { items, warnings, counts };
}

/* =====================================================================
   3. MOTOR CLÍNICO Y DE COBRO (funciones puras, testeables)
   ===================================================================== */

/** ¿El ítem se calcula por peso? (ml, gotas, mg, tableta) */
function isWeightBased(item) {
  return item.tipo === 'clinico' && ADMIN_UNITS.includes(item.unidad);
}

/** Rango mg/kg según especie. Si falta un extremo se usa el otro. */
function getRange(item, especie) {
  let min = item['dmin_' + especie];
  let max = item['dmax_' + especie];
  if (min == null && max == null) return null;
  if (min == null) min = max;
  if (max == null) max = min;
  if (min > max) { const t = min; min = max; max = t; }
  return { min, max, single: Math.abs(max - min) < 1e-12 };
}

/** Paso práctico de jeringa/dosis según unidad y magnitud. */
function stepFor(unit, v, item) {
  switch (unit) {
    case 'ml': return v < 0.1 - 1e-9 ? 0.01 : (v < 1 - 1e-9 ? 0.05 : 0.1); // <0.1: jeringa insulina
    case 'gotas': return 1;
    case 'tableta': return item && item.fraccionar ? 0.5 : 1;
    case 'mg': return v < 10 - 1e-9 ? 0.1 : 1;
    default: return 1;
  }
}
function minFor(unit, item) {
  switch (unit) {
    case 'ml': return 0.01;
    case 'gotas': return 1;
    case 'tableta': return item && item.fraccionar ? 0.5 : 1;
    case 'mg': return 0.1;
    default: return 1;
  }
}

/** Redondeo práctico automático del valor exacto. */
function roundAdmin(unit, exact, item) {
  if (!(exact > 0)) return null;
  let r;
  switch (unit) {
    case 'ml': r = snap(exact, stepFor('ml', exact)); break;
    case 'gotas': r = Math.round(exact); break;
    case 'tableta':
      r = item && item.fraccionar ? Math.round(round(exact * 2, 6)) / 2 : Math.ceil(round(exact, 6));
      break;
    case 'mg': r = snap(exact, stepFor('mg', exact)); break;
    default: r = exact;
  }
  return Math.max(minFor(unit, item), r);
}

/** Ajuste manual con botones − / + respetando el paso práctico. */
function stepAdmin(unit, v, dir, item) {
  const min = minFor(unit, item);
  if (!(v > 0)) return dir > 0 ? min : min;
  let n;
  if (dir > 0) n = v + stepFor(unit, v, item);
  else n = v - stepFor(unit, v - 1e-6, item);
  n = snap(n, stepFor(unit, n, item));
  return Math.max(min, n);
}

/**
 * Cálculo exacto de la dosis.
 * Devuelve { mgTotal, exact, mlExact, error }.
 */
function computeExact(item, peso, dosisMgKg) {
  const out = { mgTotal: null, exact: null, mlExact: null, error: null };
  if (!(peso > 0)) { out.error = 'peso'; return out; }
  if (!(dosisMgKg > 0)) { out.error = 'dosis'; return out; }
  const mgTotal = peso * dosisMgKg;
  out.mgTotal = mgTotal;
  const conc = item.conc;
  switch (item.unidad) {
    case 'ml':
      if (!conc) { out.error = 'conc'; return out; }
      out.mlExact = mgTotal / conc; out.exact = out.mlExact; break;
    case 'gotas':
      if (!conc) { out.error = 'conc'; return out; }
      out.mlExact = mgTotal / conc; out.exact = out.mlExact * (item.gpm || 20); break;
    case 'tableta':
      if (!conc) { out.error = 'conc'; return out; }
      out.exact = mgTotal / conc; break;
    case 'mg':
      out.exact = mgTotal;
      if (conc && item.tipoConc !== 'mg_por_unidad') out.mlExact = mgTotal / conc;
      break;
    default: out.error = 'unidad';
  }
  return out;
}

/** mL y mg efectivamente aplicados a partir del valor redondeado. */
function appliedFromRounded(item, rounded) {
  const conc = item.conc;
  switch (item.unidad) {
    case 'ml': return { ml: rounded, mg: conc ? rounded * conc : null };
    case 'gotas': { const ml = rounded / (item.gpm || 20); return { ml, mg: conc ? ml * conc : null }; }
    case 'tableta': return { ml: null, mg: conc ? rounded * conc : null };
    case 'mg': return { ml: conc && item.tipoConc !== 'mg_por_unidad' ? rounded / conc : null, mg: rounded };
    default: return { ml: null, mg: null };
  }
}

/**
 * Motor de cobro (3 reglas).
 * ctx = { kind: 'dosis'|'fija', ml, adminQty, qty }
 * Devuelve { modo, cantidad, unidad, step, stepKind, min, precio, subtotal, frascosExactos, warn }
 */
function computeBilling(item, ctx) {
  const precio = item.precio || 0;
  const base = { precio, warn: null, frascosExactos: null };

  // Servicios y dosis fija → por unidad
  if (item.tipo === 'servicio' || ctx.kind === 'fija') {
    const q = Math.max(1, Math.round(ctx.qty || 1));
    return { ...base, modo: 'por_unidad', cantidad: q, unidad: 'unid.', step: 1, stepKind: 'int', min: 1, subtotal: q * precio };
  }

  let modo = item.cobro;

  // Regla 1: por_ml (multidosis) → volumen redondeado × precio
  if (modo === 'por_ml') {
    if (ctx.ml != null) {
      const ml = round(ctx.ml, 4);
      return { ...base, modo, cantidad: ml, unidad: 'mL', step: 0.05, stepKind: 'ml', min: 0.01, subtotal: Math.round(ml * precio) };
    }
    base.warn = 'Ítem por_ml sin volumen en mL: se cobra por unidad administrada.';
    modo = 'por_unidad';
  }

  // Regla 2: por_frasco (ampollas de un solo uso) → envases completos
  if (modo === 'por_frasco') {
    if (ctx.ml != null && item.vol > 0) {
      const fe = ctx.ml / item.vol;
      const fc = Math.max(1, Math.ceil(round(fe, 6)));
      return { ...base, modo, cantidad: fc, unidad: 'frasco', step: 1, stepKind: 'int', min: 1, subtotal: fc * precio, frascosExactos: fe };
    }
    return { ...base, modo: 'por_frasco', cantidad: 1, unidad: 'frasco', step: 1, stepKind: 'int', min: 1, subtotal: precio,
      warn: 'Falta volumen_envase_ml en el CSV: se cobra 1 envase.' };
  }

  // Regla 3: por_unidad
  if (item.unidad === 'tableta') {
    const q = item.fraccionar ? ctx.adminQty : Math.ceil(round(ctx.adminQty, 6));
    return { ...base, modo: 'por_unidad', cantidad: q, unidad: 'tab.', step: item.fraccionar ? 0.5 : 1,
      stepKind: item.fraccionar ? 'half' : 'int', min: item.fraccionar ? 0.5 : 1, subtotal: Math.round(q * precio) };
  }
  if (item.unidad === 'mg' && item.conc && item.tipoConc === 'mg_por_unidad') {
    const q = Math.max(1, Math.ceil(round(ctx.adminQty / item.conc, 6)));
    return { ...base, modo: 'por_unidad', cantidad: q, unidad: 'unid.', step: 1, stepKind: 'int', min: 1, subtotal: q * precio };
  }
  return { ...base, modo: 'por_unidad', cantidad: 1, unidad: 'unid.', step: 1, stepKind: 'int', min: 1, subtotal: precio };
}

/** Texto de cantidad cobrada según unidad. */
function fmtCobroQty(cantidad, unidad) {
  if (unidad === 'mL') return `${fmtFixed(cantidad, 2)} mL`;
  if (unidad === 'frasco') return `${cantidad} ${plural(cantidad, 'frasco', 'frascos')}`;
  if (unidad === 'tab.') return `${fmtSmart(cantidad, 2)} tab.`;
  return `${fmtSmart(cantidad, 2)}`;
}

/** “Cobro: 2 frascos × $1.200” | “0.40 mL × $3.300/mL” */
function cobroText(line) {
  const suf = line.unidad === 'mL' ? '/mL' : '';
  return `${fmtCobroQty(line.cantidad, line.unidad)} × ${clp(line.precio)}${suf}`;
}

function lineSubtotal(line) { return Math.round(line.cantidad * line.precio); }

/** Etiqueta de precio para listas. */
function priceLabel(item) {
  const p = clp(item.precio);
  if (item.tipo === 'servicio') return p;
  if (item.cobro === 'por_ml') return `${p}/mL`;
  if (item.cobro === 'por_frasco') return `${p}/frasco${item.vol ? ` (${fmtSmart(item.vol)} mL)` : ''}`;
  if (item.unidad === 'tableta') return `${p}/tab.`;
  return `${p}/unid.`;
}

/** Etiqueta informativa de stock (nunca bloquea). */
function stockTag(item) {
  if (item.tipo === 'servicio' || item.stock == null) return '';
  if (item.stock <= 0) return '<span class="tag tag-danger">Stock 0 en último CSV</span>';
  if (item.stock <= 2) return `<span class="tag tag-warn">Stock bajo (${fmtSmart(item.stock)})</span>`;
  return '';
}

const CAT_LABEL = { medicamento: 'Medicamento', vacuna: 'Vacuna', antiparasitario: 'Antiparasitario', servicio: 'Servicio' };
function catTag(item) { return `<span class="tag tag-${esc(item.categoria)}">${esc(CAT_LABEL[item.categoria] || item.categoria)}</span>`; }

const UNIT_LABEL = { ml: 'mL', gotas: 'gotas', tableta: 'tabletas', mg: 'mg' };

/** Avisos suaves por nombre: especie o rango de peso indicado en el producto. */
function nameHints(item, especie, peso) {
  const hints = [];
  const n = norm(item.nombre);
  const hasGato = /\bgatos?\b|felin/.test(n);
  const hasPerro = /\bperros?\b|canin|puppy/.test(n);
  if (especie === 'perro' && hasGato && !hasPerro) hints.push('El nombre del producto indica uso en gatos.');
  if (especie === 'gato' && hasPerro && !hasGato) hints.push('El nombre del producto indica uso en perros.');
  const m = item.nombre.match(/(\d+(?:[.,]\d+)?)\s*-\s*(\d+(?:[.,]\d+)?)\s*KG/i);
  if (m && peso > 0) {
    const a = parseNum(m[1]), b = parseNum(m[2]);
    if (a != null && b != null && (peso < a || peso > b)) hints.push(`El producto indica un rango de ${m[1]}–${m[2]} kg; el paciente pesa ${fmtSmart(peso)} kg.`);
  }
  return hints;
}

/* Exportación para pruebas en Node (no afecta al navegador). */
if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    round, snap, clp, parseNum, parsePrice, parseCSV, decodeBytes, buildCatalog, getRange, stepFor,
    roundAdmin, stepAdmin, computeExact, appliedFromRounded, computeBilling, cobroText, lineSubtotal,
    fmtFixed, fmtSmart, priceLabel, nameHints
  };
}

/* =====================================================================
   4. PERSISTENCIA — IndexedDB con respaldo en localStorage
   ===================================================================== */
const Store = (() => {
  const DB_NAME = 'vetdosis-db';
  const STORE = 'kv';
  const LS_PREFIX = 'vetdosis:';
  let dbPromise = null;
  let idbBroken = false;

  function open() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve, reject) => {
      if (typeof indexedDB === 'undefined') { reject(new Error('IndexedDB no disponible')); return; }
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => { if (!req.result.objectStoreNames.contains(STORE)) req.result.createObjectStore(STORE); };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
      req.onblocked = () => reject(new Error('IndexedDB bloqueada'));
    });
    return dbPromise;
  }

  function lsGet(key) {
    try { const v = localStorage.getItem(LS_PREFIX + key); return v == null ? undefined : JSON.parse(v); }
    catch (e) { return undefined; }
  }
  function lsSet(key, val) {
    try { localStorage.setItem(LS_PREFIX + key, JSON.stringify(val)); return true; }
    catch (e) { return false; }
  }

  async function get(key) {
    if (!idbBroken) {
      try {
        const db = await open();
        const val = await new Promise((resolve, reject) => {
          const r = db.transaction(STORE, 'readonly').objectStore(STORE).get(key);
          r.onsuccess = () => resolve(r.result);
          r.onerror = () => reject(r.error);
        });
        if (val !== undefined) return val;
      } catch (e) { idbBroken = true; console.warn('IndexedDB falló, usando localStorage', e); }
    }
    return lsGet(key);
  }

  async function set(key, val) {
    let ok = false;
    if (!idbBroken) {
      try {
        const db = await open();
        await new Promise((resolve, reject) => {
          const tx = db.transaction(STORE, 'readwrite');
          tx.objectStore(STORE).put(val, key);
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error);
          tx.onabort = () => reject(tx.error);
        });
        ok = true;
      } catch (e) { idbBroken = true; console.warn('IndexedDB falló, usando localStorage', e); }
    }
    const lsOk = lsSet(key, val); // respaldo espejo
    return ok || lsOk;
  }

  return { get, set, mode: () => (idbBroken ? 'localStorage' : 'IndexedDB') };
})();

/* =====================================================================
   5. INTERFAZ
   ===================================================================== */
if (typeof document !== 'undefined') {
  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

  const newBoleta = () => ({
    creada: new Date().toISOString(),
    header: { paciente: '', especie: '', peso: '', tutor: '', notas: '' },
    lines: []
  });

  const state = {
    catalog: [],
    byId: new Map(),
    meta: null,          // { fecha, archivo, counts, total, warnings }
    settings: { especie: 'perro', peso: '', theme: 'auto' },
    boleta: newBoleta(),
    calc: { itemId: null, dose: null, rounded: null, qty: 1, filter: 'todos', showResults: true },
    view: 'calc'
  };

  /* ---------------- Guardado (debounce) ---------------- */
  let saveTimer = null;
  function saveDraft(now) {
    clearTimeout(saveTimer);
    const run = () => { Store.set('draft', state.boleta); Store.set('settings', state.settings); };
    if (now) run(); else saveTimer = setTimeout(run, 250);
  }

  /* ---------------- Toast ---------------- */
  let toastTimer = null;
  function toast(msg, ms = 2200, onClick) {
    const t = $('#toast');
    t.textContent = msg;
    t.classList.add('show');
    t.onclick = onClick || null;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.remove('show'), ms);
  }

  /* ---------------- Confirmación ---------------- */
  function confirmDialog(title, msg, okText = 'Aceptar') {
    const dlg = $('#dlg-confirm');
    $('#confirm-title').textContent = title;
    $('#confirm-msg').textContent = msg;
    $('#confirm-ok').textContent = okText;
    return new Promise((resolve) => {
      const onClose = () => { dlg.removeEventListener('close', onClose); resolve(dlg.returnValue === 'ok'); };
      dlg.addEventListener('close', onClose);
      dlg.returnValue = '';
      if (dlg.showModal) dlg.showModal(); else resolve(window.confirm(`${title}\n\n${msg}`));
    });
  }

  /* ---------------- Tema ---------------- */
  function applyTheme() {
    const t = state.settings.theme || 'auto';
    if (t === 'auto') document.documentElement.removeAttribute('data-theme');
    else document.documentElement.setAttribute('data-theme', t);
    $$('#theme-seg .seg-btn').forEach((b) => b.classList.toggle('active', b.dataset.themeOpt === t));
    const dark = t === 'dark' || (t === 'auto' && window.matchMedia && matchMedia('(prefers-color-scheme: dark)').matches);
    const meta = $('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', dark ? '#122024' : '#0f766e');
  }

  /* ---------------- Navegación ---------------- */
  function showView(v) {
    state.view = v;
    $$('.view').forEach((s) => s.classList.toggle('active', s.id === 'view-' + v));
    $$('.nav-btn').forEach((b) => b.classList.toggle('active', b.dataset.view === v));
    window.scrollTo({ top: 0 });
    if (v === 'boleta') renderBoleta();
    if (v === 'catalogo') renderCatalogView();
  }

  function updateBadge(pulse) {
    const b = $('#badge');
    const n = state.boleta.lines.length;
    b.textContent = n > 99 ? '99+' : String(n);
    b.classList.toggle('hidden', n === 0);
    if (pulse) { b.classList.remove('pulse'); void b.offsetWidth; b.classList.add('pulse'); }
  }

  /* ================= CALCULADORA ================= */

  function getPeso() { const p = parseNum(state.settings.peso); return p > 0 ? p : null; }
  function selectedItem() { return state.calc.itemId != null ? state.byId.get(state.calc.itemId) : null; }

  function renderPatientBar() {
    $$('.patient-bar .seg-btn').forEach((b) => {
      const on = b.dataset.especie === state.settings.especie;
      b.classList.toggle('active', on);
      b.setAttribute('aria-checked', on ? 'true' : 'false');
    });
    const inp = $('#peso');
    if (document.activeElement !== inp) inp.value = state.settings.peso || '';
    $('.weight-field').classList.toggle('invalid', !!state.settings.peso && !getPeso());
  }

  function renderResults() {
    const has = state.catalog.length > 0;
    $('#calc-empty').classList.toggle('hidden', has);
    $('#search-card').classList.toggle('hidden', !has);
    if (!has) { $('#calc-panel').classList.add('hidden'); return; }

    $$('#cat-filter .chip').forEach((c) => c.classList.toggle('active', c.dataset.filter === state.calc.filter));
    const ul = $('#results');
    if (!state.calc.showResults && selectedItem()) { ul.innerHTML = ''; return; }

    const q = norm($('#search').value);
    const list = state.catalog.filter((it) => it.tipo === 'clinico'
      && (state.calc.filter === 'todos' || it.categoria === state.calc.filter)
      && (!q || norm(it.nombre).includes(q) || norm(it.concTexto).includes(q)));

    if (!list.length) { ul.innerHTML = '<li class="muted" style="padding:14px 4px">Sin resultados.</li>'; return; }
    ul.innerHTML = list.map((it) => `
      <li><button type="button" class="result-item" data-id="${esc(it.id)}">
        <span class="name">${esc(it.nombre)}</span>
        <span class="meta">${catTag(it)}<span>${esc(it.concTexto || '')}</span><span class="price">${esc(priceLabel(it))}</span>${stockTag(it)}</span>
      </button></li>`).join('');
  }

  function defaultDose(item) {
    const r = getRange(item, state.settings.especie);
    return r ? r.min : null; // por defecto: dosis mínima (conservadora)
  }

  function selectItem(id) {
    const item = state.byId.get(id);
    if (!item) return;
    state.calc.itemId = id;
    state.calc.qty = 1;
    state.calc.dose = isWeightBased(item) ? defaultDose(item) : null;
    state.calc.showResults = false;
    recomputeRounded();
    renderResults();
    renderCalcPanel();
    $('#search').blur();
    setTimeout(() => $('#calc-panel').scrollIntoView({ behavior: 'smooth', block: 'start' }), 30);
  }

  function recomputeRounded() {
    const item = selectedItem();
    if (!item || !isWeightBased(item)) { state.calc.rounded = null; return; }
    const ex = computeExact(item, getPeso(), state.calc.dose);
    state.calc.rounded = ex.error ? null : roundAdmin(item.unidad, ex.exact, item);
  }

  /** Construye la estructura del panel (se llama al elegir ítem o cambiar especie). */
  function renderCalcPanel() {
    const panel = $('#calc-panel');
    const item = selectedItem();
    if (!item) { panel.classList.add('hidden'); panel.innerHTML = ''; return; }
    panel.classList.remove('hidden');

    const head = `
      <div class="calc-head">
        <div>
          <h3>${esc(item.nombre)}</h3>
          <div class="meta">${catTag(item)}<span>${esc(item.concTexto || '')}</span><span class="price">${esc(priceLabel(item))}</span>${stockTag(item)}</div>
        </div>
        <button type="button" class="link-btn" id="btn-change">Cambiar</button>
      </div>
      <div id="calc-hints"></div>`;

    if (!isWeightBased(item)) {
      // ---------- Caso B: dosis fija ----------
      panel.innerHTML = `${head}
        <div class="block">
          <p class="block-title">Dosis fija (1 unidad por aplicación)</p>
          <div class="stepper">
            <button type="button" data-qty="-1" aria-label="Menos">−</button>
            <div class="field"><input id="qty-input" type="text" inputmode="numeric" value="${state.calc.qty}" aria-label="Unidades"><span class="unit">unid.</span></div>
            <button type="button" data-qty="1" aria-label="Más">+</button>
          </div>
        </div>
        <div class="block" id="billing-box"></div>
        <button type="button" class="btn primary big" id="btn-add"></button>`;
      updateCalcOutputs();
      return;
    }

    // ---------- Caso A: dosis por peso ----------
    const r = getRange(item, state.settings.especie);
    const esp = state.settings.especie === 'gato' ? 'gato' : 'perro';
    let rangeHtml;
    if (!r) {
      rangeHtml = `<div class="alert">Sin dosis de referencia para ${esp} en el CSV. Ingresa la dosis en mg/kg manualmente.</div>`;
    } else if (r.single) {
      rangeHtml = `<p class="range">Dosis única de referencia (${esp}): <strong>${fmtSmart(r.min)} mg/kg</strong></p>`;
    } else {
      const mid = round((r.min + r.max) / 2, 4);
      rangeHtml = `
        <p class="range">Rango ${esp}: <strong>${fmtSmart(r.min)} – ${fmtSmart(r.max)} mg/kg</strong></p>
        <div class="seg seg3 preset-row" id="dose-presets">
          <button type="button" class="seg-btn" data-dose="${r.min}">Mínima<small>${fmtSmart(r.min)}</small></button>
          <button type="button" class="seg-btn" data-dose="${mid}">Media<small>${fmtSmart(mid)}</small></button>
          <button type="button" class="seg-btn" data-dose="${r.max}">Máxima<small>${fmtSmart(r.max)}</small></button>
        </div>`;
    }

    panel.innerHTML = `${head}
      <div class="block">
        <p class="block-title">Dosis (mg/kg)</p>
        ${rangeHtml}
        <div class="stepper" style="grid-template-columns:1fr">
          <div class="field"><input id="dose-input" type="text" inputmode="decimal" autocomplete="off" value="${state.calc.dose != null ? esc(fmtSmart(state.calc.dose, 4)) : ''}" placeholder="mg/kg" aria-label="Dosis en mg/kg"><span class="unit">mg/kg</span></div>
        </div>
        <div id="dose-alert" class="alert hidden"></div>
      </div>
      <div class="block">
        <div class="results">
          <div class="res-box">
            <span class="lbl">Cálculo exacto</span>
            <span class="val" id="res-exact">—</span>
            <span class="sub" id="res-exact-sub"></span>
          </div>
          <div class="res-box primary">
            <span class="lbl">Redondeado práctico (aplicar y cobrar)</span>
            <div class="stepper">
              <button type="button" data-round="-1" aria-label="Disminuir">−</button>
              <div class="field"><input id="round-input" type="text" inputmode="decimal" autocomplete="off" aria-label="Cantidad redondeada"><span class="unit">${esc(UNIT_LABEL[item.unidad] || '')}</span></div>
              <button type="button" data-round="1" aria-label="Aumentar">+</button>
            </div>
            <span class="sub" id="res-round-sub"></span>
          </div>
        </div>
      </div>
      <div class="block" id="billing-box"></div>
      <button type="button" class="btn primary big" id="btn-add"></button>`;
    updateCalcOutputs();
  }

  /** Construye el contexto de cobro + textos a partir del estado actual. */
  function currentCalc() {
    const item = selectedItem();
    if (!item) return null;
    const peso = getPeso();

    if (!isWeightBased(item)) {
      const bill = computeBilling(item, { kind: 'fija', qty: state.calc.qty });
      return { item, peso, ok: true, bill, aplicacion: `Aplicar ${state.calc.qty} ${plural(state.calc.qty, 'unidad', 'unidades')} (dosis fija)` };
    }

    const ex = computeExact(item, peso, state.calc.dose);
    const rounded = state.calc.rounded;
    if (ex.error || !(rounded > 0)) return { item, peso, ok: false, ex };

    const ap = appliedFromRounded(item, rounded);
    const bill = computeBilling(item, { kind: 'dosis', ml: ap.ml, adminQty: rounded });
    let aplicacion;
    const mgTxt = ap.mg != null ? `${fmtSmart(ap.mg)} mg` : '';
    switch (item.unidad) {
      case 'ml': aplicacion = `Aplicar ${fmtFixed(rounded, 2)} mL${mgTxt ? ` (${mgTxt})` : ''}`; break;
      case 'gotas': aplicacion = `Aplicar ${rounded} ${plural(rounded, 'gota', 'gotas')} (${fmtFixed(ap.ml, 2)} mL${mgTxt ? ` · ${mgTxt}` : ''})`; break;
      case 'tableta': aplicacion = `Aplicar ${fmtSmart(rounded, 2)} ${plural(rounded, 'tableta', 'tabletas')}${mgTxt ? ` (${mgTxt})` : ''}`; break;
      case 'mg': aplicacion = `Aplicar ${fmtSmart(rounded)} mg${ap.ml != null ? ` (${fmtFixed(ap.ml, 2)} mL)` : ''}`; break;
    }
    return { item, peso, ok: true, ex, rounded, ap, bill, aplicacion };
  }

  /** Actualiza solo los resultados (sin reconstruir inputs, para no perder el foco). */
  function updateCalcOutputs() {
    const item = selectedItem();
    if (!item) return;
    const c = currentCalc();
    const peso = getPeso();

    // Avisos por nombre del producto
    const hints = nameHints(item, state.settings.especie, peso);
    $('#calc-hints').innerHTML = hints.map((h) => `<div class="alert">${esc(h)}</div>`).join('');

    if (isWeightBased(item)) {
      // Presets activos
      $$('#dose-presets .seg-btn').forEach((b) => {
        b.classList.toggle('active', state.calc.dose != null && Math.abs(Number(b.dataset.dose) - state.calc.dose) < 1e-9);
      });
      // Alerta fuera de rango
      const r = getRange(item, state.settings.especie);
      const da = $('#dose-alert');
      if (r && state.calc.dose != null && (state.calc.dose < r.min - 1e-9 || state.calc.dose > r.max + 1e-9)) {
        da.textContent = `⚠ ${fmtSmart(state.calc.dose)} mg/kg está fuera del rango de referencia (${fmtSmart(r.min)} – ${fmtSmart(r.max)} mg/kg). Verifica antes de aplicar.`;
        da.classList.remove('hidden');
      } else da.classList.add('hidden');

      const exEl = $('#res-exact'), exSub = $('#res-exact-sub'), rSub = $('#res-round-sub'), rIn = $('#round-input');
      const ex = computeExact(item, peso, state.calc.dose);
      if (ex.error) {
        const msg = { peso: 'Ingresa el peso del paciente (kg) arriba.', dosis: 'Ingresa la dosis en mg/kg.',
          conc: 'Falta la concentración en el CSV: no se puede calcular el volumen.', unidad: 'Unidad no soportada.' }[ex.error];
        exEl.textContent = '—';
        exSub.textContent = msg;
        rSub.textContent = '';
        if (document.activeElement !== rIn) rIn.value = '';
      } else {
        const u = item.unidad;
        if (u === 'ml') exEl.textContent = `${fmtSmart(ex.exact, 3)} mL`;
        else if (u === 'gotas') exEl.textContent = `${fmtSmart(ex.exact, 2)} gotas`;
        else if (u === 'tableta') exEl.textContent = `${fmtSmart(ex.exact, 3)} tabletas`;
        else exEl.textContent = `${fmtSmart(ex.exact, 3)} mg`;
        const parts = [`${fmtSmart(ex.mgTotal)} mg totales`];
        if (u === 'gotas') parts.push(`${fmtSmart(ex.mlExact, 3)} mL · ${item.gpm || 20} gotas/mL`);
        parts.push(`${fmtSmart(peso)} kg × ${fmtSmart(state.calc.dose)} mg/kg`);
        exSub.textContent = parts.join(' · ');

        if (document.activeElement !== rIn) rIn.value = c && c.ok ? fmtSmart(c.rounded, 2) : '';
        if (c && c.ok) {
          const effDose = c.ap.mg != null && peso ? c.ap.mg / peso : null;
          rSub.textContent = [c.ap.mg != null ? `= ${fmtSmart(c.ap.mg)} mg` : null,
            effDose != null ? `${fmtSmart(effDose)} mg/kg efectivos` : null].filter(Boolean).join(' · ');
        } else rSub.textContent = 'Ingresa una cantidad mayor a 0.';
      }
    }

    // Caja de cobro
    const box = $('#billing-box');
    const btn = $('#btn-add');
    if (!c || !c.ok) {
      box.innerHTML = '<p class="block-title">Cobro</p><p class="muted" style="margin:0">Completa los datos para calcular el cobro.</p>';
      btn.disabled = true;
      btn.textContent = 'Agregar a boleta';
      return;
    }
    const b = c.bill;
    let html = '<p class="block-title">Cobro</p>';
    if (b.modo === 'por_frasco') {
      html += `<div class="bill-line"><span>Dosis a aplicar al animal</span><b>${c.ap && c.ap.ml != null ? fmtFixed(c.ap.ml, 2) + ' mL' : esc(c.aplicacion)}</b></div>`;
      if (b.frascosExactos != null) {
        html += `<div class="bill-consumo">Consumo de envase: <b>${fmtFixed(b.frascosExactos, 2)} ${plural(b.frascosExactos, 'frasco', 'frascos')}</b> → Se ${b.cantidad === 1 ? 'cobra' : 'cobran'} <b>${b.cantidad} ${plural(b.cantidad, 'frasco completo', 'frascos completos')}</b> (${b.cantidad} × ${clp(b.precio)})</div>`;
      }
    } else if (b.modo === 'por_ml') {
      html += `<div class="bill-line"><span>Multidosis · cobro por mL</span><b>${fmtFixed(b.cantidad, 2)} mL × ${clp(b.precio)}/mL</b></div>`;
    } else {
      html += `<div class="bill-line"><span>Cobro por unidad</span><b>${esc(cobroText(b))}</b></div>`;
    }
    if (b.warn) html += `<div class="alert info">${esc(b.warn)}</div>`;
    html += `<div class="bill-total"><span>Subtotal</span><strong>${clp(b.subtotal)}</strong></div>`;
    box.innerHTML = html;
    btn.disabled = false;
    btn.textContent = `＋ Agregar a boleta · ${clp(b.subtotal)}`;
  }

  function addCalcToBoleta() {
    const c = currentCalc();
    if (!c || !c.ok) return;
    const b = c.bill;
    let consumo = null;
    if (b.modo === 'por_frasco' && b.frascosExactos != null) {
      consumo = `Consumo ${fmtFixed(b.frascosExactos, 2)} ${plural(b.frascosExactos, 'frasco', 'frascos')} → ${b.cantidad} ${plural(b.cantidad, 'frasco completo', 'frascos completos')}`;
    }
    const esp = state.settings.especie === 'gato' ? 'Gato' : 'Perro';
    const line = {
      uid: uid(),
      itemId: c.item.id,
      nombre: c.item.nombre,
      categoria: c.item.categoria,
      origen: isWeightBased(c.item) ? 'calc' : 'fija',
      aplicacion: c.aplicacion,
      dosisInfo: isWeightBased(c.item) ? `${esp} ${fmtSmart(c.peso)} kg · ${fmtSmart(state.calc.dose)} mg/kg` : null,
      consumo,
      modo: b.modo,
      cantidad: b.cantidad,
      unidad: b.unidad,
      stepKind: b.stepKind,
      min: b.min,
      precio: b.precio
    };
    state.boleta.lines.push(line);
    // Autocompletar cabecera si está vacía
    const h = state.boleta.header;
    if (!h.especie) h.especie = esp;
    if (!h.peso && c.peso) h.peso = String(c.peso);
    saveDraft();
    updateBadge(true);
    toast(`Agregado: ${c.item.nombre} · ${clp(lineSubtotal(line))}`);
  }

  /* ================= BOLETA ================= */

  function lineStep(line, dir) {
    let v = line.cantidad;
    if (line.stepKind === 'ml') v = stepAdmin('ml', v, dir);
    else if (line.stepKind === 'half') v = Math.max(0.5, round(v + 0.5 * dir, 2));
    else v = Math.max(line.min || 1, Math.round(v) + dir);
    line.cantidad = v;
  }

  function boletaTotal() { return state.boleta.lines.reduce((s, l) => s + lineSubtotal(l), 0); }

  function renderBoletaHeader() {
    const h = state.boleta.header;
    $$('[data-h]').forEach((el) => { if (document.activeElement !== el) el.value = h[el.dataset.h] || ''; });
  }

  function renderBoleta() {
    renderBoletaHeader();
    const ul = $('#lines');
    const lines = state.boleta.lines;
    $('#boleta-count').textContent = lines.length ? `${lines.length} ${plural(lines.length, 'ítem', 'ítems')}` : '';
    if (!lines.length) {
      ul.innerHTML = '<li class="empty-line">Sin ítems.<br>Agrega desde la Calculadora o usa los botones de abajo.</li>';
    } else {
      ul.innerHTML = lines.map((l) => {
        const det = [];
        if (l.aplicacion) det.push(`<div>💉 ${esc(l.aplicacion)}${l.dosisInfo ? ` <span>· ${esc(l.dosisInfo)}</span>` : ''}</div>`);
        if (l.consumo) det.push(`<div>📦 ${esc(l.consumo)}</div>`);
        det.push(`<div>Cobro: ${esc(cobroText(l))}</div>`);
        return `
          <li data-uid="${esc(l.uid)}">
            <div class="line-head">
              <span class="name">${esc(l.nombre)}</span>
              <button type="button" class="line-remove" data-act="del" aria-label="Quitar línea">✕</button>
            </div>
            <div class="line-detail">${det.join('')}</div>
            <div class="line-foot">
              <div class="mini-stepper">
                <button type="button" data-act="minus" aria-label="Disminuir cantidad cobrada">−</button>
                <span class="q">${esc(fmtCobroQty(l.cantidad, l.unidad))}</span>
                <button type="button" data-act="plus" aria-label="Aumentar cantidad cobrada">+</button>
              </div>
              <span class="line-sub">${clp(lineSubtotal(l))}</span>
            </div>
          </li>`;
      }).join('');
    }
    $('#total').textContent = clp(boletaTotal());
    updateBadge(false);
  }

  function buildSummary() {
    const b = state.boleta;
    const h = b.header;
    const out = [];
    out.push('🐾 *Resumen de atención veterinaria*');
    out.push(`Fecha: ${fmtDateTime(new Date())}`);
    const pac = [h.paciente || null, [h.especie, h.peso ? `${h.peso} kg` : ''].filter(Boolean).join(', ') || null];
    if (pac[0] || pac[1]) out.push(`Paciente: ${pac[0] || '—'}${pac[1] ? ` (${pac[1]})` : ''}`);
    if (h.tutor) out.push(`Tutor: ${h.tutor}`);
    out.push('');
    out.push('*Detalle:*');
    if (!b.lines.length) out.push('(sin ítems)');
    b.lines.forEach((l, i) => {
      out.push(`${i + 1}. ${l.nombre}`);
      if (l.aplicacion) out.push(`   Aplicado: ${l.aplicacion.replace(/^Aplicar /, '')}`);
      if (l.consumo) out.push(`   ${l.consumo}`);
      out.push(`   ${cobroText(l)} = ${clp(lineSubtotal(l))}`);
    });
    out.push('');
    out.push(`*TOTAL A PAGAR: ${clp(boletaTotal())}*`);
    if (h.notas) { out.push(''); out.push(`Notas: ${h.notas}`); }
    return out.join('\n');
  }

  async function copyText(text) {
    try {
      if (navigator.clipboard && window.isSecureContext) { await navigator.clipboard.writeText(text); return true; }
    } catch (e) { /* fallback */ }
    const ta = document.createElement('textarea');
    ta.value = text; ta.setAttribute('readonly', '');
    ta.style.position = 'fixed'; ta.style.top = '0'; ta.style.opacity = '0';
    document.body.appendChild(ta); ta.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
    ta.remove();
    return ok;
  }

  /* --- Diálogo de servicios --- */
  function renderServiceList() {
    const q = norm($('#service-search').value);
    const list = state.catalog.filter((it) => it.tipo === 'servicio' && (!q || norm(it.nombre).includes(q)));
    const ul = $('#service-list');
    if (!state.catalog.length) { ul.innerHTML = '<li class="muted" style="padding:14px 4px">Primero importa el catálogo .csv.</li>'; return; }
    if (!list.length) { ul.innerHTML = '<li class="muted" style="padding:14px 4px">No hay servicios que coincidan.</li>'; return; }
    ul.innerHTML = list.map((it) => `
      <li><button type="button" class="result-item" data-id="${esc(it.id)}">
        <span class="name">${esc(it.nombre)}</span>
        <span class="meta"><span class="price">${clp(it.precio)}</span></span>
      </button></li>`).join('');
  }

  function addServiceLine(item) {
    const b = computeBilling(item, { kind: 'fija', qty: 1 });
    state.boleta.lines.push({
      uid: uid(), itemId: item.id, nombre: item.nombre, categoria: item.categoria, origen: 'servicio',
      aplicacion: null, dosisInfo: null, consumo: null,
      modo: b.modo, cantidad: b.cantidad, unidad: b.unidad, stepKind: 'int', min: 1, precio: b.precio
    });
    saveDraft(); renderBoleta(); updateBadge(true);
    toast(`Agregado: ${item.nombre}`);
  }

  /* ================= CATÁLOGO ================= */

  function renderCatalogView() {
    const info = $('#sync-info');
    const m = state.meta;
    if (!m || !state.catalog.length) {
      info.innerHTML = '<p class="muted" style="margin:0">Aún no hay catálogo. Importa tu archivo .csv (18 columnas, separado por punto y coma) para comenzar.</p>';
    } else {
      const c = m.counts || {};
      info.innerHTML = `
        <div>Última sincronización: <b>${esc(fmtDateTime(m.fecha))}</b></div>
        <div class="muted">${esc(m.archivo || '')} · ${m.total} ítems</div>
        <div class="counts">
          <div><b>${c.medicamento || 0}</b><span>Medicam.</span></div>
          <div><b>${c.vacuna || 0}</b><span>Vacunas</span></div>
          <div><b>${c.antiparasitario || 0}</b><span>Antiparas.</span></div>
          <div><b>${c.servicio || 0}</b><span>Servicios</span></div>
        </div>`;
    }
    const w = (m && m.warnings) || [];
    $('#import-warnings').innerHTML = w.length ? `
      <details class="warn-box"><summary>⚠ ${w.length} ${plural(w.length, 'observación', 'observaciones')} en la última importación</summary>
        <ul>${w.slice(0, 50).map((x) => `<li>${esc(x)}</li>`).join('')}</ul></details>` : '';
    renderCatList();
    renderAppInfo();
  }

  function renderCatList() {
    const q = norm($('#cat-search').value);
    const list = state.catalog.filter((it) => !q || norm(it.nombre).includes(q) || norm(it.categoria).includes(q));
    $('#cat-count').textContent = state.catalog.length ? `${list.length} / ${state.catalog.length}` : '';
    $('#cat-list').innerHTML = list.map((it) => `
      <li>
        <div class="name">${esc(it.nombre)}</div>
        <div class="meta">${catTag(it)}${it.concTexto ? `<span>${esc(it.concTexto)}</span>` : ''}<span class="price">${esc(priceLabel(it))}</span>
        ${it.stock != null && it.tipo !== 'servicio' ? `<span>Stock: ${esc(fmtSmart(it.stock))}</span>` : ''}${stockTag(it)}</div>
      </li>`).join('') || '<li class="muted">Sin ítems.</li>';
  }

  let swVersion = '—';
  function renderAppInfo() {
    const standalone = window.matchMedia && matchMedia('(display-mode: standalone)').matches;
    $('#app-info').innerHTML = `
      <li><span>Versión app</span><span>${APP_VERSION}</span></li>
      <li><span>Caché offline</span><span>${esc(swVersion)}</span></li>
      <li><span>Almacenamiento</span><span>${esc(Store.mode())}</span></li>
      <li><span>Modo</span><span>${standalone ? 'Instalada (pantalla de inicio)' : 'Navegador'}</span></li>
      <li><span>Conexión</span><span>${navigator.onLine ? 'En línea' : 'Sin conexión (funciona igual)'}</span></li>`;
  }

  async function handleCsvFile(file) {
    if (!file) return;
    try {
      const buf = await file.arrayBuffer();
      const text = decodeBytes(buf);
      const { items, warnings, counts } = buildCatalog(text);
      const meta = { fecha: new Date().toISOString(), archivo: file.name, counts, total: items.length, warnings };
      state.catalog = items;
      state.byId = new Map(items.map((it) => [it.id, it]));
      state.meta = meta;
      await Store.set('catalog', items);
      await Store.set('meta', meta);
      if (state.calc.itemId != null && !state.byId.has(state.calc.itemId)) state.calc.itemId = null;
      renderCatalogView();
      renderResults();
      renderCalcPanel();
      const msg = `Catálogo actualizado: ${counts.medicamento} medicamentos, ${counts.vacuna} vacunas, ${counts.antiparasitario} antiparasitarios, ${counts.servicio} servicios`;
      $('#import-warnings').insertAdjacentHTML('afterbegin', `<div class="ok-box">✔ ${esc(msg)}</div>`);
      toast(msg, 4000);
    } catch (e) {
      console.error(e);
      $('#import-warnings').innerHTML = `<div class="alert danger">No se pudo importar: ${esc(e.message || e)}</div>`;
      toast('Error al importar el CSV', 3000);
    } finally {
      $('#csv-input').value = '';
    }
  }

  /* ================= EVENTOS ================= */
  function bindEvents() {
    // Navegación
    $$('.nav-btn').forEach((b) => b.addEventListener('click', () => showView(b.dataset.view)));
    document.addEventListener('click', (e) => {
      const g = e.target.closest('[data-goto]');
      if (g) showView(g.dataset.goto);
    });

    // Tema
    $('#btn-theme').addEventListener('click', () => {
      const dark = document.documentElement.getAttribute('data-theme') === 'dark'
        || (!document.documentElement.getAttribute('data-theme') && matchMedia('(prefers-color-scheme: dark)').matches);
      state.settings.theme = dark ? 'light' : 'dark';
      applyTheme(); saveDraft();
    });
    $$('#theme-seg .seg-btn').forEach((b) => b.addEventListener('click', () => {
      state.settings.theme = b.dataset.themeOpt; applyTheme(); saveDraft();
    }));
    if (window.matchMedia) {
      const mq = matchMedia('(prefers-color-scheme: dark)');
      if (mq.addEventListener) mq.addEventListener('change', applyTheme);
    }

    // Paciente
    $$('.patient-bar .seg-btn').forEach((b) => b.addEventListener('click', () => {
      if (state.settings.especie === b.dataset.especie) return;
      state.settings.especie = b.dataset.especie;
      const item = selectedItem();
      if (item && isWeightBased(item)) state.calc.dose = defaultDose(item);
      recomputeRounded();
      renderPatientBar(); renderCalcPanel(); saveDraft();
    }));
    $('#peso').addEventListener('input', (e) => {
      state.settings.peso = e.target.value.replace(/[^\d.,]/g, '');
      if (e.target.value !== state.settings.peso) e.target.value = state.settings.peso;
      recomputeRounded();
      renderPatientBar(); updateCalcOutputsSafe(); saveDraft();
    });

    // Búsqueda
    $('#search').addEventListener('input', () => { state.calc.showResults = true; renderResults(); });
    $('#search').addEventListener('focus', () => { state.calc.showResults = true; renderResults(); });
    $$('#cat-filter .chip').forEach((c) => c.addEventListener('click', () => {
      state.calc.filter = c.dataset.filter; state.calc.showResults = true; renderResults();
    }));
    $('#results').addEventListener('click', (e) => {
      const b = e.target.closest('.result-item');
      if (b) selectItem(Number(b.dataset.id));
    });

    // Panel de cálculo (delegación)
    const panel = $('#calc-panel');
    panel.addEventListener('click', (e) => {
      const t = e.target.closest('button');
      if (!t) return;
      const item = selectedItem();
      if (t.id === 'btn-change') {
        state.calc.showResults = true; renderResults();
        $('#search').focus();
        $('#search-card').scrollIntoView({ behavior: 'smooth', block: 'start' });
        return;
      }
      if (t.id === 'btn-add') { addCalcToBoleta(); return; }
      if (t.dataset.dose != null) {
        state.calc.dose = Number(t.dataset.dose);
        $('#dose-input').value = fmtSmart(state.calc.dose, 4);
        recomputeRounded(); updateCalcOutputs(); return;
      }
      if (t.dataset.round != null && item) {
        const cur = state.calc.rounded;
        if (cur == null && !(getPeso() && state.calc.dose)) return;
        state.calc.rounded = stepAdmin(item.unidad, cur || 0, Number(t.dataset.round), item);
        $('#round-input').value = fmtSmart(state.calc.rounded, 2);
        updateCalcOutputs(); return;
      }
      if (t.dataset.qty != null) {
        state.calc.qty = Math.max(1, state.calc.qty + Number(t.dataset.qty));
        $('#qty-input').value = state.calc.qty;
        updateCalcOutputs();
      }
    });
    panel.addEventListener('input', (e) => {
      const t = e.target;
      if (t.id === 'dose-input') {
        state.calc.dose = parseNum(t.value);
        recomputeRounded(); updateCalcOutputs();
      } else if (t.id === 'round-input') {
        const v = parseNum(t.value);
        state.calc.rounded = v > 0 ? v : null;
        updateCalcOutputs();
      } else if (t.id === 'qty-input') {
        const v = Math.round(parseNum(t.value) || 0);
        state.calc.qty = v >= 1 ? v : 1;
        updateCalcOutputs();
      }
    });
    panel.addEventListener('change', (e) => {
      if (e.target.id === 'qty-input') e.target.value = state.calc.qty;
      if (e.target.id === 'round-input' && state.calc.rounded) e.target.value = fmtSmart(state.calc.rounded, 2);
    });

    // Boleta: cabecera
    $$('[data-h]').forEach((el) => el.addEventListener('input', () => {
      state.boleta.header[el.dataset.h] = el.value; saveDraft();
    }));

    // Boleta: líneas
    $('#lines').addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-act]');
      if (!btn) return;
      const li = btn.closest('li[data-uid]');
      const line = state.boleta.lines.find((l) => l.uid === li.dataset.uid);
      if (!line) return;
      const act = btn.dataset.act;
      if (act === 'del') state.boleta.lines = state.boleta.lines.filter((l) => l !== line);
      else lineStep(line, act === 'plus' ? 1 : -1);
      saveDraft(); renderBoleta();
    });

    $('#btn-add-service').addEventListener('click', () => {
      $('#service-search').value = ''; renderServiceList();
      $('#dlg-service').showModal();
    });
    $('#service-search').addEventListener('input', renderServiceList);
    $('#service-list').addEventListener('click', (e) => {
      const b = e.target.closest('.result-item');
      if (!b) return;
      const item = state.byId.get(Number(b.dataset.id));
      if (item) { addServiceLine(item); $('#dlg-service').close(); }
    });

    $('#btn-add-manual').addEventListener('click', () => {
      $('#manual-form').reset(); $('#manual-qty').value = '1';
      $('#dlg-manual').showModal();
      setTimeout(() => $('#manual-desc').focus(), 50);
    });
    $('#manual-form').addEventListener('submit', (e) => {
      e.preventDefault();
      const desc = $('#manual-desc').value.trim();
      const precio = parsePrice($('#manual-price').value);
      const qty = Math.max(1, Math.round(parseNum($('#manual-qty').value) || 1));
      if (!desc) { $('#manual-desc').focus(); return; }
      if (precio == null || precio < 0) { $('#manual-price').focus(); toast('Ingresa un precio válido'); return; }
      state.boleta.lines.push({
        uid: uid(), itemId: null, nombre: desc, categoria: 'manual', origen: 'manual',
        aplicacion: null, dosisInfo: null, consumo: null,
        modo: 'manual', cantidad: qty, unidad: 'unid.', stepKind: 'int', min: 1, precio
      });
      $('#dlg-manual').close();
      saveDraft(); renderBoleta(); updateBadge(true);
      toast(`Agregado: ${desc}`);
    });

    // Cerrar diálogos con ✕ o tocando el fondo
    $$('dialog').forEach((d) => {
      d.addEventListener('click', (e) => {
        if (e.target.closest('[data-close]')) { d.close(); return; }
        if (e.target === d && d.id !== 'dlg-confirm') {
          const r = d.getBoundingClientRect();
          const inside = e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom;
          if (!inside) d.close();
        }
      });
    });

    // Acciones boleta
    $('#btn-copy').addEventListener('click', async () => {
      const ok = await copyText(buildSummary());
      toast(ok ? '✔ Resumen copiado. Pégalo en WhatsApp o en tu sistema.' : 'No se pudo copiar automáticamente', 3000);
    });
    if (navigator.share) {
      $('#btn-share').classList.remove('hidden');
      $('#btn-share').addEventListener('click', () => {
        navigator.share({ title: 'Resumen de atención', text: buildSummary() }).catch(() => {});
      });
    }
    $('#btn-clear').addEventListener('click', async () => {
      const n = state.boleta.lines.length;
      const ok = await confirmDialog('¿Limpiar boleta?',
        `Se borrarán ${n} ${plural(n, 'ítem', 'ítems')} y los datos del paciente. Esta acción no se puede deshacer.`, 'Sí, limpiar');
      if (!ok) return;
      state.boleta = newBoleta();
      saveDraft(true); renderBoleta();
      toast('Nueva boleta lista');
    });

    // Catálogo
    $('#csv-input').addEventListener('change', (e) => handleCsvFile(e.target.files && e.target.files[0]));
    $('#cat-search').addEventListener('input', renderCatList);

    // Guardar al salir / cambiar de app
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') saveDraft(true); });
    window.addEventListener('pagehide', () => saveDraft(true));

    // Conexión
    window.addEventListener('online', renderNet);
    window.addEventListener('offline', renderNet);
  }

  function updateCalcOutputsSafe() { if (selectedItem()) updateCalcOutputs(); }

  function renderNet() {
    const p = $('#net-pill');
    const on = navigator.onLine;
    p.textContent = on ? 'En línea' : 'Offline';
    p.className = 'pill ' + (on ? 'online' : 'offline');
    if (state.view === 'catalogo') renderAppInfo();
  }

  /* =====================================================================
     6. PWA: Service Worker + instalación
     ===================================================================== */
  let deferredPrompt = null;
  function setupPWA() {
    window.addEventListener('beforeinstallprompt', (e) => {
      e.preventDefault();
      deferredPrompt = e;
      $('#btn-install').classList.remove('hidden');
    });
    $('#btn-install').addEventListener('click', async () => {
      if (!deferredPrompt) return;
      deferredPrompt.prompt();
      try { await deferredPrompt.userChoice; } catch (e) { /* ignorar */ }
      deferredPrompt = null;
      $('#btn-install').classList.add('hidden');
    });
    window.addEventListener('appinstalled', () => { $('#btn-install').classList.add('hidden'); toast('App instalada ✔'); });

    if ('serviceWorker' in navigator && location.protocol !== 'file:') {
      const hadController = !!navigator.serviceWorker.controller;
      navigator.serviceWorker.register('./sw.js').then((reg) => {
        const ask = () => { if (navigator.serviceWorker.controller) navigator.serviceWorker.controller.postMessage('GET_VERSION'); };
        ask();
        navigator.serviceWorker.addEventListener('message', (ev) => {
          if (ev.data && ev.data.type === 'VERSION') { swVersion = ev.data.version; if (state.view === 'catalogo') renderAppInfo(); }
        });
        navigator.serviceWorker.addEventListener('controllerchange', () => {
          ask();
          if (hadController) toast('Nueva versión instalada · toca para recargar', 8000, () => location.reload());
          else toast('Lista para usar sin conexión ✔');
        });
        if (reg.update) reg.update().catch(() => {});
      }).catch((err) => console.warn('SW no registrado', err));
    }

    if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
  }

  /* ================= INICIO ================= */
  async function init() {
    $('#csv-columns').textContent = CSV_COLUMNS.join(';');
    bindEvents();
    try {
      const [catalog, meta, draft, settings] = await Promise.all([
        Store.get('catalog'), Store.get('meta'), Store.get('draft'), Store.get('settings')
      ]);
      if (Array.isArray(catalog)) {
        state.catalog = catalog;
        state.byId = new Map(catalog.map((it) => [it.id, it]));
      }
      if (meta) state.meta = meta;
      if (draft && Array.isArray(draft.lines)) state.boleta = { ...newBoleta(), ...draft, header: { ...newBoleta().header, ...(draft.header || {}) } };
      if (settings) state.settings = { ...state.settings, ...settings };
    } catch (e) { console.error('Error cargando datos guardados', e); }

    applyTheme();
    renderNet();
    renderPatientBar();
    renderResults();
    renderBoleta();
    renderCatalogView();
    setupPWA();
    if (!state.catalog.length) showView('catalogo');
  }

  init();
}
