/* =====================================================================
   Dosis PiaVet — app.js (autor: dsibma)
   JavaScript vanilla, sin dependencias. Organizado en módulos:
     1. Utilidades (formato, números, texto)
     2. Lector CSV + normalización del catálogo (18 columnas)
     3. Motor clínico (dosis, redondeo práctico) y motor de cobro (CLP)
     4. Persistencia (IndexedDB + respaldo localStorage)
     5. Interfaz: Calculadora, Boleta, Catálogo, diálogos
     6. PWA: Service Worker, instalación, estado de conexión
   ===================================================================== */
'use strict';

const APP_VERSION = '1.8.2';
const IS_NATIVE = typeof VetDocs !== 'undefined' && VetDocs.isNative();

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
const CATEGORIES = ['medicamento', 'vacuna', 'antiparasitario', 'servicio', 'insumo'];
/* Columnas opcionales (vet_app las agrega al final): servicios que incluyen el ítem (S1+S2) y si el tutor lo ve. */
const CSV_OPTIONAL = ['incluido_en', 'mostrar_tutor'];
const ADMIN_UNITS = ['ml', 'gotas', 'mg', 'tableta'];
const COBROS = ['por_ml', 'por_frasco', 'por_unidad'];

/**
 * Decodifica bytes. Si el archivo empieza con la marca UTF-8 (BOM, como lo exporta vet_app) se lee siempre como UTF-8:
 * un carácter dañado queda como «�» y se avisa, en vez de leer todo el archivo con otra codificación (eso convertía
 * la marca en «ï»¿» y la columna «id» dejaba de reconocerse). Sin marca: UTF-8 y, si no es válido, Windows-1252 (Excel antiguo).
 */
function decodeBytes(buffer) {
  const b = new Uint8Array(buffer instanceof ArrayBuffer ? buffer : (buffer.buffer || buffer));
  const conBom = b.length >= 3 && b[0] === 0xEF && b[1] === 0xBB && b[2] === 0xBF;
  let text;
  if (conBom) text = new TextDecoder('utf-8').decode(b);
  else {
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(b); }
    catch (e) { text = new TextDecoder('windows-1252').decode(b); }
  }
  return text.replace(/^(\ufeff|ï»¿)+/, '');
}

/** Aviso si el archivo trae caracteres que no se pudieron leer (se ven como «�»): indica en qué filas. */
function damagedCharsWarning(text) {
  if (!String(text).includes('\ufffd')) return null;
  const filas = String(text).split(/\r?\n/).map((l, i) => (l.includes('\ufffd') ? i + 1 : 0)).filter(Boolean);
  return `El archivo tiene caracteres dañados (se ven como «�») en la(s) fila(s) ${filas.slice(0, 8).join(', ')}${filas.length > 8 ? '…' : ''}. `
    + 'Probablemente lo abrió y guardó otra aplicación: vuelve a descargarlo desde vet_app y súbelo sin abrirlo.';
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
  text = String(text || '').replace(/^(\ufeff|ï»¿)+/, '');
  const firstLine = text.split(/\r?\n/, 1)[0] || '';
  const delim = firstLine.includes(';') ? ';' : (firstLine.includes('\t') ? '\t' : ',');
  const rows = parseCSV(text, delim);
  if (rows.length < 2) throw new Error('El archivo no contiene filas de datos.');

  const header = rows[0].map((h) => norm(h).replace(/\s+/g, '_').replace(/[^a-z0-9_]/g, ''));
  const idx = {};
  [...CSV_COLUMNS, ...CSV_OPTIONAL].forEach((c) => { idx[c] = header.indexOf(c); });
  const hasIncluye = idx.incluido_en >= 0;
  const missing = CSV_COLUMNS.filter((c) => idx[c] < 0);
  if (missing.length) {
    throw new Error(`Faltan columnas en el CSV: ${missing.join(', ')}. Revisa que el separador sea punto y coma (;).`);
  }

  const warnings = [];
  const danado = damagedCharsWarning(text);
  if (danado) warnings.push(danado);
  const byId = new Map();

  for (let r = 1; r < rows.length; r++) {
    const row = rows[r];
    const line = r + 1;
    const get = (c) => (idx[c] < 0 || row[idx[c]] == null ? '' : String(row[idx[c]]).trim());

    const id = parseNum(get('id'));
    const nombre = get('nombre');
    if (id == null || !nombre) { warnings.push(`Fila ${line}: sin id o nombre, se omitió.`); continue; }

    // Categoría: las conocidas se usan tal cual; una propia (ej. "Sedantes") se muestra con su nombre y se calcula
    // como medicamento (o como insumo si tipo_item = insumo).
    let tipo = norm(get('tipo_item'));
    let categoria = norm(get('categoria'));
    let catNombre = null;
    if (!CATEGORIES.includes(categoria)) {
      if (!get('categoria') || (tipo !== 'clinico' && tipo !== 'insumo')) {
        warnings.push(`Fila ${line} (${nombre}): categoría “${get('categoria')}” desconocida, se trató como medicamento.`);
      } else catNombre = get('categoria');
      categoria = tipo === 'insumo' ? 'insumo' : 'medicamento';
    }
    if (!['clinico', 'servicio', 'insumo'].includes(tipo)) tipo = categoria === 'servicio' ? 'servicio' : categoria === 'insumo' ? 'insumo' : 'clinico';
    if (tipo === 'insumo') categoria = 'insumo';

    const tipoConc = norm(get('tipo_concentracion_origen')).replace(/\s+/g, '_');
    let unidad = normUnit(get('unidad_admin'));
    if (tipo === 'clinico' && !ADMIN_UNITS.includes(unidad) && unidad !== 'dosis_fija') {
      if (unidad) warnings.push(`Fila ${line} (${nombre}): unidad_admin “${get('unidad_admin')}” no reconocida, se trató como dosis fija.`);
      unidad = 'dosis_fija';
    }
    if (tipo === 'servicio') unidad = '';
    if (tipo === 'insumo') unidad = 'dosis_fija';

    let cobro = norm(get('unidad_cobro'));
    if (!COBROS.includes(cobro)) {
      if (tipo === 'clinico') warnings.push(`Fila ${line} (${nombre}): unidad_cobro “${get('unidad_cobro')}” no válida, se usó por_unidad.`);
      cobro = 'por_unidad';
    }

    let precio = parsePrice(get('precio_venta'));
    if (precio == null && tipo === 'insumo') precio = 0;   // los insumos no se cobran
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
      vol: vol > 0 ? vol : null,
      catNombre,
      incluidoEn: codeList(get('incluido_en')),
      mostrar: get('mostrar_tutor') === '1' ? true : get('mostrar_tutor') === '0' ? false : null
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

  const counts = { medicamento: 0, vacuna: 0, antiparasitario: 0, servicio: 0, insumo: 0 };
  items.forEach((it) => { counts[it.categoria] = (counts[it.categoria] || 0) + 1; });
  return { items, warnings, counts, hasIncluye };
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
  if (line.incluido) return `Incluido en el servicio${line.incluidoEn ? ` ${line.incluidoEn}` : ''} (no se cobra)`;
  if (line.aCotizar && !line.precio) return 'A cotizar';
  const suf = line.unidad === 'mL' ? '/mL' : '';
  return `${fmtCobroQty(line.cantidad, line.unidad)} × ${clp(line.precio)}${suf}`;
}

function lineSubtotal(line) { return Math.round(line.cantidad * line.precio); }

/* =====================================================================
   SERVICIOS (servicios.csv) — catálogo único de servicios
   ===================================================================== */
const SERVICE_COLUMNS = ['codigo', 'orden', 'categoria', 'nombre', 'descripcion_incluye', 'se_cobra_aparte',
  'precio_con_iva', 'costo_directo_neto', 'incluye_traslado', 'tipo_cobro', 'aplica_descuento_combo',
  'precio_desde', 'a_cotizar', 'recibe_recargo_horario', 'activo', 'notas_internas', 'condicion', 'valor'];
const SERVICE_REQUIRED = ['codigo', 'nombre', 'precio_con_iva', 'tipo_cobro', 'activo'];
const SERVICE_TIPOS = ['base', 'base_mascota_adicional', 'especial_con_visita', 'especial', 'adicional', 'sedacion', 'remoto'];

function parseBool(v, def = false) {
  const t = norm(v);
  if (['true', 'verdadero', 'si', 'sí', '1', 'x', 'yes'].includes(t)) return true;
  if (['false', 'falso', 'no', '0', ''].includes(t)) return t === '' ? def : false;
  return def;
}

/** Convierte servicios.csv en una lista ordenada. Lanza Error si no es válido. */
function buildServices(text) {
  text = String(text || '').replace(/^(\uFEFF|ï»¿)+/, '');
  const firstLine = text.split(/\r?\n/, 1)[0] || '';
  const delim = firstLine.includes(';') ? ';' : (firstLine.includes('\t') ? '\t' : ',');
  const rows = parseCSV(text, delim);
  if (rows.length < 2) throw new Error('El archivo de servicios no tiene filas.');
  const header = rows[0].map((h) => norm(h).replace(/\s+/g, '_').replace(/[^a-z0-9_]/g, ''));
  const missing = SERVICE_REQUIRED.filter((c) => !header.includes(c));
  if (missing.length) throw new Error(`Faltan columnas en servicios.csv: ${missing.join(', ')}`);
  const col = (r, c) => { const i = header.indexOf(c); return i < 0 ? '' : String(r[i] == null ? '' : r[i]).trim(); };
  const items = [], warnings = [], seen = new Set(), ruleRows = [];
  const danado = damagedCharsWarning(text);
  if (danado) warnings.push(danado);
  rows.slice(1).forEach((r, k) => {
    const fila = k + 2;
    const codigo = col(r, 'codigo').toUpperCase();
    if (!codigo && r.every((c) => !String(c || '').trim())) return;
    if (!codigo) { warnings.push(`Fila ${fila}: sin código, se omitió.`); return; }
    if (seen.has(codigo)) { warnings.push(`Fila ${fila}: código ${codigo} repetido, se omitió.`); return; }
    seen.add(codigo);
    const tipoRaw = norm(col(r, 'tipo_cobro')).replace(/\s+/g, '_');
    if (RULE_TIPOS.includes(tipoRaw)) {        // fila de descuento o recargo (no es un servicio)
      ruleRows.push({ codigo, tipo: tipoRaw, nombre: col(r, 'nombre') || codigo, detalle: col(r, 'descripcion_incluye'),
        orden: parseNum(col(r, 'orden')),
        condicion: col(r, 'condicion'), valor: col(r, 'valor'), precio: col(r, 'precio_con_iva'), activo: parseBool(col(r, 'activo'), true) });
      return;
    }
    const precioTxt = col(r, 'precio_con_iva');
    const precio = precioTxt === '' ? null : parsePrice(precioTxt);
    const aCotizar = parseBool(col(r, 'a_cotizar'));
    let tipo = norm(col(r, 'tipo_cobro')).replace(/\s+/g, '_');
    if (!SERVICE_TIPOS.includes(tipo)) { warnings.push(`${codigo}: tipo_cobro "${col(r, 'tipo_cobro')}" desconocido, se trata como "adicional".`); tipo = 'adicional'; }
    if (precio == null && !aCotizar) warnings.push(`${codigo}: sin precio y sin "a_cotizar"; se mostrará "A cotizar".`);
    const costo = col(r, 'costo_directo_neto');
    items.push({
      codigo,
      orden: parseNum(col(r, 'orden')) != null ? parseNum(col(r, 'orden')) : 9999 + k,
      categoria: col(r, 'categoria') || 'Otros',
      nombre: col(r, 'nombre') || codigo,
      incluye: col(r, 'descripcion_incluye'),
      aparte: col(r, 'se_cobra_aparte'),
      precio: precio != null && precio >= 0 ? precio : null,
      costo: costo === '' ? null : parsePrice(costo),          // uso interno
      incluyeTraslado: parseBool(col(r, 'incluye_traslado')),
      tipo,
      comboDesc: parseBool(col(r, 'aplica_descuento_combo')),
      desde: parseBool(col(r, 'precio_desde')),
      aCotizar: aCotizar || precio == null,
      recargoHorario: parseBool(col(r, 'recibe_recargo_horario')),
      activo: parseBool(col(r, 'activo'), true),
      notas: col(r, 'notas_internas')                           // uso interno
    });
  });
  if (!items.length && !ruleRows.length) throw new Error('servicios.csv no tiene servicios válidos.');
  items.sort((a, b) => a.orden - b.orden);
  return { items, warnings, ruleRows };
}

/** Lista de servicios → texto servicios.csv (mismas 16 columnas, separado por comas). */
function servicesToCSV(items, rules) {
  const q = (v) => {
    const t = v == null ? '' : String(v);
    return /[",\n\r]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t;
  };
  const b = (v) => (v ? 'true' : 'false');
  const rows = [SERVICE_COLUMNS.join(',')];
  items.forEach((s) => rows.push([
    s.codigo, s.orden, s.categoria, s.nombre, s.incluye, s.aparte,
    s.precio == null ? '' : s.precio, s.costo == null ? '' : s.costo, b(s.incluyeTraslado), s.tipo,
    b(s.comboDesc), b(s.desde), b(s.aCotizar), b(s.recargoHorario), b(s.activo), s.notas, '', ''
  ].map(q).join(',')));
  if (rules) rulesToRows(rules).forEach((r) => rows.push([
    r.codigo, r.orden, r.categoria, r.nombre, r.detalle, '', r.precio, '', 'false', r.tipo,
    'false', 'false', 'false', 'false', b(r.activo), '', r.condicion, r.valor
  ].map(q).join(',')));
  return rows.join('\n') + '\n';
}

/** "Desde $55.000", "A cotizar" o "$30.000". */
function servicePriceLabel(s) {
  if (!s) return '';
  if (s.precio == null) return 'A cotizar';
  return s.desde ? `Desde ${clp(s.precio)}` : clp(s.precio);
}

/** Sedación según peso: <10 kg → S1 · 10 a 25 kg → S2 · >25 kg → S3. */
function sedationCodeForWeight(kg) {
  if (!(kg > 0)) return null;
  if (kg < 10) return 'S1';
  if (kg <= 25) return 'S2';
  return 'S3';
}

/** Insumos básicos ya incluidos en el precio de los servicios (nunca se cobran aparte). */
const BASIC_SUPPLY_RE = /\b(jeringas?|agujas?|algod[oó]n|gasas?|guantes?|t[oó]rulas?)\b/i;
function isBasicSupply(nombre) { return BASIC_SUPPLY_RE.test(String(nombre || '')); }

/* =====================================================================
   ÍTEMS INCLUIDOS EN UN SERVICIO (no se cobran; pueden ir ocultos al tutor)
   ===================================================================== */
/** Insumo que nunca se cobra: categoría insumo del CSV o nombre de insumo básico (jeringa, guantes…). */
function isFreeSupply(item) { return !!item && (item.tipo === 'insumo' || isBasicSupply(item.nombre)); }
/** ¿El tutor ve el ítem cuando va sin cobro? Por defecto: con dosis sí, insumos no. */
function showsToTutor(item) { return item.mostrar != null ? !!item.mostrar : !isFreeSupply(item); }
/** Código del servicio de la boleta que incluye este ítem (o null). */
function includingService(item, lines) {
  if (!item || !Array.isArray(item.incluidoEn) || !item.incluidoEn.length) return null;
  const l = (lines || []).find((x) => x.svc && item.incluidoEn.includes(String(x.svc.codigo).toUpperCase()));
  return l ? l.svc.codigo : null;
}
/** Cómo va un ítem en la boleta según los servicios presentes: {incluido, svc, oculto}. */
function inclusionFor(item, lines) {
  const svc = includingService(item, lines);
  if (isFreeSupply(item) || svc) return { incluido: true, svc, oculto: !showsToTutor(item) };
  return { incluido: false, svc: null, oculto: false };
}
/** Actualiza en cada línea de producto si va incluida (y si se oculta). Respeta lo elegido a mano en la línea:
 *  forzarCobro (se cobra igual) y verTutor (true/false: mostrar u ocultar). Devuelve las líneas. */
function applyInclusion(lines, byId) {
  (lines || []).forEach((l) => {
    if (l.itemId == null || l.svc || l.origen === 'manual') return;
    const it = byId && byId.get ? byId.get(l.itemId) : null;
    if (!it) return;
    const inc = l.forzarCobro ? { incluido: false, svc: null, oculto: false } : inclusionFor(it, lines);
    l.incluido = inc.incluido;
    l.incluidoEn = inc.svc;
    l.oculto = inc.incluido ? (l.verTutor != null ? !l.verTutor : inc.oculto) : false;
    if (inc.incluido && !l.precio && it.precio && !isFreeSupply(it)) l.precio = it.precio;   // boletas antiguas guardaban $0
  });
  return lines;
}

/* =====================================================================
   DESCUENTOS Y RECARGOS — reglas configurables y motor de cálculo
   ===================================================================== */
const DEFAULT_RULES = {
  version: 1,
  combo: { activo: true, auto: false, tramos: [{ min: 2, pct: 10 }, { min: 3, pct: 15 }] },
  mascota: { activo: true, pares: [{ base: 'B1', adicional: 'B4C' }, { base: 'B2', adicional: 'B4C' }, { base: 'B3', adicional: 'B4P' }] },
  packs: { activo: true, lista: [{ nombre: 'Pack higiene', pack: 'H4', componentes: 'H1, H2, H3' }] },
  abono: { activo: true, codigo: 'R1', horas: 48 },
  predefinidos: [],
  horarios: [
    { id: 'normal', nombre: 'Horario normal', detalle: 'Lun–vie 9:00–19:00 / Sáb 10:00–14:00', pct: 0 },
    { id: 'extendido', nombre: 'Horario extendido', detalle: 'Lun–vie fuera de horario y sábado en la tarde. Solo sobre la visita.', pct: 25 },
    { id: 'urgencia', nombre: 'Urgencia', detalle: 'Noche, domingo y festivos. Solo sobre la visita.', pct: 50 }
  ],
  horarioCfg: { sugerir: true, lvDesde: '09:00', lvHasta: '19:00', sabDesde: '10:00', sabHasta: '14:00', nocheDesde: '21:00', nocheHasta: '08:00' },
  zonas: [
    { id: 'z1', nombre: 'Zona 1', detalle: 'Concepción, Chiguayante (1 vez por visita).', monto: 5000 },
    { id: 'z2', nombre: 'Zona 2', detalle: 'Coronel, Hualqui, Talcahuano, Hualpén (1 vez por visita).', monto: 8000 }
  ],
  minimo: { activo: true, monto: 1500 },
  lab: { margen: 30 }
};

function cloneRules(r) { return JSON.parse(JSON.stringify(r)); }

/** Completa reglas guardadas con los valores por defecto que falten. */
function mergeRules(saved) {
  const d = cloneRules(DEFAULT_RULES);
  if (!saved || typeof saved !== 'object') return d;
  const out = { ...d, ...saved };
  ['combo', 'mascota', 'packs', 'abono', 'horarioCfg', 'minimo', 'lab'].forEach((k) => { out[k] = { ...d[k], ...(saved[k] || {}) }; });
  ['predefinidos', 'horarios', 'zonas'].forEach((k) => { if (!Array.isArray(out[k])) out[k] = d[k]; });
  if (!Array.isArray(out.combo.tramos)) out.combo.tramos = d.combo.tramos;
  if (!Array.isArray(out.mascota.pares)) out.mascota.pares = d.mascota.pares;
  if (!Array.isArray(out.packs.lista)) out.packs.lista = d.packs.lista;
  return out;
}

function codeList(txt) { return String(txt || '').toUpperCase().split(/[\s,;+]+/).filter(Boolean); }

/** Tramo de descuento combo para N servicios adicionales (o null). */
function comboTier(count, rules) {
  if (!rules || !rules.combo || !rules.combo.activo) return null;
  const t = rules.combo.tramos.filter((x) => x.min > 0 && x.pct > 0 && count >= x.min).sort((a, b) => b.min - a.min)[0];
  return t || null;
}

const isVisitLine = (l) => !!(l.svc && (l.svc.tipo === 'base' || l.svc.tipo === 'especial_con_visita'));

/** Monto bruto de una línea (con cargo mínimo por medicamento aplicado). */
function lineGross(l, rules) {
  if (l.incluido) return 0;
  if (l.aCotizar && !l.precio) return 0;
  const raw = lineSubtotal(l);
  const m = rules && rules.minimo;
  if (m && m.activo && m.monto > 0 && l.origen === 'calc' && l.categoria === 'medicamento' && raw < m.monto) return m.monto;
  return raw;
}

/**
 * Calcula la boleta: brutos, descuento combo, recargos, abono y descuento manual.
 * aj = { combo: true|false|null, horario: id, zona: id|null, abono: {monto, nombre, ref}|null }
 */
function computeTotals(lines, rules, aj = {}, manual = null) {
  rules = rules || DEFAULT_RULES;
  const info = new Map();
  let gross = 0;
  lines.forEach((l) => {
    const a = lineGross(l, rules);
    info.set(l.uid, { amount: a, disc: 0, minimo: a > lineSubtotal(l) && !l.incluido, net: a });
    gross += a;
  });

  // Descuento combo (servicios marcados "aplica descuento combo"; cada servicio cuenta por mascota/cantidad)
  const comboLines = lines.filter((l) => l.svc && l.svc.comboDesc && info.get(l.uid).amount > 0);
  const comboCount = comboLines.reduce((s, l) => s + (Number(l.cantidad) || 0), 0);
  const tier = comboTier(comboCount, rules);
  const comboApplied = !!tier && (aj.combo === true || (rules.combo.auto && aj.combo !== false));
  let comboMonto = 0;
  if (tier) comboLines.forEach((l) => {
    const i = info.get(l.uid);
    const d = Math.round((i.amount * tier.pct) / 100);
    i.discPotential = d;
    if (comboApplied) { i.disc = d; i.net = i.amount - d; comboMonto += d; }
  });
  const comboPotential = tier ? comboLines.reduce((s, l) => s + info.get(l.uid).discPotential, 0) : 0;

  // Recargo horario: solo sobre servicios con "recibe recargo horario" (la visita)
  const h = (rules.horarios || []).find((x) => x.id === aj.horario) || null;
  const visitBase = lines.filter((l) => l.svc && l.svc.recargoHorario).reduce((s, l) => s + info.get(l.uid).amount, 0);
  const horarioMonto = h && h.pct > 0 ? Math.round((visitBase * h.pct) / 100) : 0;

  // Recargo por zona: monto fijo, 1 vez por visita
  const z = aj.zona ? (rules.zonas || []).find((x) => x.id === aj.zona) || null : null;
  const zonaMonto = z ? Math.max(0, Math.round(z.monto || 0)) : 0;

  // Abono (p. ej. teleconsulta R1 dentro de 48 h)
  const abonoMonto = aj.abono && aj.abono.monto > 0 ? Math.round(aj.abono.monto) : 0;

  // Descuento manual / predefinido (no aplica sobre recargos)
  let manualBase = gross - comboMonto;
  const alc = manual && manual.alcance;
  if (alc === 'servicios') manualBase = lines.filter((l) => l.svc).reduce((s, l) => s + info.get(l.uid).net, 0);
  else if (alc === 'combo') manualBase = comboLines.reduce((s, l) => s + info.get(l.uid).net, 0);
  manualBase = Math.max(0, manualBase - (alc ? 0 : Math.min(abonoMonto, manualBase)));
  const manualMonto = discountAmount(manualBase, manual);

  const ajustes = [];
  if (comboApplied && comboMonto > 0) ajustes.push({ tipo: 'combo', nombre: `Descuento ${comboCount} servicios adicionales (${tier.pct}%)`, monto: -comboMonto });
  if (horarioMonto > 0) ajustes.push({ tipo: 'horario', nombre: `Recargo ${h.nombre.toLowerCase()} (+${h.pct}% sobre la visita)`, monto: horarioMonto });
  if (zonaMonto > 0) ajustes.push({ tipo: 'zona', nombre: `Recargo ${z.nombre}${z.detalle ? '' : ''}`, monto: zonaMonto });
  if (abonoMonto > 0) ajustes.push({ tipo: 'abono', nombre: aj.abono.nombre || 'Abono', monto: -abonoMonto, ref: aj.abono.ref || null });
  if (manualMonto > 0) ajustes.push({ tipo: 'manual', nombre: `Descuento ${discountLabel(manual)}${manual.motivo ? ` · ${manual.motivo}` : ''}`, monto: -manualMonto });

  const total = Math.max(0, ajustes.reduce((s, a) => s + a.monto, gross));
  return {
    info, gross, total, ajustes,
    combo: { count: comboCount, tier, applied: comboApplied, monto: comboMonto, potential: comboPotential, lines: comboLines },
    horario: { regla: h, base: visitBase, monto: horarioMonto },
    zona: { regla: z, monto: zonaMonto },
    abono: abonoMonto,
    manual: { base: manualBase, monto: manualMonto },
    hasVisit: lines.some(isVisitLine)
  };
}

/** Horario sugerido según día y hora: 'normal' | 'extendido' | 'urgencia'. */
function detectHorario(date, rules) {
  const c = (rules && rules.horarioCfg) || DEFAULT_RULES.horarioCfg;
  const mins = (t) => { const [h, m] = String(t || '0:0').split(':').map(Number); return (h || 0) * 60 + (m || 0); };
  const d = date instanceof Date ? date : new Date(date);
  const dow = d.getDay(); // 0 domingo
  const t = d.getHours() * 60 + d.getMinutes();
  const nd = mins(c.nocheDesde), nh = mins(c.nocheHasta);
  const night = nd > nh ? (t >= nd || t < nh) : (t >= nd && t < nh);
  if (dow === 0) return { id: 'urgencia', motivo: 'domingo' };
  if (night) return { id: 'urgencia', motivo: 'noche' };
  if (dow >= 1 && dow <= 5) return t >= mins(c.lvDesde) && t < mins(c.lvHasta) ? { id: 'normal', motivo: 'horario hábil' } : { id: 'extendido', motivo: 'fuera de horario' };
  return t >= mins(c.sabDesde) && t < mins(c.sabHasta) ? { id: 'normal', motivo: 'sábado en horario' } : { id: 'extendido', motivo: 'sábado en la tarde' };
}

/* --- Reglas dentro de servicios.csv (filas con tipo_cobro regla_* / recargo_*) --- */
const RULE_TIPOS = ['regla_combo', 'regla_mascota', 'regla_pack', 'regla_abono', 'regla_predefinido',
  'recargo_horario', 'recargo_zona', 'regla_minimo', 'regla_lab'];

/** Aplica las filas de reglas del CSV sobre unas reglas base (las secciones ausentes no cambian). */
function applyRuleRows(base, rows) {
  const R = mergeRules(cloneRules(base || DEFAULT_RULES));
  const by = (t) => rows.filter((r) => r.tipo === t);
  const act = (t) => by(t).filter((r) => r.activo);
  const num = (v) => { const n = parseNum(String(v == null ? '' : v).replace(/[%$]/g, '')); return n == null ? 0 : n; };
  const txt = (r) => ({ codigo: r.codigo, nombre: r.nombre, detalle: r.detalle || '', orden: r.orden });   // se exportan tal cual
  if (by('regla_combo').length) {
    R.combo.tramos = act('regla_combo').map((r) => ({ ...txt(r), min: Math.round(num(r.condicion)), pct: num(r.valor) }))
      .filter((t) => t.min > 0).sort((a, b) => a.min - b.min);
    R.combo.activo = R.combo.tramos.length > 0;
  }
  if (by('regla_mascota').length) {
    R.mascota.pares = act('regla_mascota').map((r) => ({ ...txt(r), base: String(r.condicion).toUpperCase(), adicional: String(r.valor).toUpperCase() }));
    R.mascota.activo = R.mascota.pares.length > 0;
  }
  if (by('regla_pack').length) {
    R.packs.lista = act('regla_pack').map((r) => ({ ...txt(r), componentes: codeList(r.condicion).join(', '), pack: String(r.valor).toUpperCase() }));
    R.packs.activo = R.packs.lista.length > 0;
  }
  if (by('regla_abono').length) {
    const r = act('regla_abono')[0];
    R.abono = r ? { activo: true, codigo: String(r.condicion || 'R1').toUpperCase(), horas: num(r.valor) || 48, codigoRegla: r.codigo, nombre: r.nombre, detalle: r.detalle || '', orden: r.orden } : { ...R.abono, activo: false };
  }
  if (by('regla_predefinido').length) {
    R.predefinidos = act('regla_predefinido').map((r) => {
      const v = String(r.valor || '');
      const isMonto = v.includes('$') || (!v.includes('%') && num(v) >= 100);
      return { ...txt(r), tipo: isMonto ? 'monto' : 'pct', valor: num(v), alcance: ['combo', 'servicios', 'total'].includes(norm(r.condicion)) ? norm(r.condicion) : 'total' };
    });
  }
  if (by('recargo_horario').length) {
    const hs = by('recargo_horario').map((r) => {
      const id = ['normal', 'extendido', 'urgencia'].includes(norm(r.condicion)) ? norm(r.condicion) : String(r.codigo).toLowerCase();
      return { id, ...txt(r), pct: r.activo ? num(r.valor) : 0 };
    });
    if (!hs.some((h) => h.id === 'normal')) hs.unshift({ id: 'normal', nombre: 'Horario normal', detalle: '', pct: 0 });
    R.horarios = hs;
  }
  if (by('recargo_zona').length) {
    R.zonas = act('recargo_zona').map((r) => ({ id: r.codigo, ...txt(r), monto: num(r.valor) || num(r.precio) }));
  }
  if (by('regla_minimo').length) {
    const r = by('regla_minimo')[0];
    R.minimo = { ...txt(r), activo: !!r.activo, monto: num(r.valor) || num(r.precio) || R.minimo.monto };
  }
  if (by('regla_lab').length) {
    const r = by('regla_lab')[0];
    R.lab = { ...txt(r), margen: r.activo ? num(r.valor) : 0 };
  }
  return R;
}

/** Reglas → filas para exportar dentro de servicios.csv. */
function rulesToRows(R) {
  R = mergeRules(R);
  const rows = [];
  let orden = 9000;
  // Si la regla vino en servicios.csv se exporta con su orden, nombre y explicación; si no, con los textos por defecto
  const push = (o) => { orden = o.orden != null ? o.orden : orden + 10; rows.push({ activo: true, detalle: '', precio: '', ...o, orden }); };
  (R.combo.tramos || []).forEach((t, i, a) => push({ codigo: t.codigo || `DC${t.min}`, categoria: 'Descuento', tipo: 'regla_combo',
    nombre: t.nombre || `${t.min}${i === a.length - 1 ? ' o más' : ''} servicios adicionales`, detalle: t.detalle || 'Se cuenta cada servicio por mascota.', orden: t.orden, condicion: t.min, valor: t.pct, activo: R.combo.activo }));
  (R.mascota.pares || []).forEach((p) => push({ codigo: p.codigo || `MASC-${p.base}`, categoria: 'Descuento', tipo: 'regla_mascota',
    nombre: p.nombre || 'Más de una mascota', detalle: p.detalle || `Si se repite ${p.base}, la 2ª mascota se cobra como ${p.adicional}.`, orden: p.orden, condicion: p.base, valor: p.adicional, activo: R.mascota.activo }));
  (R.packs.lista || []).forEach((p) => push({ codigo: p.codigo || `PACK-${p.pack}`, categoria: 'Descuento', tipo: 'regla_pack',
    nombre: p.nombre || 'Pack', detalle: p.detalle || `${codeList(p.componentes).join(' + ')} juntos.`, orden: p.orden, condicion: codeList(p.componentes).join('+'), valor: p.pack, activo: R.packs.activo }));
  push({ codigo: R.abono.codigoRegla || `ABONO-${R.abono.codigo}`, categoria: 'Descuento', tipo: 'regla_abono', nombre: R.abono.nombre || 'Teleconsulta abonable',
    detalle: R.abono.detalle || `Si agenda visita dentro de ${R.abono.horas} h tras la teleconsulta.`, orden: R.abono.orden, condicion: R.abono.codigo, valor: R.abono.horas, activo: R.abono.activo });
  (R.predefinidos || []).forEach((p, i) => push({ codigo: p.codigo || `PRED${i + 1}`, categoria: 'Descuento', tipo: 'regla_predefinido',
    nombre: p.nombre, detalle: p.detalle || '', orden: p.orden, condicion: p.alcance || 'total', valor: p.tipo === 'monto' ? `$${p.valor}` : `${p.valor}%` }));
  (R.horarios || []).forEach((h) => push({ codigo: h.codigo || ({ normal: 'REC-NORM', extendido: 'REC-EXT', urgencia: 'REC-URG' }[h.id] || String(h.id).toUpperCase()),
    categoria: 'Recargo', tipo: 'recargo_horario', nombre: h.nombre, detalle: h.detalle || '', orden: h.orden, condicion: h.id, valor: h.pct }));
  (R.zonas || []).forEach((z) => push({ codigo: z.codigo || String(z.id).toUpperCase(), categoria: 'Recargo', tipo: 'recargo_zona',
    nombre: z.nombre, detalle: z.detalle || '', orden: z.orden, condicion: '', valor: z.monto }));
  push({ codigo: R.minimo.codigo || 'MIN', categoria: 'Recargo', tipo: 'regla_minimo', nombre: R.minimo.nombre || 'Cargo mínimo por medicamento aplicado',
    detalle: R.minimo.detalle || 'Si un medicamento aplicado cuesta menos, se cobra este mínimo.', orden: R.minimo.orden, condicion: '', valor: R.minimo.monto, activo: R.minimo.activo });
  push({ codigo: R.lab.codigo || 'LAB', categoria: 'Recargo', tipo: 'regla_lab', nombre: R.lab.nombre || 'Margen exámenes de laboratorio',
    detalle: R.lab.detalle || 'Costo del laboratorio + este % de margen.', orden: R.lab.orden, condicion: '', valor: R.lab.margen });
  return rows;
}

/** Etiqueta de precio para listas. */
function priceLabel(item) {
  if (item.tipo === 'insumo') return 'No se cobra';
  const p = clp(item.precio);
  if (item.tipo === 'servicio') return p;
  if (item.cobro === 'por_ml') return `${p}/mL`;
  if (item.cobro === 'por_frasco') return `${p}/frasco${item.vol ? ` (${fmtSmart(item.vol)} mL)` : ''}`;
  if (item.unidad === 'tableta') return `${p}/tab.`;
  return `${p}/unid.`;
}

/** Etiqueta informativa de stock (nunca bloquea). `eff` = stock local ya descontado. */
function stockTag(item, eff) {
  if (item.tipo === 'servicio' || item.stock == null) return '';
  const s = eff != null ? eff : item.stock;
  if (s <= 0) return `<span class="tag tag-danger">Sin stock${eff != null && eff !== item.stock ? ' (local)' : ''}</span>`;
  if (s <= 2) return `<span class="tag tag-warn">Stock bajo (${fmtSmart(s, 2)})</span>`;
  return '';
}

/** Monto de descuento en CLP (nunca negativo ni mayor al subtotal). */
function discountAmount(subtotal, desc) {
  if (!desc || !(desc.valor > 0) || !(subtotal > 0)) return 0;
  const v = desc.tipo === 'monto' ? Math.round(desc.valor) : Math.round(subtotal * Math.min(100, desc.valor) / 100);
  return Math.max(0, Math.min(subtotal, v));
}

/** Texto corto del descuento: "10%" o "$5.000". */
function discountLabel(desc) {
  if (!desc || !(desc.valor > 0)) return '';
  return desc.tipo === 'monto' ? clp(desc.valor) : `${fmtSmart(desc.valor, 2)}%`;
}

/**
 * Unidades de stock que consume una línea de boleta.
 * por_ml: mL ÷ volumen del envase (fracción de frasco) si se conoce; si no, mL.
 * por_frasco / por_unidad / tabletas / dosis fija: la cantidad cobrada.
 * Servicios e ítems manuales no consumen stock.
 */
function lineStockUse(line, item) {
  if (!line || line.itemId == null || !item || item.tipo === 'servicio') return 0;
  if (line.origen === 'servicio' || line.origen === 'manual') return 0;
  const q = Number(line.cantidad) || 0;
  if (line.unidad === 'mL') return item.vol > 0 ? round(q / item.vol, 4) : q;
  return q;
}

/** Número de boleta con ceros: 7 → "0007". */
function fmtNum(n) { return String(n == null ? '' : n).padStart(4, '0'); }

/** Tamaño legible: 1536 → "1.5 KB". */
function fmtBytes(b) {
  if (!(b >= 0)) return '—';
  if (b < 1024) return `${b} B`;
  if (b < 1024 * 1024) return `${round(b / 1024, 1)} KB`;
  if (b < 1024 * 1024 * 1024) return `${round(b / 1048576, 1)} MB`;
  return `${round(b / 1073741824, 2)} GB`;
}

const CAT_LABEL = { medicamento: 'Medicamento', vacuna: 'Vacuna', antiparasitario: 'Antiparasitario', servicio: 'Servicio', insumo: 'Insumo' };
function catTag(item) { return `<span class="tag tag-${esc(item.categoria)}">${esc(item.catNombre || CAT_LABEL[item.categoria] || item.categoria)}</span>`; }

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
    round, snap, clp, parseNum, parsePrice, parseCSV, decodeBytes, damagedCharsWarning, buildCatalog, getRange, stepFor,
    roundAdmin, stepAdmin, computeExact, appliedFromRounded, computeBilling, cobroText, lineSubtotal,
    fmtFixed, fmtSmart, priceLabel, nameHints, discountAmount, buildServices, servicePriceLabel,
    sedationCodeForWeight, isBasicSupply, isFreeSupply, showsToTutor, includingService, inclusionFor, applyInclusion, servicesToCSV, applyRuleRows, rulesToRows, DEFAULT_RULES, mergeRules, computeTotals, detectHorario, comboTier, lineGross, discountLabel, lineStockUse, fmtBytes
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

  async function del(key) {
    if (!idbBroken) {
      try {
        const db = await open();
        await new Promise((resolve, reject) => {
          const tx = db.transaction(STORE, 'readwrite');
          tx.objectStore(STORE).delete(key);
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error);
        });
      } catch (e) { console.warn('No se pudo borrar de IndexedDB', e); }
    }
    try { localStorage.removeItem(LS_PREFIX + key); } catch (e) { /* ignorar */ }
  }

  /** Borra la base completa (IndexedDB + respaldo localStorage). */
  async function wipeAll() {
    try {
      if (dbPromise) { const db = await dbPromise; db.close(); }
    } catch (e) { /* ignorar */ }
    dbPromise = null;
    await new Promise((resolve) => {
      try {
        const r = indexedDB.deleteDatabase(DB_NAME);
        r.onsuccess = r.onerror = r.onblocked = () => resolve();
      } catch (e) { resolve(); }
    });
    try {
      Object.keys(localStorage).filter((k) => k.startsWith(LS_PREFIX)).forEach((k) => localStorage.removeItem(k));
    } catch (e) { /* ignorar */ }
    idbBroken = false;
  }

  return { get, set, del, wipeAll, mode: () => (idbBroken ? 'localStorage' : 'IndexedDB') };
})();

/* =====================================================================
   5. INTERFAZ
   ===================================================================== */
if (typeof document !== 'undefined') {
  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

  const newAjustes = () => ({ combo: null, horario: 'normal', zona: null, abono: null, no: {} });
  const newBoleta = () => ({
    creada: new Date().toISOString(),
    header: { paciente: '', tutor: '', notas: '' },
    descuento: { tipo: 'pct', valor: 0, motivo: '' },
    ajustes: newAjustes(),
    lines: []
  });

  const state = {
    catalog: [],
    byId: new Map(),
    meta: null,          // { fecha, archivo, counts, total, warnings }
    settings: { especie: 'perro', peso: '', theme: 'auto', nextNum: 1, clinic: { nombre: '', rut: '', telefono: '', direccion: '' } },
    boleta: newBoleta(),
    history: [],         // boletas finalizadas (más reciente primero)
    logo: null,          // { dataUrl (JPEG), width, height } para el PDF
    rules: mergeRules(null), // descuentos y recargos configurables
    services: [],        // catálogo único de servicios (servicios.csv)
    servMeta: null,
    calc: { itemId: null, dose: null, rounded: null, qty: 1, filter: 'todos', showResults: true },
    view: 'calc'
  };

  /* ---------------- Guardado (debounce) ---------------- */
  let saveTimer = null;
  function saveDraft(now) {
    clearTimeout(saveTimer);
    if (typeof invalidateStock === 'function') invalidateStock();
    const run = () => { Store.set('draft', state.boleta); Store.set('settings', state.settings); };
    if (now) run(); else saveTimer = setTimeout(run, 250);
  }

  function saveHistory() { return Store.set('history', state.history); }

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
  function confirmDialog(title, msg, okText = 'Aceptar', cancelText = 'Cancelar', danger = true) {
    const dlg = $('#dlg-confirm');
    $('#confirm-title').textContent = title;
    $('#confirm-msg').textContent = msg;
    $('#confirm-ok').textContent = okText;
    $('#confirm-cancel').textContent = cancelText;
    $('#confirm-ok').className = 'btn ' + (danger ? 'danger' : 'primary');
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
    if (meta) meta.setAttribute('content', dark ? '#10150e' : '#1f2a1b');
    paintStatusBar();
  }

  /* ---------------- Navegación ---------------- */
  function showView(v) {
    state.view = v;
    $$('.view').forEach((s) => s.classList.toggle('active', s.id === 'view-' + v));
    $$('.nav-btn').forEach((b) => b.classList.toggle('active', b.dataset.view === v));
    window.scrollTo({ top: 0 });
    if (v === 'boleta') renderBoleta();
    if (v === 'historial') renderHistory();
    if (v === 'servicios') renderServicesView();
    if (v === 'config') renderCatalogView();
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
    const list = state.catalog.filter((it) => (it.tipo === 'clinico' || it.tipo === 'insumo')
      && (state.calc.filter === 'todos' || it.categoria === state.calc.filter)
      && (!q || norm(it.nombre).includes(q) || norm(it.concTexto).includes(q)));

    if (!list.length) { ul.innerHTML = '<li class="muted" style="padding:14px 4px">Sin resultados.</li>'; return; }
    ul.innerHTML = list.map((it) => `
      <li><button type="button" class="result-item" data-id="${esc(it.id)}">
        <span class="name">${esc(it.nombre)}</span>
        <span class="meta">${catTag(it)}<span>${esc(it.concTexto || '')}</span><span class="price">${esc(priceLabel(it))}</span>${stockTag(it, effStock(it))}</span>
      </button></li>`).join('');
  }

  /** Etiqueta del ítem en la Calculadora: incluido en un servicio de la boleta / insumo que no se cobra. */
  function inclusionTag(item) {
    const inc = inclusionFor(item, state.boleta.lines);
    if (inc.incluido) return `<span class="tag tag-ok">${inc.svc ? `Incluido en ${esc(inc.svc)}` : 'Insumo incluido'}: no se cobra${inc.oculto ? ' · oculto al tutor' : ''}</span>`;
    if (item.incluidoEn && item.incluidoEn.length) return `<span class="tag">Incluido en ${esc(item.incluidoEn.join(', '))}</span>`;
    return '';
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
          <div class="meta">${catTag(item)}<span>${esc(item.concTexto || '')}</span><span class="price">${esc(priceLabel(item))}</span>${inclusionTag(item)}${stockTag(item, effStock(item))}${stockInfo(item)}</div>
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
    const inc = inclusionFor(c.item, state.boleta.lines);
    if (inc.incluido) {
      html += `<div class="bill-total"><span>Subtotal</span><strong>Incluido${inc.svc ? ` en ${esc(inc.svc)}` : ''}</strong></div>
        <p class="muted" style="margin:6px 0 0;font-size:.85rem">No se cobra. ${inc.oculto ? 'No sale en la boleta del tutor (solo descuenta stock).' : 'Sale en la boleta con la dosis, sin precio.'}</p>`;
    } else html += `<div class="bill-total"><span>Subtotal</span><strong>${clp(b.subtotal)}</strong></div>`;
    box.innerHTML = html;
    btn.disabled = false;
    btn.textContent = inc.incluido ? `＋ Agregar a boleta · Incluido${inc.svc ? ` en ${inc.svc}` : ''}` : `＋ Agregar a boleta · ${clp(b.subtotal)}`;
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
    applyInclusion(state.boleta.lines, state.byId);   // ¿va incluido en un servicio de la boleta?
    saveDraft();
    updateBadge(true);
    renderCalcPanel(); // refresca el stock local mostrado
    toast(line.incluido
      ? `Agregado: ${c.item.nombre} · incluido${line.incluidoEn ? ` en ${line.incluidoEn}` : ''}${line.oculto ? ' (oculto al tutor)' : ''}`
      : `Agregado: ${c.item.nombre} · ${clp(lineSubtotal(line))}`);
  }

  /* ================= BOLETA ================= */

  function lineStep(line, dir) {
    let v = line.cantidad;
    if (line.stepKind === 'ml') v = stepAdmin('ml', v, dir);
    else if (line.stepKind === 'half') v = Math.max(0.5, round(v + 0.5 * dir, 2));
    else v = Math.max(line.min || 1, Math.round(v) + dir);
    if (line.max && v > line.max) {
      toast(line.svc ? `${line.svc.codigo}: se cobra una sola vez por visita` : `Máximo ${line.max}`);
      v = line.max;
    }
    line.cantidad = v;
  }

  function boletaAj(b = state.boleta) {
    if (!b.ajustes) b.ajustes = newAjustes();
    if (!b.ajustes.no) b.ajustes.no = {};
    return b.ajustes;
  }
  function boletaCalc(b = state.boleta) {
    if (b === state.boleta) applyInclusion(b.lines, state.byId);   // ítems incluidos según los servicios de la boleta
    return computeTotals(b.lines, state.rules, boletaAj(b), b.descuento);
  }

  /** Monto de una línea de un registro guardado (o de la boleta en curso). */
  function recLineAmount(l) { return l.sub != null ? l.sub : lineGross(l, state.rules); }
  function recLineNet(l) { return recLineAmount(l) - (l.disc || 0); }
  /** Ajustes (descuentos, recargos, abonos) de un registro; compatible con boletas antiguas. */
  function recAjustes(r) {
    if (Array.isArray(r.ajustes)) return r.ajustes;
    return r.descuentoMonto > 0
      ? [{ tipo: 'manual', nombre: `Descuento ${discountLabel(r.descuento)}${r.descuento && r.descuento.motivo ? ` · ${r.descuento.motivo}` : ''}`, monto: -r.descuentoMonto }] : [];
  }
  const fmtAj = (m) => (m < 0 ? `−${clp(-m)}` : `+${clp(m)}`);

  function especieLabel() { return state.settings.especie === 'gato' ? 'Gato' : 'Perro'; }

  function renderBoletaHeader() {
    const h = state.boleta.header;
    $$('[data-h]').forEach((el) => { if (document.activeElement !== el) el.value = h[el.dataset.h] || ''; });
    // Especie y peso se ingresan una sola vez (barra del paciente de la Calculadora)
    const peso = getPeso();
    const icon = state.settings.especie === 'gato' ? '🐱' : '🐶';
    $('#patient-chip').innerHTML = `
      <span>${icon} <b>${especieLabel()}</b> · ${peso ? `<b>${esc(fmtSmart(peso))} kg</b>` : '<span class="muted">peso sin ingresar</span>'}</span>
      <button type="button" class="link-btn" data-goto="calc">Editar en Calculadora</button>`;
  }

  function renderDiscount() {
    const d = state.boleta.descuento || (state.boleta.descuento = { tipo: 'pct', valor: 0, motivo: '' });
    $$('#disc-type .seg-btn').forEach((b) => {
      const on = b.dataset.disc === d.tipo;
      b.classList.toggle('active', on);
      b.setAttribute('aria-checked', on ? 'true' : 'false');
    });
    $('#disc-prefix').textContent = d.tipo === 'monto' ? '$' : '%';
    const inp = $('#disc-value');
    if (document.activeElement !== inp) inp.value = d.valor > 0 ? String(d.valor) : '';
    const mot = $('#disc-motivo');
    if (document.activeElement !== mot) mot.value = d.motivo || '';
    $$('#disc-quick .chip').forEach((c) => {
      const q = Number(c.dataset.quick);
      c.classList.toggle('active', q === 0 ? !(d.valor > 0) : (d.tipo === 'pct' && d.valor === q && !d.alcance));
    });
    const presets = state.rules.predefinidos || [];
    $('#disc-presets').innerHTML = presets.length
      ? presets.map((p, i) => `<button type="button" class="chip${d.preset === i && d.valor > 0 ? ' active' : ''}" data-preset="${i}">${esc(p.nombre || 'Descuento')} · ${esc(p.tipo === 'monto' ? clp(p.valor) : `${fmtSmart(p.valor)}%`)}</button>`).join('')
      : '';
    $('#disc-presets-wrap').classList.toggle('hidden', !presets.length);
    const T = boletaCalc();
    const sub = T.manual.base;
    const amt = T.manual.monto;
    const over = d.tipo === 'pct' ? d.valor > 100 : d.valor > sub && sub > 0;
    const alcTxt = { combo: 'sobre servicios con descuento combo', servicios: 'sobre los servicios' }[d.alcance] || '';
    $('#discount-info').textContent = amt > 0 ? `− ${clp(amt)}${alcTxt ? ` (${alcTxt})` : ''}` : '';
    $('#discount-card').classList.toggle('has-disc', amt > 0);
    inp.closest('.disc-field').classList.toggle('invalid', !!over);
  }

  function renderTotals(T = boletaCalc()) {
    $('#total').textContent = clp(T.total);
    const neg = T.ajustes.filter((a) => a.monto < 0).reduce((s, a) => s - a.monto, 0);
    const pos = T.ajustes.filter((a) => a.monto > 0).reduce((s, a) => s + a.monto, 0);
    $('#total-detail').textContent = T.ajustes.length
      ? [`Subtotal ${clp(T.gross)}`, neg ? `Descuentos −${clp(neg)}` : '', pos ? `Recargos +${clp(pos)}` : ''].filter(Boolean).join(' · ') : '';
    $('#btn-finalize').disabled = state.boleta.lines.length === 0;
  }

  /* --- Detección de descuentos y recargos --- */
  function findAbono() {
    const R = state.rules.abono;
    if (!R || !R.activo) return null;
    const code = String(R.codigo || '').toUpperCase();
    if (!code) return null;
    const lr = state.boleta.lines.find((l) => l.svc && l.svc.codigo === code);
    if (lr) return { monto: lineGross(lr, state.rules), nombre: `Abono ${lr.nombre} (${code})`, ref: null };
    const pac = norm(state.boleta.header.paciente);
    if (!pac) return null;
    const lim = Date.now() - (Number(R.horas) || 48) * 3600e3;
    for (const r of state.history) {
      if (new Date(r.fecha).getTime() < lim) continue;
      if (norm(r.header && r.header.paciente) !== pac) continue;
      const l = r.lines.find((x) => x.svc && x.svc.codigo === code);
      if (!l) continue;
      if (state.history.some((x) => recAjustes(x).some((a) => a.ref === r.id))) continue;
      return { monto: recLineNet(l), nombre: `Abono ${l.nombre} del ${fmtDateTime(r.fecha)} (${code})`, ref: r.id };
    }
    return null;
  }

  function boletaSuggestions(T) {
    const b = state.boleta, aj = boletaAj(b), R = state.rules, out = [];
    if (T.combo.tier && !T.combo.applied && !aj.no[`combo:${T.combo.tier.pct}`]) {
      const names = [...new Set(T.combo.lines.map((l) => l.nombre))];
      out.push({ key: `combo:${T.combo.tier.pct}`, kind: 'desc', titulo: `${T.combo.count} servicios adicionales`,
        detalle: `${T.combo.tier.pct}% en ${names.join(', ')} · ahorro ${clp(T.combo.potential)}`, accion: 'Incluir' });
    }
    if (R.packs.activo) (R.packs.lista || []).forEach((p, i) => {
      const comps = codeList(p.componentes);
      const pk = serviceByCode(p.pack);
      if (!pk || !pk.activo || pk.precio == null || comps.length < 2) return;
      const ls = comps.map((c) => b.lines.find((l) => l.svc && l.svc.codigo === c));
      if (ls.some((x) => !x)) return;
      const k = Math.min(...ls.map((l) => Math.max(1, Math.round(l.cantidad))));
      const before = ls.reduce((s2, l) => s2 + Math.round((T.info.get(l.uid).amount / l.cantidad) * k), 0);
      const after = pk.precio * k;
      if (after >= before || aj.no[`pack:${i}`]) return;
      out.push({ key: `pack:${i}`, kind: 'desc', titulo: p.nombre || pk.nombre,
        detalle: `${comps.join(' + ')} (${clp(before)}) → ${pk.codigo} ${clp(after)} · ahorro ${clp(before - after)}`, accion: 'Reemplazar' });
    });
    if (R.horarioCfg.sugerir && T.hasVisit) {
      const det = detectHorario(new Date(), R);
      const h = (R.horarios || []).find((x) => x.id === det.id);
      if (h && h.pct > 0 && aj.horario !== det.id && !aj.no[`horario:${det.id}`]) {
        out.push({ key: `horario:${det.id}`, kind: 'rec', titulo: `${h.nombre} (${det.motivo})`,
          detalle: `+${fmtSmart(h.pct)}% sobre la visita · +${clp(Math.round((T.horario.base * h.pct) / 100))}`, accion: 'Incluir' });
      }
    }
    if (T.hasVisit && !aj.abono && !aj.no.abono) {
      const a = findAbono();
      if (a && a.monto > 0) out.push({ key: 'abono', kind: 'desc', titulo: 'Teleconsulta abonable', detalle: `${a.nombre} · −${clp(a.monto)}`, accion: 'Incluir', data: a });
    }
    return out;
  }

  let lastSuggestions = [];
  function renderAdjust(T) {
    const aj = boletaAj(), R = state.rules;
    const sug = boletaSuggestions(T);
    lastSuggestions = sug;
    $('#suggestions').innerHTML = sug.map((x) => `
      <div class="sug sug-${x.kind}" data-sug="${esc(x.key)}">
        <div class="sug-text"><b>${x.kind === 'rec' ? 'Aplica recargo por' : 'Aplica descuento por'}: ${esc(x.titulo)}</b><span>${esc(x.detalle)}</span><span class="sug-q">¿Desea incluirlo?</span></div>
        <div class="sug-actions">
          <button type="button" class="btn primary" data-sug-act="yes">${esc(x.accion)}</button>
          <button type="button" class="btn outline" data-sug-act="no">No</button>
        </div>
      </div>`).join('');
    $('#adj-horario').innerHTML = (R.horarios || []).map((h) =>
      `<button type="button" class="chip${aj.horario === h.id ? ' active' : ''}" data-horario="${esc(h.id)}">${esc(h.nombre)}${h.pct > 0 ? ` +${esc(fmtSmart(h.pct))}%` : ''}</button>`).join('');
    $('#adj-zona').innerHTML = `<button type="button" class="chip${!aj.zona ? ' active' : ''}" data-zona="">Sin recargo</button>`
      + (R.zonas || []).map((z) => `<button type="button" class="chip${aj.zona === z.id ? ' active' : ''}" data-zona="${esc(z.id)}" title="${esc(z.detalle || '')}">${esc(z.nombre)} +${esc(clp(z.monto || 0))}</button>`).join('');
    const rows = T.ajustes.filter((a) => a.tipo !== 'manual');
    $('#adj-applied').innerHTML = rows.length ? `<ul class="adj-list">${rows.map((a) => `
      <li><span>${esc(a.nombre)}</span><b class="${a.monto < 0 ? 'neg' : 'pos'}">${fmtAj(a.monto)}</b>${a.tipo === 'combo' || a.tipo === 'abono'
        ? `<button type="button" class="link-btn inline" data-adj-del="${a.tipo}">Quitar</button>` : ''}</li>`).join('')}</ul>` : '';
    $('#adjust-card').classList.toggle('has-sug', sug.length > 0);
  }

  function applySuggestion(key, yes) {
    const b = state.boleta, aj = boletaAj(b);
    const sug = lastSuggestions.find((x) => x.key === key);
    if (!sug) return;
    if (!yes) { aj.no[key] = true; saveDraft(); renderBoleta(); return; }
    if (key.startsWith('combo:')) { aj.combo = true; toast('Descuento por servicios adicionales incluido'); }
    else if (key.startsWith('horario:')) { aj.horario = key.split(':')[1]; toast('Recargo incluido'); }
    else if (key === 'abono') { aj.abono = sug.data; toast('Abono incluido'); }
    else if (key.startsWith('pack:')) {
      const p = state.rules.packs.lista[Number(key.split(':')[1])];
      const pk = serviceByCode(p.pack);
      const comps = codeList(p.componentes);
      const ls = comps.map((c) => b.lines.find((l) => l.svc && l.svc.codigo === c));
      const k = Math.min(...ls.map((l) => Math.max(1, Math.round(l.cantidad))));
      ls.forEach((l) => { l.cantidad -= k; });
      b.lines = b.lines.filter((l) => !(ls.includes(l) && l.cantidad <= 0));
      const nl = newServiceLine(pk, null);
      nl.cantidad = k;
      b.lines.push(nl);
      toast(`Reemplazado por ${pk.codigo} · ${pk.nombre}`);
    }
    saveDraft(); renderBoleta();
  }

  function renderBoleta() {
    renderBoletaHeader();
    const T = boletaCalc();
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
        if (l.svc && l.svc.incluye) det.push(`<div class="svc-desc">Incluye: ${esc(l.svc.incluye)}</div>`);
        det.push(`<div>Cobro: ${esc(cobroText(l))}${l.svc && (l.svc.desde || l.aCotizar || l.svc.precioLista == null)
          ? ' <button type="button" class="link-btn inline" data-act="price">Editar valor</button>' : ''}</div>`);
        if (l.incluido) {
          det.push(`<div class="adj-note">${l.oculto ? '🙈 Oculto al tutor: no sale en la boleta ni en el PDF' : '👁 El tutor lo ve, sin precio'}
            · <button type="button" class="link-btn inline" data-act="ver">${l.oculto ? 'Mostrar' : 'Ocultar'}</button>
            · <button type="button" class="link-btn inline" data-act="cobrar">Cobrar aparte</button></div>`);
        } else if (l.forzarCobro) {
          det.push('<div class="adj-note">Se cobra aparte · <button type="button" class="link-btn inline" data-act="cobrar">Volver a incluir en el servicio</button></div>');
        }
        const li = T.info.get(l.uid) || { amount: lineSubtotal(l), disc: 0, net: lineSubtotal(l) };
        if (li.minimo) det.push(`<div class="adj-note">Cargo mínimo por medicamento aplicado: ${esc(clp(li.amount))}</div>`);
        if (li.disc) det.push(`<div class="adj-note neg">Desc. servicios adicionales ${esc(fmtSmart(T.combo.tier.pct))}%: −${esc(clp(li.disc))}</div>`);
        if (l.costoLab != null) det.push(`<div class="adj-note">🔒 Costo laboratorio ${esc(clp(l.costoLab))} + ${esc(fmtSmart(l.margenLab))}% (no lo ve el tutor)</div>`);
        const it = l.itemId != null ? state.byId.get(l.itemId) : null;
        const use = lineStockUse(l, it);
        if (use > 0 && it && it.stock != null) {
          const eff = effStock(it);
          det.push(`<div class="stock-use${eff < 0 ? ' neg' : ''}">Stock: −${esc(fmtSmart(use, 2))} → quedan ${esc(fmtSmart(eff, 2))}</div>`);
        }
        return `
          <li data-uid="${esc(l.uid)}"${l.oculto ? ' class="line-oculta"' : ''}>
            <div class="line-head">
              <span class="name">${l.svc ? `<span class="svc-code">${esc(l.svc.codigo)}</span>` : ''}${esc(l.nombre)}</span>
              <button type="button" class="line-remove" data-act="del" aria-label="Quitar línea">✕</button>
            </div>
            <div class="line-detail">${det.join('')}</div>
            <div class="line-foot">
              <div class="mini-stepper">
                <button type="button" data-act="minus" aria-label="Disminuir cantidad cobrada">−</button>
                <span class="q">${esc(fmtCobroQty(l.cantidad, l.unidad))}</span>
                <button type="button" data-act="plus" aria-label="Aumentar cantidad cobrada">+</button>
              </div>
              <span class="line-sub">${l.incluido ? 'Incluido' : `${li.disc ? `<s>${clp(li.amount)}</s> ` : ''}${clp(li.net)}`}</span>
            </div>
          </li>`;
      }).join('');
    }
    renderAdjust(T);
    renderDiscount();
    renderTotals(T);
    updateBadge(false);
  }

  /** Convierte la boleta en curso en un registro con la misma forma que el historial. */
  function draftRecord() {
    const b = state.boleta;
    const T = boletaCalc(b);
    const desc = { ...(b.descuento || { tipo: 'pct', valor: 0, motivo: '' }) };
    const peso = getPeso();
    return {
      id: null,
      numero: null,
      fecha: new Date().toISOString(),
      header: { ...b.header, especie: especieLabel(), peso: peso ? String(fmtSmart(peso)) : '' },
      lines: b.lines.map((l) => {
        const i = T.info.get(l.uid);
        return { ...l, sub: i.amount, disc: i.disc || 0, stockUse: lineStockUse(l, l.itemId != null ? state.byId.get(l.itemId) : null) };
      }),
      subtotal: T.gross,
      ajustes: T.ajustes.map((a) => ({ ...a })),
      descuento: desc,
      descuentoMonto: T.manual.monto,
      total: T.total
    };
  }

  function buildSummary(rec = draftRecord()) {
    const h = rec.header;
    const out = [];
    out.push('🐾 *Resumen de atención veterinaria*');
    out.push(`Fecha: ${fmtDateTime(rec.fecha)}`);
    const pac = [h.paciente || null, [h.especie, h.peso ? `${h.peso} kg` : ''].filter(Boolean).join(', ') || null];
    if (pac[0] || pac[1]) out.push(`Paciente: ${pac[0] || '—'}${pac[1] ? ` (${pac[1]})` : ''}`);
    if (h.tutor) out.push(`Tutor: ${h.tutor}`);
    out.push('');
    out.push('*Detalle:*');
    const visibles = rec.lines.filter((l) => !l.oculto);   // los ocultos (jeringas, guantes…) no los ve el tutor
    if (!visibles.length) out.push('(sin ítems)');
    visibles.forEach((l, i) => {
      out.push(`${i + 1}. ${l.nombre}`);
      if (l.aplicacion) out.push(`   Aplicado: ${l.aplicacion.replace(/^Aplicar /, '')}`);
      if (l.consumo) out.push(`   ${l.consumo}`);
      const amt = recLineAmount(l);
      out.push(l.incluido ? '   Incluido en el servicio' : `   ${amt > lineSubtotal(l) ? 'Cargo mínimo por aplicación' : cobroText(l)} = ${clp(amt)}`);
    });
    out.push('');
    const ajs = recAjustes(rec);
    if (ajs.length) {
      out.push(`Subtotal: ${clp(rec.subtotal)}`);
      ajs.forEach((a) => out.push(`${a.nombre}: ${fmtAj(a.monto)}`));
    }
    out.push(`*TOTAL A PAGAR: ${clp(rec.total)}*`);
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

  /* --- Servicios (servicios.csv): carga --- */
  function serviceByCode(code) { return state.services.find((s) => s.codigo === String(code || '').toUpperCase()) || null; }
  function activeServices() { return state.services.filter((s) => s.activo); }

  /** Carga el catálogo de servicios guardado en el teléfono (lo sube el usuario: servicios.csv). */
  async function loadServices() {
    const stored = await Store.get('services');
    if (stored && Array.isArray(stored.items)) {
      state.services = stored.items;
      state.servMeta = stored.meta || { fuente: 'importado' };
    } else {
      state.services = [];
      state.servMeta = null;
    }
  }

  async function importServicesFile(file) {
    if (!file) return;
    try {
      const r = buildServices(decodeBytes(await file.arrayBuffer()));
      const meta = { fuente: 'importado', archivo: file.name, fecha: new Date().toISOString(), total: r.items.length, warnings: r.warnings, reglas: r.ruleRows.length };
      if (r.items.length) {
        await Store.set('services', { items: r.items, meta });
        state.services = r.items; state.servMeta = meta;
      }
      if (r.ruleRows.length) {
        state.rules = applyRuleRows(state.rules, r.ruleRows);
        saveRules(true);
      }
      renderServicesView(); renderCatalogView();
      toast([r.items.length ? `${r.items.length} servicios (${r.items.filter((s) => s.activo).length} activos)` : '',
        r.ruleRows.length ? `${r.ruleRows.length} descuentos/recargos` : ''].filter(Boolean).join(' · ') + ' cargados', 3500);
    } catch (e) {
      toast(e.message || 'No se pudo leer servicios.csv', 4000);
    } finally { $('#svc-input').value = ''; }
  }

  async function clearServices() {
    const ok = await confirmDialog('¿Quitar el catálogo de servicios?',
      `Se borrarán los ${state.services.length} servicios de este teléfono. Las boletas ya guardadas no cambian. Si quieres conservarlos, primero usa "Exportar servicios.csv".`, 'Sí, quitar');
    if (!ok) return;
    await Store.del('services');
    await loadServices();
    renderServicesCard(); renderCatalogView();
    toast('Catálogo de servicios quitado');
  }

  function renderServicesCard() {
    const el = $('#svc-info');
    if (!el) return;
    const m = state.servMeta || {};
    const act = activeServices().length, tot = state.services.length;
    if (!tot) {
      el.innerHTML = '<p class="muted" style="margin:0">Aún no hay servicios. Sube tu archivo <b>servicios.csv</b> con "Importar servicios.csv", o créalos uno a uno en "Configurar servicios".</p>';
    } else {
      el.innerHTML = `
        <div><b>${tot}</b> servicios · <b>${act}</b> activos${tot - act ? ` · ${tot - act} inactivos` : ''}${m.reglas ? ` · ${m.reglas} descuentos/recargos` : ''}</div>
        <div class="muted">${m.fuente === 'editado'
          ? `Configurado en este teléfono${m.fecha ? ` · ${esc(fmtDateTime(m.fecha))}` : ''}`
          : `Importado: ${esc(m.archivo || 'servicios.csv')}${m.fecha ? ` · ${esc(fmtDateTime(m.fecha))}` : ''}`}</div>
        ${(m.warnings || []).length ? `<details class="warn-box"><summary>⚠ ${m.warnings.length} observaciones</summary><ul>${m.warnings.map((w) => `<li>${esc(w)}</li>`).join('')}</ul></details>` : ''}`;
    }
    $('#btn-svc-reset').classList.toggle('hidden', !tot);
    $('#btn-svc-export').disabled = !tot;
  }

  /* --- Configurar servicios (menú de administración) --- */
  const TIPO_LABEL = {
    base: 'Visita base (B1/B2/B3) · 1 por visita',
    base_mascota_adicional: 'Mascota adicional (mismo domicilio)',
    especial_con_visita: 'Especial con visita incluida',
    especial: 'Especial',
    adicional: 'Adicional (se suma a una visita)',
    sedacion: 'Sedación (según peso)',
    remoto: 'Remoto (sin visita)'
  };
  const IVA = 0.19;
  const admin = { filter: 'todos', editing: null, incluye: new Map() };

  /* --- Ítems incluidos en el servicio que se edita (copia de trabajo: itemId → ¿lo ve el tutor?) --- */
  const incLabel = (it) => `${it.nombre} · ${it.catNombre || CAT_LABEL[it.categoria] || it.categoria}`;
  function renderIncluyeEditor() {
    const ul = $('#svc-incluye-list');
    ul.innerHTML = admin.incluye.size ? [...admin.incluye].map(([id, ver]) => {
      const it = state.byId.get(id);
      return `<li><button type="button" class="inc-eye" data-inc-ver="${esc(id)}" title="${ver ? 'El tutor lo ve (sin precio)' : 'Oculto al tutor'}">${ver ? '👁' : '🙈'}</button>
        <span>${esc(it ? incLabel(it) : `Ítem ${id}`)}</span><button type="button" class="inc-del" data-inc-del="${esc(id)}" aria-label="Quitar">✕</button></li>`;
    }).join('') : '<li class="muted">Ninguno.</li>';
    $('#svc-incluye-opts').innerHTML = state.catalog.filter((it) => (it.tipo === 'clinico' || it.tipo === 'insumo') && !admin.incluye.has(it.id))
      .map((it) => `<option value="${esc(incLabel(it))}">`).join('');
  }
  function addIncluyeFromInput() {
    const inp = $('#svc-incluye-add');
    const v = inp.value.trim();
    const it = state.catalog.find((x) => incLabel(x) === v || x.nombre === v);
    if (!it) return;
    admin.incluye.set(it.id, showsToTutor(it));
    inp.value = '';
    renderIncluyeEditor();
  }
  /** Guarda en el catálogo qué ítems incluye el servicio (códigos en item.incluidoEn) y si el tutor los ve. */
  async function saveIncluye(oldCode, newCode) {
    const codes = [oldCode, newCode].filter(Boolean).map((c) => String(c).toUpperCase());
    let changed = false;
    state.catalog.forEach((it) => {
      const before = JSON.stringify([it.incluidoEn || [], it.mostrar]);
      let list = (it.incluidoEn || []).filter((c) => !codes.includes(c));
      if (newCode && admin.incluye.has(it.id)) {
        list = [...list, String(newCode).toUpperCase()];
        const ver = admin.incluye.get(it.id);
        it.mostrar = ver === (isFreeSupply(it) ? false : true) && it.mostrar == null ? null : ver;
      }
      it.incluidoEn = list;
      if (JSON.stringify([it.incluidoEn, it.mostrar]) !== before) changed = true;
    });
    if (changed) await Store.set('catalog', state.catalog);
  }

  function servicesLocal() { return state.services.length > 0; }

  async function persistServices(msg) {
    state.services.sort((a, b) => a.orden - b.orden || a.codigo.localeCompare(b.codigo));
    const meta = { ...(state.servMeta || {}), fuente: 'editado', fecha: new Date().toISOString(), total: state.services.length, warnings: [] };
    state.servMeta = meta;
    await Store.set('services', { items: state.services, meta });
    renderAdminList(); renderServicesCard(); renderCatalogView();
    if (msg) toast(msg, 2500);
  }

  function renderAdminList() {
    $$('#adm-filter .chip').forEach((c) => c.classList.toggle('active', c.dataset.f === admin.filter));
    const q = norm($('#adm-search').value);
    const list = state.services.filter((s) =>
      (admin.filter === 'todos' || (admin.filter === 'activos' ? s.activo : !s.activo))
      && (!q || norm(`${s.codigo} ${s.nombre} ${s.categoria}`).includes(q)));
    const act = activeServices().length;
    $('#adm-count').textContent = state.services.length ? `${state.services.length} servicios · ${act} activos` : '';
    $('#svc-empty').classList.toggle('hidden', state.services.length > 0);
    $('#adm-list').classList.toggle('hidden', !state.services.length);
    $('#adm-filter').classList.toggle('hidden', !state.services.length);
    let cat = null;
    $('#adm-list').innerHTML = list.length ? list.map((s) => {
      const head = s.categoria !== cat ? `<li class="svc-cat">${esc(s.categoria)}</li>` : '';
      cat = s.categoria;
      return `${head}
        <li class="adm-row${s.activo ? '' : ' adm-off'}" data-code="${esc(s.codigo)}">
          <button type="button" class="adm-main" data-adm="edit">
            <span class="name"><span class="svc-code">${esc(s.codigo)}</span>${esc(s.nombre)}</span>
            <span class="meta"><span class="price">${esc(servicePriceLabel(s))}</span><span>${esc(TIPO_LABEL[s.tipo] || s.tipo)}</span>${s.activo ? '' : '<span class="tag tag-warn">Inactivo</span>'}</span>
          </button>
          <label class="switch" title="${s.activo ? 'Activo' : 'Inactivo'}">
            <input type="checkbox" data-adm="toggle" ${s.activo ? 'checked' : ''} aria-label="Activo ${esc(s.codigo)}">
            <span></span>
          </label>
        </li>`;
    }).join('') : '<li class="muted" style="padding:14px 4px">Ningún servicio coincide.</li>';
  }

  function openServiceEditor(code) {
    const s = code ? serviceByCode(code) : null;
    admin.editing = s ? s.codigo : null;
    const f = $('#svc-form');
    f.reset();
    $('#svc-edit-title').textContent = s ? `Editar ${s.codigo}` : 'Nuevo servicio';
    $('#svc-delete').classList.toggle('hidden', !s);
    const maxOrden = state.services.reduce((m, x) => Math.max(m, x.orden || 0), 0);
    const v = s || { codigo: '', orden: maxOrden + 10, categoria: '', nombre: '', incluye: '', aparte: '', precio: null, costo: null,
      incluyeTraslado: false, tipo: 'adicional', comboDesc: false, desde: false, aCotizar: false, recargoHorario: false, activo: true, notas: '' };
    f.codigo.value = v.codigo; f.orden.value = v.orden; f.categoria.value = v.categoria; f.nombre.value = v.nombre;
    f.incluye.value = v.incluye || ''; f.aparte.value = v.aparte || '';
    f.precio.value = v.precio == null ? '' : v.precio; f.costo.value = v.costo == null ? '' : v.costo;
    f.tipo.value = v.tipo; f.notas.value = v.notas || '';
    f.incluyeTraslado.checked = !!v.incluyeTraslado; f.comboDesc.checked = !!v.comboDesc; f.desde.checked = !!v.desde;
    f.aCotizar.checked = !!v.aCotizar && v.precio == null ? true : !!v.aCotizar; f.recargoHorario.checked = !!v.recargoHorario; f.activo.checked = v.activo !== false;
    $('#svc-cat-list').innerHTML = [...new Set(state.services.map((x) => x.categoria))].map((c) => `<option value="${esc(c)}">`).join('');
    admin.incluye = new Map(s ? state.catalog.filter((it) => (it.incluidoEn || []).includes(String(s.codigo).toUpperCase()))
      .map((it) => [it.id, showsToTutor(it)]) : []);
    $('#svc-incluye-add').value = '';
    renderIncluyeEditor();
    updateMargin();
    $('#dlg-svc-edit').showModal();
  }

  function updateMargin() {
    const f = $('#svc-form');
    const precio = parsePrice(f.precio.value);
    const costo = parsePrice(f.costo.value);
    const el = $('#svc-margin');
    if (!(precio > 0)) { el.textContent = f.aCotizar.checked ? 'Servicio a cotizar: sin precio fijo.' : ''; return; }
    const neto = Math.round(precio / (1 + IVA));
    if (costo == null) { el.textContent = `Precio neto (sin IVA): ${clp(neto)}`; return; }
    const margen = neto - costo;
    el.textContent = `Neto sin IVA ${clp(neto)} · margen ${clp(margen)} (${neto ? Math.round((margen / neto) * 100) : 0}%)`;
  }

  async function saveServiceForm() {
    const f = $('#svc-form');
    const codigo = f.codigo.value.trim().toUpperCase().replace(/\s+/g, '');
    const nombre = f.nombre.value.trim();
    const precioTxt = f.precio.value.trim();
    const precio = precioTxt === '' ? null : parsePrice(precioTxt);
    const aCotizar = f.aCotizar.checked;
    if (!codigo) { toast('El código es obligatorio'); f.codigo.focus(); return; }
    if (!/^[A-Z0-9_-]+$/.test(codigo)) { toast('El código solo puede tener letras, números, - y _'); f.codigo.focus(); return; }
    if (!nombre) { toast('El nombre es obligatorio'); f.nombre.focus(); return; }
    if (precioTxt !== '' && (precio == null || precio < 0)) { toast('Precio no válido'); f.precio.focus(); return; }
    if (precio == null && !aCotizar) { toast('Ingresa un precio o marca "A cotizar"'); f.precio.focus(); return; }
    const dup = state.services.find((x) => x.codigo === codigo);
    if (dup && codigo !== admin.editing) { toast(`Ya existe un servicio con el código ${codigo}`, 3000); f.codigo.focus(); return; }
    const costoTxt = f.costo.value.trim();
    const item = {
      codigo,
      orden: parseNum(f.orden.value) != null ? parseNum(f.orden.value) : 9999,
      categoria: f.categoria.value.trim() || 'Otros',
      nombre,
      incluye: f.incluye.value.trim(),
      aparte: f.aparte.value.trim(),
      precio,
      costo: costoTxt === '' ? null : parsePrice(costoTxt),
      incluyeTraslado: f.incluyeTraslado.checked,
      tipo: f.tipo.value,
      comboDesc: f.comboDesc.checked,
      desde: f.desde.checked && precio != null,
      aCotizar: aCotizar || precio == null,
      recargoHorario: f.recargoHorario.checked,
      activo: f.activo.checked,
      notas: f.notas.value.trim()
    };
    if (admin.editing) {
      const i = state.services.findIndex((x) => x.codigo === admin.editing);
      if (i >= 0) state.services[i] = item; else state.services.push(item);
    } else state.services.push(item);
    await saveIncluye(admin.editing, codigo);
    $('#dlg-svc-edit').close();
    await persistServices(`${admin.editing ? 'Guardado' : 'Creado'}: ${codigo} · ${nombre}`);
  }

  async function deleteServiceFromForm() {
    const code = admin.editing;
    const s = serviceByCode(code);
    if (!s) return;
    const ok = await confirmDialog(`¿Eliminar ${s.codigo}?`,
      `"${s.nombre}" se quitará del catálogo de servicios. Las boletas ya guardadas no cambian. Si solo quieres dejar de ofrecerlo, mejor desactívalo.`, 'Sí, eliminar');
    if (!ok) return;
    state.services = state.services.filter((x) => x.codigo !== code);
    await saveIncluye(code, null);
    $('#dlg-svc-edit').close();
    await persistServices(`Eliminado: ${code}`);
  }

  async function exportServicesCSV() {
    const blob = new Blob(['﻿' + servicesToCSV(state.services, state.rules)], { type: 'text/csv;charset=utf-8' });
    const d = new Date();
    const name = `servicios_${localDay(d.toISOString())}_${pad2(d.getHours())}${pad2(d.getMinutes())}.csv`;
    try {
      const how = await VetDocs.save(blob, name, 'Servicios (CSV)');
      if (how === 'downloaded') toast(`⬇ ${name}`, 3000);
    } catch (e) { console.error(e); toast('No se pudo exportar', 3000); }
  }

  /* --- Diálogo "Agregar servicio" --- */
  function renderServiceList() {
    const q = norm($('#service-search').value);
    const ul = $('#service-list');
    const peso = getPeso();
    const sedRec = sedationCodeForWeight(peso);
    const list = activeServices().filter((s) => !q || norm(`${s.codigo} ${s.nombre} ${s.categoria}`).includes(q));
    if (!state.services.length) { ul.innerHTML = '<li class="muted" style="padding:14px 4px">Aún no hay servicios. Súbelos en <b>Catálogo → Servicios → Importar servicios.csv</b>.</li>'; return; }
    if (!list.length) { ul.innerHTML = '<li class="muted" style="padding:14px 4px">No hay servicios que coincidan.</li>'; return; }
    let cat = null;
    ul.innerHTML = list.map((s) => {
      const head = s.categoria !== cat ? `<li class="svc-cat">${esc(s.categoria)}</li>` : '';
      cat = s.categoria;
      const tags = [];
      if (s.incluyeTraslado) tags.push('<span class="tag tag-ok">Incluye visita</span>');
      if (s.tipo === 'remoto') tags.push('<span class="tag">Sin visita</span>');
      if (s.tipo === 'base_mascota_adicional') tags.push('<span class="tag">2ª mascota o más</span>');
      let off = false;
      if (s.tipo === 'sedacion') {
        if (sedRec === s.codigo) tags.push(`<span class="tag tag-ok">Corresponde a ${esc(fmtSmart(peso))} kg</span>`);
        else if (sedRec) { off = true; tags.push(`<span class="tag">No corresponde a ${esc(fmtSmart(peso))} kg</span>`); }
        else tags.push('<span class="tag tag-warn">Ingresa el peso para elegir</span>');
      }
      return `${head}
        <li><button type="button" class="result-item svc-item${off ? ' svc-off' : ''}" data-code="${esc(s.codigo)}">
          <span class="name"><span class="svc-code">${esc(s.codigo)}</span>${esc(s.nombre)}</span>
          ${s.incluye ? `<span class="svc-desc">${esc(s.incluye)}</span>` : ''}
          ${s.aparte ? `<span class="svc-desc svc-aparte">Se cobra aparte: ${esc(s.aparte)}</span>` : ''}
          <span class="meta"><span class="price">${esc(servicePriceLabel(s))}</span>${tags.join('')}</span>
        </button></li>`;
    }).join('');
  }

  function serviceLines() { return state.boleta.lines.filter((l) => l.origen === 'servicio' && l.svc); }

  function newServiceLine(s, precio) {
    return {
      uid: uid(), itemId: null, nombre: s.nombre, categoria: 'servicio', origen: 'servicio',
      svc: {
        codigo: s.codigo, tipo: s.tipo, categoria: s.categoria, incluye: s.incluye,
        incluyeTraslado: s.incluyeTraslado, comboDesc: s.comboDesc, recargoHorario: s.recargoHorario,
        desde: s.desde, precioLista: s.precio
      },
      aCotizar: s.precio == null,
      aplicacion: null, dosisInfo: null, consumo: null,
      modo: 'servicio', cantidad: 1, unidad: 'unid.', stepKind: 'int', min: 1,
      max: (s.tipo === 'base' || s.tipo === 'especial_con_visita') ? 1 : null,
      precio: precio != null ? precio : (s.precio || 0)
    };
  }

  /** Aplica las reglas de cobro y agrega el servicio. Devuelve true si se agregó. */
  async function addService(code) {
    let s = serviceByCode(code);
    if (!s || !s.activo) { toast('Ese servicio no está activo'); return false; }
    const lines = state.boleta.lines;
    const svcs = serviceLines();
    const base = svcs.find((l) => l.svc.tipo === 'base');
    const especial = svcs.find((l) => l.svc.tipo === 'especial_con_visita');
    const notes = [];

    // Sedación según el peso del paciente
    if (s.tipo === 'sedacion') {
      const rec = sedationCodeForWeight(getPeso());
      if (rec && rec !== s.codigo && serviceByCode(rec)) {
        notes.push(`Para ${fmtSmart(getPeso())} kg corresponde ${rec}`);
        s = serviceByCode(rec);
      }
    }

    if (s.tipo === 'base') {
      if (especial) { toast(`${especial.svc.codigo} ya incluye la visita: no se agrega ${s.codigo}`, 3500); return false; }
      if (base && base.svc.codigo === s.codigo) {
        // Más de una mascota: la 2ª y siguientes usan el servicio de mascota adicional
        const M = state.rules.mascota;
        const par = M && M.activo ? (M.pares || []).find((x) => String(x.base || '').toUpperCase() === s.codigo) : null;
        const ad = par ? serviceByCode(par.adicional) : null;
        if (!ad || !ad.activo) { toast(`${s.codigo} ya está en la boleta (un servicio base por visita)`, 3000); return false; }
        const ok = await confirmDialog('¿Es otra mascota del mismo domicilio?',
          `${s.codigo} ya está en la boleta. Para la 2ª mascota (y siguientes) corresponde ${ad.codigo} · ${ad.nombre} (${servicePriceLabel(ad)}).`,
          `Sí, agregar ${ad.codigo}`, 'Cancelar', false);
        if (!ok) return false;
        s = ad;
      } else if (base) {
        lines.splice(lines.indexOf(base), 1);
        notes.push(`Se reemplazó ${base.svc.codigo} por ${s.codigo}`);
      }
    } else if (s.tipo === 'especial_con_visita') {
      if (especial && especial.svc.codigo === s.codigo) { toast(`${s.codigo} ya está en la boleta`); return false; }
      if (base) {
        lines.splice(lines.indexOf(base), 1);
        notes.push(`${s.codigo} ya incluye la visita: se quitó ${base.svc.codigo}`);
      }
    }
    if (s.tipo === 'base_mascota_adicional') {
      if (!base && !especial) notes.push(`Recuerda: ${s.codigo} es para la 2ª mascota; la 1ª lleva B1 o B3`);
    } else if (s.tipo === 'adicional' || s.tipo === 'sedacion') {
      if (!base && !especial && !svcs.some((l) => l.svc.tipo === 'base_mascota_adicional')) notes.push(`${s.codigo} se suma a una visita (B1, B2 o B3)`);
    }

    let precio = null;
    if (s.precio == null || s.desde) {
      precio = await askPrice(s, s.precio);
      if (precio === undefined) return false;          // canceló
    }
    lines.push(newServiceLine(s, precio));
    saveDraft(); renderBoleta(); updateBadge(true);
    toast([`Agregado: ${s.codigo} · ${s.nombre}`, ...notes].join(' · '), notes.length ? 4500 : 2200);
    return true;
  }

  /* --- Valor para servicios "Desde" o "A cotizar" --- */
  let priceResolve = null;
  function askPrice(s, current) {
    return new Promise((resolve) => {
      priceResolve = resolve;
      $('#price-title').textContent = `${s.codigo} · ${s.nombre}`;
      $('#price-hint').textContent = s.precio == null
        ? 'Servicio a cotizar. Ingresa el valor acordado o déjalo en blanco para mostrar "A cotizar".'
        : `Precio desde ${clp(s.precio)}. Ajusta el valor según el caso.`;
      $('#price-input').value = current != null ? String(current) : '';
      $('#dlg-price').returnValue = '';
      $('#dlg-price').showModal();
      setTimeout(() => $('#price-input').focus(), 50);
    });
  }

  async function editLinePrice(line) {
    const s = serviceByCode(line.svc.codigo) || { codigo: line.svc.codigo, nombre: line.nombre, precio: line.svc.precioLista, desde: line.svc.desde };
    const v = await askPrice(s, line.precio || null);
    if (v === undefined) return;
    line.precio = v != null ? v : 0;
    line.aCotizar = v == null;
    saveDraft(); renderBoleta();
  }

  /* ================= MENÚ SERVICIOS: DESCUENTOS Y RECARGOS ================= */
  let rulesTimer = null;
  function saveRules(now) {
    clearTimeout(rulesTimer);
    const run = () => Store.set('rules', state.rules);
    if (now) run(); else rulesTimer = setTimeout(run, 300);
  }
  function getPath(o, path) { return path.split('.').reduce((x, k) => (x == null ? x : x[k]), o); }
  function setPath(o, path, v) {
    const ks = path.split('.'); const last = ks.pop();
    const t = ks.reduce((x, k) => x[k], o); t[last] = v;
  }
  const RULE_TEMPLATES = {
    'combo.tramos': () => ({ min: 4, pct: 20 }),
    'mascota.pares': () => ({ base: '', adicional: '' }),
    'packs.lista': () => ({ nombre: 'Nuevo pack', pack: '', componentes: '' }),
    predefinidos: () => ({ nombre: 'Nuevo descuento', tipo: 'pct', valor: 10, alcance: 'combo' }),
    horarios: () => ({ id: `h${Date.now()}`, nombre: 'Nuevo recargo horario', detalle: '', pct: 0 }),
    zonas: () => ({ id: `z${Date.now()}`, nombre: 'Nueva zona', detalle: '', monto: 0 })
  };
  const FIXED_HORARIOS = ['normal', 'extendido', 'urgencia'];

  const rIn = (path, type = 'text', attrs = '') => {
    const v = getPath(state.rules, path);
    if (type === 'bool') return `<input type="checkbox" data-rule="${path}" data-rtype="bool" ${v ? 'checked' : ''} ${attrs}>`;
    const html = type === 'time' ? 'time' : 'text';
    const im = type === 'num' ? ' inputmode="decimal"' : '';
    return `<input type="${html}"${im} data-rule="${path}" data-rtype="${type}" value="${esc(v == null ? '' : v)}" autocomplete="off" ${attrs}>`;
  };
  const rSw = (path) => `<label class="switch" title="Activar o desactivar">${rIn(path, 'bool')}<span></span></label>`;
  const rSel = (path, opts) => {
    const v = getPath(state.rules, path);
    return `<select data-rule="${path}" data-rtype="text">${opts.map(([val, lab]) => `<option value="${esc(val)}"${v === val ? ' selected' : ''}>${esc(lab)}</option>`).join('')}</select>`;
  };
  const rDel = (path) => `<button type="button" class="icon-btn small" data-rdel="${path}" aria-label="Quitar">✕</button>`;
  const rAdd = (path, label) => `<button type="button" class="link-btn" data-radd="${path}">＋ ${label}</button>`;
  const ALCANCE = [['combo', 'Servicios con descuento combo'], ['servicios', 'Todos los servicios'], ['total', 'Total de la boleta']];

  function discountSummaryRows() {
    const R = state.rules, rows = [];
    if (R.mascota.activo) {
      const ads = (R.mascota.pares || []).map((p) => serviceByCode(p.adicional)).filter((x) => x && x.precio != null);
      const minP = ads.length ? Math.min(...ads.map((x) => x.precio)) : null;
      rows.push(['Más de una mascota', `La 2ª mascota y siguientes en la misma visita pagan visita rebajada (${[...new Set((R.mascota.pares || []).map((p) => p.adicional).filter(Boolean))].join(', ') || '—'}).`, minP != null ? `desde ${clp(minP)}` : '—']);
    }
    if (R.combo.activo) {
      const ts = [...R.combo.tramos].filter((t) => t.min > 0).sort((a, b) => a.min - b.min);
      ts.forEach((t, i) => rows.push([`${t.min}${i === ts.length - 1 ? ' o más' : ''} servicios adicionales`,
        i === 0 ? 'Al hacer varios servicios adicionales en la misma visita. Se cuenta cada servicio por mascota (ej.: uñas a 2 perros = 2 servicios).' : 'Igual que el anterior, con más servicios.',
        `${fmtSmart(t.pct)}% en esos servicios`]));
    }
    if (R.packs.activo) (R.packs.lista || []).forEach((p) => {
      const pk = serviceByCode(p.pack);
      rows.push([p.nombre || p.pack, `${codeList(p.componentes).join(' + ')} juntos → ${p.pack || '?'}.`, pk && pk.precio != null ? clp(pk.precio) : '—']);
    });
    if (R.abono.activo) rows.push(['Teleconsulta abonable', `Si agendas visita dentro de ${fmtSmart(R.abono.horas)} h tras la teleconsulta (${R.abono.codigo}).`, 'Se descuenta su valor']);
    (R.predefinidos || []).forEach((p) => rows.push([p.nombre || 'Descuento', `Predefinido · ${(ALCANCE.find((a) => a[0] === p.alcance) || ALCANCE[2])[1].toLowerCase()}.`, p.tipo === 'monto' ? clp(p.valor) : `${fmtSmart(p.valor)}%`]));
    return rows;
  }

  function sumTable(title, rows, foot) {
    return `<div class="card sum-card">
      <h2>${esc(title)}</h2>
      <table class="sum-table"><thead><tr><th>Beneficio / concepto</th><th>Cómo funciona</th><th>Valor</th></tr></thead>
      <tbody>${rows.length ? rows.map((r) => `<tr><td><b>${esc(r[0])}</b></td><td>${esc(r[1])}</td><td class="num">${esc(r[2])}</td></tr>`).join('') : '<tr><td colspan="3" class="muted">Sin reglas activas.</td></tr>'}</tbody></table>
      ${foot ? `<p class="muted small sum-foot">${foot}</p>` : ''}
    </div>`;
  }

  function renderRulesDesc() {
    const R = state.rules;
    const comboSvcs = state.services.filter((x) => x.comboDesc && x.activo).map((x) => x.codigo);
    const noCombo = state.services.filter((x) => !x.comboDesc && x.activo && x.tipo !== 'base' && x.tipo !== 'base_mascota_adicional' && x.tipo !== 'remoto').map((x) => x.codigo);
    $('#rules-desc').innerHTML = sumTable('Descuentos', discountSummaryRows(),
      'Los descuentos por servicios adicionales solo se aplican a los servicios marcados "Aplica descuento combo". No aplican a vacunas, antiparasitarios, medicamentos ni recargos.')
    + `<div class="card rule-card">
        <div class="rule-head"><div><h2>Servicios adicionales (combo)</h2><p class="muted">Cuando en la misma visita hay varios servicios adicionales. Cada servicio cuenta por mascota (uñas a 2 perros = 2).</p></div>${rSw('combo.activo')}</div>
        ${(R.combo.tramos || []).map((t, i) => `<div class="rule-row"><span>Desde</span>${rIn(`combo.tramos.${i}.min`, 'num', 'class="w-num"')}<span>servicios →</span>${rIn(`combo.tramos.${i}.pct`, 'num', 'class="w-num"')}<span>% de descuento en esos servicios</span>${rDel(`combo.tramos.${i}`)}</div>`).join('')}
        ${rAdd('combo.tramos', 'Agregar tramo')}
        <label class="check">${rIn('combo.auto', 'bool')}<span>Aplicar automáticamente, sin preguntar</span></label>
        <p class="muted small">Cuentan para el combo: ${comboSvcs.length ? comboSvcs.map((c) => `<span class="svc-code">${esc(c)}</span>`).join('') : 'ninguno'}<br>No cuentan: ${noCombo.length ? noCombo.map((c) => `<span class="svc-code off">${esc(c)}</span>`).join('') : '—'}<br>Se cambia en la pestaña Servicios → editar → "Aplica descuento combo".</p>
      </div>
      <div class="card rule-card">
        <div class="rule-head"><div><h2>Más de una mascota</h2><p class="muted">Si agregas otra vez el mismo servicio base, la app pregunta si es otra mascota y cobra el de mascota adicional.</p></div>${rSw('mascota.activo')}</div>
        ${(R.mascota.pares || []).map((p, i) => `<div class="rule-row"><span>Si repites</span>${rIn(`mascota.pares.${i}.base`, 'code', 'class="w-code"')}<span>→ cobrar</span>${rIn(`mascota.pares.${i}.adicional`, 'code', 'class="w-code"')}${rDel(`mascota.pares.${i}`)}</div>`).join('')}
        ${rAdd('mascota.pares', 'Agregar')}
      </div>
      <div class="card rule-card">
        <div class="rule-head"><div><h2>Packs</h2><p class="muted">Si están todos los servicios del pack, la app sugiere reemplazarlos por el pack.</p></div>${rSw('packs.activo')}</div>
        ${(R.packs.lista || []).map((p, i) => `<div class="rule-row wrap"><span>Nombre</span>${rIn(`packs.lista.${i}.nombre`, 'text', 'class="w-name"')}<span>Si están</span>${rIn(`packs.lista.${i}.componentes`, 'code', 'class="w-codes" placeholder="H1, H2, H3"')}<span>→ usar</span>${rIn(`packs.lista.${i}.pack`, 'code', 'class="w-code"')}${rDel(`packs.lista.${i}`)}</div>`).join('')}
        ${rAdd('packs.lista', 'Agregar pack')}
      </div>
      <div class="card rule-card">
        <div class="rule-head"><div><h2>Teleconsulta abonable</h2><p class="muted">Si el mismo paciente tuvo teleconsulta y luego hay visita dentro del plazo, la app sugiere descontar su valor (busca en el historial por nombre de paciente, o en la misma boleta).</p></div>${rSw('abono.activo')}</div>
        <div class="rule-row"><span>Servicio</span>${rIn('abono.codigo', 'code', 'class="w-code"')}<span>plazo</span>${rIn('abono.horas', 'num', 'class="w-num"')}<span>horas</span></div>
      </div>
      <div class="card rule-card">
        <div class="rule-head"><div><h2>Descuentos predefinidos</h2><p class="muted">Aparecen como botones en la Boleta → Descuento, para aplicarlos cuando tú quieras.</p></div></div>
        ${(R.predefinidos || []).map((p, i) => `<div class="rule-row wrap"><span>Nombre</span>${rIn(`predefinidos.${i}.nombre`, 'text', 'class="w-name"')}${rIn(`predefinidos.${i}.valor`, 'num', 'class="w-num"')}${rSel(`predefinidos.${i}.tipo`, [['pct', '%'], ['monto', '$']])}<span>sobre</span>${rSel(`predefinidos.${i}.alcance`, ALCANCE)}${rDel(`predefinidos.${i}`)}</div>`).join('') || '<p class="muted small">Aún no hay descuentos predefinidos.</p>'}
        ${rAdd('predefinidos', 'Agregar descuento predefinido')}
      </div>
      <button type="button" class="btn danger-outline" data-rreset="1">Restablecer descuentos y recargos de fábrica</button>`;
  }

  function renderRulesRec() {
    const R = state.rules;
    const rows = (R.horarios || []).map((h) => [h.nombre, h.detalle, h.pct > 0 ? `+${fmtSmart(h.pct)}%` : 'Sin recargo'])
      .concat((R.zonas || []).map((z) => [z.nombre, z.detalle, clp(z.monto || 0)]));
    if (R.minimo.activo) rows.push(['Cargo mínimo por medicamento', 'Si un medicamento aplicado cuesta menos, se cobra el mínimo.', clp(R.minimo.monto)]);
    rows.push(['Exámenes de laboratorio', 'Costo del laboratorio + margen.', `+${fmtSmart(R.lab.margen)}%`]);
    $('#rules-rec').innerHTML = sumTable('Recargos', rows, 'Los recargos por horario se aplican solo sobre los servicios marcados "Recibe recargo horario" (la visita). Los de zona, 1 vez por visita.')
    + `<div class="card rule-card">
        <div class="rule-head"><div><h2>Recargo por horario</h2><p class="muted">Se elige en la Boleta. Porcentaje sobre la visita.</p></div></div>
        ${(R.horarios || []).map((h, i) => `<div class="rule-row wrap"><span>Nombre</span>${rIn(`horarios.${i}.nombre`, 'text', 'class="w-name"')}${rIn(`horarios.${i}.pct`, 'num', 'class="w-num"')}<span>%</span>${FIXED_HORARIOS.includes(h.id) ? '' : rDel(`horarios.${i}`)}<span class="full">${rIn(`horarios.${i}.detalle`, 'text', 'class="w-full" placeholder="Detalle"')}</span></div>`).join('')}
        ${rAdd('horarios', 'Agregar recargo horario')}
        <h3 class="rule-sub">Sugerencia automática según día y hora</h3>
        <label class="check">${rIn('horarioCfg.sugerir', 'bool')}<span>Sugerir el recargo según la hora del teléfono</span></label>
        <div class="rule-row wrap"><span>Normal lun–vie</span>${rIn('horarioCfg.lvDesde', 'time')}<span>a</span>${rIn('horarioCfg.lvHasta', 'time')}</div>
        <div class="rule-row wrap"><span>Normal sábado</span>${rIn('horarioCfg.sabDesde', 'time')}<span>a</span>${rIn('horarioCfg.sabHasta', 'time')}</div>
        <div class="rule-row wrap"><span>Noche (urgencia)</span>${rIn('horarioCfg.nocheDesde', 'time')}<span>a</span>${rIn('horarioCfg.nocheHasta', 'time')}</div>
        <p class="muted small">Domingo = urgencia. Fuera del horario normal = extendido. Festivos: elige "Urgencia" a mano en la Boleta.</p>
      </div>
      <div class="card rule-card">
        <div class="rule-head"><div><h2>Recargo por zona</h2><p class="muted">Monto fijo, 1 vez por visita. Se elige en la Boleta.</p></div></div>
        ${(R.zonas || []).map((z, i) => `<div class="rule-row wrap"><span>Nombre</span>${rIn(`zonas.${i}.nombre`, 'text', 'class="w-name"')}<span>$</span>${rIn(`zonas.${i}.monto`, 'num', 'class="w-money"')}${rDel(`zonas.${i}`)}<span class="full">${rIn(`zonas.${i}.detalle`, 'text', 'class="w-full" placeholder="Comunas"')}</span></div>`).join('')}
        ${rAdd('zonas', 'Agregar zona')}
      </div>
      <div class="card rule-card">
        <div class="rule-head"><div><h2>Cargo mínimo por medicamento aplicado</h2><p class="muted">Si un medicamento aplicado (desde la Calculadora) cuesta menos que este monto, se cobra el mínimo.</p></div>${rSw('minimo.activo')}</div>
        <div class="rule-row"><span>Mínimo $</span>${rIn('minimo.monto', 'num', 'class="w-money"')}</div>
      </div>
      <div class="card rule-card">
        <div class="rule-head"><div><h2>Exámenes de laboratorio</h2><p class="muted">En la Boleta: "＋ Manual" → "Examen de laboratorio". Se cobra el costo + margen; el tutor no ve el costo.</p></div></div>
        <div class="rule-row"><span>Margen</span>${rIn('lab.margen', 'num', 'class="w-num"')}<span>%</span></div>
      </div>`;
  }

  let svcTab = 'servicios';
  function renderServicesView() {
    $$('#svc-tabs .seg-btn').forEach((b) => b.classList.toggle('active', b.dataset.stab === svcTab));
    $$('[data-stab-panel]').forEach((p) => p.classList.toggle('hidden', p.dataset.stabPanel !== svcTab));
    if (svcTab === 'servicios') { renderServicesCard(); renderAdminList(); }
    if (svcTab === 'productos') { renderCatList(); renderStockLocal(); }
    if (svcTab === 'descuentos') renderRulesDesc();
    if (svcTab === 'recargos') renderRulesRec();
  }

  function bindRulesEvents() {
    const view = $('#view-servicios');
    const onEdit = (e) => {
      const el = e.target.closest('[data-rule]');
      if (!el) return;
      const t = el.dataset.rtype;
      let v;
      if (t === 'bool') v = el.checked;
      else if (t === 'num') { v = parseNum(el.value); if (v == null || v < 0) v = 0; }
      else if (t === 'code') v = el.value.toUpperCase();
      else v = el.value;
      setPath(state.rules, el.dataset.rule, v);
      saveRules();
      if (e.type === 'change') renderServicesView();   // actualiza las tablas resumen
    };
    view.addEventListener('input', (e) => { if (e.target.dataset.rtype && e.target.dataset.rtype !== 'bool' && e.target.tagName !== 'SELECT') onEdit(e); });
    view.addEventListener('change', onEdit);
    view.addEventListener('click', async (e) => {
      const tab = e.target.closest('[data-stab]');
      if (tab) { svcTab = tab.dataset.stab; renderServicesView(); return; }
      const add = e.target.closest('[data-radd]');
      if (add) {
        const arr = getPath(state.rules, add.dataset.radd);
        arr.push(RULE_TEMPLATES[add.dataset.radd]());
        saveRules(true); renderServicesView(); return;
      }
      const del = e.target.closest('[data-rdel]');
      if (del) {
        const ks = del.dataset.rdel.split('.'); const idx = Number(ks.pop());
        getPath(state.rules, ks.join('.')).splice(idx, 1);
        saveRules(true); renderServicesView(); return;
      }
      if (e.target.closest('[data-rreset]')) {
        const ok = await confirmDialog('¿Restablecer descuentos y recargos?', 'Se volverá a los valores de fábrica (combo 10%/15%, pack higiene, teleconsulta 48 h, horarios +25%/+50%, zonas $5.000/$8.000, mínimo $1.500, laboratorio 30%). Tus servicios no cambian.', 'Sí, restablecer');
        if (!ok) return;
        state.rules = mergeRules(null); saveRules(true); renderServicesView(); toast('Descuentos y recargos restablecidos');
      }
    });
  }

  /* ================= LISTA DE PRECIOS PARA EL TUTOR (PDF) ================= */
  function priceListPdf() {
    const P = VetDocs.pdf();
    const M = 40, W = P.W, R = W - M, H = P.H;
    const C = { dark: '#26321f', olive: '#4f5e35', cream: '#f4f0e6', zebra: '#faf8f2', line: '#ddd5c3', muted: '#6d6b5c', text: '#2a2b22', soft: '#d9d4c3' };
    const clinic = state.settings.clinic || {};
    const titulo = clinic.nombre || 'Atención veterinaria';
    const logo = logoForPdf();
    const now = new Date();
    const fecha = `${pad2(now.getDate())}-${pad2(now.getMonth() + 1)}-${now.getFullYear()}`;
    let y = 0;

    function header(first) {
      P.addPage();
      if (!first) {
        P.rect(0, 0, W, 44, { fill: C.dark });
        P.text(M, 27, titulo, { size: 10, bold: true, color: '#ffffff' });
        P.text(R, 27, `Lista de precios · ${fecha}`, { size: 9, color: C.soft, align: 'right' });
        y = 66; return;
      }
      P.rect(0, 0, W, 100, { fill: C.dark });
      P.rect(0, 100, W, 3, { fill: C.olive });
      let tx = M;
      if (logo) {
        const box = 68, pad = 5;
        P.rrect(M, 16, box, box, 10, { fill: '#ffffff' });
        const k = Math.min((box - pad * 2) / logo.width, (box - pad * 2) / logo.height);
        P.image(logo, M + (box - logo.width * k) / 2, 16 + (box - logo.height * k) / 2, logo.width * k, logo.height * k);
        tx = M + box + 14;
      }
      const tw = 330 - (tx - M);
      let ns = 16;
      while (ns > 12 && P.textWidth(titulo, ns, true) > tw) ns -= 0.5;
      const nl = P.wrap(titulo, tw, ns, true).slice(0, 2);
      const ny = nl.length > 1 ? 34 : 40;
      nl.forEach((t, i) => P.text(tx, ny + i * (ns + 2), t, { size: ns, bold: true, color: '#ffffff' }));
      const info = [clinic.rut ? `RUT ${clinic.rut}` : '', clinic.telefono, clinic.direccion].filter(Boolean);
      P.wrap(info.join('  ·  '), tw, 9).slice(0, nl.length > 1 ? 1 : 2)
        .forEach((t, i) => P.text(tx, ny + (nl.length - 1) * (ns + 2) + 18 + i * 12, t, { size: 9, color: C.soft }));
      P.text(R, 40, 'LISTA DE PRECIOS', { size: 15, bold: true, color: '#ffffff', align: 'right' });
      P.text(R, 60, `Vigente al ${fecha}`, { size: 10, bold: true, color: C.soft, align: 'right' });
      P.text(R, 76, 'Valores con IVA incluido', { size: 8.5, color: C.soft, align: 'right' });
      y = 126;
    }
    const ensure = (h) => { if (y + h > H - 64) header(false); };
    function section(t) {
      ensure(48);
      y += 6;
      P.rect(M, y, R - M, 24, { fill: C.olive });
      P.text(M + 10, y + 16, t.toUpperCase(), { size: 10.5, bold: true, color: '#ffffff' });
      y += 32;
    }
    function sub(t) { ensure(34); P.text(M, y + 10, t, { size: 10, bold: true, color: C.olive }); y += 16; P.line(M, y, R, y, { color: C.olive, width: 0.8 }); y += 4; }
    let zebra = 0;
    function row(name, price, details = []) {
      const pw = Math.max(70, P.textWidth(price, 10, true) + 6);
      const nameL = P.wrap(name, R - M - pw - 24, 10, true);
      const detL = details.filter(Boolean).flatMap((d) => P.wrap(d, R - M - pw - 24, 8));
      const h = 8 + nameL.length * 13 + detL.length * 10.5 + 3;
      ensure(h);
      if (zebra++ % 2) P.rect(M, y, R - M, h, { fill: C.zebra });
      let yy = y + 14;
      nameL.forEach((t) => { P.text(M + 8, yy, t, { size: 10, bold: true, color: C.text }); yy += 13; });
      detL.forEach((t) => { P.text(M + 8, yy - 1, t, { size: 8, color: C.muted }); yy += 10.5; });
      P.text(R - 8, y + 14, price, { size: 10, bold: true, align: 'right', color: C.text });
      y += h;
    }
    function note(t) { P.wrap(t, R - M, 8.5).forEach((l) => { ensure(12); P.text(M, y + 8, l, { size: 8.5, color: C.muted }); y += 11; }); y += 4; }

    header(true);

    // 1. Servicios
    const svcs = activeServices();
    if (svcs.length) {
      section('Servicios');
      let cat = null;
      svcs.forEach((s) => {
        if (s.categoria !== cat) { cat = s.categoria; zebra = 0; sub(cat); }
        row(s.nombre, servicePriceLabel(s), [s.incluye ? `Incluye: ${s.incluye}` : '', s.aparte ? `Se cobra aparte: ${s.aparte}` : '']);
      });
    }

    // 2. Descuentos y recargos
    const desc = discountSummaryRows();
    const R2 = state.rules;
    const rec = (R2.horarios || []).map((h) => [h.nombre, h.detalle, h.pct > 0 ? `+${fmtSmart(h.pct)}%` : 'Sin recargo'])
      .concat((R2.zonas || []).map((z) => [z.nombre, z.detalle, `+${clp(z.monto || 0)}`]));
    if (R2.minimo.activo) rec.push(['Cargo mínimo por medicamento aplicado', 'Si el medicamento aplicado tiene un valor menor, se cobra este mínimo.', clp(R2.minimo.monto)]);
    if (desc.length) {
      section('Descuentos');
      zebra = 0;
      desc.forEach((d) => row(d[0], d[2], [d[1]]));
      note('Los descuentos por servicios adicionales aplican solo a los servicios indicados; no aplican a vacunas, antiparasitarios, medicamentos, sedación, eutanasia, fluidoterapia ni recargos.');
    }
    if (rec.length) {
      section('Recargos');
      zebra = 0;
      rec.forEach((d) => row(d[0], d[2], [d[1]]));
    }

    // 3. Productos (inventario)
    const prods = state.catalog.filter((it) => it.tipo !== 'servicio' && it.precio > 0 && !isFreeSupply(it));
    if (prods.length) {
      section('Medicamentos, vacunas y productos');
      const order = ['vacuna', 'antiparasitario', 'medicamento'];
      const cats = [...new Set(prods.map((p) => p.categoria))].sort((a, b) => (order.indexOf(a) + 1 || 99) - (order.indexOf(b) + 1 || 99) || String(a).localeCompare(String(b)));
      const plural = { vacuna: 'Vacunas', antiparasitario: 'Antiparasitarios', medicamento: 'Medicamentos' };
      cats.forEach((c) => {
        zebra = 0;
        sub(plural[c] || (c ? c[0].toUpperCase() + c.slice(1) : 'Otros'));
        prods.filter((p) => p.categoria === c).sort((a, b) => a.nombre.localeCompare(b.nombre, 'es'))
          .forEach((p) => row(p.nombre, priceLabel(p), [p.concTexto && !norm(p.nombre).includes(norm(p.concTexto)) ? p.concTexto : '']));
      });
      note('Medicamentos inyectables: se cobra según la dosis aplicada (mL) o por unidad, según corresponda. Insumos básicos (jeringas, agujas, algodón, gasas, guantes) incluidos en cada servicio.');
    }

    if (!svcs.length && !prods.length) {
      P.text(M, y + 20, 'No hay servicios ni productos cargados.', { size: 11, color: C.muted });
    }

    const n = P.pageCount();
    for (let i = 0; i < n; i++) {
      P.setPage(i);
      P.line(M, H - 46, R, H - 46, { color: C.line, width: 0.6 });
      P.text(M, H - 32, `Precios con IVA incluido, vigentes al ${fecha} y sujetos a cambio · ${titulo}`, { size: 7.5, color: C.muted });
      P.text(R, H - 32, `Página ${i + 1} de ${n}`, { size: 7.5, color: C.muted, align: 'right' });
    }
    return P.output();
  }

  async function downloadPriceList() {
    if (!activeServices().length && !state.catalog.length) { toast('Primero carga tus servicios y tu catálogo'); return; }
    try {
      const blob = priceListPdf();
      const name = `lista_de_precios_${localDay(new Date().toISOString())}.pdf`;
      const how = await VetDocs.save(blob, name, 'Lista de precios');
      if (how === 'downloaded') toast(`⬇ ${name}`);
    } catch (e) { console.error(e); toast('No se pudo generar la lista de precios', 3000); }
  }

  /* ================= STOCK LOCAL ================= */
  // El stock del CSV no se modifica: se descuenta "momentáneamente" lo usado en boletas
  // guardadas (desde la última importación o reinicio) y lo que hay en la boleta en curso.

  function stockSince() { return (state.meta && (state.meta.stockSince || state.meta.fecha)) || ''; }

  let usedCache = null;
  function invalidateStock() { usedCache = null; }

  /** { hist: Map(id→cant), draft: Map(id→cant), total: Map(id→cant) } */
  function usedMaps() {
    if (usedCache) return usedCache;
    const hist = new Map(), draft = new Map(), total = new Map();
    const add = (m, id, q) => { if (id != null && q > 0) m.set(id, round((m.get(id) || 0) + q, 4)); };
    const since = stockSince();
    state.history.forEach((r) => {
      if (since && r.fecha < since) return;
      r.lines.forEach((l) => { add(hist, l.itemId, l.stockUse); add(total, l.itemId, l.stockUse); });
    });
    state.boleta.lines.forEach((l) => {
      const q = lineStockUse(l, l.itemId != null ? state.byId.get(l.itemId) : null);
      add(draft, l.itemId, q); add(total, l.itemId, q);
    });
    usedCache = { hist, draft, total };
    return usedCache;
  }

  /** Stock local efectivo (CSV − usado). null si el ítem no maneja stock. */
  function effStock(item) {
    if (!item || item.tipo === 'servicio' || item.stock == null) return null;
    return round(item.stock - (usedMaps().total.get(item.id) || 0), 4);
  }

  function stockInfo(item) {
    const eff = effStock(item);
    if (eff == null) return '';
    const changed = Math.abs(eff - item.stock) > 1e-9;
    return `<span class="stock-txt">Stock: <b>${esc(fmtSmart(eff, 2))}</b>${changed ? ` <small>(CSV ${esc(fmtSmart(item.stock, 2))})</small>` : ''}</span>`;
  }

  function renderStockLocal() {
    const el = $('#stock-local');
    if (!state.catalog.length) { el.innerHTML = ''; return; }
    const u = usedMaps();
    const nh = u.hist.size, nd = u.draft.size;
    el.innerHTML = `
      <div class="stock-local-box">
        <div><b>Stock local</b> <span class="muted">· descontado desde ${esc(fmtDateTime(stockSince()))}</span></div>
        <div class="muted">${nh || nd
          ? `${nh} ${plural(nh, 'ítem descontado', 'ítems descontados')} por boletas guardadas${nd ? ` · ${nd} en la boleta actual` : ''}. Se reinicia al importar un CSV actualizado.`
          : 'Aún no hay descuentos de stock. Al guardar boletas se irá descontando aquí.'}</div>
        ${nh ? '<button type="button" class="link-btn" id="btn-stock-reset">Reiniciar descuentos (ya actualicé el stock real)</button>' : ''}
      </div>`;
  }

  /* ================= FINALIZAR BOLETA ================= */
  let lastRecord = null;

  async function finalizeBoleta() {
    if (!state.boleta.lines.length) { toast('Agrega al menos un ítem'); return; }
    const rec = draftRecord();
    rec.id = uid();
    rec.numero = Math.max(state.settings.nextNum || 1, ...state.history.map((r) => (r.numero || 0) + 1));
    state.settings.nextNum = rec.numero + 1;
    state.history.unshift(rec);
    await saveHistory();

    // Nueva atención: boleta vacía y peso en blanco (la especie se mantiene)
    state.boleta = newBoleta();
    state.settings.peso = '';
    invalidateStock();
    saveDraft(true);
    recomputeRounded();
    renderPatientBar(); renderResults(); renderCalcPanel(); renderBoleta();

    lastRecord = rec;
    $('#done-title').textContent = `Boleta N° ${fmtNum(rec.numero)} guardada`;
    $('#done-msg').textContent = `Total ${clp(rec.total)} · ${rec.lines.length} ${plural(rec.lines.length, 'ítem', 'ítems')}`
      + (() => {
        const ajs = recAjustes(rec);
        const neg = ajs.filter((a) => a.monto < 0).reduce((t, a) => t - a.monto, 0);
        const pos = ajs.filter((a) => a.monto > 0).reduce((t, a) => t + a.monto, 0);
        return `${neg ? ` · descuentos ${clp(neg)}` : ''}${pos ? ` · recargos ${clp(pos)}` : ''}`;
      })() + '. El stock se descontó en la app.';
    $('#dlg-done').showModal();
  }

  /* ================= HISTORIAL ================= */
  const histOpen = new Set();

  function localDay(iso) {
    const d = new Date(iso);
    return isNaN(d) ? '' : `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  }

  function filteredHistory() {
    const q = norm($('#hist-search').value);
    const from = $('#hist-from').value, to = $('#hist-to').value;
    return state.history.filter((r) => {
      const day = localDay(r.fecha);
      if (from && day < from) return false;
      if (to && day > to) return false;
      if (!q) return true;
      const h = r.header || {};
      const hay = norm([fmtNum(r.numero), h.paciente, h.tutor, h.notas, ...r.lines.map((l) => l.nombre)].join(' '));
      return hay.includes(q);
    });
  }

  function renderHistory() {
    const list = filteredHistory();
    const all = state.history.length;
    $('#hist-count').textContent = all ? (list.length === all ? `${all}` : `${list.length} / ${all}`) : '';
    const tot = list.reduce((s, r) => s + (r.total || 0), 0);
    const desc = list.reduce((s, r) => s + recAjustes(r).filter((a) => a.monto < 0).reduce((t, a) => t - a.monto, 0), 0);
    $('#hist-stats').innerHTML = all ? `
      <div><b>${list.length}</b><span>${plural(list.length, 'boleta', 'boletas')}</span></div>
      <div><b>${clp(tot)}</b><span>Total cobrado</span></div>
      <div><b>${clp(desc)}</b><span>Descuentos</span></div>` : '';
    $('#btn-xlsx').disabled = !list.length;

    const ul = $('#hist-list');
    if (!all) {
      ul.innerHTML = '<li class="card empty"><p><strong>Aún no hay boletas guardadas.</strong></p><p class="muted">En la pestaña Boleta, toca “Finalizar y guardar” para registrarlas aquí.</p></li>';
      return;
    }
    if (!list.length) { ul.innerHTML = '<li class="card empty muted">Ninguna boleta coincide con el filtro.</li>'; return; }

    ul.innerHTML = list.map((r) => {
      const h = r.header || {};
      const who = [h.paciente, h.tutor ? `Tutor: ${h.tutor}` : ''].filter(Boolean).join(' · ') || 'Sin datos de paciente';
      const lines = r.lines.map((l) => `
        <div class="hl-row">
          <div><b>${esc(l.nombre)}</b><small>${esc(cobroText(l))}${l.stockUse > 0 ? ` · stock −${esc(fmtSmart(l.stockUse, 2))}` : ''}</small></div>
          <span>${l.disc ? `<s class="muted">${clp(recLineAmount(l))}</s> ` : ''}${clp(recLineNet(l))}</span>
        </div>`).join('');
      return `
        <li class="card hist-item" data-id="${esc(r.id)}">
          <details${histOpen.has(r.id) ? ' open' : ''}>
            <summary>
              <div class="hist-top">
                <span class="hist-num">N° ${fmtNum(r.numero)}</span>
                <span class="hist-total">${clp(r.total)}</span>
              </div>
              <div class="hist-sub">${esc(fmtDateTime(r.fecha))} · ${esc(who)}</div>
              <div class="hist-sub">${r.lines.length} ${plural(r.lines.length, 'ítem', 'ítems')}${h.especie ? ` · ${esc(h.especie)}` : ''}${h.peso ? ` ${esc(h.peso)} kg` : ''}${recAjustes(r).length ? ` · <span class="disc-tag">${recAjustes(r).length} ${plural(recAjustes(r).length, 'ajuste', 'ajustes')}</span>` : ''}</div>
            </summary>
            <div class="hist-body">
              ${lines}
              ${recAjustes(r).length ? `
                <div class="hl-row muted"><div>Subtotal</div><span>${clp(r.subtotal)}</span></div>
                ${recAjustes(r).map((a) => `<div class="hl-row ${a.monto < 0 ? 'disc' : 'rec'}"><div>${esc(a.nombre)}</div><span>${fmtAj(a.monto)}</span></div>`).join('')}` : ''}
              <div class="hl-row total"><div>Total</div><span>${clp(r.total)}</span></div>
              ${h.notas ? `<p class="muted hist-notes">📝 ${esc(h.notas)}</p>` : ''}
              <div class="hist-actions">
                <button type="button" class="btn outline" data-hact="pdf">⬇ PDF</button>
                <button type="button" class="btn outline" data-hact="copy">📋 Copiar</button>
                <button type="button" class="btn danger-outline" data-hact="del">🗑 Eliminar</button>
              </div>
            </div>
          </details>
        </li>`;
    }).join('');
  }

  async function deleteRecord(id) {
    const r = state.history.find((x) => x.id === id);
    if (!r) return;
    const since = stockSince();
    const n = (!since || r.fecha >= since) ? r.lines.filter((l) => l.stockUse > 0).length : 0;
    const ok = await confirmDialog(`¿Eliminar la boleta N° ${fmtNum(r.numero)}?`,
      `${fmtDateTime(r.fecha)} · ${clp(r.total)}. ${n ? `Se devolverá al stock local lo descontado (${n} ${plural(n, 'ítem', 'ítems')}). ` : ''}Esta acción no se puede deshacer.`,
      'Sí, eliminar');
    if (!ok) return;
    state.history = state.history.filter((x) => x.id !== id);
    histOpen.delete(id);
    await saveHistory();
    invalidateStock();
    renderHistory();
    toast(`Boleta N° ${fmtNum(r.numero)} eliminada`);
  }

  /* ================= LOGO ================= */
  let logoPdfCache = null;
  function logoForPdf() {
    const L = state.logo;
    if (!L || !L.dataUrl) return null;
    if (logoPdfCache && logoPdfCache.src === L.dataUrl) return logoPdfCache.img;
    const b64 = L.dataUrl.split(',')[1] || '';
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const img = { bytes, width: L.width, height: L.height };
    logoPdfCache = { src: L.dataUrl, img };
    return img;
  }

  /** Lee un JPG/PNG, lo achica (máx. 360 px) y lo guarda como JPEG con fondo blanco. */
  async function handleLogoFile(file) {
    if (!file) return;
    if (!/^image\/(png|jpe?g)$/i.test(file.type) && !/\.(png|jpe?g)$/i.test(file.name)) {
      toast('Usa una imagen JPG o PNG', 3000); return;
    }
    const url = URL.createObjectURL(file);
    try {
      const im = await new Promise((resolve, reject) => {
        const i = new Image();
        i.onload = () => resolve(i);
        i.onerror = () => reject(new Error('No se pudo leer la imagen'));
        i.src = url;
      });
      const MAX = 360;
      const k = Math.min(1, MAX / Math.max(im.naturalWidth, im.naturalHeight));
      const w = Math.max(1, Math.round(im.naturalWidth * k)), h = Math.max(1, Math.round(im.naturalHeight * k));
      const cv = document.createElement('canvas');
      cv.width = w; cv.height = h;
      const ctx = cv.getContext('2d');
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, w, h);
      ctx.drawImage(im, 0, 0, w, h);
      state.logo = { dataUrl: cv.toDataURL('image/jpeg', 0.9), width: w, height: h };
      await Store.set('logo', state.logo);
      logoChanged();
      toast('Logo guardado ✔ Aparecerá en los PDF');
    } catch (e) {
      console.error(e); toast('No se pudo cargar el logo', 3000);
    } finally {
      URL.revokeObjectURL(url);
      $('#logo-input').value = '';
    }
  }

  function renderLogo() {
    const has = !!(state.logo && state.logo.dataUrl);
    $('#logo-preview').innerHTML = has
      ? `<img src="${esc(state.logo.dataUrl)}" alt="Logo de la clínica">`
      : '<span class="muted">Sin logo</span>';
    $('#btn-logo-remove').classList.toggle('hidden', !has);
    $('#logo-btn-text').textContent = has ? 'Cambiar logo' : 'Subir logo (JPG o PNG)';
  }
  function logoChanged() { renderLogo(); renderStorage(); }

  /* ================= PDF ================= */
  function safeName(s) {
    return norm(s).replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 30);
  }

  function recordPdf(rec) {
    const P = VetDocs.pdf();
    const M = 40, W = P.W, R = W - M, H = P.H;
    const C = { dark: '#26321f', olive: '#4f5e35', cream: '#f4f0e6', zebra: '#faf8f2', line: '#ddd5c3', muted: '#6d6b5c', text: '#2a2b22', soft: '#d9d4c3' };
    const clinic = state.settings.clinic || {};
    const titulo = clinic.nombre || 'Atención veterinaria';
    const isQuote = rec.numero == null;
    const h = rec.header || {};
    let y = 0;

    const fit = (txt, maxW, size, bold) => {
      const ls = P.wrap(txt || '—', maxW, size, bold);
      if (ls.length <= 1) return ls[0] || '—';
      let t = ls[0];
      while (t.length > 1 && P.textWidth(t + '…', size, bold) > maxW) t = t.slice(0, -1);
      return t + '…';
    };

    // El N° correlativo es interno (historial / Excel): no se imprime para el tutor.
    const logo = logoForPdf();
    const fecha = new Date(rec.fecha);
    const fechaTxt = isNaN(fecha) ? '' : `${pad2(fecha.getDate())}-${pad2(fecha.getMonth() + 1)}-${fecha.getFullYear()}`;
    const horaTxt = isNaN(fecha) ? '' : `${pad2(fecha.getHours())}:${pad2(fecha.getMinutes())} hrs`;

    function pageHeader(first) {
      P.addPage();
      if (first) {
        P.rect(0, 0, W, 100, { fill: C.dark });
        P.rect(0, 100, W, 3, { fill: C.olive });
        let tx = M;
        if (logo) {
          const box = 68, pad = 5;
          P.rrect(M, 16, box, box, 10, { fill: '#ffffff' });
          const k = Math.min((box - pad * 2) / logo.width, (box - pad * 2) / logo.height);
          const iw = logo.width * k, ih = logo.height * k;
          P.image(logo, M + (box - iw) / 2, 16 + (box - ih) / 2, iw, ih);
          tx = M + box + 14;
        }
        const tw = 330 - (tx - M);
        // Nombre: achica la letra (16 → 12) y, si aún no cabe, usa dos líneas
        let ns = 16;
        while (ns > 12 && P.textWidth(titulo, ns, true) > tw) ns -= 0.5;
        let nameLines = P.wrap(titulo, tw, ns, true);
        if (nameLines.length > 2) nameLines = [nameLines[0], fit(nameLines.slice(1).join(' '), tw, ns, true)];
        const ny = nameLines.length > 1 ? 34 : 40;
        nameLines.forEach((t, i) => P.text(tx, ny + i * (ns + 2), t, { size: ns, bold: true, color: '#ffffff' }));
        const iy = ny + (nameLines.length - 1) * (ns + 2) + 18;
        const info = [clinic.rut ? `RUT ${clinic.rut}` : '', clinic.telefono, clinic.direccion].filter(Boolean);
        P.wrap(info.join('  ·  '), tw, 9).slice(0, nameLines.length > 1 ? 1 : 2).forEach((t, i) => P.text(tx, iy + i * 12, t, { size: 9, color: C.soft }));
        P.text(R, 36, isQuote ? 'COTIZACIÓN' : 'COMPROBANTE DE ATENCIÓN', { size: 10, bold: true, color: '#e9e4d2', align: 'right' });
        if (isQuote) {
          P.text(R, 60, 'Sin número', { size: 19, bold: true, color: '#ffffff', align: 'right' });
          P.text(R, 79, fmtDateTime(rec.fecha), { size: 9, color: C.soft, align: 'right' });
        } else {
          P.text(R, 60, fechaTxt, { size: 19, bold: true, color: '#ffffff', align: 'right' });
          P.text(R, 79, horaTxt, { size: 10, bold: true, color: C.soft, align: 'right' });
        }
        y = 124;
      } else {
        P.rect(0, 0, W, 44, { fill: C.dark });
        P.text(M, 27, fit(titulo, 330, 10, true), { size: 10, bold: true, color: '#ffffff' });
        P.text(R, 27, `${isQuote ? 'Cotización' : 'Comprobante'} ${fmtDateTime(rec.fecha)} (continuación)`, { size: 9, color: C.soft, align: 'right' });
        y = 68;
      }
    }

    const cols = { cant: 392, unit: 472, sub: R - 8, descW: 262 };
    function tableHead() {
      P.rect(M, y, R - M, 22, { fill: C.olive });
      const o = { size: 8.5, bold: true, color: '#ffffff' };
      P.text(M + 8, y + 14.5, 'DESCRIPCIÓN', o);
      P.text(cols.cant, y + 14.5, 'CANT.', { ...o, align: 'right' });
      P.text(cols.unit, y + 14.5, 'P. UNITARIO', { ...o, align: 'right' });
      P.text(cols.sub, y + 14.5, 'SUBTOTAL', { ...o, align: 'right' });
      y += 22;
    }

    pageHeader(true);

    // Datos del paciente
    P.rect(M, y, R - M, 54, { fill: C.cream });
    const cell = (x, w, label, val) => {
      P.text(x, y + 19, label, { size: 7.5, bold: true, color: C.muted });
      P.text(x, y + 36, fit(val, w, 11, true), { size: 11, bold: true, color: C.text });
    };
    cell(M + 12, 160, 'PACIENTE', h.paciente);
    cell(M + 190, 140, 'ESPECIE / PESO', [h.especie, h.peso ? `${h.peso} kg` : ''].filter(Boolean).join(' · '));
    cell(M + 345, R - M - 357, 'TUTOR', h.tutor);
    y += 72;

    tableHead();
    const visibles = rec.lines.filter((l) => !l.oculto);   // los ocultos al tutor no salen en el PDF
    if (!visibles.length) {
      P.text(M + 8, y + 18, '(sin ítems)', { size: 10, color: C.muted });
      y += 28;
    }
    visibles.forEach((l, i) => {
      const nameL = P.wrap(l.nombre, cols.descW, 10, true);
      const det = [];
      if (l.aplicacion) det.push(l.aplicacion + (l.dosisInfo ? ` · ${l.dosisInfo}` : ''));
      if (l.consumo) det.push(l.consumo);
      if (l.svc && l.svc.incluye) det.push(`Incluye: ${l.svc.incluye}`);
      if (l.incluido) det.push('Incluido en el servicio (no se cobra)');
      const amt = recLineAmount(l);
      if (!l.incluido && amt > lineSubtotal(l)) det.push('Cargo mínimo por medicamento aplicado');
      if (l.disc) det.push(`Descuento servicios adicionales: -${clp(l.disc)} (queda ${clp(amt - l.disc)})`);
      const detL = det.flatMap((t) => P.wrap(t, cols.descW, 8));
      const rowH = 12 + nameL.length * 13 + detL.length * 10.5 + 2;
      if (y + rowH > H - 110) { pageHeader(false); tableHead(); }
      if (i % 2 === 1) P.rect(M, y, R - M, rowH, { fill: C.zebra });
      let yy = y + 17;
      nameL.forEach((t) => { P.text(M + 8, yy, t, { size: 10, bold: true, color: C.text }); yy += 13; });
      detL.forEach((t) => { P.text(M + 8, yy - 1, t, { size: 8, color: C.muted }); yy += 10.5; });
      P.text(cols.cant, y + 17, fmtCobroQty(l.cantidad, l.unidad), { size: 10, align: 'right', color: C.text });
      const cotizar = l.aCotizar && !l.precio;
      P.text(cols.unit, y + 17, cotizar ? 'A cotizar' : l.incluido ? 'Incluido' : clp(l.precio) + (l.unidad === 'mL' ? '/mL' : ''), { size: 10, align: 'right', color: C.text });
      P.text(cols.sub, y + 17, cotizar ? 'A cotizar' : l.incluido ? 'Incluido' : clp(amt), { size: 10, bold: true, align: 'right', color: C.text });
      y += rowH;
      P.line(M, y, R, y, { color: C.line, width: 0.5 });
    });

    // Totales
    const ajs = recAjustes(rec);
    const tx = 300;
    const ajRows = ajs.map((a) => ({ a, lines: P.wrap(a.nombre, R - tx - 80, 9.5) }));
    const needed = (ajs.length ? 17 + ajRows.reduce((s2, r) => s2 + r.lines.length * 12 + 5, 0) : 0) + 60 + (h.notas ? 60 : 0);
    if (y + needed > H - 70) pageHeader(false);
    y += 18;
    if (ajs.length) {
      P.text(tx, y, 'Subtotal', { size: 10, color: C.muted });
      P.text(R - 10, y, clp(rec.subtotal), { size: 10, align: 'right', color: C.text });
      y += 17;
      ajRows.forEach(({ a, lines }) => {
        lines.forEach((t, k) => P.text(tx, y + k * 12, t, { size: 9.5, color: C.muted }));
        P.text(R - 10, y, `${a.monto < 0 ? '-' : '+'}${clp(Math.abs(a.monto))}`, { size: 10, align: 'right', color: a.monto < 0 ? '#a5402d' : C.text });
        y += lines.length * 12 + 5;
      });
      y += 2;
    }
    P.rect(tx - 12, y, R - tx + 12, 32, { fill: C.dark });
    P.text(tx, y + 20.5, 'TOTAL', { size: 11, bold: true, color: '#e9e4d2' });
    P.text(R - 10, y + 21.5, clp(rec.total), { size: 16, bold: true, color: '#ffffff', align: 'right' });
    y += 52;

    if (h.notas) {
      P.text(M, y, 'NOTAS', { size: 7.5, bold: true, color: C.muted });
      y += 13;
      P.wrap(h.notas, R - M, 9.5).forEach((t) => {
        if (y > H - 70) { pageHeader(false); }
        P.text(M, y, t, { size: 9.5, color: C.text }); y += 12.5;
      });
    }

    // Pie de página en todas las páginas
    const n = P.pageCount();
    for (let i = 0; i < n; i++) {
      P.setPage(i);
      P.line(M, H - 46, R, H - 46, { color: C.line, width: 0.6 });
      P.text(M, H - 32, 'Documento no válido como boleta tributaria (SII) · Generado con Dosis PiaVet', { size: 7.5, color: C.muted });
      P.text(R, H - 32, `Página ${i + 1} de ${n}`, { size: 7.5, color: C.muted, align: 'right' });
    }
    return P.output();
  }

  async function downloadPdf(rec) {
    try {
      const blob = recordPdf(rec);
      const pac = safeName(rec.header && rec.header.paciente);
      const d = new Date(rec.fecha);
      const stamp = `${localDay(rec.fecha)}_${pad2(d.getHours())}${pad2(d.getMinutes())}`;
      const name = `${rec.numero != null ? 'boleta' : 'cotizacion'}_${stamp}${pac ? '_' + pac : ''}.pdf`;
      const how = await VetDocs.save(blob, name, 'Comprobante PDF');
      if (how === 'downloaded') toast(`⬇ ${name}`);
    } catch (e) {
      console.error(e);
      toast('No se pudo generar el PDF', 3000);
    }
  }

  /* ================= EXCEL ================= */
  async function exportXlsx(records) {
    const recs = records || state.history;
    const boletas = {
      name: 'Boletas',
      columns: [
        { header: 'N°', width: 7, type: 'int' }, { header: 'Fecha', width: 17, type: 'date' },
        { header: 'Paciente', width: 18 }, { header: 'Especie', width: 9 }, { header: 'Peso (kg)', width: 10, type: 'num' },
        { header: 'Tutor', width: 20 }, { header: 'Ítems', width: 7, type: 'int' },
        { header: 'Subtotal', width: 12, type: 'clp' }, { header: 'Descuentos y abonos', width: 13, type: 'clp' },
        { header: 'Recargos', width: 11, type: 'clp' }, { header: 'Detalle ajustes', width: 40 },
        { header: 'Total', width: 12, type: 'clp' }, { header: 'Notas', width: 34 }
      ],
      rows: recs.map((r) => {
        const h = r.header || {};
        const ajs = recAjustes(r);
        return [r.numero, r.fecha, h.paciente, h.especie, parseNum(h.peso), h.tutor, r.lines.length,
          r.subtotal, ajs.filter((a) => a.monto < 0).reduce((t, a) => t - a.monto, 0), ajs.filter((a) => a.monto > 0).reduce((t, a) => t + a.monto, 0),
          ajs.map((a) => `${a.nombre} ${fmtAj(a.monto)}`).join(' · '), r.total, h.notas];
      })
    };
    const detalle = {
      name: 'Detalle',
      columns: [
        { header: 'N° boleta', width: 9, type: 'int' }, { header: 'Fecha', width: 17, type: 'date' },
        { header: 'Paciente', width: 16 }, { header: 'Código servicio', width: 9 }, { header: 'ID ítem', width: 8, type: 'int' }, { header: 'Ítem', width: 34 },
        { header: 'Categoría', width: 14 }, { header: 'Aplicación', width: 30 }, { header: 'Dosis', width: 24 },
        { header: 'Cantidad cobrada', width: 10, type: 'num' }, { header: 'Unidad', width: 8 },
        { header: 'Precio unitario', width: 13, type: 'clp' }, { header: 'Subtotal', width: 12, type: 'clp' },
        { header: 'Desc. servicios adicionales', width: 12, type: 'clp' }, { header: 'Neto línea', width: 12, type: 'clp' },
        { header: 'Costo lab / externo (interno)', width: 13, type: 'clp' }, { header: 'Stock descontado', width: 11, type: 'num' }
      ],
      rows: recs.flatMap((r) => r.lines.map((l) => [r.numero, r.fecha, (r.header || {}).paciente, l.svc ? l.svc.codigo : '', l.itemId, l.nombre,
        l.svc ? `Servicio · ${l.svc.categoria}` : l.incluido ? `${l.categoria} (incluido${l.incluidoEn ? ` en ${l.incluidoEn}` : ''}${l.oculto ? ', oculto al tutor' : ''})` : l.categoria, (l.aplicacion || '').replace(/^Aplicar /, ''), l.dosisInfo, l.cantidad, l.unidad, l.precio,
        recLineAmount(l), l.disc || 0, recLineNet(l), l.costoLab != null ? l.costoLab : null, l.stockUse || 0]))
    };
    const u = usedMaps();
    const stock = {
      name: 'Stock',
      columns: [
        { header: 'ID', width: 7, type: 'int' }, { header: 'Nombre', width: 36 }, { header: 'Categoría', width: 15 },
        { header: 'Unidad cobro', width: 12 }, { header: 'Stock CSV', width: 10, type: 'num' },
        { header: 'Descontado (boletas)', width: 12, type: 'num' }, { header: 'En boleta actual', width: 11, type: 'num' },
        { header: 'Stock local', width: 11, type: 'num' }
      ],
      rows: state.catalog.filter((it) => it.tipo !== 'servicio' && (it.stock != null || u.total.has(it.id)))
        .map((it) => [it.id, it.nombre, it.categoria, it.cobro, it.stock, u.hist.get(it.id) || 0, u.draft.get(it.id) || 0,
          it.stock != null ? effStock(it) : null])
    };
    const blob = VetDocs.xlsx([boletas, detalle, stock]);
    const name = `dosis_piavet_historial_${localDay(new Date().toISOString())}.xlsx`;
    try {
      const how = await VetDocs.save(blob, name, 'Historial Excel');
      if (how === 'downloaded') toast(`⬇ ${name} · ${recs.length} ${plural(recs.length, 'boleta', 'boletas')}`, 3000);
    } catch (e) {
      console.error(e); toast('No se pudo exportar el Excel', 3000);
    }
  }

  /* ================= RESPALDO / RESTAURACIÓN ================= */
  const BACKUP_KEYS = ['catalog', 'meta', 'draft', 'settings', 'history', 'logo', 'services', 'rules'];

  async function backupData() {
    const now = new Date();
    const payload = {
      app: 'vetdosis', formato: 1, version: APP_VERSION, fecha: now.toISOString(),
      data: {
        catalog: state.catalog, meta: state.meta, draft: state.boleta,
        settings: { ...state.settings, lastBackup: now.toISOString() }, history: state.history, logo: state.logo,
        services: servicesLocal() ? { items: state.services, meta: state.servMeta } : null,
        rules: state.rules
      }
    };
    const blob = new Blob([JSON.stringify(payload)], { type: 'application/json' });
    const name = `dosis_piavet_respaldo_${localDay(now.toISOString())}_${pad2(now.getHours())}${pad2(now.getMinutes())}.json`;
    try {
      const how = await VetDocs.save(blob, name, 'Respaldo de datos');
      if (how === 'cancelled') return;
      state.settings.lastBackup = now.toISOString();
      saveDraft(true);
      renderBackupInfo();
      if (how === 'downloaded') toast(`⬇ ${name}`, 3000);
    } catch (e) {
      console.error(e); toast('No se pudo crear el respaldo', 3000);
    }
  }

  function renderBackupInfo() {
    const el = $('#backup-info');
    if (!el) return;
    const lb = state.settings.lastBackup;
    el.textContent = lb ? `Último respaldo: ${fmtDateTime(lb)}` : 'Aún no has hecho un respaldo en este teléfono.';
  }

  async function restoreData(file) {
    if (!file) return;
    let payload;
    try {
      payload = JSON.parse(await file.text());
    } catch (e) {
      toast('El archivo no es un respaldo válido', 3500); return;
    } finally { $('#restore-input').value = ''; }
    if (!payload || payload.app !== 'vetdosis' || !payload.data || typeof payload.data !== 'object') {
      toast('El archivo no es un respaldo de esta app', 3500); return;
    }
    const d = payload.data;
    const nCat = Array.isArray(d.catalog) ? d.catalog.length : 0;
    const nHist = Array.isArray(d.history) ? d.history.length : 0;
    const ok = await confirmDialog('¿Restaurar este respaldo?',
      `Respaldo del ${fmtDateTime(payload.fecha)}: ${nCat} ítems de catálogo y ${nHist} ${plural(nHist, 'boleta', 'boletas')}${d.logo ? ', con logo' : ''}. Se REEMPLAZARÁN todos los datos actuales de este teléfono.`,
      'Sí, restaurar');
    if (!ok) return;
    try {
      clearTimeout(saveTimer);
      for (const k of BACKUP_KEYS) {
        if (d[k] != null) await Store.set(k, d[k]); else await Store.del(k);
      }
      toast('Respaldo restaurado ✔ Recargando…', 2000);
      setTimeout(() => location.reload(), 900);
    } catch (e) {
      console.error(e); toast('No se pudo restaurar el respaldo', 3500);
    }
  }

  /* ================= ALMACENAMIENTO ================= */
  function jsonBytes(v) {
    try { return new Blob([JSON.stringify(v == null ? null : v)]).size; } catch (e) { return 0; }
  }

  async function cacheUsage() {
    if (typeof caches === 'undefined') return null;
    let bytes = 0, files = 0;
    const names = await caches.keys();
    for (const name of names) {
      const c = await caches.open(name);
      for (const req of await c.keys()) {
        const res = await c.match(req);
        if (res) { bytes += (await res.clone().blob()).size; files++; }
      }
    }
    return { bytes, files, names };
  }

  let storageBusy = false;
  async function renderStorage() {
    const el = $('#storage-info');
    if (storageBusy) return;
    storageBusy = true;
    try {
      const rows = [
        ['Catálogo', jsonBytes(state.catalog) + jsonBytes(state.meta), `${state.catalog.length} ítems`],
        ['Historial de boletas', jsonBytes(state.history), `${state.history.length} ${plural(state.history.length, 'boleta', 'boletas')}`],
        ['Boleta en curso', jsonBytes(state.boleta), `${state.boleta.lines.length} ítems`],
        ['Servicios', servicesLocal() ? jsonBytes(state.services) : 0,
          `${state.services.length} servicios`],
        ['Ajustes', jsonBytes(state.settings), ''],
        ['Logo', state.logo ? jsonBytes(state.logo) : 0, state.logo ? `${state.logo.width}×${state.logo.height} px` : 'sin logo']
      ];
      const data = rows.reduce((s, r) => s + r[1], 0);
      let ls = 0;
      try { Object.keys(localStorage).forEach((k) => { if (k.startsWith('vetdosis:')) ls += (k.length + (localStorage.getItem(k) || '').length) * 2; }); } catch (e) { /* ignorar */ }
      let cache = null;
      try { cache = await cacheUsage(); } catch (e) { cache = null; }
      let est = null, persisted = null;
      try { if (navigator.storage && navigator.storage.estimate) est = await navigator.storage.estimate(); } catch (e) { est = null; }
      try { if (navigator.storage && navigator.storage.persisted) persisted = await navigator.storage.persisted(); } catch (e) { persisted = null; }

      const pct = est && est.quota ? Math.min(100, (est.usage / est.quota) * 100) : null;
      el.innerHTML = `
        ${est ? `
          <div class="usage-head"><b>${fmtBytes(est.usage)}</b> usados <span class="muted">de ${fmtBytes(est.quota)} disponibles</span></div>
          <div class="usage-bar"><span style="width:${Math.max(pct, 0.8).toFixed(2)}%"></span></div>
          <p class="muted usage-note">${pct < 0.01 ? '<0.01' : round(pct, 2)}% del espacio que el navegador permite a esta app.</p>` : ''}
        <ul class="info-list">
          ${rows.map((r) => `<li><span>${r[0]} ${r[2] ? `<small class="muted">· ${r[2]}</small>` : ''}</span><span>${fmtBytes(r[1])}</span></li>`).join('')}
          <li><span><b>Base de datos (IndexedDB)</b></span><span><b>${fmtBytes(data)}</b></span></li>
          <li><span>Respaldo espejo (localStorage)</span><span>${fmtBytes(ls)}</span></li>
          <li><span>Caché offline (archivos de la app) ${cache ? `<small class="muted">· ${cache.files} archivos</small>` : ''}</span><span>${cache ? fmtBytes(cache.bytes) : 'No disponible'}</span></li>
          ${persisted != null ? `<li><span>Protegido contra borrado automático</span><span>${persisted ? 'Sí' : 'No'}</span></li>` : ''}
        </ul>`;
    } finally { storageBusy = false; }
  }

  let suppressUpdateToast = false;
  async function clearOfflineCache() {
    const ok = await confirmDialog('¿Borrar caché offline?',
      navigator.onLine
        ? 'Se borrarán los archivos de la app guardados para funcionar sin internet y se descargarán de nuevo ahora. Tus datos (catálogo, boletas e historial) NO se borran.'
        : 'Estás sin conexión: la app no podrá abrirse sin internet hasta que vuelvas a conectarte. Tus datos (catálogo, boletas e historial) NO se borran.',
      'Borrar caché');
    if (!ok) return;
    try {
      if (typeof caches !== 'undefined') for (const k of await caches.keys()) await caches.delete(k);
      if (navigator.onLine && 'serviceWorker' in navigator && location.protocol !== 'file:') {
        suppressUpdateToast = true;
        const reg = await navigator.serviceWorker.getRegistration();
        if (reg) await reg.unregister();
        await navigator.serviceWorker.register('./sw.js');
        toast('Caché borrada y descargada de nuevo ✔', 3000);
        setTimeout(renderStorage, 2500);
      } else toast('Caché borrada. Conéctate a internet para volver a guardarla.', 3500);
    } catch (e) {
      console.error(e); toast('No se pudo borrar la caché', 3000);
    }
    renderStorage();
  }

  /* ================= ELIMINAR BASE DE DATOS ================= */
  function openWipe() {
    $('#wipe-form').reset();
    $('#wipe-hist-n').textContent = `(${state.history.length})`;
    $('#wipe-ok').disabled = true;
    $('#dlg-wipe').showModal();
  }

  async function doWipe(opts) {
    clearTimeout(saveTimer);
    const all = opts.catalog && opts.history && opts.draft && opts.settings;
    const theme = state.settings.theme;
    if (all) await Store.wipeAll();
    if (opts.catalog) {
      if (!all) { await Store.del('catalog'); await Store.del('meta'); await Store.del('services'); }
      state.catalog = []; state.byId = new Map(); state.meta = null; state.calc.itemId = null;
      await loadServices();
    }
    if (opts.history) { if (!all) await Store.del('history'); state.history = []; histOpen.clear(); }
    if (opts.draft) { if (!all) await Store.del('draft'); state.boleta = newBoleta(); }
    if (opts.settings) {
      if (!all) { await Store.del('settings'); await Store.del('logo'); await Store.del('rules'); }
      state.logo = null;
      state.rules = mergeRules(null);
      state.settings = { especie: 'perro', peso: '', theme, nextNum: 1, clinic: { nombre: '', rut: '', telefono: '', direccion: '' } };
    }
    invalidateStock();
    if (!opts.draft) saveDraft(true);
    applyTheme();
    renderPatientBar(); renderResults(); renderCalcPanel(); renderBoleta(); renderCatalogView();
    const what = [opts.catalog && 'catálogo', opts.history && 'historial', opts.draft && 'boleta en curso', opts.settings && 'ajustes'].filter(Boolean);
    toast(`Eliminado: ${what.join(', ')}`, 3000);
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
          <div><b>${activeServices().length}</b><span>Servicios</span></div>
        </div>`;
    }
    const w = (m && m.warnings) || [];
    $('#import-warnings').innerHTML = w.length ? `
      <details class="warn-box"><summary>⚠ ${w.length} ${plural(w.length, 'observación', 'observaciones')} en la última importación</summary>
        <ul>${w.slice(0, 50).map((x) => `<li>${esc(x)}</li>`).join('')}</ul></details>` : '';
    renderStockLocal();
    renderServicesCard();
    renderCatList();
    renderClinic();
    renderLogo();
    renderAppInfo();
    renderStorage();
    renderBackupInfo();
  }

  function renderClinic() {
    const c = state.settings.clinic || {};
    $$('[data-clinic]').forEach((el) => { if (document.activeElement !== el) el.value = c[el.dataset.clinic] || ''; });
  }

  function renderCatList() {
    const q = norm($('#cat-search').value);
    const list = state.catalog.filter((it) => !q || norm(it.nombre).includes(q) || norm(it.categoria).includes(q));
    $('#cat-count').textContent = state.catalog.length ? `${list.length} / ${state.catalog.length}` : '';
    $('#prod-empty').classList.toggle('hidden', state.catalog.length > 0);
    $('#cat-list').innerHTML = list.map((it) => `
      <li>
        <div class="name">${esc(it.nombre)}</div>
        <div class="meta">${catTag(it)}${it.concTexto ? `<span>${esc(it.concTexto)}</span>` : ''}<span class="price">${esc(priceLabel(it))}</span>
        ${stockInfo(it)}${stockTag(it, effStock(it))}</div>
      </li>`).join('') || '<li class="muted">Sin ítems.</li>';
  }

  let swVersion = '—';
  function renderAppInfo() {
    const standalone = window.matchMedia && matchMedia('(display-mode: standalone)').matches;
    $('#app-info').innerHTML = `
      <li><span>Versión app</span><span>${APP_VERSION}</span></li>
      <li><span>Desarrollado por</span><span>dsibma</span></li>
      ${IS_NATIVE ? '' : `<li><span>Caché offline</span><span>${esc(swVersion)}</span></li>`}
      <li><span>Almacenamiento</span><span>${esc(Store.mode())}</span></li>
      <li><span>Modo</span><span>${IS_NATIVE ? 'App Android (APK)' : standalone ? 'Instalada (pantalla de inicio)' : 'Navegador'}</span></li>
      ${IS_NATIVE ? '' : `<li><span>Conexión</span><span>${navigator.onLine ? 'En línea' : 'Sin conexión (funciona igual)'}</span></li>`}`;
  }

  async function handleCsvFile(file) {
    if (!file) return;
    try {
      const buf = await file.arrayBuffer();
      const text = decodeBytes(buf);
      let { items, warnings, counts, hasIncluye } = buildCatalog(text);
      if (!hasIncluye) {   // CSV sin las columnas nuevas: se conserva lo configurado en este teléfono
        const prev = new Map(state.catalog.map((it) => [it.id, it]));
        items.forEach((it) => { const o = prev.get(it.id); if (o) { it.incluidoEn = o.incluidoEn || []; it.mostrar = o.mostrar != null ? o.mostrar : null; } });
      }
      const meta = { fecha: new Date().toISOString(), archivo: file.name, counts, total: items.length, warnings };
      // ¿Mantener los descuentos de stock locales o empezar desde el stock del nuevo CSV?
      const pend = usedMaps().hist.size;
      let reset = true;
      if (pend) {
        reset = await confirmDialog('¿Reiniciar descuentos de stock?',
          `Hay ${pend} ${plural(pend, 'ítem', 'ítems')} con stock descontado por boletas guardadas en la app. Si este CSV ya incluye esas ventas (stock real actualizado), reinicia. Si es el mismo CSV de antes, mantén los descuentos.`,
          'Sí, reiniciar', 'No, mantener', false);
      }
      meta.stockSince = reset ? meta.fecha : stockSince();
      // Los servicios del CSV de productos ya no se usan: el único catálogo de servicios es servicios.csv
      const ignored = items.filter((it) => it.tipo === 'servicio').length;
      items = items.filter((it) => it.tipo !== 'servicio');
      if (ignored) {
        meta.warnings = [...(meta.warnings || []), `Se ignoraron ${ignored} servicios del CSV de productos: los servicios se suben aparte con servicios.csv (Catálogo → Servicios).`];
        meta.total = items.length;
      }
      state.catalog = items;
      state.byId = new Map(items.map((it) => [it.id, it]));
      state.meta = meta;
      await Store.set('catalog', items);
      await Store.set('meta', meta);
      invalidateStock();
      if (state.calc.itemId != null && !state.byId.has(state.calc.itemId)) state.calc.itemId = null;
      renderCatalogView();
      renderResults();
      renderCalcPanel();
      const msg = `Catálogo actualizado: ${counts.medicamento} medicamentos, ${counts.vacuna} vacunas, ${counts.antiparasitario} antiparasitarios${counts.insumo ? `, ${counts.insumo} insumos` : ''}${counts.servicio ? ` (${counts.servicio} ${counts.servicio === 1 ? 'servicio ignorado' : 'servicios ignorados'}: se usa servicios.csv)` : ''}`;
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

    // Boleta: descuento
    const disc = () => state.boleta.descuento || (state.boleta.descuento = { tipo: 'pct', valor: 0, motivo: '' });
    const discChanged = () => { renderDiscount(); renderTotals(); renderAdjust(boletaCalc()); saveDraft(); };
    $$('#disc-type .seg-btn').forEach((b) => b.addEventListener('click', () => {
      const d = disc();
      if (d.tipo === b.dataset.disc) return;
      d.tipo = b.dataset.disc; d.valor = 0;
      $('#disc-value').value = '';
      discChanged();
      $('#disc-value').focus();
    }));
    $('#disc-value').addEventListener('input', (e) => {
      const d = disc();
      const clean = e.target.value.replace(d.tipo === 'monto' ? /[^\d.$]/g : /[^\d.,]/g, '');
      if (clean !== e.target.value) e.target.value = clean;
      const v = d.tipo === 'monto' ? parsePrice(clean) : parseNum(clean);
      d.valor = v > 0 ? v : 0;
      discChanged();
    });
    $('#disc-value').addEventListener('change', (e) => {
      const d = disc();
      if (d.tipo === 'pct' && d.valor > 100) { d.valor = 100; toast('El descuento máximo es 100%'); }
      e.target.value = d.valor > 0 ? String(d.valor) : '';
      discChanged();
    });
    $$('#disc-quick .chip').forEach((c) => c.addEventListener('click', () => {
      const d = disc();
      const q = Number(c.dataset.quick);
      d.alcance = undefined; d.preset = undefined;
      if (q === 0) { d.valor = 0; d.motivo = ''; } else { d.tipo = 'pct'; d.valor = q; }
      discChanged();
    }));
    $('#disc-motivo').addEventListener('input', (e) => { disc().motivo = e.target.value; saveDraft(); });

    // Boleta: recargos y descuentos detectados
    $('#adjust-card').addEventListener('click', (e) => {
      const sb = e.target.closest('[data-sug-act]');
      if (sb) { applySuggestion(sb.closest('[data-sug]').dataset.sug, sb.dataset.sugAct === 'yes'); return; }
      const aj = boletaAj();
      const hb = e.target.closest('[data-horario]');
      if (hb) { aj.horario = hb.dataset.horario; saveDraft(); renderBoleta(); return; }
      const zb = e.target.closest('[data-zona]');
      if (zb) { aj.zona = zb.dataset.zona || null; saveDraft(); renderBoleta(); return; }
      const db = e.target.closest('[data-adj-del]');
      if (db) {
        if (db.dataset.adjDel === 'combo') { aj.combo = false; const T = boletaCalc(); if (T.combo.tier) aj.no[`combo:${T.combo.tier.pct}`] = true; }
        if (db.dataset.adjDel === 'abono') { aj.abono = null; aj.no.abono = true; }
        saveDraft(); renderBoleta();
      }
    });
    $('#disc-presets').addEventListener('click', (e) => {
      const b = e.target.closest('[data-preset]');
      if (!b) return;
      const i = Number(b.dataset.preset);
      const p = state.rules.predefinidos[i];
      const d = disc();
      if (d.preset === i && d.valor > 0) { d.valor = 0; d.motivo = ''; d.alcance = undefined; d.preset = undefined; }
      else Object.assign(d, { tipo: p.tipo === 'monto' ? 'monto' : 'pct', valor: Number(p.valor) || 0, motivo: p.nombre || '', alcance: p.alcance === 'total' ? undefined : p.alcance, preset: i });
      discChanged(); renderBoleta();
    });

    // Boleta: finalizar / PDF
    $('#btn-finalize').addEventListener('click', finalizeBoleta);
    $('#btn-pdf-draft').addEventListener('click', () => {
      if (!state.boleta.lines.length) { toast('La boleta no tiene ítems'); return; }
      downloadPdf(draftRecord());
    });
    $('#done-pdf').addEventListener('click', () => { if (lastRecord) downloadPdf(lastRecord); });
    $('#done-copy').addEventListener('click', async () => {
      if (!lastRecord) return;
      const ok = await copyText(buildSummary(lastRecord));
      toast(ok ? '✔ Resumen copiado' : 'No se pudo copiar automáticamente', 2500);
    });

    // Historial
    ['#hist-search', '#hist-from', '#hist-to'].forEach((sel) => $(sel).addEventListener('input', renderHistory));
    $('#btn-xlsx').addEventListener('click', () => exportXlsx(filteredHistory()));
    $('#hist-list').addEventListener('toggle', (e) => {
      const li = e.target.closest && e.target.closest('li[data-id]');
      if (!li) return;
      if (e.target.open) histOpen.add(li.dataset.id); else histOpen.delete(li.dataset.id);
    }, true);
    $('#hist-list').addEventListener('click', async (e) => {
      const btn = e.target.closest('button[data-hact]');
      if (!btn) return;
      const id = btn.closest('li[data-id]').dataset.id;
      const rec = state.history.find((r) => r.id === id);
      if (!rec) return;
      if (btn.dataset.hact === 'pdf') downloadPdf(rec);
      else if (btn.dataset.hact === 'copy') {
        const ok = await copyText(buildSummary(rec));
        toast(ok ? '✔ Resumen copiado' : 'No se pudo copiar automáticamente', 2500);
      } else if (btn.dataset.hact === 'del') deleteRecord(id);
    });

    // Boleta: líneas
    $('#lines').addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-act]');
      if (!btn) return;
      const li = btn.closest('li[data-uid]');
      const line = state.boleta.lines.find((l) => l.uid === li.dataset.uid);
      if (!line) return;
      const act = btn.dataset.act;
      if (act === 'price') { editLinePrice(line); return; }
      if (act === 'ver') line.verTutor = !!line.oculto;          // muestra si estaba oculto y viceversa
      else if (act === 'cobrar') { line.forzarCobro = !line.forzarCobro; line.verTutor = null; }
      else if (act === 'del') state.boleta.lines = state.boleta.lines.filter((l) => l !== line);
      else lineStep(line, act === 'plus' ? 1 : -1);
      saveDraft(); renderBoleta();
    });

    $('#btn-add-service').addEventListener('click', () => {
      $('#service-search').value = ''; renderServiceList();
      $('#dlg-service').showModal();
    });
    $('#service-search').addEventListener('input', renderServiceList);
    $('#service-list').addEventListener('click', (e) => {
      const b = e.target.closest('.result-item[data-code]');
      if (!b) return;
      $('#dlg-service').close();
      addService(b.dataset.code);
    });

    // Valor para servicios "Desde" / "A cotizar"
    $('#price-form').addEventListener('submit', (e) => {
      e.preventDefault();
      const txt = $('#price-input').value.trim();
      const v = txt === '' ? null : parsePrice(txt);
      if (txt !== '' && (v == null || v < 0)) { toast('Ingresa un valor válido'); return; }
      const r = priceResolve; priceResolve = null;
      $('#dlg-price').close();
      if (r) r(v);
    });
    $('#dlg-price').addEventListener('close', () => {
      if (priceResolve) { const r = priceResolve; priceResolve = null; r(undefined); }
    });

    // Catálogo de servicios
    $('#svc-input').addEventListener('change', (e) => importServicesFile(e.target.files && e.target.files[0]));
    $('#btn-svc-reset').addEventListener('click', clearServices);
    bindRulesEvents();
    $('#btn-svc-export').addEventListener('click', exportServicesCSV);
    $$('[data-pricelist]').forEach((b) => b.addEventListener('click', downloadPriceList));
    $('#adm-search').addEventListener('input', renderAdminList);
    $$('#adm-filter .chip').forEach((c) => c.addEventListener('click', () => { admin.filter = c.dataset.f; renderAdminList(); }));
    $('#adm-new').addEventListener('click', () => openServiceEditor(null));
    $('#adm-list').addEventListener('click', (e) => {
      const b = e.target.closest('[data-adm="edit"]');
      if (b) openServiceEditor(b.closest('[data-code]').dataset.code);
    });
    $('#adm-list').addEventListener('change', async (e) => {
      const t = e.target.closest('[data-adm="toggle"]');
      if (!t) return;
      const s = serviceByCode(t.closest('[data-code]').dataset.code);
      if (!s) return;
      s.activo = t.checked;
      await persistServices(`${s.codigo} ${s.activo ? 'activado' : 'desactivado'}`);
    });
    $('#svc-form').addEventListener('submit', (e) => { e.preventDefault(); saveServiceForm(); });
    $('#svc-form').addEventListener('input', updateMargin);
    $('#svc-delete').addEventListener('click', deleteServiceFromForm);
    $('#svc-incluye-add').addEventListener('change', addIncluyeFromInput);
    $('#svc-incluye-add').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); addIncluyeFromInput(); } });
    $('#svc-incluye-list').addEventListener('click', (e) => {
      const v = e.target.closest('[data-inc-ver]'), d = e.target.closest('[data-inc-del]');
      const key = (b, k) => { const raw = b.dataset[k]; const n = Number(raw); return admin.incluye.has(n) ? n : raw; };
      if (v) { const id = key(v, 'incVer'); admin.incluye.set(id, !admin.incluye.get(id)); renderIncluyeEditor(); }
      if (d) { admin.incluye.delete(key(d, 'incDel')); renderIncluyeEditor(); }
    });

    const manualKind = () => ($('#manual-kind .seg-btn.active') || {}).dataset?.kind || 'manual';
    const renderManualKind = () => {
      const k = manualKind();
      const m = Number(state.rules.lab.margen) || 0;
      $('#manual-price-label').firstChild.textContent = k === 'lab' ? 'Costo del laboratorio (CLP)' : k === 'externo' ? 'Valor externo (CLP)' : 'Precio unitario (CLP)';
      $('#manual-desc').placeholder = k === 'lab' ? 'Ej. Hemograma + perfil bioquímico' : k === 'externo' ? 'Ej. Cremación individual' : 'Ej. Curación de herida';
      const c = parsePrice($('#manual-price').value);
      $('#manual-hint').textContent = k === 'lab'
        ? `Se cobra costo + ${fmtSmart(m)}% de margen${c > 0 ? ` = ${clp(Math.round(c * (1 + m / 100)))}` : ''}. El tutor no ve el costo.`
        : k === 'externo' ? 'Pasa directo al tutor (sin margen ni descuentos).' : '';
    };
    $$('#manual-kind .seg-btn').forEach((b) => b.addEventListener('click', () => {
      $$('#manual-kind .seg-btn').forEach((x) => x.classList.toggle('active', x === b));
      renderManualKind();
    }));
    $('#manual-price').addEventListener('input', renderManualKind);
    $('#btn-add-manual').addEventListener('click', () => {
      $('#manual-form').reset(); $('#manual-qty').value = '1';
      $$('#manual-kind .seg-btn').forEach((x, i) => x.classList.toggle('active', i === 0));
      renderManualKind();
      $('#dlg-manual').showModal();
      setTimeout(() => $('#manual-desc').focus(), 50);
    });
    $('#manual-form').addEventListener('submit', (e) => {
      e.preventDefault();
      const kind = manualKind();
      const desc = $('#manual-desc').value.trim();
      let precio = parsePrice($('#manual-price').value);
      const qty = Math.max(1, Math.round(parseNum($('#manual-qty').value) || 1));
      if (!desc) { $('#manual-desc').focus(); return; }
      if (precio == null || precio < 0) { $('#manual-price').focus(); toast('Ingresa un precio válido'); return; }
      const extra = {};
      if (kind === 'lab') {
        const m = Number(state.rules.lab.margen) || 0;
        extra.costoLab = precio; extra.margenLab = m;
        precio = Math.round(precio * (1 + m / 100));
      }
      state.boleta.lines.push({
        uid: uid(), itemId: null, nombre: desc, categoria: kind === 'lab' ? 'examen' : kind === 'externo' ? 'externo' : 'manual', origen: 'manual',
        aplicacion: null, dosisInfo: null, consumo: null,
        modo: 'manual', cantidad: qty, unidad: 'unid.', stepKind: 'int', min: 1, precio, ...extra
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
        `Se borrarán ${n} ${plural(n, 'ítem', 'ítems')}, el descuento, los datos del paciente y el peso, sin guardarlos en el historial. Esta acción no se puede deshacer.`, 'Sí, limpiar');
      if (!ok) return;
      state.boleta = newBoleta();
      state.settings.peso = '';
      saveDraft(true);
      recomputeRounded();
      renderPatientBar(); renderResults(); renderCalcPanel(); renderBoleta();
      toast('Nueva boleta lista');
    });

    // Catálogo
    $('#csv-input').addEventListener('change', (e) => handleCsvFile(e.target.files && e.target.files[0]));
    $('#cat-search').addEventListener('input', renderCatList);
    $('#stock-local').addEventListener('click', async (e) => {
      if (!e.target.closest('#btn-stock-reset')) return;
      const ok = await confirmDialog('¿Reiniciar descuentos de stock?',
        'El stock volverá a ser el del último CSV importado. Hazlo cuando ya hayas subido las ventas a tu base de datos real. El historial de boletas no se borra.',
        'Sí, reiniciar', 'Cancelar', false);
      if (!ok) return;
      state.meta.stockSince = new Date().toISOString();
      await Store.set('meta', state.meta);
      invalidateStock(); renderCatalogView(); renderResults(); renderCalcPanel();
      toast('Descuentos de stock reiniciados');
    });

    // Datos de la clínica (para el PDF)
    $$('[data-clinic]').forEach((el) => el.addEventListener('input', () => {
      state.settings.clinic = { ...(state.settings.clinic || {}), [el.dataset.clinic]: el.value };
      saveDraft();
    }));

    // Logo para el PDF
    $('#logo-input').addEventListener('change', (e) => handleLogoFile(e.target.files && e.target.files[0]));
    $('#btn-logo-remove').addEventListener('click', async () => {
      const ok = await confirmDialog('¿Quitar el logo?', 'Los PDF se generarán sin logo.', 'Quitar', 'Cancelar');
      if (!ok) return;
      state.logo = null;
      await Store.del('logo');
      logoChanged();
      toast('Logo quitado');
    });

    // Respaldo
    $('#btn-backup').addEventListener('click', backupData);
    $('#restore-input').addEventListener('change', (e) => restoreData(e.target.files && e.target.files[0]));

    // Almacenamiento
    $('#btn-storage-refresh').addEventListener('click', renderStorage);
    $('#btn-clear-cache').addEventListener('click', clearOfflineCache);
    $('#btn-wipe').addEventListener('click', openWipe);
    $('#wipe-confirm').addEventListener('input', (e) => {
      $('#wipe-ok').disabled = e.target.value.trim().toUpperCase() !== 'ELIMINAR';
    });
    $('#wipe-backup').addEventListener('click', () => {
      if (!state.history.length && !state.catalog.length) { toast('No hay datos para respaldar'); return; }
      exportXlsx(state.history);
    });
    $('#dlg-wipe').addEventListener('close', () => {
      const dlg = $('#dlg-wipe');
      if (dlg.returnValue !== 'ok') return;
      if ($('#wipe-confirm').value.trim().toUpperCase() !== 'ELIMINAR') return;
      const f = $('#wipe-form');
      const opts = { catalog: f.catalog.checked, history: f.history.checked, draft: f.draft.checked, settings: f.settings.checked };
      if (!opts.catalog && !opts.history && !opts.draft && !opts.settings) { toast('No seleccionaste nada para eliminar'); return; }
      doWipe(opts);
    });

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
    if (state.view === 'config') renderAppInfo();
  }

  /* =====================================================================
     6. PWA: Service Worker + instalación
     ===================================================================== */
  let deferredPrompt = null;

  /** App Android: botón Atrás, barra de estado y elementos solo-web ocultos. */
  function setupNative() {
    document.documentElement.classList.add('native');
    $('#btn-install').classList.add('hidden');
    const App = VetDocs.plugin('App');
    if (App && App.addListener) {
      App.addListener('backButton', () => {
        const open = document.querySelector('dialog[open]');
        if (open) { open.close('cancel'); return; }
        if (state.view !== 'calc') { showView('calc'); return; }
        if (App.minimizeApp) App.minimizeApp().catch(() => App.exitApp()); else App.exitApp();
      });
    }
    paintStatusBar();
    if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
  }

  function paintStatusBar() {
    if (!IS_NATIVE) return;
    const SB = VetDocs.plugin('StatusBar');
    if (!SB) return;
    const dark = document.documentElement.getAttribute('data-theme') === 'dark'
      || (document.documentElement.getAttribute('data-theme') !== 'light' && window.matchMedia && matchMedia('(prefers-color-scheme: dark)').matches);
    SB.setStyle({ style: 'DARK' }).catch(() => {});                       // íconos claros
    SB.setBackgroundColor({ color: dark ? '#0e130c' : '#1f2a1b' }).catch(() => {});
  }

  function setupPWA() {
    if (IS_NATIVE) { setupNative(); return; }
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
          if (ev.data && ev.data.type === 'VERSION') { swVersion = ev.data.version; if (state.view === 'config') renderAppInfo(); }
        });
        navigator.serviceWorker.addEventListener('controllerchange', () => {
          ask();
          if (suppressUpdateToast) { suppressUpdateToast = false; return; }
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
      const [catalog, meta, draft, settings, history, logo] = await Promise.all([
        Store.get('catalog'), Store.get('meta'), Store.get('draft'), Store.get('settings'), Store.get('history'), Store.get('logo')
      ]);
      if (logo && logo.dataUrl) state.logo = logo;
      if (Array.isArray(history)) state.history = history;
      var migrated = false;
      if (Array.isArray(catalog)) {
        state.catalog = catalog.filter((it) => it.tipo !== 'servicio');
        state.byId = new Map(catalog.map((it) => [it.id, it]));
      }
      if (meta) state.meta = meta;
      if (settings) state.settings = { ...state.settings, ...settings, clinic: { ...state.settings.clinic, ...(settings.clinic || {}) } };
      if (draft && Array.isArray(draft.lines)) {
        const base = newBoleta();
        const h = { ...(draft.header || {}) };
        // Migración v1.0: el peso/especie de la boleta pasan a la barra del paciente (se piden una sola vez)
        if (!state.settings.peso && h.peso) state.settings.peso = String(h.peso);
        if (/^gato$/i.test(h.especie || '')) state.settings.especie = 'gato';
        if ('peso' in h || 'especie' in h) migrated = true;
        delete h.peso; delete h.especie;
        state.boleta = { ...base, ...draft, header: { ...base.header, ...h }, descuento: { ...base.descuento, ...(draft.descuento || {}) },
          ajustes: { ...base.ajustes, ...(draft.ajustes || {}), no: { ...((draft.ajustes || {}).no || {}) } } };
      }
      if (migrated) saveDraft(true);
    } catch (e) { console.error('Error cargando datos guardados', e); }
    await loadServices();
    try { state.rules = mergeRules(await Store.get('rules')); } catch (e) { state.rules = mergeRules(null); }

    applyTheme();
    renderNet();
    renderPatientBar();
    renderResults();
    renderBoleta();
    renderCatalogView();
    setupPWA();
    if (!state.catalog.length) showView('config');
  }

  init();
}
